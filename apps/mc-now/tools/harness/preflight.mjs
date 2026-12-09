/**
 * harness/preflight.mjs — 开跑前的体检：**六件事，一件不通就别跑**。
 *
 * ## 为什么要体检
 *
 * 12-04 那几轮，一半的时间浪费在"跑了 60 秒、看日志、发现根本没连上"。
 * 更糟的是**部分连接**：客户端在、服务端在、但 AI 玩家被踢了 ——
 * 这时 `play-now` 照跑不误，日志里全是 `no_player`，而人会以为"它卡住了"。
 *
 * 体检的每一条都带一句**修法**，而不是只报红：
 *
 * ```
 * ✗ AI 玩家在服务端里        ← 列表里没有 ai（在线：无）
 *    → node apps/mc-now/tools/launch-ai.mjs --mc auto --no-subtitles
 * ```
 *
 * ## 六件事
 *
 * 1. **服务端 RCON**：连不上就什么都读不到（`ai-state` / 观测 / 场景搭建全靠它）
 * 2. **AI 玩家在服里**：`list` 里得有这个名字 —— 名字不对是本项目最容易踩的坑
 * 3. **客户端画面**：`grabFrame` 抓不到 = 窗口被最小化 / 客户端没跑（`--ai` 会直接退）
 * 4. **mcctp 补丁**：原版 mod 没有"按住左键"，挖不穿任何硬度 >0.3 的方块
 * 5. **region 目录**：`--visible` 要读它，读不到 ⇒ `chopNearest` 报 `no_player`/`not_visible`
 * 6. **输出目录可写**
 */

import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { connectRcon } from '../../rcon.js';
import { onlinePlayers } from '../../observe/state.mjs';

/** @typedef {{id:string, title:string, ok:boolean, detail:string, fix?:string, hard:boolean}} Row */

/**
 * @param {object} [o]
 * @param {string} [o.user]
 * @param {number} [o.port]
 * @param {string} [o.password]
 * @param {string} [o.modsDir]
 * @param {string} [o.regionDir]
 * @param {string} [o.outDir]
 * @param {boolean} [o.needFrame] 要不要检查画面（`--replay` 时不需要）
 * @param {boolean} [o.needVisible] 要不要检查 region
 * @returns {Promise<{ok:boolean, rows:Row[]}>}
 */
export async function preflight(o = {}) {
  const {
    user = 'ai', port = 25575, password = '', needFrame = true, needVisible = false,
    modsDir = 'D:\\Minecraft\\.ai\\mods',
    regionDir = 'D:\\Minecraft\\server\\world\\region',
    outDir = null,
  } = o;
  const rows = [];
  const push = (id, title, ok, detail, fix = null, hard = true) => rows.push({ id, title, ok, detail, fix, hard });

  // ── ① RCON
  let rc = null;
  let close = () => {};
  try {
    const conn = await connectRcon({ port, password, timeoutMs: 3500 });
    rc = async (c) => String(await conn.cmd(c));
    close = () => conn.close();
    push('rcon', '服务端 RCON', true, `127.0.0.1:${port}`);
  } catch (e) {
    push('rcon', '服务端 RCON', false, `连不上（${e?.message ?? e}）`,
      'cd /d/Minecraft/server && java -jar server.jar nogui\n      （等它打出 "Done" 再回来）');
  }

  // ── ② 玩家在不在
  if (rc) {
    try {
      const { names } = await onlinePlayers(rc);
      const inList = names.includes(user);
      push('subject', `AI 玩家「${user}」在服里`, inList,
        inList ? `在线：${names.join(', ')}` : `在线的是：${names.join(', ') || '（没人）'}`,
        inList ? null : `node apps/mc-now/tools/launch-ai.mjs --mc auto --no-subtitles\n      然后进世界（名字必须是 ${user}）`);
    } catch (e) {
      push('subject', `AI 玩家「${user}」在服里`, false, `${e?.message ?? e}`, null);
    }
  }

  // ── ③ 画面
  //
  // 🔴 **两个通道都要试。** 只试 `window` 会把"窗口被挪出屏幕 / 被别的窗口完全遮住"
  // 误报成"客户端没跑"（2026-12-04 真机就这么误报了一次：window 拿不到，
  // native 好好地能抓 1280×720）。体检的职责是分清"没在跑"和"能用但慢"。
  let capture = 'window';
  if (needFrame) {
    try {
      const { grabFrame } = await import('../../../../packages/core/shot.js');
      const win = await grabFrame({ backend: 'window' });
      let f = win;
      if (!f) {
        f = await grabFrame({ backend: 'native' });
        if (f) capture = 'native';
      }
      push('frame', '客户端画面', Boolean(f),
        f
          ? `${f.width}×${f.height}（${capture === 'window' ? 'window 通道，34ms/帧' : 'window 不通 → 降级 native，约 700ms/帧'}）`
          : '两个通道都抓不到',
        f ? null : '客户端没跑 / 窗口被最小化过（0×0 不渲染）\n      重启它：node apps/mc-now/tools/launch-ai.mjs --mc auto --no-subtitles',
      );
    } catch (e) {
      push('frame', '客户端画面', false, `${e?.message ?? e}`, '同上');
    }
  }

  // ── ④ mcctp 补丁
  try {
    const jars = readdirSync(modsDir).filter((n) => n.startsWith('mcctp') && n.endsWith('.jar'));
    const patched = jars.some((n) => n.includes('dsh'));
    push('mod', 'mcctp（按住左键）', patched,
      jars.length ? jars.join(', ') : `${modsDir} 里没有 mcctp 的 jar`,
      patched ? null : 'node apps/mc-now/tools/mcctp-patch/build.mjs\n      把 vendor/mcctp-*-dsh.jar 拷进 mods 并重启客户端（原版 mod 挖不穿任何方块）');
  } catch {
    push('mod', 'mcctp（按住左键）', false, `${modsDir} 读不到`, '确认客户端目录 D:\\Minecraft\\.ai 存在', false);
  }

  // ── ⑤ region
  if (needVisible) {
    push('region', 'region 目录（--visible）', existsSync(regionDir), regionDir,
      '确认服务端路径；或加 --visible-region <目录>');
  }

  // ── ⑥ 输出目录
  if (outDir) {
    try {
      mkdirSync(outDir, { recursive: true });
      const probe = join(outDir, '.write-test');
      writeFileSync(probe, 'ok');
      try { unlinkSync(probe); } catch { /* 删不掉不影响结论 */ }
      push('out', '输出目录可写', true, outDir);
    } catch (e) {
      push('out', '输出目录可写', false, `${e?.message ?? e}`, '换 --out 到有写权限的目录');
    }
  }

  close();
  return { ok: rows.every((r) => r.ok || !r.hard), rows, capture };
}

/**
 * 把体检结果打印成人能看的一段。
 * @param {Row[]} rows
 * @returns {string[]} 打印过的行（方便测试）
 */
export function formatPreflight(rows) {
  const out = [`\n体检（${rows.filter((r) => r.ok).length}/${rows.length}）：`];
  for (const r of rows) {
    out.push(`  ${r.ok ? '✓' : (r.hard ? '✗' : '⚠️')} ${r.title}  ${r.detail}`);
    if (!r.ok && r.fix) for (const line of String(r.fix).split('\n')) out.push(`     → ${line}`);
  }
  return out;
}
