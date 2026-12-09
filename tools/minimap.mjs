#!/usr/bin/env node
/**
 * minimap.mjs — 小地图 CLI：**一张图 + 一个标号 → 走过去的路线**。
 *
 * ```
 * # 1) 从场景建图并落盘（慢，10~60 s），顺手画一张底图
 * node tools/minimap.mjs --scene mcroom5 --depth gt --save-map runs/minimap/mcroom5
 *
 * # 2) 拿落盘的地图反复出图（快，<100 ms），调配色/标号/图例时用这个
 * node tools/minimap.mjs --map runs/minimap/mcroom5/walkmap.json \
 *      --pose 1.2,2.6,15 --goto D7 --out runs/minimap/mcroom5
 * ```
 *
 * 产出（`--out` 目录）：
 *   `minimap.png`       底图（三态 + 高度 + 图例 + 我 + 视野锥）
 *   `minimap-goto.png`  同一张 + 目标红圈 + A* 路线虚线（`--goto` 时）
 *   `minimap.json`      meta（图例数值、标号口径、三态格数）+ 给模型的文字说明 + 路线航点
 *
 * 🔴 这里**不许写算法**：渲染在 `../minimap.mjs`，寻路在 `../planner.mjs`，
 *    这个文件只解析参数、串起来、存盘。
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseOpts } from '../packages/visual/tools/args.mjs';
import { OUT, run, tagOf } from '../packages/visual/pipeline.mjs';
import { walkPlan } from '../packages/plan/steps/walkplan.mjs';   // 装配层：把"走"注入视觉管线
import { isClean } from '../packages/visual/pose.mjs';
import { encodePNG } from '../packages/visual/png.mjs';
import {
  renderMinimap, makeView, describeMinimap, planToLabel, standCellFor,
  dumpWalkmap, loadWalkmap, MINIMAP_DEFAULTS, letterOf,
} from '../packages/plan/minimap.mjs';

/** `--name value`（没给值就当 true） */
function arg(name, def) {
  const a = process.argv;
  const i = a.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = a[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}
const num = (n, d) => { const v = arg(n, null); return v === null ? d : Number(v); };

/** `1.2,2.6,15` → `{x,z,yaw}`；缺省值取自地图中心 */
function parsePose(str, wm) {
  if (!str || str === true) {
    // 没给位姿：默认站到"最大连通块"的那一格？不做猜测 —— 用地图中心，并在日志里说明
    return { x: wm.x0 + (wm.nx / 2) * wm.cell, z: wm.z0 + (wm.nz / 2) * wm.cell, yaw: 0, guessed: true };
  }
  const p = String(str).split(',').map(Number);
  return { x: p[0], z: p[1], yaw: Number.isFinite(p[2]) ? p[2] : 0 };
}

const mapPath = arg('map', null);
const scene = arg('scene', null);
const outDir = arg('out', null);
const saveMap = arg('save-map', null);
const gotoLabelArg = arg('goto', null);
const fovDeg = num('fov', MINIMAP_DEFAULTS.fovDeg);
const rangeM = num('range', MINIMAP_DEFAULTS.rangeM);
const targetPx = num('target', MINIMAP_DEFAULTS.targetPx);

if (!mapPath && !scene) {
  console.error('用法：--map <walkmap.json> 或 --scene <名字>（见文件头）');
  process.exit(2);
}

// ── 1. 拿到走行图
let wm = null, sceneName = null;
if (mapPath) {
  wm = loadWalkmap(JSON.parse(fs.readFileSync(mapPath, 'utf8')));
  console.log(`读图 ${mapPath}：${wm.nx}×${wm.nz} 格 / ${wm.cell} m / 可走 ${countWalk(wm)} 格`);
} else {
  sceneName = String(scene);
  /**
   * 🔴 参数要**合并** CLI 自己的开关：`parseOpts()` 读的是 process.argv，
   * 所以 `--depth` / `--walk-cell` / `--walk-seed` 这些直接透传，本文件不重复定义。
   * `eval:false` 是因为这里只要地图 —— 精度/覆盖那套是 step1 的事，省 4~20 s。
   */
  const opts = { ...parseOpts(), eval: false, mapDump: true };
  const tag = tagOf(opts, !isClean(opts.pose));
  const dir = path.join(OUT, `${sceneName}-${tag}`);
  console.log(`建图 ${sceneName}（${opts.depth} / ${opts.res}px / stride ${opts.stride}）…`);
  const t0 = Date.now();
  await run(sceneName, opts, { walkPlan });
  const file = path.join(dir, 'walkmap.json');
  if (!fs.existsSync(file)) { console.error(`没生成 ${file} —— 看上面的走行图报错`); process.exit(1); }
  wm = loadWalkmap(JSON.parse(fs.readFileSync(file, 'utf8')));
  console.log(`建图完成 ${((Date.now() - t0) / 1000).toFixed(1)} s：${wm.nx}×${wm.nz} 格，可走 ${countWalk(wm)} 格`);
}

// ── 2. 位姿 / 目标
const pose = parsePose(arg('pose', null), wm);
if (pose.guessed) console.log(`⚠ 没给 --pose，用地图中心当"我"（${pose.x.toFixed(2)}, ${pose.z.toFixed(2)}）—— 只为出图，不是真位姿`);

// 脚下一步的地面高度（图例上要写"你多高"，取 floor 而不是相机 y）
{
  const [col, row] = [Math.round((pose.x - wm.x0) / wm.cell), Math.round((pose.z - wm.z0) / wm.cell)];
  const i = row * wm.nx + col;
  if (col >= 0 && row >= 0 && col < wm.nx && row < wm.nz && wm.walk[i]) pose.y = wm.floor[i];
}

const view = makeView(wm, { targetPx });
const dir = outDir ? String(outDir) : path.join('runs', 'minimap', sceneName ?? 'map');
fs.mkdirSync(dir, { recursive: true });

// ── 3. 点选 → 寻路（给标号 / 或者给 x,z）
let plan = null, goal = null;
const gotoXZ = arg('goto-xz', null);
if (gotoLabelArg && gotoLabelArg !== true) {
  plan = planToLabel(wm, String(gotoLabelArg), pose, { view });
  console.log(plan.ok
    ? `点选 ${gotoLabelArg} → 站位 ${plan.cell.label}（格 ${plan.cell.col},${plan.cell.row}，偏 ${plan.cell.moved} m）→ 路 ${plan.length} m / ${plan.steps} 航点`
    : `点选 ${gotoLabelArg} 失败：${plan.why}`);
  if (plan.ok) goal = { x: plan.cell.x, z: plan.cell.z, label: String(gotoLabelArg) };
} else if (gotoXZ && gotoXZ !== true) {
  const [gx, gz] = String(gotoXZ).split(',').map(Number);
  const snap = standCellFor(wm, view, view.labelAt(gx, gz) ?? 'A1');
  goal = { x: gx, z: gz, label: `${gx.toFixed(1)},${gz.toFixed(1)}` };
  plan = planToLabel(wm, view.labelAt(gx, gz) ?? 'A1', pose, { view });
  if (snap.ok) console.log(`目标 (${gx}, ${gz}) 落在 ${snap.label}`);
}

// ── 4. 标注（地标 / 检测 / 轨迹）
const marks = [];
for (const a of collect('mark')) {
  const [x, z, label, hollow] = String(a).split(',');
  marks.push({ x: Number(x), z: Number(z), label: label || null, hollow: hollow === '1' });
}
const dets = [];
for (const a of collect('det')) {
  const [x, z, n, unc] = String(a).split(',');
  dets.push({ x: Number(x), z: Number(z), n: n || undefined, uncertain: unc === '1' });
}
let trail = [];
const trailFile = arg('trail', null);
if (trailFile && trailFile !== true && fs.existsSync(String(trailFile))) {
  trail = JSON.parse(fs.readFileSync(String(trailFile), 'utf8'));
}

// ── 5. 出图
const base = renderMinimap(wm, { pose, view, marks, dets, trail, fovDeg, rangeM });
writePng(path.join(dir, 'minimap.png'), base);
console.log(`出图 ${path.join(dir, 'minimap.png')}（${base.w}×${base.h}）`);

let shot = base;
if (goal) {
  shot = renderMinimap(wm, {
    pose, view, marks, dets, trail, fovDeg, rangeM,
    goal, path: plan?.ok ? plan.path : undefined,
  });
  writePng(path.join(dir, 'minimap-goto.png'), shot);
  console.log(`出图 ${path.join(dir, 'minimap-goto.png')}（带路线）`);
}

// ── 6. 存盘：meta + 文字说明 + 航点（S5 接模型时直接用这份）
const describe = describeMinimap(view, { pose, fovDeg, rangeM, dets, path: plan?.path, goal });
const meta = {
  ...base.meta,
  scene: sceneName ?? mapPath,
  fovDeg, rangeM,
  describe,
  goto: plan ? {
    label: String(gotoLabelArg ?? ''), ok: plan.ok, why: plan.why ?? null,
    stand: plan.ok ? { label: plan.cell.label, col: plan.cell.col, row: plan.cell.row, x: +plan.cell.x.toFixed(3), z: +plan.cell.z.toFixed(3) } : null,
    length: plan.ok ? plan.length : null, steps: plan.ok ? plan.steps : null,
    points: plan.ok ? plan.points : null,
  } : null,
};
const metaFile = path.join(dir, 'minimap.json');
fs.writeFileSync(metaFile, JSON.stringify(meta, null, 1));

if (saveMap && saveMap !== true) {
  const dir2 = String(saveMap);
  fs.mkdirSync(dir2, { recursive: true });
  fs.writeFileSync(path.join(dir2, 'walkmap.json'), JSON.stringify(dumpWalkmap(wm, { scene: sceneName ?? mapPath })));
  console.log(`走行图 → ${path.join(dir2, 'walkmap.json')}`);
}

console.log(`\n${describe}`);
console.log(`\n标号口径：列 A..${letterOf(view.cols - 1)}，行 1..${view.rows}，每块 ${(view.labelStep * wm.cell).toFixed(2)} m`)
;
console.log(`三态：可走 ${base.meta.cells.walkable} / 不可走 ${base.meta.cells.solid} / 没观测 ${base.meta.cells.noData}（共 ${base.meta.cells.total} 格）`);

// ─────────────────────────────────────────────────────────── helpers
function countWalk(m) { let n = 0; for (let i = 0; i < m.walk.length; i++) if (m.walk[i]) n++; return n; }

/** 收集重复出现的 `--mark` / `--det` */
function collect(name) {
  const out = [];
  const a = process.argv;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== `--${name}`) continue;
    const v = a[i + 1];
    if (v && !v.startsWith('--')) out.push(v);
  }
  return out;
}

function writePng(file, r) {
  fs.writeFileSync(file, encodePNG(r.rgb, r.w, r.h, 'rgb'));
}
