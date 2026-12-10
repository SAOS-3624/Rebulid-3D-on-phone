#!/usr/bin/env node
/**
 * eval-fuse.mjs — **用融合深度建图、用真值深度当分母**算覆盖率。
 *
 * ## 为什么必须单独写这个
 *
 * `step1.mjs --real` 走 `loadRealScene(dir)`，它会拿**该目录的 `depth/` 当真值**生成
 * GT 点云。融合版目录里存的是**融合深度**，于是：
 *
 *   分母 = 融合深度自己有效的像素（28309 点）
 *   分子 = 这些点里被建出来的比例
 *
 * 这量的是"融合深度和它自己建出来的图有多一致"，**不是覆盖率**。
 * 真值深度目录跑出来的 79.9% 才是真覆盖率（分母是真值可见点 14848）。
 * 两个数字分母不同，放在一起比是错的。
 *
 * 正确做法：**建图用融合深度，评估用真值深度**（两个目录分开给）。
 *
 * ## 判据
 *
 * 覆盖率口径：真值表面采样点里，重建网格 10 cm 内有顶点的比例
 * （和 `eval.mjs` / `probe-coverage-curve.mjs` 同一把尺子）。
 *
 * 用法：
 *   node packages/visual/tools/eval-fuse.mjs office0
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRealScene, camOfFrame } from '../dataset-real.mjs';
import { Tsdf } from '../tsdf.js';
import { surfaceNets } from '../surface.js';
import { PointGT, pointsFromFrame } from '../pointgt.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', 'space3d');

const scene = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'office0';
/**
 * `--gt`：建图改用**真值深度**（但帧列表、位姿、评估代码全一样）。
 *
 * 🔴 为什么要这个开关：step1 报的"精度/覆盖"对派生数据集是**自比**
 * （`evaluate()` 用 `scene.gt`，而派生目录的 `scene.gt` 是拿派生深度自己生成的），
 * 所以那些数字不能和真值目录的放一起比。
 * 这里两个模式用**完全相同的建图参数 + 评估代码**，数字才可比。
 */
const USE_GT = process.argv.includes('--gt');
// `--dir <目录>`：指定被评估的派生数据集（扫参数时每个配置一个目录，不能都读 data-fuse）
const dirArg = process.argv.indexOf('--dir');
const FUSE = dirArg > 0 ? path.resolve(process.argv[dirArg + 1]) : path.join(ROOT, 'data-fuse', scene);
const REAL = path.join(ROOT, 'data-real', scene);
if (!fs.existsSync(path.join(FUSE, 'meta.json'))) {
  console.error(`没有 ${FUSE}/meta.json，先跑 tools/stereo_fuse_export.py`);
  process.exit(1);
}

const fuse = loadRealScene(FUSE, { gtStride: 4 });   // 只为拿 w/h/f/cx/cy 和帧列表
const real = loadRealScene(REAL, { gtStride: 4 });
const w = fuse.w, h = fuse.h, f = fuse.f;
console.log(`${scene}  ${USE_GT ? '真值深度' : '融合深度'}  ${fuse.frames.length} 帧  ${w}×${h}  f=${f}`);
console.log(`真值目录 ${REAL}（只用来当评估分母）`);

// ── 建图 ──
// `--gt` 时用真值深度 + 真值位姿；否则用融合深度 + 融合版位姿（整流相机的）
const tsdf = new Tsdf({ voxel: 0.05, zMax: 16 });
for (const fr of fuse.frames) {
  if (USE_GT) {
    const t = real.frames.find((x) => x.id === fr.id);
    const c = camOfFrame(t, real.meta);
    tsdf.integrate(real.depth(fr.id), real.w, real.h, { ...c, f: real.f, cx: real.cx, cy: real.cy });
  } else {
    const c = camOfFrame(fr, fuse.meta);
    tsdf.integrate(fuse.depth(fr.id), w, h, { ...c, f, cx: fuse.cx, cy: fuse.cy });
  }
}
// 🔴 必须和 step1 一样**先剪枝再提网格**（`steps/mesh.mjs`：`tsdf.prune(40)`）。
//    不剪枝时网格 58702 顶点（step1 是 9997），顶点密 6 倍 ⇒ 任何真值点 10 cm 内
//    都容易有顶点 ⇒ 覆盖率虚高到 96.6%，比真值深度建图还高，显然不对。
const pruned = tsdf.prune(40);
const mesh = surfaceNets(tsdf);
console.log(`剪枝 ${pruned} 块，网格 ${mesh.pos.length / 3} 顶点（step1 同参数）`);
console.log(`网格 ${mesh.pos.length / 3} 顶点`);

// ── 评估分母：真值深度在**同样这批帧**下的可见表面点 ──
const ids = new Set(fuse.frames.map((x) => x.id));
const pts = [];
for (const fr of real.frames) {
  if (!ids.has(fr.id)) continue;
  // 🔴 用真值帧自己的位姿（融合版的位姿是整流后的，不能拿来投影真值深度）
  const c = camOfFrame(fr, real.meta);
  pts.push(pointsFromFrame(real.depth(fr.id), real.w, real.h, c, { stride: 4, zMax: 16 }).pos);
}
let n = 0;
for (const a of pts) n += a.length;
const all = new Float32Array(n);
let off = 0;
for (const a of pts) { all.set(a, off); off += a.length; }
const gt = new PointGT({ pos: all, cell: 0.05 });
console.log(`真值表面点 ${gt.n}（同样 ${ids.size} 帧）`);

const meshGT = new PointGT({ pos: mesh.pos, cell: 0.05 });
const ds = new Float32Array(gt.n);
for (let i = 0; i < gt.n; i++) {
  ds[i] = meshGT.distance(gt.pos[i * 3], gt.pos[i * 3 + 1], gt.pos[i * 3 + 2], { maxSearch: 1.0 }).d;
}
const cov = (tol) => {
  let c = 0;
  for (let i = 0; i < gt.n; i++) if (ds[i] <= tol) c++;
  return c / gt.n;
};
console.log('\n真值表面点 → 重建网格的距离：');
for (const tol of [0.05, 0.10, 0.20, 0.30, 0.50]) {
  console.log(`  ${String(tol * 100).padStart(4)} cm   ${(cov(tol) * 100).toFixed(1)}%`);
}
console.log(`\n**覆盖率（10 cm 口径）= ${(cov(0.10) * 100).toFixed(1)}%**`);
console.log('（对照请跑 --gt，两个模式用同一套建图+评估代码，数字才可比）');
