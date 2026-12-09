#!/usr/bin/env node
/**
 * apps/mc-now/tools/probe-skills.mjs — **验闭环动作在真机上成不成立**（不接模型，直接调 skill）。
 *
 * 四件事，每件都有真值验收：
 *
 * ```
 * ① digThrough   在正前方放一根 4 格高的原木，对准最下面那格挖
 *                验收：block 100% 从 oak_log 变 air
 * ② digThrough   对着**基岩**挖（挖不动）
 *                验收：及时停手（stopped=no-effect），不是死挖 8 秒
 * ③ walkUntilBlocked  前面砌一堵墙，往前走
 *                验收：blocked=true，且松手之后真的不再位移
 * ④ chop         4 格原木，调 chop 一次
 *                验收：≥2 格变空气，且背包里真的多了 oak_log
 * ```
 *
 * 为什么不用模型来验：这一步要确认的是**动作本身有没有反馈**，混进模型就看不清是谁的问题。
 *
 * ```
 * node apps/mc-now/tools/probe-skills.mjs                # 全部
 * node apps/mc-now/tools/probe-skills.mjs --only dig     # 只验挖
 * node apps/mc-now/tools/probe-skills.mjs --only chop    # 只验砍树
 * ```
 *
 * 🔴 ① 和 ④ 都依赖 `apps/mc-now/tools/mcctp-patch/` 打的「按住左键」补丁。
 * 装的是原版 jar 时它们会双双失败，脚本会直接点出来。
 */

import { readdirSync } from 'node:fs';
import process from 'node:process';

import { grabFrame } from '../../../packages/core/shot.js';
import { connectRcon, parsePos } from '../rcon.js';
import { createDriver } from '../drivers/mcctp/index.js';
import { createSkills } from '../actions/skills.js';
import { testPassed, countItem as countItemRc } from '../observe/state.mjs';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const USER = String(arg('user', 'ai'));
const MODS_DIR = String(arg('mods', 'D:\\Minecraft\\.ai\\mods'));
const AX = 0;
const AZ = 0;
const AY = 100;
const ONLY = String(arg('only', ''));

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

const rcon = await connectRcon({ port: 25575, password: 'dsh-play-now-2026' });
const rc = async (c) => (await rcon.cmd(c)).trim();
const posOf = async (who) => {
  const p = parsePos(await rc(`data get entity ${who} Pos`));
  return p ? { x: p.x, y: p.y, z: p.z } : null;
};

/**
 * 判"方块是不是某一种"：**只认 `Test passed`**（2026-12-04 统一到 `testPassed()`）。
 *
 * 真机回包（1.21.11，刚验过）：
 * ```
 * if block <pos> oak_log           → "Test passed"
 * if block <pos> air（不成立）      → "Test failed"
 * if block <pos> oak_log run say hi → ""      ← 带 run 一律空
 * ```
 * 老写法 `!/Test failed/.test(x)` 在**不带 run** 时是对的，但一带 `run` 就恒真 ——
 * 这种"看失败长什么样"的判据太脆。现在全项目只认这一个肯定回答。
 */
const isBlock = async (x, y, z, id) => testPassed(await rc(`execute if block ${x} ${y} ${z} minecraft:${id}`));
const countItem = async (id) => (await countItemRc(rc, USER, id)) ?? 0;

/** 装的 mcctp 是原版还是补丁版 —— 决定 ①④ 有没有可能通过 */
function modVerdict() {
  let jars = [];
  try { jars = readdirSync(MODS_DIR).filter((n) => n.startsWith('mcctp') && n.endsWith('.jar')); } catch { /* 目录不存在 */ }
  if (!jars.length) return { ok: false, note: `${MODS_DIR} 里没有 mcctp 的 jar` };
  if (jars.some((n) => n.includes('dsh'))) return { ok: true, note: jars.join(', ') };
  return { ok: false, note: `${jars.join(', ')}（**原版，没有"按住左键"**）` };
}

const drv = createDriver({ dir: 'D:\\Minecraft\\.ai' });
await drv.init();

const skills = createSkills({
  grab: async () => (await grabFrame({ backend: 'window' })) ?? (await grabFrame({ backend: 'native' })),
  run: (a, args, ctx) => drv.run(a, args, ctx),
  log: (m) => console.log(m),
});

/** 把 AI 摆回台面中央、朝 +z，并给一把剑（挖木头用手也行，快一点） */
async function reset() {
  await rc(`tp ${USER} ${AX + 0.5} ${AY} ${AZ + 0.5} 0 0`);
  await rc(`fill ${AX - 6} ${AY - 2} ${AZ - 6} ${AX + 6} ${AY - 1} ${AZ + 6} minecraft:stone`);
  await rc(`fill ${AX - 6} ${AY} ${AZ - 6} ${AX + 6} ${AY + 8} ${AZ + 6} minecraft:air`);
  await rc('gamemode survival ai');
  await rc(`item replace entity ${USER} weapon.mainhand with minecraft:iron_axe`);
  await sleep(700);
}

const results = [];
const record = (name, ok, note) => {
  results.push({ name, ok, note });
  console.log(`\n${ok ? '✅' : '❌'} ${name} —— ${note}`);
};

const mod = modVerdict();
console.log(`${mod.ok ? '✅' : '⚠️ '} mcctp：${mod.note}`);
if (!mod.ok) {
  console.log('   → ①④ 会失败。先跑 node apps/mc-now/tools/mcctp-patch/build.mjs，'
    + '把 vendor/mcctp-*.jar 装进 mods 目录并重启客户端');
}

// ── ① 挖一根原木
if (!ONLY || ONLY === 'dig') {
  await reset();
  const TX = AX;
  /** 🔴 必须 ≤4 格：MC 的方块交互距离是 4.5，站 4.5 m 外"准星看着对"也挖不动 */
  const TZ = AZ + 3;
  for (let dy = 0; dy < 4; dy += 1) await rc(`setblock ${TX} ${AY + dy} ${TZ} minecraft:oak_log`);
  await sleep(300);
  /** 眼睛在 1.62，看着第 0 格（y=100..101）的中心 ⇒ 2.5 m 处往下 24° */
  await drv.run('face', { yaw: 0, pitch: 24 }, { timeoutMs: 2000 });
  await sleep(300);
  console.log(`\n① 对着原木挖（${TX} ${AY} ${TZ}），先看一眼画面`);
  const t0 = Date.now();
  const r = await skills.digThrough({ maxMs: 9000, chunkMs: 400 });
  const gone = !await isBlock(TX, AY, TZ, 'oak_log');
  record('digThrough 挖原木', gone, `stopped=${r.stopped} 用时 ${((Date.now() - t0) / 1000).toFixed(1)}s `
    + `chunks=${r.chunks} 准星变化=${(r.lastFrac * 100).toFixed(1)}% · 方块变${gone ? '空气' : '**还是原木**'}`);
}

// ── ② 挖基岩（挖不动）
if (!ONLY || ONLY === 'bedrock') {
  await reset();
  await rc(`setblock ${AX} ${AY} ${AZ + 2} minecraft:bedrock`);
  await sleep(300);
  await drv.run('face', { yaw: 0, pitch: 33 }, { timeoutMs: 2000 });
  await sleep(300);
  console.log('\n② 对着基岩挖（应该很快停手）');
  const t0 = Date.now();
  const r = await skills.digThrough({ maxMs: 6000, chunkMs: 400 });
  const ms = Date.now() - t0;
  const ok = r.stopped === 'no-effect' && ms < 4000;
  record('digThrough 挖基岩', ok, `stopped=${r.stopped} 用时 ${(ms / 1000).toFixed(1)}s（挖不动就该 <4s 停）`);
}

// ── ③ 撞墙
if (!ONLY || ONLY === 'walk') {
  await reset();
  await rc(`fill ${AX - 4} ${AY} ${AZ + 4} ${AX + 4} ${AY + 3} ${AZ + 4} minecraft:cobblestone`);
  await sleep(300);
  await drv.run('face', { yaw: 0, pitch: 0 }, { timeoutMs: 2000 });
  await sleep(300);
  const before = await posOf(USER);
  console.log('\n③ 朝一堵墙走（应该撞上就停）');
  const r = await skills.walkUntilBlocked({ maxM: 8, sprint: false, stepMs: 200 });
  await sleep(500);
  const after = await posOf(USER);
  const moved = before && after ? Math.hypot(after.x - before.x, after.z - before.z) : 0;
  /** 墙在 z=4，起点 z=0.5 ⇒ 应该停在 3.4 附近（0.6 碰撞箱） */
  const ok = r.blocked === true && moved > 1.5 && moved < 4.5;
  record('walkUntilBlocked 撞墙', ok, `blocked=${r.blocked} 位移 ${moved.toFixed(2)} m（期望 1.5~4.5）用时 ${(r.ms / 1000).toFixed(1)}s`);
}

// ── ④ 砍树（一次 chop 拿走整根）
//
// 这是"链路通没通"的最终判据：**武器是斧子、背包是空的、只调一个动作**，
// 最后必须既看到方块没了、又看到背包里多了木头。
// 只验"方块变空气"不够 —— 那可能只是挖掉了没捡到（掉落物 5 分钟就消失）。
if (!ONLY || ONLY === 'chop') {
  await reset();
  await rc(`clear ${USER}`); // 数木头之前必须先清空
  const TX = AX;
  const TZ = AZ + 3;
  for (let dy = 0; dy < 4; dy += 1) await rc(`setblock ${TX} ${AY + dy} ${TZ} minecraft:oak_log`);
  await sleep(300);
  /** 24° 起步 = 瞄最下面那格；chop 自己每格抬 17°（3 m 处一格 ≈ 18°） */
  await drv.run('face', { yaw: 0, pitch: 24 }, { timeoutMs: 2000 });
  await sleep(300);
  console.log('\n④ 砍一根 4 格原木（chop 一次到底）');
  const t0 = Date.now();
  const r = await skills.chop({ blocks: 4 });

  const left = [];
  for (let dy = 0; dy < 4; dy += 1) {
    if (await isBlock(TX, AY + dy, TZ, 'oak_log')) left.push(dy);
  }
  const dug = 4 - left.length;
  const got = await countItem('oak_log');
  const ok = dug >= 2 && got >= 2;
  record('chop 砍树 4 格', ok, `挖掉 ${dug}/4 格（剩 ${left.length ? `y=${left.join(',')}` : '无'}）`
    + ` · 背包木头 ${got} 个 · 用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`
    + ` · 每格 ${(r.steps ?? []).join('→')} · 走了 ${r.movedM} m`);
}

// ── 收尾
await rc(`tp ${USER} ${AX + 0.5} ${AY} ${AZ + 0.5} 0 0`);
await drv.dispose();
rcon.close();

const pass = results.filter((r) => r.ok).length;
console.log(`\n════ ${pass}/${results.length} 通过 ════`);
for (const r of results) console.log(`  ${r.ok ? '✓' : '✗'} ${r.name}：${r.note}`);
process.exit(pass === results.length ? 0 : 1);
