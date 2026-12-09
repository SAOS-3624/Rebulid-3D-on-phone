#!/usr/bin/env node
/**
 * mc-actions-bench.mjs — **T3 的验收**：方块级 3D 上的腿脚到底能不能把路走通。
 *
 * 五个场景，三件事：
 *
 * | 场景 | 看什么 |
 * |---|---|
 * | `mcroom5` / `mcstairs`（真重建数据） | 我们的 `Step[]` 长度 vs `mcAstar`（pathfinder 代理）→ 比值应在 1.00±0.05 |
 * | `mcslope` | 陡坡**必须**规划出 `dig`（跳 1.252 格永远上不去 2 格） |
 * | `mcgap` | 3 格沟 `jumpGap`、4/5 格沟 `place`（桥） |
 * | `mcpillar` | 有方块时搭桥过去（斜跳关掉；T5 已证明是精度跑酷） |
 *
 * 另外把每条 `jumpGap` 边交给物理判定器 `canDo()` 复核 —— 阈值不能只靠"抄"。
 *
 * ```bash
 * "$N" apps/mc-now/tools/mc-actions-bench.mjs
 * ```
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { layout, expandFills, TRACKS } from '../world/mcroom.mjs';
import { blockWorld, mcAstar, checkLegality } from '../world/mcpath.mjs';
import { planMcSteps, mcNeighbors } from '../../robot/actions.mjs';
import { canDo } from '../sim/canDo.mjs';
import { stepHistogram, stepTotals } from '../../../packages/plan/plan/steps.mjs';
import { makeWorld } from '../world/blockworld.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const BLOCKS = Number(arg('blocks', 16));
const TOOL = String(arg('tool', 'iron_pickaxe'));

const out = { mc: '1.21.11', blocks: BLOCKS, tool: TOOL, scenes: {} };

/** 重建场景：读 `world.json` */
function rebuiltWorld(scene) {
  const f = path.join(ROOT, 'data', scene, 'world.json');
  if (!fs.existsSync(f)) return null;
  return { W: blockWorld(JSON.parse(fs.readFileSync(f, 'utf8'))), kind: 'rebuilt' };
}

/** 测试道：从 `mcroom.mjs` 的 layout 长出来 */
function trackWorld(name) {
  const { blocks } = expandFills(layout(name), 20261201);
  const W = makeWorld(layout(name));
  return { W, blocks, kind: 'track' };
}

const pct = (v) => `${(100 * v).toFixed(1)}%`;

function runTrack(name, goal) {
  const { W, blocks } = trackWorld(name);
  const start = TRACKS[name].start;
  const t0 = performance.now();
  const r = planMcSteps(W, start, goal, {
    blocks: BLOCKS, tool: TOOL,
    blockName: (p) => blocks.get(`${p[0]},${p[1]},${p[2]}`) ?? 'stone',
  });
  const ms = +(performance.now() - t0).toFixed(0);
  if (!r) return { ok: false, ms };

  const hist = stepHistogram(r.steps);
  const tot = stepTotals(r.steps);
  // 合法性要在"挖完/放完的世界"上验 —— 规划器已经给出 `toBreak`/`toPlace` 清单了
  // （§4.2：搜索假设"挖了就通了/放上就有了"，执行才真去做）。
  // 直接在原世界上验会把每个 dig/place 步都判失败。
  const broken = new Set(r.toBreak.map((p) => p.join(',')));
  const placed = new Set(r.toPlace.map((p) => p.join(',')));
  const W2 = { ...W };
  W2.solid = (x, y, z) => {
    const k = `${x},${y},${z}`;
    if (placed.has(k)) return true;
    return W.solid(x, y, z) && !broken.has(k);
  };
  W2.standable = (x, y, z) => W2.solid(x, y - 1, z) && !W2.solid(x, y, z) && !W2.solid(x, y + 1, z);
  const leg = checkLegality(W2, r.path, { maxFall: 4, allowJump: true });
  return {
    ok: true, ms,
    steps: r.steps.length, hist, totals: tot,
    costS: r.costS, expanded: r.expanded,
    toBreak: r.toBreak.length, toPlace: r.toPlace.length,
    legality: { ok: leg.ok, nBad: leg.nBad, n: leg.n, bad: leg.bad },
    lengthM: +r.steps.reduce((a, s) => a + Math.hypot(s.to[0] - s.from[0], s.to[2] - s.from[2]), 0).toFixed(2),
    firstSteps: r.steps.slice(0, 3).map((s) => `${s.kind}${s.to.join(',')}`),
  };
}

console.log(`MC 动作集验收（方块 ${BLOCKS} · 工具 ${TOOL}）`);
console.log('────────────────────────────────────────────────────────');

// ── 1. 三条测试道
for (const name of ['mcslope', 'mcgap', 'mcpillar']) {
  const marks = TRACKS[name].marks;
  const goal = marks[marks.length - 1].at;
  const r = runTrack(name, goal);
  const tag = `${name} → ${marks[marks.length - 1].name}`;
  if (!r.ok) { console.log(`✗ ${tag}：无路`); out.scenes[name] = { ok: false }; continue; }
  console.log(`✓ ${tag}  ${r.lengthM} m · ${r.steps} 步 · ${r.costS} s`);
  console.log(`   ${JSON.stringify(r.hist)} · 挖 ${r.toBreak} 块 · 放 ${r.toPlace} 块 · 合法 ${r.legality.ok ? '100%' : `${r.legality.nBad}/${r.legality.n}`}`);
  out.scenes[name] = { ok: true, goal, ...r };
}

// ── 2. 真重建场景：和 mcAstar（pathfinder 代理）比长度
for (const scene of ['mcroom5', 'mcstairs']) {
  const got = rebuiltWorld(scene);
  if (!got) { console.log(`- ${scene}：没有 world.json，跳过`); continue; }
  const W = got.W;
  const { x0, x1, y0, y1, z0, z1 } = W.bounds;
  // 起点/终点取包围盒的两个角上"能站"的格（bench 只比长度，不关心是哪两格）
  let s = null, g = null;
  for (let x = x0; x <= x1 && !s; x++) for (let z = z0; z <= z1 && !s; z++) for (let y = y0; y <= y1; y++) {
    if (W.standable(x, y, z)) { s = [x, y, z]; break; }
  }
  for (let x = x1; x >= x0 && !g; x--) for (let z = z1; z >= z0 && !g; z--) for (let y = y1; y >= y0; y--) {
    if (W.standable(x, y, z)) { g = [x, y, z]; break; }
  }
  if (!s || !g) { console.log(`- ${scene}：找不到起终点`); continue; }

  const ref = mcAstar(W, s, g, { maxFall: 4 });
  const ours = planMcSteps(W, s, g, { blocks: 0, tool: TOOL, parkour: true, dig: false });
  if (!ref || !ours) { console.log(`- ${scene}：${ref ? '我们' : 'pathfinder'} 无路`); out.scenes[scene] = { ok: false }; continue; }

  const len = (p) => p.reduce((a, q, i) => (i ? a + Math.hypot(q[0] - p[i - 1][0], q[2] - p[i - 1][2]) : 0), 0);
  const refLen = len(ref.path), ourLen = len(ours.path);
  const ratio = ourLen / refLen;
  console.log(`✓ ${scene}  我们 ${ourLen.toFixed(2)} m / pathfinder ${refLen.toFixed(2)} m · 长度比 ${ratio.toFixed(2)}`);
  out.scenes[scene] = {
    ok: true, ourLenM: +ourLen.toFixed(2), refLenM: +refLen.toFixed(2), ratio: +ratio.toFixed(2),
    steps: ours.steps.length, hist: stepHistogram(ours.steps),
  };
}

// ── 3. 跳跃边交给物理判定器复核（阈值不能只靠抄）
//
// ⚠️ 必须用**干净的平台对**来验：真实测试道对面是一整片平台，`canDo` 会从更远处
// 落到平台上，"gap=4 也能过"这种结论是场景带来的假象，不是跳跃能力。
console.log('\n物理复核（canDo）：跨 gap 格空能不能过（平台 A x<10 / 平台 B x≥10+gap）');
function slabWorld(gap) {
  const solid = (x, y, z) => y < 100 && z >= -12 && z < 12 && ((x >= 0 && x < 10) || (x >= 10 + gap && x < 34));
  return {
    solid,
    standable: (x, y, z) => solid(x, y - 1, z) && !solid(x, y, z) && !solid(x, y + 1, z),
    headClear2: (x, y, z) => !solid(x, y, z) && !solid(x, y + 1, z),
    airAbove2: (x, y, z) => !solid(x, y + 2, z),
  };
}
{
  const rows = [];
  for (const gap of [1, 2, 3, 4]) {
    const W = slabWorld(gap);
    // 起跳格必须是平台 A 的**最后一格**（x=9），不是随便一格 —— 否则 gap 对不上
    const inGraph = mcNeighbors(W, [9, 100, 0], { caps: { jump: true, dig: false, bridge: false, diag: false } })
      .some((e) => e.kind === 'jumpGap' && e.req?.gap === gap);
    const can = canDo(W, [9, 100, 0], { kind: 'jumpGap', dir: [1, 0], gap, sprint: true });
    rows.push({ gap, inGraph, physics: can.ok, takeoffM: can.takeoffM ?? null });
    console.log(`  gap=${gap}  图里有边 ${inGraph ? '✓' : '✗'}  物理 ${can.ok ? '✓' : '✗'}${can.ok ? `（起跳在第 ${can.takeoffM} 格）` : ''}`);
  }
  out.canDo = rows;
}

fs.mkdirSync(path.join(ROOT, 'out'), { recursive: true });
const OUT = path.join(ROOT, 'out', 'mc-actions.json');
fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
console.log(`\n→ ${path.relative(ROOT, OUT)}`);
