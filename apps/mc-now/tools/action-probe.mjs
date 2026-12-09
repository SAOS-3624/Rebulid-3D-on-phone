#!/usr/bin/env node
/**
 * action-probe.mjs — **物理探针**：动作集里那些"几格"的数字，全部在这里量。
 *
 * 为什么要单独一个工具：`1.252 格`（跳跃高度）、`3.78 格`（冲刺跳位移）、
 * `±0.2 格`（起跳容差）这些数**不该从 pathfinder 源码里抄**。抄来的阈值换个 MC 版本
 * 就错，而且抄错了没人发现 —— 它会安静地变成"规划器说能过、bot 掉沟里"。
 * 这里用 `prismarine-physics` 逐 tick 跑，算出来的数直接进 `ActionSet.spec`。
 *
 * ## 🔴 一个量了两次才对的细节：位移是"落点 − **真实起跳点**"
 *
 * 原来的探针写的是 `landX - jumpAt`，而 `jumpAt` 是**命令阈值**：代码要等到过了这个 x
 * 才按跳，实际起跳总晚一点。冲刺时差 0.1~0.2 格看不出来，走路跳差一整格 ——
 * 于是"走路跳位移"被量成 3.10，真值是 **2.13**。差这 1 格，2 格沟就从"随便过"
 * 变成"必须贴边起跳"。所以这里 `simulate()` 直接回报 `jumpX`。
 *
 * ## 场景
 *
 * - 跳远：平台 A x∈[0,10)、平台 B x∈[10+gap,34)，z∈[-12,12)，顶面 y=100，朝 +x。
 * - 斜跳：两根 1×1 柱，(0,0) 和 (1,1)（**对角相邻**），站在前者中心往后者跳。
 *
 * ```bash
 * "$N" apps/mc-now/tools/action-probe.mjs              # 三张表全打
 * "$N" apps/mc-now/tools/action-probe.mjs --json 0
 * ```
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { blockWorld, makePlayer, simulate, VERSION } from '../sim/fake.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const WANT_JSON = String(arg('json', '1')) !== '0';

/** 平台 A / 平台 B，中间 gap 格空。`gap = -1` 时是整块平地（量跳跃高度用）。 */
function gapWorld(gap) {
  return blockWorld((x, y, z) => {
    if (y >= 100 || z < -12 || z >= 12) return false;
    if (gap < 0) return x >= 0 && x < 34;
    return (x >= 0 && x < 10) || (x >= 10 + gap && x < 34);
  });
}

/** 两根 1×1 柱，对角相邻：(0,0) 与 (1,1)，顶面 y=100。 */
function pillarWorld() {
  return blockWorld((x, y, z) => {
    if (y >= 100) return false;
    if (x === 0 && z === 0) return true;
    if (x === 1 && z === 1) return true;
    return false;
  });
}

/** 起跳阈值的扫描网格（要够密：贴边起跳和早 0.2 格起跳是两种结局）。 */
const JUMP_AT = [8.4, 8.7, 9.0, 9.2, 9.4, 9.6, 9.75, 9.85, 9.92];

function run({ gap, sprint, jumpAt, yaw = -Math.PI / 2, strafeAt = null }) {
  const world = gapWorld(gap);
  const player = makePlayer([0.5, 100, 0.5], yaw);
  return simulate({ world, player, controls: { forward: true, sprint }, jumpAtX: jumpAt, strafeAt });
}

const out = { version: VERSION, generatedAt: new Date().toISOString() };

// ── ① 跳跃高度（平地起跳）
{
  const r = run({ gap: -1, sprint: false, jumpAt: 0 });
  out.jumpHeight = +(r.peak - 100).toFixed(3);
  console.log(`跳跃高度（平地）      : ${out.jumpHeight} 格   空中 ${r.airTicks} tick`);
}

// ── ② 冲刺跳能跨几格空
console.log('\n冲刺跳（平台边缘 x=10；位移 = 落点 − 真实起跳点）');
console.log('gap\t起跳x\t落点x\t位移\t空中tick\t结果');
out.sprintJump = [];
for (const gap of [2, 3, 4]) {
  let best = null;
  for (const jumpAt of JUMP_AT) {
    const r = run({ gap, sprint: true, jumpAt });
    const ok = !r.fall;
    if (!best || (ok && !best.ok) || (ok === best.ok && r.landX > best.r.landX)) best = { r, ok, jumpAt };
  }
  const { r, ok, jumpAt } = best;
  const dist = (!ok || r.jumpX === null) ? null : +(r.landX - r.jumpX).toFixed(2);
  out.sprintJump.push({ gap, jumpAt, jumpX: r.jumpX, landX: r.landX, dist, airTicks: r.airTicks, ok });
  console.log(`${gap}\t${r.jumpX ?? '-'}\t${r.landX}\t${dist ?? '-'}\t${r.airTicks ?? '-'}\t\t${ok ? '过' : '掉'}`);
}

// ── ③ 走路跳（不冲刺）对照
console.log('\n走路跳（不冲刺）');
out.walkJump = [];
for (const gap of [2, 3]) {
  let best = null;
  for (const jumpAt of JUMP_AT) {
    const r = run({ gap, sprint: false, jumpAt });
    const ok = !r.fall;
    if (!best || (ok && !best.ok) || (ok === best.ok && r.landX > best.r.landX)) best = { r, ok, jumpAt };
  }
  const { r, ok, jumpAt } = best;
  const dist = (!ok || r.jumpX === null) ? null : +(r.landX - r.jumpX).toFixed(2);
  out.walkJump.push({ gap, jumpAt, jumpX: r.jumpX, landX: r.landX, dist, ok });
  console.log(`gap=${gap}\t起跳 ${r.jumpX ?? '-'}\t落点 ${r.landX}\t位移 ${dist ?? '-'}\t${ok ? '过（贴边）' : '掉'}`);
}

// ── ④a 站定起跳能飞多远（水平）——"1 格对角柱"到底难在哪
{
  const rows = [];
  for (const sprint of [false, true]) {
    const player = makePlayer([0.5, 101, 0.5], Math.PI / 4);
    const r = simulate({
      world: pillarWorld(), player,
      controls: { forward: true, sprint }, jumpAtX: 0, stopWhen: (_p, t) => t >= 11,
    });
    const travel = +Math.hypot(r.landX - 0.5, r.landZ - 0.5).toFixed(2);
    rows.push({ sprint, travel, landX: r.landX, landZ: r.landZ });
  }
  out.standingJump = rows;
  console.log(`\n站定起跳的水平位移（11 tick 全程）：不冲刺 ${rows[0].travel} 格 · 冲刺 ${rows[1].travel} 格`);
  console.log(`  → 1 格对角要 1.41 格：小于它够不着，大于 1.41 就会从 1×1 柱子上飞过去`);
}

// ── ④b 斜跳：1 格对角柱，扫 起点位置 × 冲刺 × yaw × 起跳后侧向键
//
// 🔴 这一节是**初步的**，不是 T5 那个完整搜索。它只回答一件事：
//    站在 1×1 柱上往对角那根柱跳，物理上到底有没有解。没有解的话，"斜跳"在
//    柱列这种地形上就不该进动作集（和"参数没调好"是两回事）。
console.log('\n斜跳（(0,0) → (1,1) 对角柱；目标是 B 柱中心 (1.5, 1.5)）');
out.diag = [];
// 🔴 yaw 的符号**别背**：`prismarine-physics` 里 yaw=0 朝 **−z**（和 wiki 的 "+z = south"
//    差一个符号）。实测：yaw=−π/2 → +x，yaw=−3π/4 → +x+z，yaw=+π/4 → −x−z。
//    四个对角方向全扫，顺便把这条写进结果（写 `Step.ctrl.yaw` 时不用再试一次）。
const BASE_YAWS = [-Math.PI / 4, -3 * Math.PI / 4, Math.PI / 4, 3 * Math.PI / 4];
let diagBest = null;
let diagHits = 0;
for (const startXZ of [0.5, 0.8]) {
  for (const sprint of [false, true]) {
    for (const baseYaw of BASE_YAWS) {
      for (const dy of [-0.24, -0.12, 0, 0.12, 0.24]) {
        for (const strafeAt of [null, 'left', 'right']) {
          const yaw = baseYaw + dy;
          const player = makePlayer([startXZ, 101, startXZ], yaw);
          const r = simulate({
            world: pillarWorld(), player,
            controls: { forward: true, sprint }, jumpAtX: 0, strafeAt, maxTicks: 60,
          });
          const onB = r.landX >= 1 && r.landX < 2 && r.landZ >= 1 && r.landZ < 2;
          const err = onB ? +Math.hypot(r.landX - 1.5, r.landZ - 1.5).toFixed(3) : null;
          const row = { startXZ, sprint, yaw: +yaw.toFixed(2), strafeAt, landX: r.landX, landZ: r.landZ, onB, err };
          out.diag.push(row);
          if (onB) {
            diagHits++;
            if (diagBest === null || err < diagBest.err) diagBest = row;
          }
        }
      }
    }
  }
}
if (diagBest) {
  console.log(`落在 B 柱上的组合：${diagHits}/${out.diag.length}；最准：起点 ${diagBest.startXZ} sprint=${diagBest.sprint} yaw=${diagBest.yaw} strafe=${diagBest.strafeAt ?? '-'} 落点 (${diagBest.landX}, ${diagBest.landZ}) 误差 ${diagBest.err} 格`);
} else {
  console.log(`落在 B 柱上的组合：0/${out.diag.length} —— 1 格对角柱上"站定起跳"跳不过去（没有助跑距离）`);
}
out.diagBest = diagBest;

if (WANT_JSON) {
  const OUT = path.resolve(ROOT, String(arg('out', 'out/action-probe.json')));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  console.log(`\n→ ${path.relative(ROOT, OUT)}`);
}
