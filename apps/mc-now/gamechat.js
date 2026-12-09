/**
 * gamechat.js — 把**游戏聊天框**接进来：玩家的"说话"从哪来、AI 的"回话"往哪去。
 *
 * ## 为什么是服务器日志，而不是"读客户端屏幕上的字"
 *
 * 方案里对 AI 的约束是**不许读世界状态**（坐标、血量、附近实体）—— 那条是为了不让它作弊。
 * 聊天不在此列：提示词里明写着"聊天框里的字也是信息，有人说话、服务器提示都在里面"，
 * 也就是说这些字**本来就在屏幕上**，AI 靠眼睛也该看得到。
 *
 * 但靠像素认字有两个毛病：**不准**（字号小、会淡出、被 HUD 压住），
 * **太晚**（一条话说完了，可能已经过了好几轮）。所以这里从**服务器自己的日志**读 ——
 * 那是同一份信息的可靠副本，而且它**不含任何世界状态**，作弊面为零。
 *
 * > 判据很干脆：服务器日志里没有坐标、没有血量、没有实体位置。
 * > 有的只有"谁说了什么"和"谁进谁出"。前者本来就给 AI 看，后者屏幕上也看得见。
 *
 * ## 另一条路：`chat.jsonl`
 *
 * 插件（P4）会把玩家的话写进 `out/play/chat.jsonl`（阻塞期间宿主输入框送不进模型，
 * 所以只能走自己的文件）。两条路可以同时开：`--chat both`。
 *
 * ## 三条规矩
 *
 * 1. **只说 `role:user`**（jsonl）／**只认 `<玩家名> 说的话`**（日志）——
 *    不把系统提示、成就、死亡消息当成"玩家说话"。
 * 2. **跳过 AI 自己**（`<ai>`）：否则它一说话就被自己听见，无限自我对话。
 * 3. **从字节偏移继续读**：重启不重放历史消息（否则一开机就被十年前的对话淹没）。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';

/**
 * MC 服务器日志里的玩家发言。
 *
 * 真实格式（1.19+，`enforce-secure-profile=false`）：
 *   `[02:30:00] [Server thread/INFO]: [Not Secure] <dsh> 你好`
 * 老格式（以及控制台的 `/say`）没有 `[Not Secure] ` 前缀：
 *   `[02:30:00] [Server thread/INFO]: <dsh> 你好`
 *
 * ⚠️ 前面必须是 `]:` —— 第一版写成 `]` 后面直接找 `<name>`，
 * 结果 `INFO]:` 的那个 `:` 把它挡死了，**一条都匹配不上**（而且很安静）。
 */
const CHAT_LINE = /\]:\s*(?:\[Not Secure\]\s*)?<([^>]{1,32})>\s?(.*)$/;

/**
 * 一行日志 → `{name, text}`；不是玩家发言就返回 null。
 * @param {string} line
 */
export function parseChatLine(line) {
  if (!line || line[0] !== '[') return null;
  const m = CHAT_LINE.exec(line);
  if (!m) return null;
  const name = m[1].trim();
  const text = m[2].trim();
  if (!name || !text) return null;
  return { name, text };
}

/**
 * 从"上次读到的字节位置"继续读一个增长中的文本文件。
 * 文件被截断/换掉（`size < offset`）就从头开始 —— 那是服务器重启了。
 */
function readFrom(file, offset) {
  let st;
  try { st = statSync(file); } catch { return { lines: [], offset }; }
  let from = offset;
  if (st.size < offset) from = 0;
  if (st.size === from) return { lines: [], offset: from };
  let buf;
  try { buf = readFileSync(file); } catch { return { lines: [], offset }; }
  const chunk = buf.subarray(from);
  const text = chunk.toString('utf8');
  const lines = text.split(/\r?\n/);
  // 最后一段可能是**半行**（还没写完）：不算，下次接着读
  const tail = lines.pop();
  const consumed = from + chunk.length - Buffer.byteLength(tail);
  return { lines, offset: consumed };
}

/**
 * @param {object} o
 * @param {string[]} [o.files]        要盯的日志（一般就一个 `logs/latest.log`）
 * @param {string} [o.chatJsonl]      额外的 `chat.jsonl`（插件模式）
 * @param {(msg:{text:string, name:string|null, via:string})=>void} o.onUser
 * @param {string[]} [o.ignore]       这些名字说的话不算（默认 `ai` —— 它自己的话）
 * @param {number} [o.pollMs]
 */
export function createGameChat({
  files = [], chatJsonl = null, onUser, ignore = ['ai'], pollMs = 400, log = null,
} = {}) {
  const skip = new Set(ignore.map((s) => String(s).toLowerCase()));
  const logFiles = files.filter((f) => f && existsSync(f));
  const offsets = new Map(logFiles.map((f) => [f, statSync(f).size]));  // 从**现在**开始，不重放
  let jsonlOffset = 0;
  let jsonlFile = chatJsonl;
  if (jsonlFile) {
    try {
      // jsonl 也从头读：玩家的消息本来就是"从这次会话开始"的
      jsonlOffset = existsSync(jsonlFile) ? 0 : 0;
    } catch { jsonlFile = null; }
  }

  const stats = { logLines: 0, chatLines: 0, jsonlLines: 0, dropped: 0, lastAt: null };
  let timer = null;

  function pollLogs() {
    for (const f of logFiles) {
      const from = offsets.get(f) ?? 0;
      let r;
      try { r = readFrom(f, from); } catch { continue; }
      offsets.set(f, r.offset);
      for (const line of r.lines) {
        stats.logLines += 1;
        const hit = parseChatLine(line);
        if (!hit) continue;
        stats.chatLines += 1;
        if (skip.has(hit.name.toLowerCase())) { stats.dropped += 1; continue; }
        stats.lastAt = Date.now();
        try { onUser({ text: hit.text, name: hit.name, via: 'server-log' }); } catch { /* 回调不许带崩轮询 */ }
      }
    }
  }

  function pollJsonl() {
    if (!jsonlFile || !existsSync(jsonlFile)) return;
    let r;
    try { r = readFrom(jsonlFile, jsonlOffset); } catch { return; }
    jsonlOffset = r.offset;
    for (const raw of r.lines) {
      const line = raw.trim();
      if (!line) continue;
      stats.jsonlLines += 1;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec?.role !== 'user') continue;
      const text = String(rec.text ?? '').trim();
      if (!text) continue;
      stats.lastAt = Date.now();
      try { onUser({ text, name: rec.name ?? null, via: 'chat.jsonl' }); } catch { /* 同上 */ }
    }
  }

  function tick() {
    if (logFiles.length) pollLogs();
    if (jsonlFile) pollJsonl();
  }

  function start() {
    if (timer) return;
    // 先读一次已有的尾巴：上一次轮询到这次启动之间说的话不该丢
    tick();
    timer = setInterval(tick, Math.max(100, Number(pollMs) || 400));
    if (timer.unref) timer.unref();
    if (log) log(`聊天输入：日志 ${logFiles.length} 个${jsonlFile ? ` + jsonl` : ''}，忽略 ${[...skip].join('/') || '无'}`);
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    start,
    stop,
    tick,
    stats: () => ({ ...stats, files: logFiles, jsonl: jsonlFile }),
    get watching() { return logFiles.length > 0 || !!jsonlFile; },
  };
}
