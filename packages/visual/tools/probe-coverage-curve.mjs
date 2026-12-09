#!/usr/bin/env node
/**
 * probe-coverage-curve.mjs — **"没覆盖"到底是"偏了"还是"缺了"**。
 *
 * ## 为什么必须做这个诊断
 *
 * 覆盖率用 10 cm 容差报出来是 45.2%，但这句话背后有两种完全不同的病：
 *
 *   **A. 建了但偏了** —— 表面确实建出来了，只是整体错位超过 10 cm。
 *      提高精度能救。（碎片、浮空、整体缩放都算这类）
 *   **B. 根本没建** —— 那个方向单目没给有效深度，或者相机没转到、被挡住。
 *      提高精度救不了，得换深度来源或补扫。
 *
 * 两种病对应两条完全不同的路线。只看 10 cm 那一个数分不出来。
 * 做法：把容差从 5 cm 扫到 50 cm，看覆盖率曲线在哪一段爬起来。
 *
 * | 曲线形状 | 结论 |
 * |---|---|
 * | 10 cm 就到 80% | 准（真值深度就长这样） |
 * | 30 cm 才到 80% | **A 类：偏了**，深度细化/多帧一致性能救 |
 * | 50 cm 还不到 60% | **B 类：缺了**，只能换深度来源 |
 *
 * ## 用法
 *
 *   node packages/visual/tools/probe-coverage-curve.mjs office0 40
 *   node packages/visual/tools/probe-coverage-curve.mjs office0 40 --oracle
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRealScene, camOfFrame } from '../dataset-real.mjs';
import { Tsdf } from '../tsdf.js';
import { surfaceNets } from '../surface.js';
import { PointGT, pointsFromFrame } from '../pointgt.mjs';
import { runMonoStitch } from '../mono-pipeline.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', 'space3d');

const scene = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'office0';
const frames = Number(process.argv[3] ?? 40);
const oracle = process.argv.includes('--oracle');
const TOLS = [0.05, 0.10, 0.15, 0.20, 0.30, 0.50, 1.00];

const s = loadRealScene(path.join(ROOT, 'data-real', scene), { gtStride: 5 });
const res = 600;
let w = s.w, h = s.h, f = s.f;
while (res * 2 <= w) { w >>= 1; h >>= 1; f /= 2; }

function halfD(depth) {
  const out = new Float32Array(w * h).fill(NaN);
  const k = s.w / w;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let sum = 0, n = 0;
    for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) {
      const v = depth[(y * k + dy) * s.w + x * k + dx];
      if (v === v) { sum += v; n++; }
    }
    out[y * w + x] = n ? sum / n : NaN;
  }
  return out;
}
const camOf = (i) => {
  const fr = s.frames[i];
  const c = camOfFrame(fr, s.meta);
  return { ...c, f, cx: w / 2 - 0.5, cy: h / 2 - 0.5 };
};

/** 真值表面点（只取这批帧能看到的部分）。 */
const pts = [];
for (let i = 0; i < frames; i++) {
  pts.push(pointsFromFrame(s.depth(s.frames[i].id), s.w, s.h, camOfFrame(s.frames[i], s.meta),
    { stride: 10, zMax: 16 }).pos);
}
let n = 0;
for (const a of pts) n += a.length;
const all = new Float32Array(n);
let off = 0;
for (const a of pts) { all.set(a, off); off += a.length; }
const gt = new PointGT({ pos: all, cell: 0.05 });
console.log(`${scene}  ${frames} 帧  真值表面点 ${gt.n}`);

/** 对一张网格算"容差 → 覆盖率"曲线。 */
function curveOf(mesh) {
  const meshGT = new PointGT({ pos: mesh.pos, cell: 0.05 });
  // 每个容差都要重扫一遍太慢 ⇒ 一次扫描记下每个真值点的最近距离，再按容差分桶
  const ds = new Float32Array(gt.n);
  for (let i = 0; i < gt.n; i++) {
    ds[i] = meshGT.distance(gt.pos[i * 3], gt.pos[i * 3 + 1], gt.pos[i * 3 + 2],
      { maxSearch: 1.0 }).d;
  }
  return TOLS.map((tol) => {
    let c = 0;
    for (let i = 0; i < gt.n; i++) if (ds[i] <= tol) c++;
    return { tol, cov: c / gt.n };
  });
}

const runs = [];

// ── 真值深度 ──
{
  const t = new Tsdf({ voxel: 0.05, zMax: 16 });
  for (let i = 0; i < frames; i++) t.integrate(halfD(s.depth(s.frames[i].id)), w, h, camOf(i));
  const m = surfaceNets(t, { step: 2 });
  runs.push({ name: '真值深度', mesh: m, verts: m.pos.length / 3 });
  console.log(`  真值深度：${m.pos.length / 3} 顶点`);
}

// ── 单目（默认闭环）／oracle ──
{
  const invOf = oracle
    ? ((fr) => {
      const d = halfD(s.depth(fr.id));
      const o = new Float32Array(d.length);
      for (let i = 0; i < d.length; i++) o[i] = d[i] === d[i] && d[i] > 0.1 ? 1 / d[i] : 0;
      return o;
    })
    : undefined;
  const r = runMonoStitch(s, path.join(ROOT, 'data-mono-raw', scene),
    { res, frames, invOf, s0: oracle ? 1 : undefined });
  const m = surfaceNets(r.tsdf, { step: 2 });
  runs.push({ name: oracle ? '单目(oracle深度)' : '单目 ZipDepth', mesh: m, verts: m.pos.length / 3 });
  console.log(`  ${oracle ? 'oracle' : 'ZipDepth'}：${m.pos.length / 3} 顶点`);
}

// ── 出曲线 ──
console.log('\n容差 → 覆盖率：');
const head = '  容差      ' + runs.map((r) => r.name.padEnd(18)).join('');
console.log(head);
const curves = runs.map((r) => curveOf(r.mesh));
for (let i = 0; i < TOLS.length; i++) {
  const cells = curves.map((c) => `${(c[i].cov * 100).toFixed(1)}%`.padEnd(18)).join('');
  console.log(`  ${String(TOLS[i] * 100).padStart(4)} cm   ${cells}`);
}

// ── 判读 ──
console.log('\n判读：');
for (let k = 0; k < runs.length; k++) {
  const c = curves[k];
  const at = (tol) => c.find((x) => x.tol === tol)?.cov ?? NaN;
  const c10 = at(0.10), c30 = at(0.30), c50 = at(0.50), c100 = at(1.00);
  let verdict;
  if (c10 >= 0.75) verdict = '**准**（10cm 就达标）';
  else if (c30 >= 0.75) verdict = '**A 类：偏了**（30cm 才到 75%）⇒ 细化/多帧一致性可救';
  else if (c100 >= 0.75 && c50 < 0.75) verdict = `偏得更多（要 1m 才 ${(c100 * 100).toFixed(0)}%）⇒ 尺度/位姿系统错`;
  else verdict = `**B 类：缺了**（1m 容差也只有 ${(c100 * 100).toFixed(0)}%）⇒ 提高精度救不了`;
  console.log(`  ${runs[k].name.padEnd(20)} 10cm ${(c10 * 100).toFixed(1)}%  30cm ${(c30 * 100).toFixed(1)}%  `
    + `50cm ${(c50 * 100).toFixed(1)}%  1m ${(c100 * 100).toFixed(1)}%  →  ${verdict}`);
}
