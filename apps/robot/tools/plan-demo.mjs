#!/usr/bin/env node
/**
 * plan-demo.mjs — **第 2 步的验收**：在重建出来的地图上规划一条路，再拿真值方块验它。
 *
 * ## 为什么这一步是"第 2 步"，而不是"重建的一部分"
 *
 * 重建能回答"这面墙在哪"；寻路要回答"**我怎么过去**"。两者的接口就是 `walkmap`
 * （2.5D 地面高度 + 净空）。这个工具把接口两头的账都算清楚：
 *
 * ```
 * 真值方块 ──(只用来验收)──┐
 *                          ↓
 * 深度帧 → TSDF → 走行图 → 规划 → 平滑 → 航点 → 真值可行性
 * ```
 *
 * ## 三个数字（缺一个都不算验收）
 *
 * | 数字 | 含义 |
 * |---|---|
 * | `路长 / 直线` | 绕路比。1.0 = 一条直线，>2 说明地图碎或者目标在另一块连通区 |
 * | `最小净空` | 路上离障碍最近多少米（规划器的代价项直接管这个） |
 * | `真值碰撞` | 拿**真值方块**逐航点验身体圆柱 —— 走行图自己批自己不算数 |
 *
 * ## 用法
 *
 * ```bash
 * "$N" apps/robot/tools/plan-demo.mjs --scene trajopen --depth gt --res 320
 * "$N" apps/robot/tools/plan-demo.mjs --scene trajopen --depth sgm --res 320 --wclear 1.2
 * ```
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadScene } from '../../../packages/visual/dataset.mjs';
import { Tsdf } from '../../../packages/visual/tsdf.js';
import { buildWalkmap, components, walkmapImage } from '../../../packages/plan/walkmap.js';
import { makeFront } from '../../../packages/visual/steps/front.mjs';
import { parseOpts } from '../../../packages/visual/tools/args.mjs';
import { planPath, smoothPath, toWaypoints, validateOnGt, clearanceField } from '../../../packages/plan/planner.mjs';
import { ACTION_SETS } from '../real/actions.mjs';
import { toSteps, stepHistogram } from '../../../packages/plan/plan/steps.mjs';
import { encodePNG } from '../../../packages/visual/png.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

const SCENE = String(arg('scene', 'trajopen'));
const DIR = path.join(ROOT, 'data', SCENE);
const opts = parseOpts(process.argv);
const WCLEAR = Number(arg('wclear', 0.8));
/**
 * 用哪份腿脚（T6）：`grid8`（默认，轮式 0.62 台阶）或 `diffdrive`（真机底盘 0.15 台阶）。
 * 换它不需要动规划器一行 —— 这就是 ActionSet 抽出来的意义。
 */
const ACTIONS = ACTION_SETS[String(arg('actions', 'grid8'))] ?? ACTION_SETS.grid8;
const CELL = Number(arg('cell', 0.25));
const SEED = arg('seed', '1') !== '0';

const scene = loadScene(DIR);
const views = scene.views();
console.log(`场景 ${SCENE}（${scene.w}×${scene.h}）· 深度 ${opts.depth} · res ${opts.res} · ${views.length} 视角`);

// ── 1. 重建 → 走行图 ────────────────────────────────────────────────────
const front = makeFront(scene, scene, { ...opts, consensus: opts.depth === 'sgm', fill: opts.depth === 'sgm' });
const tsdf = new Tsdf({ trunc: 0.30, carve: true, zMax: opts.zmax, maxBlocks: 8000 });
const obs = [];
for await (const o of front.observations()) {
  tsdf.integrate(o.depth, o.w, o.h, o.cam, { mask: o.mask, oblique: true, obliqueMin: opts.obliqueMin, stride: opts.stride });
  obs.push(o);
}
front.close();
const tWm = Date.now();
const wm = buildWalkmap(tsdf, { cell: CELL });
console.log(`走行图 ${wm.nx}×${wm.nz}  cell ${CELL} m  可走 ${wm.walk.reduce((a, b) => a + b, 0)} 格  ${Date.now() - tWm} ms`);

// 只保留"从相机站过的位置走得到"的区域（森林/碎图必须开，否则树冠孤岛会冒充地面）
let seedInfo = null;
if (SEED) {
  const { seedWalkable } = await import('../../../packages/plan/walkmap.js');
  seedInfo = seedWalkable(wm, views.map((v) => ({ x: v.a.pos[0], y: v.a.pos[1], z: v.a.pos[2] })));
  console.log(`walk-seed：${seedInfo ? JSON.stringify(seedInfo) : '-'}`);
}
const comp = components(wm);
console.log(`连通块 ${comp.n}，最大 ${comp.sizes.length ? Math.max(...comp.sizes) : 0} 格`);

// ── 2. 起点 / 终点 ──────────────────────────────────────────────────────
const s0 = views[0].a.pos;
let goal = null;
const gx = arg('goal', null);
if (gx && gx !== true) {
  const [x, z] = String(gx).split(',').map(Number);
  goal = [x, z];
} else {
  // 默认：同连通块里离起点最远的可走格（"最难的题"）
  let best = -1, bi = -1;
  const sCell = (() => {
    const ix = Math.round((s0[0] - wm.x0) / CELL), iz = Math.round((s0[2] - wm.z0) / CELL);
    return wm.walk[iz * wm.nx + ix] ? iz * wm.nx + ix : -1;
  })();
  const lab = sCell >= 0 ? comp.labels[sCell] : -1;
  for (let i = 0; i < wm.walk.length; i++) {
    if (!wm.walk[i]) continue;
    if (comp.labels[i] !== lab) continue;
    const x = wm.x0 + (i % wm.nx) * CELL, z = wm.z0 + ((i / wm.nx) | 0) * CELL;
    const d = Math.hypot(x - s0[0], z - s0[2]);
    if (d > best) { best = d; bi = i; }
  }
  if (bi >= 0) goal = [wm.x0 + (bi % wm.nx) * CELL, wm.z0 + ((bi / wm.nx) | 0) * CELL];
}
if (!goal) { console.error('找不到终点'); process.exit(2); }
const straight = Math.hypot(goal[0] - s0[0], goal[1] - s0[2]);

// ── 3. 规划 ─────────────────────────────────────────────────────────────
const clear = clearanceField(wm);
const t0 = Date.now();
const plan = planPath(wm, [s0[0], s0[2]], goal, { wClear: WCLEAR, clear, actions: ACTIONS });
const planMs = Date.now() - t0;
if (!plan) { console.error('A* 无路（地图没连通 / 终点不可达）'); process.exit(3); }
const smooth = smoothPath(wm, plan.path, { step: 0.25 });
const wp = toWaypoints(smooth);

// 路上最小净空
let minClear = Infinity;
for (const p of smooth) {
  const ix = Math.round((p[0] - wm.x0) / CELL), iz = Math.round((p[2] - wm.z0) / CELL);
  if (ix < 0 || iz < 0 || ix >= wm.nx || iz >= wm.nz) continue;
  const c = clear[iz * wm.nx + ix];
  if (c < minClear) minClear = c;
}

// ── 4. 真值验收 ─────────────────────────────────────────────────────────
const boxes = JSON.parse(fs.readFileSync(path.join(DIR, 'world.json'), 'utf8'));
const solid = new Set();
const topOf = new Map();
for (const b of boxes) {
  const [x0, y0, z0] = b.c;
  const k = `${Math.round(x0)},${Math.round(y0)},${Math.round(z0)}`;
  solid.add(k);
  const ck = `${Math.round(x0)},${Math.round(z0)}`;
  const cur = topOf.get(ck);
  if (cur === undefined || y0 > cur) topOf.set(ck, y0);
}
const probe = {
  solid: (x, y, z) => solid.has(`${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`),
  column: (x, z) => {
    const t = topOf.get(`${Math.floor(x)},${Math.floor(z)}`);
    // 方块占 [y, y+1)，站在顶上 = y+1
    return t === undefined ? null : t + 1;
  },
};
const gt = validateOnGt(smooth, probe);
void wp;

// ── 5. 出图 ─────────────────────────────────────────────────────────────
const img = walkmapImage(wm, { cell: CELL });
{
  // 把路画进 RGB：航点红、起点绿、终点蓝
  const { rgb, w, h } = img;
  const px = (x) => Math.round((x - wm.x0) / CELL);
  const pz = (z) => Math.round((z - wm.z0) / CELL);
  const set = (x, z, r, g, b) => {
    const ix = px(x), iz = pz(z);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = ix + dx, zz = iz + dy;
      if (xx < 0 || zz < 0 || xx >= w || zz >= h) continue;
      const o = (zz * w + xx) * 3;
      rgb[o] = r; rgb[o + 1] = g; rgb[o + 2] = b;
    }
  };
  for (const p of smooth) set(p[0], p[2], 255, 60, 60);
  set(s0[0], s0[2], 60, 255, 120);
  set(goal[0], goal[1], 90, 160, 255);
  // 放大 3× 再存：走行图是 0.25 m/格，原尺寸在屏幕上根本看不清
  const S = 3;
  const big = new Uint8Array(w * S * h * S * 3);
  for (let y = 0; y < h * S; y++) {
    const sy = (y / S) | 0;
    for (let x = 0; x < w * S; x++) {
      const sx = (x / S) | 0;
      const si = (sy * w + sx) * 3, di = (y * w * S + x) * 3;
      big[di] = rgb[si]; big[di + 1] = rgb[si + 1]; big[di + 2] = rgb[si + 2];
    }
  }
  const outPng = path.join(ROOT, 'out', `plan-${SCENE}-${opts.depth}-${opts.res}.png`);
  fs.mkdirSync(path.dirname(outPng), { recursive: true });
  fs.writeFileSync(outPng, encodePNG(big, w * S, h * S, 'rgb'));
  console.log(`图 → ${path.relative(ROOT, outPng)}（${w * S}×${h * S}）`);
}

const summary = {
  scene: SCENE, depth: opts.depth, res: opts.res, views: views.length,
  cell: CELL, wClear: WCLEAR, seed: SEED,
  start: [+s0[0].toFixed(2), +s0[2].toFixed(2)],
  goal: [+goal[0].toFixed(2), +goal[1].toFixed(2)],
  straightM: +straight.toFixed(2),
  lengthM: wp.length,
  detour: +(wp.length / Math.max(1e-6, straight)).toFixed(2),
  minClearM: Number.isFinite(minClear) ? +minClear.toFixed(2) : null,
  planMs, astarCost: +plan.cost.toFixed(2), expanded: plan.expanded,
  waypoints: wp.steps,
  gt,
};
fs.mkdirSync(path.join(ROOT, 'out'), { recursive: true });
const outJson = path.join(ROOT, 'out', `plan-${SCENE}-${opts.depth}-${opts.res}.json`);
fs.writeFileSync(outJson, JSON.stringify(summary, null, 1));

console.log('');
console.log(`起点 (${summary.start[0]}, ${summary.start[1]}) → 终点 (${summary.goal[0]}, ${summary.goal[1]})  直线 ${summary.straightM} m`);
console.log(`路长 ${summary.lengthM} m（绕路 ×${summary.detour}）· 航点 ${wp.steps} · 最小净空 ${summary.minClearM} m · A* ${planMs} ms`);
{
  const steps = toSteps(smoothPath(wm, plan.path, { step: 0.25 }), { actions: ACTIONS });
  const h = stepHistogram(steps);
  const worstDh = steps.reduce((a, s) => Math.max(a, Math.abs(s.to[1] - s.from[1])), 0);
  console.log(`腿脚 ${ACTIONS.id}（台阶 ≤ ${ACTIONS.spec.stepUp} m）· 动作 ${JSON.stringify(h)} · 最大高差 ${worstDh.toFixed(2)} m`);
  summary.actions = { id: ACTIONS.id, spec: ACTIONS.spec, hist: h, worstDh: +worstDh.toFixed(3) };
}
console.log(`真值验收：碰撞 ${gt.collisions} · 没地面 ${gt.noGround} · 台阶超限 ${gt.stepBad} · 最大台阶 ${gt.worstStep} m ⇒ ${gt.ok ? '✓ 可走' : '✗ 不可走'}`);
if (!gt.ok) console.log(`  前几个问题点：${JSON.stringify(gt.bad.slice(0, 5))}`);
console.log(`→ ${path.relative(ROOT, outJson)}`);
