#!/usr/bin/env node
/**
 * probe-mono-consistency.mjs — **单目深度的"跨帧一致性"**：这是"用 IMU 位移当基线定尺度"能否成立的前提。
 *
 * ## 为什么先测这个
 *
 * 用户的想法：用陀螺仪+加速度计算出前后位移，当双目基线用。
 * "当基线"这一步 IMU 给得了（真实米数）；但双目还要**像素视差**，那要纹理。
 *
 * 换个形态就不需要纹理了：把两帧的深度图各反投影成点云，让它们**几何对齐**，
 * 对齐时那个缩放因子就是单目的尺度 —— 这是纯几何，不碰纹理。
 *
 * 但这条路只有一个前提：**单目深度跨帧一致**。
 * 也就是说同一面墙在第 i 帧和第 j 帧里，形状一样、只差一个全局缩放。
 * 如果形状本身每帧都不同（网络对不同视角给出结构性不同的解），那几何对齐
 * 求出来的"尺度"就是噪声，整条路都不成立。
 *
 * ## 怎么测
 *
 * 取两帧 A、B，各自用**真值尺度**把单目逆深度折成深度（排除了尺度因素），
 * 按真值位姿反投影到世界，然后量"A 的点到 B 重建表面的距离"。
 *
 * | 结果 | 结论 |
 * |---|---|
 * | 中位 ≲5 cm | 形状跨帧一致 ⇒ **几何对齐定尺度可行** |
 * | 中位 10~20 cm | 勉强，尺度会被带偏 |
 * | 中位 >30 cm | 形状本身不一致 ⇒ 这条路不成立 |
 *
 * 对照：同样测一遍**真值深度**（应该接近 0）和**纯单目各自尺度**（不去对齐）。
 *
 * 用法：
 *   node packages/visual/tools/probe-mono-consistency.mjs office0 0,2,4,8
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRealScene, camOfFrame } from '../dataset-real.mjs';
import { PointGT, pointsFromFrame } from '../pointgt.mjs';
import { loadInv, solveScale } from '../mono-pipeline.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', 'space3d');

const scene = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'office0';
const steps = (process.argv[3] ?? '2,4,8').split(',').map(Number);
const res = 600;

const s = loadRealScene(path.join(ROOT, 'data-real', scene), { gtStride: 20 });
const invDir = path.join(ROOT, 'data-mono-raw', scene);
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
function halfInv(inv) {
  const out = new Float32Array(w * h);
  const k = s.w / w;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let sum = 0, n = 0;
    for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) {
      const v = inv[(y * k + dy) * s.w + x * k + dx];
      if (v > 0) { sum += v; n++; }
    }
    out[y * w + x] = n ? sum / n : 0;
  }
  return out;
}
const camOf = (i) => {
  const c = camOfFrame(s.frames[i], s.meta);
  return { ...c, f, cx: w / 2 - 0.5, cy: h / 2 - 0.5 };
};

/** 一帧的"真值尺度下"单目深度点云（世界系）。 */
function monoCloud(i) {
  const inv = halfInv(loadInv(invDir, s.frames[i].id));
  const dTruth = halfD(s.depth(s.frames[i].id));
  const fit = solveScale(inv, dTruth);
  if (!fit) return null;
  const depth = new Float32Array(w * h).fill(NaN);
  for (let k = 0; k < depth.length; k++) {
    const a = inv[k];
    if (!(a > 1e-6)) continue;
    const z = 1 / (fit.s * a);
    if (z > 0.3 && z < 16) depth[k] = z;
  }
  return { pos: pointsFromFrame(depth, w, h, camOf(i), { stride: 3, zMax: 16 }).pos, s: fit.s };
}

function truthCloud(i) {
  return pointsFromFrame(halfD(s.depth(s.frames[i].id)), w, h, camOf(i), { stride: 3, zMax: 16 }).pos;
}

/** A 的每个点到 B 表面的距离分位数。 */
function crossDist(posA, posB) {
  const g = new PointGT({ pos: posB, cell: 0.05 });
  const ds = [];
  for (let i = 0; i < posA.length; i += 3) {
    const d = g.distance(posA[i], posA[i + 1], posA[i + 2], { maxSearch: 1.0 }).d;
    ds.push(Number.isFinite(d) ? d : 1.0);
  }
  ds.sort((a, b) => a - b);
  const q = (p) => ds[Math.floor(ds.length * p)];
  return { n: ds.length, med: q(0.5), p75: q(0.75), p90: q(0.9), frac10: ds.filter((v) => v <= 0.10).length / ds.length };
}

console.log(`${scene}  ${w}×${h}  测"单目深度跨帧一致性"（各自用真值尺度折算，排除尺度因素）\n`);
console.log('间隔  基线     单目跨帧一致性            真值跨帧（对照）');
console.log('             中位     P90    <10cm        中位     P90');

for (const k of steps) {
  const i = 0, j = k;
  if (j >= s.frames.length) continue;
  const A = monoCloud(i), B = monoCloud(j);
  const TA = truthCloud(i), TB = truthCloud(j);
  const geo = Math.hypot(
    s.frames[j].pos[0] - s.frames[i].pos[0],
    s.frames[j].pos[1] - s.frames[i].pos[1],
    s.frames[j].pos[2] - s.frames[i].pos[2],
  );
  const cm = crossDist(A.pos, B.pos);
  const ct = crossDist(TA, TB);
  console.log(
    `${String(k).padStart(3)}  ${geo.toFixed(2)}m   `
    + `${(cm.med * 100).toFixed(1).padStart(6)}cm ${(cm.p90 * 100).toFixed(1).padStart(6)}cm `
    + `${(cm.frac10 * 100).toFixed(0).padStart(5)}%        `
    + `${(ct.med * 100).toFixed(1).padStart(6)}cm ${(ct.p90 * 100).toFixed(1).padStart(6)}cm`,
  );
}

console.log('\n判读：');
console.log('  单目中位 ≲5cm ⇒ 形状跨帧一致，"几何对齐定尺度"可行');
console.log('  10~20cm ⇒ 勉强，尺度会被带偏');
console.log('  >30cm   ⇒ 形状每帧都不同，这条路不成立');
