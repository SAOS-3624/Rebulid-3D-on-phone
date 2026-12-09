#!/usr/bin/env node
/**
 * mc-steps-run.mjs — **T4 的真服验收**：把 `Step[]` 真的走一遍。
 *
 * ```
 * 场景/测试道 ──→ Step[]（离线，同一个世界）
 *                        │
 *          /fill 搭场景 · 连 bot · 给装备 · /tp 到起点
 *                        │
 *              runSteps（逐点/逐块，deadline + 重试 + 失败可见）
 *                        ↓
 *              到达率 · 挖放清单对账 · 终点偏差 · 用时/规划
 * ```
 *
 * 两种用法（同一条执行器，只是"路从哪来"不同）：
 *
 * | 模式 | 路从哪来 | 用途 |
 * |---|---|---|
 * | `--layout mcslope` | `mc/actions.mjs::planMcSteps`（3D 方块级，能挖能放） | 验证腿脚：陡坡、沟 |
 * | `--scene mcroom5`   | `mc/sceneplan.mjs`（重建→走行图→规划→脚位） | 回归：我们规划的路在真服能不能走通 |
 *
 * ## 🔴 生存模式，不是创造
 * 背包只给 16 个圆石 + 1 把铁镐 —— 创造模式飞过去不能证明任何事。
 *
 * ## 🔴 `--clear` 的守卫
 * 三条测试道占同一片空间（都是 z=-1..1 的走廊），所以填之前要清空包围盒。
 * 但清空是**破坏性**的：2026-12-03 第一次跑就把 `mcroom5` 的房间削掉了一块。
 * 现在会先和 `data/*\/world.json` 的包围盒比对，撞上就**直接拒**（`--force-clear 1` 才硬来）。
 *
 * ```bash
 * cd D:/Minecraft/server && "<java21>" -Xms2G -Xmx4G -jar server.jar nogui
 * "$N" apps/mc-now/tools/mc-steps-run.mjs --layout mcslope --blocks 16 --tool iron_pickaxe
 * "$N" apps/mc-now/tools/mc-steps-run.mjs --scene mcroom5 --depth gt --res 373 --cell 0.25 --fill 0
 * ```
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { layout, TRACKS } from '../world/mcroom.mjs';
import { makeWorld } from '../world/blockworld.mjs';
import { planMcSteps } from '../../robot/actions.mjs';
import { planFromScene } from '../../../packages/plan/sceneplan.mjs';
import { blockWorld, toFeet, pathToSteps } from '../world/mcpath.mjs';
import { runSteps } from '../../robot/exec.mjs';
import { parseOpts } from '../../../packages/visual/tools/args.mjs';
import { connectRcon } from '../rcon.js';
import { createDriver } from '../drivers/mineflayer/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const bool = (n, d) => {
  const v = arg(n, null);
  if (v === null) return d;
  if (v === true) return true;
  return !['0', 'false', 'no', 'off'].includes(String(v).toLowerCase());
};

const SCENE = arg('scene', null);
const NAME = String(arg('layout', 'mcslope'));
const BLOCKS = Number(arg('blocks', 16));
const TOOL = String(arg('tool', 'iron_pickaxe'));
const TARGET = arg('target', null);
const DO_FILL = bool('fill', !SCENE);          // 重建场景的房间本来就在世界里，默认不填
const DO_CLEAR = bool('clear', true);
const FORCE_CLEAR = bool('force-clear', false);
const [HOST, PORT] = String(arg('host', '127.0.0.1:25565')).split(':');
const USER = String(arg('user', 'dsh'));
const RC = {
  port: Number(arg('rcon-port', 25575)),
  password: String(arg('rcon-pass', 'dsh-play-now-2026')),
};

// ── 1. 离线：把 Step 规划出来（两种模式的分叉只在这里）
let steps;
let fills = [];
let label;
let goalAt;
let planCostS;
let startAt;
let toBreak = [];
let toPlace = [];
let W;                       // 规划用的方块世界（也用来 /fill 搭场景）

if (SCENE) {
  const dir = path.join(ROOT, 'data', SCENE);
  if (!fs.existsSync(dir)) { console.error(`没有场景 ${SCENE}`); process.exit(2); }
  const opts = parseOpts(process.argv);
  const goalFrame = Number(arg('goal-frame', 20));
  const goalArg = arg('goal', null);
  const R = await planFromScene(dir, opts, {
    cell: Number(arg('cell', 0.25)),
    step: Number(arg('step', 1.05)),         // MC 的人能上 1 格；底盘才用 0.62
    goalFrame,
    wClear: Number(arg('wclear', 0.8)),
    goal: goalArg && goalArg !== true ? String(goalArg).split(',').map(Number) : null,
  });
  if (!R.our) { console.error(`规划器无路（${SCENE}）`); process.exit(3); }

  const boxes = JSON.parse(fs.readFileSync(path.join(dir, 'world.json'), 'utf8'));
  W = blockWorld(boxes);
  // 0.25 m 的密集航点会好几个落进同一格 —— 合并掉，否则反推出一堆 0 长度步
  const feet = [];
  for (const p of R.ourSmooth) {
    const f = toFeet(W, p);
    if (!f) continue;
    const last = feet[feet.length - 1];
    if (!last || last[0] !== f[0] || last[1] !== f[1] || last[2] !== f[2]) feet.push(f);
  }
  if (feet.length < 2) { console.error(`脚位太少（${feet.length}）`); process.exit(3); }
  steps = pathToSteps(W, feet);
  startAt = feet[0];
  goalAt = feet[feet.length - 1];
  label = `场景 ${SCENE} → 第 ${Math.min(goalFrame, R.views.length - 1)} 帧`;
  planCostS = +steps.reduce((a, s) => a + (s.costS ?? 0), 0).toFixed(2);
} else {
  if (!TRACKS[NAME]) {
    console.error(`未知 layout：${NAME}（有 ${Object.keys(TRACKS).join(' / ')}）`);
    process.exit(2);
  }
  const track = TRACKS[NAME];
  const mark = TARGET ? track.marks.find((m) => m.name === TARGET) : track.marks[track.marks.length - 1];
  if (!mark) { console.error(`没有里程碑 ${TARGET}`); process.exit(2); }

  fills = layout(NAME);
  W = makeWorld(fills);                      // 带方块名（挖的耗时要看材质）
  const plan = planMcSteps(W, track.start, mark.at, {
    blocks: BLOCKS, tool: TOOL,
    blockName: (p) => W.blocks.get(`${p[0]},${p[1]},${p[2]}`) ?? 'stone',
  });
  if (!plan) { console.error(`规划失败：${NAME} → ${mark.name}`); process.exit(3); }
  steps = plan.steps;
  startAt = track.start;
  goalAt = mark.at;
  label = `${NAME} → ${mark.name}`;
  planCostS = plan.costS;
  toBreak = plan.toBreak;
  toPlace = plan.toPlace;
}

console.log(`[1/5] 规划：${label}  ${steps.length} 步 · ${planCostS} s · 挖 ${toBreak.length} / 放 ${toPlace.length}`);
// 清单要原样打出来：验收是"规划说挖这 3 块，执行就真挖了这 3 块"（§10 第 1 条）
if (toBreak.length) console.log(`      要挖：${toBreak.map((p) => p.join(',')).join(' | ')}`);
if (toPlace.length) console.log(`      要放：${toPlace.map((p) => p.join(',')).join(' | ')}`);

// ── 2. RCON + 搭场景
const rcon = await connectRcon({ port: RC.port, password: RC.password });
const rc = async (cmd) => (await rcon.cmd(cmd)).trim();
console.log(`[2/5] RCON 127.0.0.1:${RC.port}`);

/** 一堆 fill 的包围盒（闭区间） */
const bboxOf = (list) => {
  const b = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z0: Infinity, z1: -Infinity };
  for (const f of list) {
    b.x0 = Math.min(b.x0, f.from[0]); b.y0 = Math.min(b.y0, f.from[1]); b.z0 = Math.min(b.z0, f.from[2]);
    b.x1 = Math.max(b.x1, f.to[0]); b.y1 = Math.max(b.y1, f.to[1]); b.z1 = Math.max(b.z1, f.to[2]);
  }
  return b;
};
const hits = (a, b) => a.x0 <= b.x1 && a.x1 >= b.x0 && a.y0 <= b.y1 && a.y1 >= b.y0 && a.z0 <= b.z1 && a.z1 >= b.z0;

if (DO_FILL) {
  const bb = bboxOf(fills);
  const clearBox = { x0: bb.x0 - 1, x1: bb.x1 + 1, y0: bb.y0, y1: bb.y1 + 4, z0: bb.z0 - 1, z1: bb.z1 + 1 };

  if (DO_CLEAR) {
    // 🔴 破坏性操作，先跟已知场景的包围盒对一遍（2026-12-03 削掉过 mcroom5 的墙）
    const clashes = [];
    const dataDir = path.join(ROOT, 'data');
    if (fs.existsSync(dataDir)) {
      for (const d of fs.readdirSync(dataDir)) {
        const f = path.join(dataDir, d, 'world.json');
        if (!fs.existsSync(f)) continue;
        const boxes = JSON.parse(fs.readFileSync(f, 'utf8')).map((o) => ({ from: o.c, to: o.c }));
        if (boxes.length && hits(clearBox, bboxOf(boxes))) clashes.push(d);
      }
    }
    if (clashes.length && !FORCE_CLEAR) {
      console.error(`✗ 清空区域会覆盖场景：${clashes.join(', ')}`);
      console.error(`  区域 ${clearBox.x0}..${clearBox.x1} × ${clearBox.y0}..${clearBox.y1} × ${clearBox.z0}..${clearBox.z1}`);
      console.error('  换个位置，或者加 --force-clear 1（会毁掉那些场景的方块）。');
      rcon.close();
      process.exit(4);
    }
    const r = await rc(`fill ${clearBox.x0} ${clearBox.y0} ${clearBox.z0} ${clearBox.x1} ${clearBox.y1} ${clearBox.z1} air`);
    console.log(`      清空 ${clearBox.x0}..${clearBox.x1} × ${clearBox.y0}..${clearBox.y1} × ${clearBox.z0}..${clearBox.z1} → ${r}`);
  }

  let n = 0;
  for (const f of fills) {
    const [x0, y0, z0] = f.from;
    const [x1, y1, z1] = f.to;
    const r = await rc(`fill ${x0} ${y0} ${z0} ${x1} ${y1} ${z1} minecraft:${f.block}`);
    n += 1;
    // 第二次跑同一个 layout 会返回 "No blocks were filled"（已经填过了），那不是错误
    if (r && !/^Successfully|^已|^Success|No blocks were filled|没有方块被填充/i.test(r)) console.log(`  fill #${n} → ${r}`);
  }
  console.log(`      填了 ${n} 个盒子`);
}

// ── 3. 连 bot（必须在传送之前：人不在服务器里，/tp 会被直接丢掉）
const driver = createDriver({ live: true, host: HOST, port: Number(PORT), username: USER, auth: 'offline' });
try {
  await driver.init({});
} catch (e) {
  console.error(`      init 失败：${e.message}`);
  rcon.close();
  process.exit(5);
}
const warm = await driver.run('wait', { sec: 0.6 }, { timeoutMs: 20000 });
console.log(`[3/5] bot 就绪（wait → ${warm.ok ? 'ok' : `${warm.reason}: ${warm.detail}`}）`);

// ── 4. 给装备 + 传送到起点
await rc(`clear ${USER}`);
if (BLOCKS > 0) await rc(`give ${USER} minecraft:cobblestone ${BLOCKS}`);
await rc(`give ${USER} minecraft:${TOOL} 1`);
await rc(`gamemode survival ${USER}`);
const [sx, sy, sz] = startAt;
const tp = await rc(`tp ${USER} ${sx + 0.5} ${sy} ${sz + 0.5}`);   // 🔴 /tp 会把整数 x/z 吸到格心
console.log(`[4/5] 给 ${BLOCKS} 圆石 + 1 把 ${TOOL}（生存）· 传送到 ${startAt.join(',')} → ${tp || '(无输出)'}`);
await driver.run('wait', { sec: 0.8 }, { timeoutMs: 15000 });      // 等脚下那一格加载完

// ── 5. 执行
const t0 = Date.now();
const r = await runSteps(driver, steps, {
  item: 'cobblestone',
  tool: TOOL,
  retries: 1,
  log: (m) => console.log(m),
});
const sec = ((Date.now() - t0) / 1000).toFixed(1);

const pos = await rc(`data get entity ${USER} Pos`);
const m = pos.match(/\[([-\d.eEdDfF, ]+)\]/);
const p = m ? m[1].split(',').map((v) => Number(v.replace(/[dDfF]/g, '').trim())) : null;
const err = p ? +Math.hypot(p[0] - goalAt[0], p[1] - goalAt[1], p[2] - goalAt[2]).toFixed(2) : null;

console.log('');
console.log('════ 真服执行结果 ════');
console.log(`  ${r.ok ? '✓ 全部完成' : `✗ 卡在第 ${r.at + 1}/${r.total} 步（${r.reason}：${r.detail ?? ''}）`}`);
console.log(`  到达目标：误差 ${err ?? '?'} 格 · 用时 ${sec} s`);
console.log(`  规划 ${planCostS} s / 实际 ${sec} s（比值 ${(sec / Math.max(0.1, planCostS)).toFixed(2)}）`);

rcon.close();
process.exit(r.ok ? 0 : 1);
