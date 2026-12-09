#!/usr/bin/env node
/**
 * probe-strafe.mjs — 第 2 步开工前**唯一必须先量的数**。
 *
 * 问题：MC 只有一台相机。要凑双目就得侧移 1 格（基线 1 m，和合成数据集
 * 的 `SIDE = 1.0` 对齐）。所以「随便找个地方能不能侧移 1 格」直接决定
 * 后面全部工作量：
 *
 *   成功率 >80%  → 照做
 *   50~80%       → 得加"失败就换方向/换位置"的重试
 *   <50%         → 侧移凑双目不成立，换路子（只转身靠时间换视差 / FOV 90° 用一帧）
 *
 * ## 为什么用 mineflayer 而不是开真客户端 + 按键注入
 *
 * 这个数问的是**地形**，不是控制通道：站在什么地形上、旁边有没有墙、脚下会不会掉。
 * mineflayer 是一个真协议客户端，碰撞用的是服务器发来的真方块，物理和原版同一套
 * 公式（`moveRelative` + AABB 扫掠）——量出来的"撞墙"就是真撞墙。
 * 真客户端还要抢焦点、注入按键、抓帧，噪声大得多，而且这一轮根本不需要图像。
 *
 * ## 判据（写死，别边跑边改）
 *
 * - 站得住：脚下 1 格实心、头上 2 格空、不在液体里
 * - 侧移成功：1.2 s 内沿垂直朝向方向位移 ≥ 0.90 格，且 |Δy| ≤ 0.35
 * - 升高：Δy > +0.35（踩上半砖/台阶，位移够但位姿变了）
 * - 掉坑：Δy < -0.50
 * - 撞墙/被挡：位移 < 0.90 且 |Δy| 小
 *
 * ## 用法
 *
 *   node tools/probe-strafe.mjs --n 30 --radius 200
 *   node tools/probe-strafe.mjs --n 60 --radius 400 --seed 7   # 换一片地形
 *
 * 前提：本机有离线模式服（online-mode=false），`--user` 是 op（要 /tp）。
 * 输出：屏幕表格 + `space3d/out/strafe-<时间戳>.json`
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');   // 仓库根（本文件在 apps/mc-now/tools/）

// ── 参数 ────────────────────────────────────────────────────
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]);
  return acc;
}, []));

const HOST = args.host ?? '127.0.0.1';
const PORT = Number(args.port ?? 25565);
const USER = args.user ?? 'dsh';
const N = Math.max(1, Number(args.n ?? 30));
const RADIUS = Math.max(8, Number(args.radius ?? 200));
const SEED = Number(args.seed ?? 1);
const SIDE = 1.0;          // 目标基线：1 格 = 1 m
const HOLD_MS = Number(args.hold ?? 1200);
const SETTLE_MS = 260;     // 松键后等摩擦停下
const DEDUP = 3;           // 同一 (x,z) 不重复抽样多少次
const PRECISE = args.precise === '1' || args.precise === true;
// N 计什么：默认只数"站得住"的（水面上没法侧移，那不是"侧移失败"，是"不在路上"）。
// 抽到不能站的比例单独报 —— 它是这个种子的地形统计，不是方案的可用率。
const ONLY_STAND = args['only-stand'] !== '0';
const PRECISE_RELEASE = Number(args.release ?? 0.86);  // 蹲挪提前松键的位移（含滑行）

// ── 小工具 ──────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r3 = (v) => Math.round(v * 1000) / 1000;
const pct = (arr, p) => {
  if (!arr.length) return NaN;
  const s = arr.slice().sort((a, b) => a - b);
  return r3(s[Math.min(s.length - 1, Math.round((p / 100) * (s.length - 1)))]);
};

/** 确定性随机（同一个 seed 出同一批位置，便于复现与对比）。 */
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let mineflayer;
try {
  mineflayer = (await import(new URL('../../../drivers/mineflayer/node_modules/mineflayer/index.js', import.meta.url))).default;
} catch (e) {
  console.error('找不到 mineflayer，先：cd drivers/mineflayer && npm i');
  console.error(String(e.message).slice(0, 300));
  process.exit(2);
}

// ── 连上 ────────────────────────────────────────────────────
console.log(`侧移探测：${HOST}:${PORT} · 用户 ${USER} · ${N} 个随机位置（半径 ${RADIUS}，seed ${SEED}，原点 ${args.ox ?? '自动'},${args.oz ?? '自动'}）`);
const bot = mineflayer.createBot({ host: HOST, port: PORT, username: USER, auth: 'offline', physicsEnabled: true });

const spawned = await Promise.race([
  new Promise((res) => bot.once('spawn', () => res(true))),
  sleep(20000).then(() => false),
]);
if (!spawned) {
  console.error('20 秒没进服（服务端没起？online-mode 不是 false？）');
  try { bot.quit(); } catch { /* ignore */ }
  process.exit(1);
}

const Vec3 = bot.entity.position.constructor;
const at = (x, y, z) => bot.blockAt(new Vec3(Math.floor(x), Math.floor(y), Math.floor(z)), false);

/**
 * 左/右到底是往哪个 X 方向走 —— **实测，不写死**。
 *
 * 原版文档说 yaw=0 面朝 +Z、于是 left = +X；mineflayer 实测 `left` 走的是 **-X**
 * （自检台上"正左方放一格墙"却测出 ok，才发现整列看反了）。
 * 拿"看方块预测走不走得通"时方向错了，等于一直在看反方向那面墙。
 * @type {1|-1|null}
 */
let LEFT_DX = null;

/** 在脚下平地按一下 left，看符号。必须由调用方保证脚下是平的。 */
async function calibrate() {
  const p0 = bot.entity.position.clone();
  bot.setControlState('left', true);
  await sleep(140);
  bot.setControlState('left', false);
  await sleep(220);
  const d = bot.entity.position.x - p0.x;
  LEFT_DX = d > 0 ? 1 : d < 0 ? -1 : 0;
  return d;
}

/** 站得住吗？返回 {ok, y, ground, reason}。y = 脚所在格 */
async function findStand(x, z) {
  // 等这一列所在的 chunk 到（/tp 过去之后最多等 3 s）
  let top = null;
  for (let t = 0; t < 30 && top === null; t++) {
    await sleep(100);
    top = at(x, 100, z);
  }
  if (!top) return { ok: false, reason: 'chunk-not-loaded' };

  // 从 160 往下找第一个"能站"的地面
  for (let y = 158; y >= -60; y--) {
    const g = at(x, y, z);
    if (!g || g.boundingBox !== 'block') continue;
    const f1 = at(x, y + 1, z);
    const f2 = at(x, y + 2, z);
    if (!f1 || !f2) return { ok: false, reason: 'chunk-hole' };
    const liquid = (b) => /water|lava|bubble/.test(b.name);
    if (liquid(g)) return { ok: false, reason: 'liquid', ground: g.name };
    // 岩浆块会烤脚，仙人掌会扎，跳过（属于"这地方本来就不能站"）
    if (/magma|cactus|sweet_berry|powder_snow|fire|campfire/.test(g.name)) return { ok: false, reason: 'hazard', ground: g.name };
    if (f1.boundingBox !== 'empty' || f2.boundingBox !== 'empty') continue; // 头被占，往上找
    if (liquid(f1) || liquid(f2)) return { ok: false, reason: 'liquid', ground: g.name };
    // 🔴 别站在树冠/屋顶上：那是"最高的一层"，不是 AI 走过去会站的地面。
    // 不排除的话抽样会系统性偏向"站在所有东西顶上"，成功率虚高。
    if (/leaves|_log|_wood|planks|glass|wool|fence|scaffolding|carpet/.test(g.name)) {
      return { ok: false, reason: 'on-structure', ground: g.name };
    }
    return { ok: true, y: y + 1, ground: g.name };
  }
  return { ok: false, reason: 'no-ground' };
}

/** 等落地（且不再下落） */
async function waitGrounded(timeoutMs = 2500) {
  const t0 = Date.now();
  let still = 0;
  let last = bot.entity.position.clone();
  while (Date.now() - t0 < timeoutMs) {
    await sleep(60);
    const p = bot.entity.position;
    if (bot.entity.onGround && p.distanceTo(last) < 0.01) still++; else still = 0;
    last = p.clone();
    if (still >= 3) return true;
  }
  return false;
}

async function tp(x, y, z) {
  bot.chat(`/tp ${USER} ${r3(x)} ${r3(y)} ${r3(z)}`);
  // /tp 后客户端会收到 position 包；等它真的到位
  const t0 = Date.now();
  while (Date.now() - t0 < 3000) {
    await sleep(50);
    const p = bot.entity.position;
    if (Math.hypot(p.x - x, p.z - z) < 0.6 && Math.abs(p.y - y) < 2.5) return true;
  }
  return false;
}

/**
 * 按住一个方向键，采样到"走够"或"推不动"为止。
 *
 * ⚠️ 判据取**松键那一刻**的位移，不是停稳之后的：MC 松键还会滑 0.2~0.5 格
 * （摩擦），拿停稳值会让"被墙卡住"看起来像成功（实测第一次跑 6/6 全 1.5 格）。
 */
async function strafe(dir) {
  const key = dir === 'left' ? 'left' : 'right';
  const p0 = bot.entity.position.clone();
  bot.setControlState(key, true);
  const t0 = Date.now();
  let stalled = 0;
  let last = p0.clone();
  let pRel = p0.clone();
  while (Date.now() - t0 < HOLD_MS) {
    await sleep(50);
    const p = bot.entity.position;
    pRel = p.clone();
    if (Math.hypot(p.x - p0.x, p.z - p0.z) >= SIDE + 0.05) break;
    if (p.distanceTo(last) < 0.008) stalled++; else stalled = 0;
    last = p.clone();
    if (stalled >= 8) break;      // 连续 0.4 s 没动 = 顶住了
  }
  bot.setControlState(key, false);
  const rel = {
    dx: pRel.x - p0.x, dy: pRel.y - p0.y, dz: pRel.z - p0.z,
    axial: Math.abs(pRel.x - p0.x), disp: Math.hypot(pRel.x - p0.x, pRel.z - p0.z),
  };
  // 松键后可能还在掉：等落地再算最终 Δy，否则"掉进一格坑"会测成 -0.46 被误判成成功
  const grounded = await waitGrounded(900);
  await sleep(SETTLE_MS);
  const p1 = bot.entity.position;
  return {
    ...rel,
    finalDy: p1.y - p0.y,
    grounded,
    coast: Math.abs(p1.x - pRel.x),
    ms: Date.now() - t0,
  };
}

// ── 世界准备：只要地形，不要干扰 ──────────────────────────────
bot.chat('/gamerule doDaylightCycle false');
bot.chat('/time set noon');
bot.chat('/gamerule doWeatherCycle false');
bot.chat('/weather clear');
bot.chat('/gamerule doMobSpawning false');     // 先隔离"地形"这个变量，怪挡是另一条，单独加
bot.chat('/gamemode survival');
bot.chat('/effect give ' + USER + ' minecraft:resistance 99999 4 true');
bot.chat('/effect give ' + USER + ' minecraft:regeneration 99999 4 true');
await sleep(600);

// ── 自检台：人造墙 / 半砖，先证明判据真能测出 blocked 与 climbed ──
// 不做这一步就敢报"100% 成功" = 拿一个永远不会报错的仪表去量。
if (args.selftest) {
  const bx = 0, bz = 0, by = 130;
  const S = (x, y, z, b) => bot.chat(`/setblock ${x} ${y} ${z} minecraft:${b}`);
  bot.chat(`/forceload add ${bx - 16} ${bz - 16} ${bx + 16} ${bz + 16}`);
  bot.chat(`/fill ${bx - 4} ${by - 1} ${bz - 4} ${bx + 4} ${by - 1} ${bz + 4} minecraft:stone`);
  await sleep(500);

  // 先标定方向（这一步本身就是自检的一部分：符号反了后面全白测）
  await tp(bx + 0.5, by, bz + 0.5);
  await waitGrounded();
  bot.look(0, 0, true);
  await sleep(150);
  const cal = await calibrate();
  console.log(`  标定：按 left 走向 dx=${r3(cal)} → LEFT_DX=${LEFT_DX}`);
  const LX = LEFT_DX;

  const runs = [];
  const attempt = async (label, setup, expect) => {
    setup();
    await sleep(300);
    await tp(bx + 0.5, by, bz + 0.5);
    await waitGrounded();
    bot.look(0, 0, true);
    await sleep(150);
    const r = await strafe('left');
    const cls = r.finalDy <= -0.6 ? 'fell' : r.finalDy >= 0.35 ? 'climbed' : r.axial >= SIDE - 0.1 ? 'ok' : 'blocked';
    runs.push({ label, expect, cls, axial: r3(r.axial), dy: r3(r.finalDy), ok: cls === expect });
    console.log(`  自检 ${cls === expect ? '✓' : '✗'} ${label}：期望 ${expect}，实测 ${cls}（轴向 ${r3(r.axial)}，Δy ${r3(r.finalDy)}）`);
  };

  await attempt('空地侧移 1 格', () => {
    for (const yy of [by, by + 1]) { S(bx + LX, yy, bz, 'air'); S(bx + 2 * LX, yy, bz, 'air'); }
  }, 'ok');
  await attempt('正左方 1 格实心墙', () => {
    for (const yy of [by, by + 1]) S(bx + LX, yy, bz, 'stone');
  }, 'blocked');
  await attempt('正左方半砖（可上）', () => {
    for (const yy of [by, by + 1]) S(bx + LX, yy, bz, 'air');
    S(bx + LX, by, bz, 'smooth_stone_slab');
  }, 'climbed');
  await attempt('正左方缺一格（踩空）', () => {
    S(bx + LX, by, bz, 'air');
    S(bx + LX, by - 1, bz, 'air');
  }, 'fell');

  const bad = runs.filter((r) => !r.ok);
  console.log('');
  console.log(bad.length ? `✗ 自检 ${bad.length}/${runs.length} 项没过 —— 判据不可信，别用这次数据` : `✓ 自检 ${runs.length} 项全过 —— 判据可信`);
  try { bot.quit(); } catch { /* ignore */ }
  await sleep(200);
  process.exit(bad.length ? 1 : 0);
}

console.log(`起始位置 ${bot.entity.position.x.toFixed(1)},${bot.entity.position.y.toFixed(1)},${bot.entity.position.z.toFixed(1)} · 血量 ${bot.health}`);
console.log('');

// ── 主循环 ──────────────────────────────────────────────────
const rnd = mulberry32(SEED * 7919 + 13);
const origin = {
  x: Math.floor(Number(args.ox ?? bot.entity.position.x)),
  z: Math.floor(Number(args.oz ?? bot.entity.position.z)),
};
const seen = new Set();
const samples = [];
let attempts = 0;
let usableCount = 0;

while ((ONLY_STAND ? usableCount : samples.length) < N && attempts < N * 8) {
  attempts++;
  const x = origin.x + Math.round((rnd() * 2 - 1) * RADIUS);
  const z = origin.z + Math.round((rnd() * 2 - 1) * RADIUS);
  const k = `${x},${z}`;
  if (seen.has(k)) continue;
  seen.add(k);

  // 1) 先把人送到上空，让这块 chunk 加载，再问地表高度
  await tp(x + 0.5, 180, z + 0.5);
  const stand = await findStand(x, z);
  if (!stand.ok) {
    samples.push({ i: samples.length + 1, x, z, stand: { ok: false, reason: stand.reason, ground: stand.ground ?? null }, tests: [] });
    process.stdout.write(`  ·  (${x}, ${z}) 站不住：${stand.reason}\n`);
    continue;
  }
  usableCount++;

  await tp(x + 0.5, stand.y, z + 0.5);
  await waitGrounded();
  bot.look(0, 0, true);
  await sleep(120);

  // 第一块平地顺手标定方向（见 LEFT_DX 的注释：不写死符号）
  if (LEFT_DX === null) {
    const cal = await calibrate();
    if (!LEFT_DX) {
      process.stdout.write(`  标定失败（dx=${r3(cal)}），这地方挪不动，跳过\n`);
      continue;
    }
    process.stdout.write(`  标定 LEFT_DX=${LEFT_DX}（dx=${r3(cal)}）\n`);
    await tp(x + 0.5, stand.y, z + 0.5);
    await waitGrounded();
    bot.look(0, 0, true);
    await sleep(120);
  }

  // 2) 左右各一次，每次先回到原位（两次测量互不影响）
  const tests = [];
  for (const dir of ['left', 'right']) {
    if (dir === 'right') {
      await tp(x + 0.5, stand.y, z + 0.5);
      await waitGrounded();
      bot.look(0, 0, true);
      await sleep(120);
    }
    const r = await strafe(dir);
    // 预测因子：目标那一列的地表高差 + 脚/头有没有被占
    // （原版最大自动上台阶是 0.6 格，所以"高 1 格"就等于墙 —— 这条要单独验）
    const sx = x + (dir === 'left' ? LEFT_DX : -LEFT_DX);
    let topY = null;
    for (let yy = stand.y + 4; yy >= stand.y - 4; yy--) {
      const b = at(sx + 0.5, yy, z + 0.5);
      if (b && b.boundingBox === 'block') { topY = yy; break; }
    }
    const feetBlock = at(sx + 0.5, stand.y, z + 0.5);
    const headBlock = at(sx + 0.5, stand.y + 1, z + 0.5);
    const step = topY === null ? null : (topY + 1) - stand.y;   // 0=平，+1=高一格，-1=低一格
    const walled = !!(feetBlock && feetBlock.boundingBox === 'block');

    const cls =
      r.finalDy <= -0.6 ? 'fell' :        // 掉下一整格 = 掉坑，不算干净的横向基线
      r.finalDy >= 0.35 ? 'climbed' :     // 踩上半砖/台阶，位移够但位姿变了
      r.axial >= SIDE - 0.1 ? 'ok' :
      'blocked';
    tests.push({
      dir,
      dx: r3(r.dx), dy: r3(r.finalDy), dyRelease: r3(r.dy), dz: r3(r.dz),
      axial: r3(r.axial), disp: r3(r.disp), coast: r3(r.coast), grounded: r.grounded, ms: r.ms,
      cls,
      // 预测因子（运行时"看方块就能算"的东西，用来验证能不能不试就知道）
      step,
      walled,
      feet: feetBlock ? feetBlock.name : null,
      head: headBlock ? headBlock.name : null,
    });
  }

  // 3) 精度：蹲着挪 —— 基线必须真的是 1.00 格，`depthsrc.mjs` 里 SIDE 是常数
  let precise = null;
  if (PRECISE) {
    await tp(x + 0.5, stand.y, z + 0.5);
    await waitGrounded();
    bot.look(0, 0, true);
    await sleep(120);
    const q0 = bot.entity.position.clone();
    bot.setControlState('sneak', true);
    bot.setControlState('left', true);
    const t1 = Date.now();
    while (Date.now() - t1 < 2500) {
      await sleep(40);
      if (Math.abs(bot.entity.position.x - q0.x) >= PRECISE_RELEASE) break;
    }
    bot.setControlState('left', false);
    bot.setControlState('sneak', false);
    await sleep(320);
    precise = { axial: r3(Math.abs(bot.entity.position.x - q0.x)), ms: Date.now() - t1 };
  }

  samples.push({
    i: samples.length + 1, x, z,
    stand: { ok: true, y: stand.y, ground: stand.ground },
    tests,
    precise,
  });
  const t = tests.map((q) => `${q.dir === 'left' ? '←' : '→'}${q.cls}(${q.axial.toFixed(2)})`).join(' ');
  const ptxt = precise ? ` · 蹲挪 ${precise.axial.toFixed(2)}` : '';
  process.stdout.write(`  ${String(samples.length).padStart(2)}. (${x}, ${z}) y=${stand.y} ${stand.ground} · ${t}${ptxt}\n`);
}

// ── 汇总 ────────────────────────────────────────────────────
const usable = samples.filter((s) => s.stand.ok);
const allTests = usable.flatMap((s) => s.tests);
const byCls = {};
for (const t of allTests) byCls[t.cls] = (byCls[t.cls] ?? 0) + 1;
const okRate = allTests.length ? byCls.ok / allTests.length : 0;
const anyOk = usable.filter((s) => s.tests.some((t) => t.cls === 'ok')).length;
const bothOk = usable.filter((s) => s.tests.every((t) => t.cls === 'ok')).length;

// 预测因子核对：**只看方块**能不能提前算出"走不走得通"
// 规则：目标列脚/头被实心占 = 墙；地表高差 ≥ +1 格 = 墙（原版最大自动上台阶 0.6）
const predOf = (t) => t.walled || (t.step !== null && t.step >= 1);
const pred = allTests.filter((t) => t.step !== null || t.walled);
const cHit = pred.filter((t) => predOf(t) && t.cls !== 'ok').length;          // 说堵、真堵
const cFalseAlarm = pred.filter((t) => predOf(t) && t.cls === 'ok').length;   // 说堵、其实能走
const cTrue = pred.filter((t) => !predOf(t) && t.cls === 'ok').length;        // 说通、真通
const cMiss = pred.filter((t) => !predOf(t) && t.cls !== 'ok').length;        // 说通、其实堵

const summary = {
  sampled: samples.length,
  standable: usable.length,
  standableRate: samples.length ? r3(usable.length / samples.length) : 0,
  notStandable: samples.filter((s) => !s.stand.ok).reduce((m, s) => (m[s.stand.reason] = (m[s.stand.reason] ?? 0) + 1, m), {}),
  tests: allTests.length,
  byCls,
  okRate: r3(okRate),
  dir: {
    left: (() => { const a = allTests.filter((t) => t.dir === 'left'); return { n: a.length, ok: a.filter((t) => t.cls === 'ok').length }; })(),
    right: (() => { const a = allTests.filter((t) => t.dir === 'right'); return { n: a.length, ok: a.filter((t) => t.cls === 'ok').length }; })(),
  },
  positionAnyOkRate: usable.length ? r3(anyOk / usable.length) : 0,   // 至少一侧能走 = 能凑双目
  positionBothOkRate: usable.length ? r3(bothOk / usable.length) : 0,
  axial: { p50: pct(allTests.map((t) => t.axial), 50), p90: pct(allTests.map((t) => t.axial), 90) },
  precise: (() => {
    const a = usable.map((s) => s.precise).filter(Boolean).map((p) => p.axial);
    if (!a.length) return null;
    return {
      n: a.length,
      mean: r3(a.reduce((x, y) => x + y, 0) / a.length),
      p50: pct(a, 50), p90: pct(a, 90),
      min: Math.min(...a), max: Math.max(...a),
      within10cm: r3(a.filter((v) => Math.abs(v - SIDE) <= 0.10).length / a.length),
    };
  })(),
  predict: { predictBlockedAndBlocked: cHit, predictBlockedButOk: cFalseAlarm, predictFreeAndOk: cTrue, predictFreeButBlocked: cMiss },
};

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outPath = join(ROOT, 'space3d', 'out', `strafe-${stamp}.json`);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify({
  meta: { at: new Date().toISOString(), host: HOST, port: PORT, user: USER, n: N, radius: RADIUS, seed: SEED, side: SIDE, holdMs: HOLD_MS, origin, preciseRelease: PRECISE ? PRECISE_RELEASE : null },
  summary, samples,
}, null, 1));

console.log('');
console.log('══════════ 结果 ══════════');
console.log(`抽样 ${summary.sampled} 个位置，站得住 ${summary.standable}（${(summary.standableRate * 100).toFixed(0)}%）`);
if (Object.keys(summary.notStandable).length) console.log(`  站不住的原因：${JSON.stringify(summary.notStandable)}`);
console.log(`侧移测试 ${summary.tests} 次：${JSON.stringify(summary.byCls)}`);
console.log(`  单次成功率 ${(summary.okRate * 100).toFixed(1)}%（左 ${summary.dir.left.ok}/${summary.dir.left.n} · 右 ${summary.dir.right.ok}/${summary.dir.right.n}）`);
console.log(`  至少一侧能走 ${(summary.positionAnyOkRate * 100).toFixed(1)}% · 两侧都能走 ${(summary.positionBothOkRate * 100).toFixed(1)}%`);
console.log(`  位移 p50 ${summary.axial.p50} / p90 ${summary.axial.p90} 格（松键那一刻）`);
console.log(`只看方块预测：说堵真堵 ${cHit}、说堵却通 ${cFalseAlarm}、说通真通 ${cTrue}、说通却堵 ${cMiss}`);
if (summary.precise) {
  const q = summary.precise;
  console.log(`蹲挪精度（提前 ${PRECISE_RELEASE} 松键）：n=${q.n} 均值 ${q.mean} · p50 ${q.p50} · p90 ${q.p90} · 范围 ${q.min}~${q.max} · ±0.10 内 ${(q.within10cm * 100).toFixed(0)}%`);
}
console.log(`→ ${outPath}`);

try { bot.quit(); } catch { /* ignore */ }
await sleep(300);
process.exit(0);
