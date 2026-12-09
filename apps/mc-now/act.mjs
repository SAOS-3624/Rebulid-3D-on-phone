#!/usr/bin/env node
/**
 * act.mjs — 「让角色动起来」的唯一入口。
 *
 * ## 这一层是干什么的
 *
 * 上面是 **AI**（会看图、会做决定的那个），下面是**驱动器**（mineflayer / 将来的
 * 小车 HTTP / 键鼠）。中间不需要协议、不需要插件、不需要常驻进程 —— 就是一条命令：
 *
 *     node apps/mc-now/act.mjs --mc 127.0.0.1:52134 --do "turn 60; walk 3"
 *
 * 输出既是**给人看的**，也是**给 AI 看的**：每步一行结果，末尾一行处境。
 * `--json` 换成一行 JSON，方便程序接。
 *
 * ## 为什么动作是 `turn 60` / `walk 3` 而不是 MC 的 API
 *
 * 因为这套词要能搬到别的游戏、搬到现实的小车上去。**单位只有"度"和"米"**，
 * 换后端只换实现（`--driver`），词一个字不改。
 *
 * ## 为什么一次调用跑一整串而不是一条
 *
 * 连一次服 1.2 秒。AI 玩 30 步，一条一进程就白花 36 秒在握手上。
 * 所以一次给三五条，边跑边打结果 —— 一条失败就停，别硬着头皮往下做。
 */

import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { createDriverByName } from './drivers/index.js';
import { findServer } from './discover.js';
import { layoutFocusLast } from '../../packages/core/layout.js';
import { composeSheet } from '../../packages/core/sheet.js';
import { captureStatus, closeCapture, grabFrame } from '../../packages/core/shot.js';

// ---------------------------------------------------------------- 参数

const USAGE = `用法：
  node apps/mc-now/act.mjs --ai --do "turn 60; walk 3"      ← 主线：AI 那个真客户端（有画面也有手）
  node apps/mc-now/act.mjs --mc auto --do "turn 60; walk 3"  ← 协议 bot（没有画面，只给状态）
  node apps/mc-now/act.mjs --ai --state --shot               ← 只看它现在看到什么
  node apps/mc-now/act.mjs --discover                        只找「对局域网开放」的端口

动词（单位只有"度"和"米"）：
  turn <度>        转视角，正=右    ·  look <度>  抬头，正=上
  walk <米>        前进，正=前      ·  strafe <米> 右移
  jump [次]  dig [次]  attack [次]  use  wait <秒>  stop
  say <文本>       在游戏里说一句
  goto <x> <y> <z> 走到坐标（要寻路，只有协议 bot 支持）

选项：
  --ai             用 mcctp 驱动（AI 那个真客户端）。**不再需要 --mc**，它已经在世界里了
  --ai-port <n>    MCCTP 的端口，默认 8765（或读 .ai/config/mcctp.json）
  --ai-dir <目录>  AI 客户端的游戏目录，默认 D:\\Minecraft\\.ai
  --mc host:port   协议 bot 用：默认 127.0.0.1:25565；写 auto 就自己找
  --driver <名字>  mineflayer（默认）/ mcctp / dryrun
  --mc-version <v> 强制指定协议版本（auto 已经会给出正确的，一般不用写）
  --discover       只做端口发现，不做动作
  --game-dir <目录> .minecraft 的位置（换盘/放别处才要写），默认自动找
  --user <名字>    协议 bot 的用户名，默认 dsh
  --state          只看状态，不做动作
  --shot           动作前后各抓一帧，拼成一张图（**末帧最大**，看"现在"最清楚）
  --capture <通道>  auto（默认：游戏自己的 framebuffer → 窗口）/ native / window
  --capture-info   只报抓帧通道的现状（客户端开没开、两条通道各自能不能抓到）
  --out <目录>     图存哪儿，默认 out/act
  --wait <秒>      最多等这么久，**世界一变就提前返回**（这就是"唤醒"）
  --no-map         不打印俯视小地图（默认不打）
  --json           输出一行 JSON（给程序接）
  --quiet          只打最后一行处境
`;

function parseArgs(argv) {
  const a = {
    mc: '127.0.0.1:25565', user: 'dsh', script: '', stateOnly: false,
    json: false, quiet: false, driver: 'mineflayer', discoverOnly: false, gameDir: null,
    shot: false, shotWidth: 1280, outDir: 'out/act', keepShots: 40, showMap: false, wait: 0,
    capture: null, captureInfo: false, version: null, aiPort: null, aiDir: null, ai: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--ai') a.ai = true;
    else if (k === '--ai-port') a.aiPort = Number(next()) || null;
    else if (k === '--ai-dir') a.aiDir = next();
    else if (k === '--mc') a.mc = next();
    else if (k === '--user') a.user = next();
    else if (k === '--do') a.script = next();
    else if (k === '--state') a.stateOnly = true;
    else if (k === '--json') a.json = true;
    else if (k === '--quiet') a.quiet = true;
    else if (k === '--discover') a.discoverOnly = true;
    else if (k === '--game-dir') a.gameDir = next();
    else if (k === '--driver') a.driver = next();
    else if (k === '--shot') a.shot = true;
    else if (k === '--no-shot') a.shot = false;
    else if (k === '--shot-width') a.shotWidth = Number(next()) || 1280;
    else if (k === '--capture') a.capture = next();
    else if (k === '--capture-info') a.captureInfo = true;
    else if (k === '--mc-version') a.version = next();
    else if (k === '--out') a.outDir = next();
    else if (k === '--keep-shots') a.keepShots = Number(next()) || 40;
    else if (k === '--map') a.showMap = true;
    else if (k === '--no-map') a.showMap = false;
    else if (k === '--wait') a.wait = Number(next()) || 0;
    else if (k === '--no-hud') a.hud = false;
    else if (k === '-h' || k === '--help') { process.stdout.write(USAGE); process.exit(0); }
    else if (k.startsWith('--')) { process.stderr.write(`不认识的参数：${k}\n\n${USAGE}`); process.exit(1); }
  }
  const [host, port] = String(a.mc).split(':');
  a.host = host || '127.0.0.1';
  a.port = Number(port) || 25565;
  return a;
}

// ---------------------------------------------------------------- 指令解析

/**
 * 每个动词把第一个数字塞进哪个参数名。
 * 不在表里的（say / stop / goto / use）单独处理。
 */
const NUM_ARG = Object.freeze({
  turn: 'deg', look: 'deg', walk: 'm', strafe: 'm',
  jump: 'n', dig: 'n', attack: 'n', wait: 'sec',
});

const NO_ARG_OK = Object.freeze(['stop', 'jump', 'dig', 'attack', 'use', 'respawn']);

/**
 * "turn 60; walk 3 sprint" → [{action:'turn',args:{deg:60}}, {action:'walk',args:{m:3,sprint:true}}]
 *
 * 分隔符认三种：英文分号、中文分号、换行。AI 写哪种都能跑。
 */
export function parseScript(text) {
  const lines = String(text ?? '')
    .split(/[;\n；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out = [];
  for (const line of lines) {
    const m = line.match(/^([A-Za-z_]+)\s*(.*)$/);
    if (!m) { out.push({ error: `看不懂这一句：${line}` }); continue; }
    const action = m[1].toLowerCase();
    const rest = m[2].trim();

    if (action === 'say') {
      if (!rest) { out.push({ error: 'say 后面要跟一句话' }); continue; }
      out.push({ action, args: { text: rest }, raw: line });
      continue;
    }
    if (action === 'goto') {
      const nums = rest.split(/[\s,]+/).map(Number).filter((n) => Number.isFinite(n));
      if (nums.length < 3) { out.push({ error: 'goto 要三个数字：x y z' }); continue; }
      out.push({ action, args: { x: nums[0], y: nums[1], z: nums[2] }, raw: line });
      continue;
    }
    if (!NUM_ARG[action]) {
      if (NO_ARG_OK.includes(action)) { out.push({ action, args: {}, raw: line }); continue; }
      out.push({ error: `不认识的动词：${action}` });
      continue;
    }
    if (!rest) {
      if (NO_ARG_OK.includes(action)) { out.push({ action, args: {}, raw: line }); continue; }
      out.push({ error: `${action} 需要一个数字` });
      continue;
    }
    const parts = rest.split(/[\s,]+/).filter(Boolean);
    const num = Number(parts[0]);
    if (!Number.isFinite(num)) { out.push({ error: `${action} 的第一个参数必须是数字，收到「${parts[0]}」` }); continue; }
    const args = { [NUM_ARG[action]]: num };
    // 剩下的非数字词当开关（现在只有 sprint）
    for (const p of parts.slice(1)) {
      if (!Number.isFinite(Number(p))) args[p.toLowerCase()] = true;
    }
    out.push({ action, args, raw: line });
  }
  return out;
}

// ---------------------------------------------------------------- 输出

const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : '?');

/** 相对方位（-180~180，正=右手边）→ 人话。模型看这个比看数字快。 */
function bearingText(rel) {
  if (!Number.isFinite(rel)) return '';
  const a = Math.abs(rel);
  const side = rel >= 0 ? '右' : '左';
  if (a <= 15) return '·正前';
  if (a <= 60) return `·${side}前`;
  if (a <= 120) return `·${side}侧`;
  return `·${side}后`;
}

/** 一行处境：位置 / 血 / 朝向 / 脚下 / 看着 / 附近。给 AI 看的，别超过两行。 */
function describeState(s) {
  if (!s || s.connected === false) return '（没连上）';
  // 纯视觉驱动的 status 只有"连上没有"—— 没有位置/血/附近，如实说
  if (!s.position) return s.note ? `✓ ${s.note}` : '✓ 连上了（这个驱动不提供世界状态）';
  const p = s.position;
  const bits = [];
  if (p) bits.push(`(${r1(p.x)},${r1(p.y)},${r1(p.z)})`);
  bits.push(`血${s.health ?? '?'} 饿${s.food ?? '?'}`);
  if (s.yaw != null) bits.push(`朝向${Math.round(s.yaw)}°${s.facing ?? ''}`);
  // 别只写"俯仰 45°"——模型会默认那是抬头。MC 的 pitch 正数是往下看。
  if (s.pitch != null && Math.abs(s.pitch) > 8) {
    bits.push(`视线${s.pitch > 0 ? '向下' : '向上'}${Math.round(Math.abs(s.pitch))}°`);
  }
  if (s.cursor) bits.push(`看着${s.cursor.name}(${s.cursor.dist ?? '?'}格)`);
  if (s.dimension) bits.push(String(s.dimension));
  if (Array.isArray(s.nearby) && s.nearby.length) {
    const near = s.nearby.slice(0, 3)
      .map((e) => `${e.name}(${e.distance}格${bearingText(e.bearing)})`)
      .join(' ');
    bits.push(`附近 ${near}`);
  }
  // 最新一条聊天：命令成没成、有没有人说话，都在这儿
  if (Array.isArray(s.chat) && s.chat.length) {
    const c = s.chat[0];
    bits.push(`「${String(c.text).slice(0, 60)}」`);
  }
  return bits.join(' · ');
}

const ICON = { ok: true, fail: false };

/**
 * 抓到的帧 → 一张图（**末帧最大**）。
 *
 * ⚠️ **不许往图上画辅助线**（方位条、准星标注）。那是把数字画进像素里 ——
 * 对纯视觉的 AI 来说等于作弊：它"看见"的方位其实来自实体列表，不是画面。
 * 以前 `--shot` 默认带这两条，已删。
 * **失败不许影响动作结果** —— 图是加分项，动作才是正事。
 */
function saveShot(frames, a) {
  if (!frames.length) return null;
  try {
    const plan = layoutFocusLast(frames);
    const { png, width, height } = composeSheet(plan, { width: a.shotWidth });
    const dir = resolve(a.outDir);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `act-${Date.now()}.png`);
    writeFileSync(file, png);
    pruneShots(dir, a.keepShots);
    return { file, width, height, bytes: png.length, frames: frames.length };
  } catch (e) {
    return { error: e?.message ?? String(e) };
  }
}

/** 只删自己生成的那种文件名，别碰目录里别的东西。 */
function pruneShots(dir, keep) {
  if (!(keep > 0)) return 0;
  try {
    const names = readdirSync(dir).filter((n) => /^act-\d+\.png$/.test(n)).sort();
    const drop = names.slice(0, Math.max(0, names.length - keep));
    for (const n of drop) {
      try { unlinkSync(join(dir, n)); } catch { /* 删不掉就算了，下一轮再删 */ }
    }
    return drop.length;
  } catch {
    return 0;
  }
}

function printStep(i, step, res, quiet) {
  if (quiet) return;
  const mark = res.ok ? '✓' : '✗';
  const title = step.raw ?? step.action;
  const extra = res.ok ? (res.detail ?? '') : `${res.reason ?? 'failed'}：${res.detail ?? ''}`;
  process.stdout.write(`  ${mark} ${i}. ${title} → ${extra}\n`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * 状态差分 —— **等"有事发生"靠这个，不靠像素**。
 *
 * ## 为什么不用截图差分
 *
 * 1. 抓屏要游戏在前台，被挡就抓到桌面（试过，抓回来是我自己的窗口）。
 * 2. 像素差分会被无关的东西触发：光照变一点、云飘、HUD 数字跳。
 * 3. 数值差异**能说出原因**（"掉血 20→15"），像素差异只能说"变了"。
 *
 * ## 判什么
 *
 * 掉血 > 饥饿变 > 位置移动 ≥0.5 米 > 附近实体增减 > 准星指向变。
 * 顺序就是重要性：宁可先报"掉血了"，也别先报"准星挪了"。
 *
 * @returns {string|null} 一句话原因；没变化就是 null
 */
export function diffState(a, b) {
  if (!a || !b) return null;
  if (a.health != null && b.health != null && a.health !== b.health) {
    return `血量 ${a.health} → ${b.health}`;
  }
  if (a.food != null && b.food != null && a.food !== b.food) {
    return `饥饿 ${a.food} → ${b.food}`;
  }
  if (a.position && b.position) {
    const d = Math.hypot(b.position.x - a.position.x, b.position.z - a.position.z);
    if (d >= 0.5) return `位置移动了 ${d.toFixed(1)} 米`;
  }
  // 附近实体增减。**两边都得字段齐全才比** —— 状态半截（刚 spawn / 正断线）时
  // `nearby` 可能是 undefined，把它当"空了"就会误报"东西不见了"。
  if (Array.isArray(a.nearby) && Array.isArray(b.nearby)) {
    const na = new Set(a.nearby.map((e) => e.name));
    const nb = new Set(b.nearby.map((e) => e.name));
    for (const n of nb) if (!na.has(n)) return `附近出现了 ${n}`;
    for (const n of na) if (!nb.has(n)) return `附近的 ${n} 不见了`;
  }
  // cursor 可以是 null（对着空气），所以用"有没有这个键"判断两边齐不齐
  if ('cursor' in a && 'cursor' in b && (a.cursor?.name ?? null) !== (b.cursor?.name ?? null)) {
    return `准星从「${a.cursor?.name ?? '空气'}」变成「${b.cursor?.name ?? '空气'}」`;
  }
  return null;
}

/**
 * 等一次"唤醒"：每 `intervalMs` 查一次状态，变了就返回。
 *
 * 这是**唤醒框的单次形态** —— 一次工具调用 = 一次挂起等待。
 * 宿主那边的输入框在阻塞期间送不进来（see-now 实测过），所以"用户说话"这一路
 * 现在还没有；能唤醒的只有"世界变了"。
 */
async function waitForChange(driver, baseline, { maxMs, intervalMs = 250, onTick = null }) {
  const t0 = Date.now();
  let prev = baseline;
  while (Date.now() - t0 < maxMs) {
    await sleep(intervalMs);
    const s = await driver.status();
    if (!s || s.ok === false) continue;
    const why = diffState(prev, s);
    if (why) return { why, state: s, waitedMs: Date.now() - t0 };
    prev = s;
    if (onTick) onTick(Date.now() - t0);
  }
  return { why: null, state: prev, waitedMs: Date.now() - t0 };
}

// ---------------------------------------------------------------- 主流程

async function main() {
  const a = parseArgs(process.argv.slice(2));

  // `--ai`：连的是**已经在世界里的那个真客户端**，不是服务器。
  // 所以既不用发现端口，也不用起 bot —— 一条 WebSocket 就够了。
  if (a.ai) a.driver = 'mcctp';

  // 只诊断抓帧通道：两条各抓一次，报尺寸/通道/耗时。不连服务器、不做动作。
  if (a.captureInfo) {
    const info = await captureStatus({ probe: true });
    if (a.json) {
      process.stdout.write(`${JSON.stringify(info)}\n`);
    } else {
      process.stdout.write(`渲染客户端：${info.aliveText}\n`);
      process.stdout.write(`  目录   ${info.camDir}${info.hasShots ? '' : '（没有 screenshots/）'}\n`);
      process.stdout.write(`  Python ${info.python}\n`);
      process.stdout.write(`  通道   ${info.backend}\n`);
      if (info.native) process.stdout.write(`  native ${info.native}（游戏自己的 framebuffer）\n`);
      if (info.window) process.stdout.write(`  window ${info.window}（PrintWindow 客户区）\n`);
    }
    closeCapture();
    return;
  }

  // 端口自己找：独立服 / 游戏日志 / 局域网广播，**每个候选都做一次状态查询**
  // ⚠️ mcctp 不用找：它连的是客户端里的本地 WebSocket，客户端已经在世界里了
  if (a.driver !== 'mcctp' && (a.mc === 'auto' || a.discoverOnly)) {
    if (!a.quiet && !a.json) process.stdout.write('🔍 找能连的服务器（按状态查询验版本）…\n');
    const r = await findServer({ gameDir: a.gameDir });
    if (!r.port) {
      const lines = ['没找到开着的服务器。'];
      const alive = (r.all || []).filter((x) => x.port);
      if (alive.length) {
        for (const x of alive) lines.push(`  · ${x.port}：${x.note || '连上了但不像 MC 服务端'}`);
      } else if (r.tried?.dirs?.length) {
        lines.push(`  · 看过的游戏目录：${r.tried.dirs.join(' / ')}`);
        lines.push('    （都没有 latest.log；换过盘的话加 --game-dir "D:\\某处\\.minecraft"）');
      }
      lines.push('  · 单机：游戏里按 ESC →「对局域网开放」→「创造局域网世界」');
      lines.push('  · 独立服：D:\\Minecraft\\server\\开服.cmd（端口写在 server.properties）');
      process.stderr.write(`${lines.join('\n')}\n`);
      process.exitCode = 2;
      return;
    }
    if (a.discoverOnly) {
      for (const s of r.all ?? [r]) {
        process.stdout.write(`  ${s.port}  ${s.version ?? '?'}  ${s.motd ?? ''}  `
          + `在线 ${s.players?.online ?? '?'}/${s.players?.max ?? '?'}  ${s.from}\n`);
      }
      return;
    }
    a.host = r.host;
    a.port = r.port;
    a.version = a.version ?? r.version ?? null;
    if (!a.quiet && !a.json) {
      process.stdout.write(`🔍 ${r.host}:${r.port}  ${r.version ?? '?'}  「${r.motd ?? ''}」  `
        + `在线 ${r.players?.online ?? '?'}/${r.players?.max ?? '?'}（${r.from}）\n`);
    }
  }

  if (!a.script && !a.stateOnly) {
    process.stderr.write(`要 --do "..." 或 --state\n\n${USAGE}`);
    process.exit(1);
  }

  const steps = a.script ? parseScript(a.script) : [];
  const bad = steps.find((s) => s.error);
  if (bad) {
    process.stderr.write(`指令有问题：${bad.error}\n`);
    process.exit(1);
  }

  /**
   * 两个驱动的"连哪儿"完全不是一回事，别混着传：
   * - mineflayer 连**服务器**（host/port/username/协议版本）
   * - mcctp 连**本机客户端里的那个 WebSocket**（端口 + 游戏目录）
   */
  const driverOpts = a.driver === 'mcctp'
    ? { wsPort: a.aiPort ?? undefined, dir: a.aiDir ?? undefined }
    : {
      host: a.host,
      port: a.port,
      username: a.user,
      auth: 'offline',
      // 有状态查询给出版本就直接用，别让 mineflayer 再猜一次
      version: a.version || false,
    };
  const driver = createDriverByName(a.driver, driverOpts);

  const result = {
    ok: true, driver: a.driver,
    server: a.driver === 'mcctp' ? `local:${a.aiPort ?? 'ws'}` : `${a.host}:${a.port}`,
    steps: [], state: null,
  };

  try {
    const t0 = Date.now();
    try {
      await driver.init({});
    } catch (e) {
      const msg = e?.message ?? String(e);
      if (a.driver === 'mcctp') {
        process.stderr.write(
          `连不上 AI 客户端\n  ${msg}\n\n`
          + '  · 客户端起了吗？  node apps/mc-now/tools/launch-ai.mjs --mc auto\n'
          + '  · 它进**世界**了吗？ MCCTP 在主菜单不开端口，只在进世界之后开\n'
          + '  · 端口对不对？  .ai/config/mcctp.json 里的 port（默认 8765）\n',
        );
      } else {
        process.stderr.write(
          `连不上 ${a.host}:${a.port}\n  ${msg}\n\n`
          + '  · 游戏开了吗？\n'
          + '  · 在游戏里按 ESC → 「对局域网开放」→ 记下聊天框里的端口，用 --mc 127.0.0.1:<端口>\n'
          + '  · 单人世界必须开 LAN；自建服直接用服务器端口\n'
          + '  · 想直接操作 AI 那个客户端：加 --ai（不用连服务器）\n',
        );
      }
      result.ok = false;
      result.error = msg;
      if (a.json) process.stdout.write(`${JSON.stringify(result)}\n`);
      process.exitCode = 2;
      return;
    }
    if (!a.quiet && !a.json) {
      process.stdout.write(a.driver === 'mcctp'
        ? `🔗 连上 AI 客户端 ${driver.url ?? ''}（${Date.now() - t0}ms）\n`
        : `🔗 ${a.user} 进服 ${a.host}:${a.port}（${Date.now() - t0}ms）\n`);
    }

    const frames = [];
    /**
     * 抓一帧塞进 frames。抓不到就少一格，不报错。
     * ⚠️ 形状是 `{frame, role, weight}`（`composeSheet` 读 `cell.pick.frame`），
     * 不是把 buf 摊在顶层 —— 摊平了拼出来就是一张纯黑图，很难看出来是哪里错。
     */
    const shoot = async (role) => {
      if (!a.shot) return;
      const f = await grabFrame({ backend: a.capture });
      if (f) frames.push({ frame: f, role, weight: role === 'last' ? 0.68 : 0.32 });
    };

    // 动作前那一帧：回答"我动手之前是什么处境"
    if (!a.stateOnly) await shoot('first');

    if (!a.stateOnly) {
      for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i];
        const st = Date.now();
        const res = await driver.run(step.action, step.args, {});
        const ms = Date.now() - st;
        result.steps.push({ action: step.action, args: step.args, ok: !!res.ok, reason: res.reason ?? null, detail: res.detail ?? null, ms });
        printStep(i + 1, step, res, a.quiet || a.json);
        if (!res.ok) {
          // 一条失败就停：AI 需要先看清为什么，硬做下去只会把状态搞得更乱
          result.ok = false;
          result.failedAt = i + 1;
          break;
        }
      }
    }

    // 动作后那一帧：回答"我做完之后眼前变成什么样"。`--state` 时它就是"现在"。
    await shoot('last');

    let state = await driver.status();
    if (state?.ok === false) state = null;

    // 等一次"唤醒"（唤醒框的单次形态）：世界变了就回来，没变就等到 --wait
    if (a.wait > 0 && state) {
      if (!a.quiet && !a.json) process.stdout.write(`⏳ 最多等 ${a.wait} 秒，有变化就回来…\n`);
      const w = await waitForChange(driver, state, { maxMs: a.wait * 1000 });
      result.wake = { why: w.why, waitedMs: Math.round(w.waitedMs) };
      if (w.why) {
        state = w.state;
        // 变了之后重抓一帧当"现在"：之前那张降级成"过程"
        if (a.shot) {
          const i = frames.findIndex((f) => f.role === 'last');
          if (i >= 0) frames[i].role = 'mid';
          await shoot('last');
        }
      }
      if (!a.quiet && !a.json) {
        process.stdout.write(w.why
          ? `⚡ ${(w.waitedMs / 1000).toFixed(1)} 秒后：${w.why}\n`
          : `😴 ${a.wait} 秒里什么都没变\n`);
      }
    }

    result.state = state;

    if (frames.length) {
      const shot = saveShot(frames, a);
      result.shot = shot;
      // 哪条通道给的像素要能看见：native 是游戏自己的，window 是 DWM 合成的
      result.capture = [...new Set(frames.map((f) => f.frame.backend))].join('+');
    }

    if (!a.json) {
      if (!a.quiet) process.stdout.write('—'.repeat(8) + '\n');
      process.stdout.write(`📍 ${describeState(state)}\n`);
      if (result.steps.length) {
        const okN = result.steps.filter((s) => s.ok).length;
        process.stdout.write(`   ${okN}/${result.steps.length} 步成功${result.ok ? '' : '（中途停了）'}\n`);
      }
      if (a.showMap && Array.isArray(state?.map) && state.map.length) {
        process.stdout.write('🗺 俯视（上=面朝方向 · @你 #墙 +台阶 .平地 ,坑 ~水 空格=悬空）\n');
        for (const line of state.map) process.stdout.write(`   ${line}\n`);
      }
      if (result.shot?.file) {
        const s = result.shot;
        process.stdout.write(`🖼 ${s.file}  ${s.width}×${s.height}  ${(s.bytes / 1024).toFixed(0)}KB  ${s.frames} 格  来自 ${result.capture}\n`);
      } else if (a.shot) {
        process.stdout.write('🖼 这一帧没抓到（客户端没开 / 窗口最小化）。动作照做了。\n');
      }
    }
  } finally {
    try { await driver.dispose(); } catch { /* 收尾失败不影响结果 */ }
    closeCapture(); // 常驻的 Python 采集进程要收掉，不然留孤儿
  }

  if (a.json) process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) process.exitCode = 1;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((e) => {
    process.stderr.write(`出错了：${e?.stack || e}\n`);
    process.exit(1);
  });
}
// 被 import（单测）时只导出 parseScript，不跑主流程
