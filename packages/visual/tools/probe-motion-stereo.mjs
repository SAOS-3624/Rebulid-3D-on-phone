#!/usr/bin/env node
/**
 * probe-motion-stereo.mjs — **运动基线立体到底能不能顶替双目**。
 *
 * ## 量什么
 *
 * 对每一帧 A，`pickPair` 挑一个搭档 B，做一次立体，然后：
 *
 * 1. **反投影成世界点云，和真值点云比距离**（这是 `eval.mjs` 的同一把尺子，
 *    不依赖"看起来像不像"）；
 * 2. 报**覆盖率**：真值里被这次的立体深度覆盖到的比例；
 * 3. 报**退化拒绝率**：因为纯前向/基线太短被拒的帧有多少（这决定它在真实走动中可用性）。
 *
 * ## 为什么不用"和真值深度逐像素比"
 *
 * 整流会把相机转动一点，像素不再一一对应。拿两套不同朝向的深度图逐像素比，
 * 误差里混进了重采样的错位 —— 会系统性高估误差。反投影到世界再比就没有这个问题。
 *
 * ## 用法
 *
 *   node packages/visual/tools/probe-motion-stereo.mjs office0 0 20
 *       场景  起始下标  测多少帧
 *   node packages/visual/tools/probe-motion-stereo.mjs office0 0 20 --res 600 --step 4
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRealScene, camOfFrame } from '../dataset-real.mjs';
import { PointGT } from '../pointgt.mjs';
import { basisOfCam } from '../scene/depth.js';
import { pointsFromFrame } from '../pointgt.mjs';
import { pickPair, stereoFromPair, relativeGeometry, judgePair } from '../motion-stereo.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REAL = path.resolve(HERE, '..', '..', '..', 'space3d', 'data-real');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? d : process.argv[i + 1];
};
const scene = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'office0';
const from = Number(process.argv[3] ?? 0);
const count = Number(process.argv[4] ?? 20);
const res = Number(arg('res', 600));
const maxStep = Number(arg('step', 12));

const s = loadRealScene(path.join(REAL, scene), { gtStride: 3 });
const F0 = s.f, W0 = s.w;
let fEff = F0, wEff = W0;
while (res * 2 <= wEff) { wEff >>= 1; fEff /= 2; }
console.log(`${scene}  工作宽度 ${res} → 实际 ${wEff}px  f=${fEff}`);

// 真值点云（建一次，全部帧用）
const t0 = Date.now();
const gtPts = [];
for (const f of s.frames) {
  const cam = camOfFrame(f, s.meta);
  gtPts.push(pointsFromFrame(s.depth(f.id), s.w, s.h, cam, { stride: 6, zMax: 16 }).pos);
}
let total = 0;
for (const a of gtPts) total += a.length;
const all = new Float32Array(total);
let off = 0;
for (const a of gtPts) { all.set(a, off); off += a.length; }
const gt = new PointGT({ pos: all, cell: 0.05 });
console.log(`真值点云 ${gt.n} 点，建 ${Date.now() - t0} ms`);

/** 世界点 → 到真值表面距离（取分位数）。 */
function errStats(pts) {
  const ds = [];
  for (let i = 0; i < pts.length; i += 3) {
    // 🔴 maxSearch=0.5：超过 50 cm 都算「错」，不必求精确值。
    //    PointGT 的环数上限∝搜索半径，21 环(1m) 是 8 万格/次、11 环(0.5m) 是 1.2 万格/次。
    const r = gt.distance(pts[i], pts[i + 1], pts[i + 2], { maxSearch: 0.5 });
    if (Number.isFinite(r.d)) ds.push(r.d); else ds.push(1.0);
  }
  if (!ds.length) return null;
  ds.sort((a, b) => a - b);
  const q = (p) => ds[Math.floor(ds.length * p)];
  return { n: ds.length, med: q(0.5), p90: q(0.9), bad: ds.filter((v) => v > 0.05).length };
}

const rows = [];
let rejected = 0;
for (let k = 0; k < count; k++) {
  const i = from + k;
  if (i >= s.frames.length - 1) break;
  const fA = s.frames[i];
  const pick = pickPair(s.frames, i, { f: fEff, zTypical: 3, maxStep });
  if (!pick) {
    rejected++;
    rows.push({ i, ok: false, why: '没有可用搭档（全是纯前向/基线太短/朝向差太大）' });
    continue;
  }
  const t1 = Date.now();
  const r = await stereoFromPair(s, fA.id, s.frames[pick.idxB].id, { res, zMax: 16 });
  const ms = Date.now() - t1;
  if (!r.ok) {
    rejected++;
    rows.push({ i, ok: false, why: r.why });
    continue;
  }

  // 反投影到世界（用返回的 cam，它带整流后的 basis）
  const pts = pointsFromFrame(r.depth, r.w, r.h, r.cam, { stride: 3, zMax: 16 }).pos;
  const e = errStats(pts);
  if (!e) { rows.push({ i, ok: false, why: '深度全无效' }); continue; }

  let valid = 0;
  for (const d of r.depth) if (d === d) valid++;

  rows.push({
    i, ok: true, idxB: pick.idxB, step: pick.idxB - i,
    baseline: r.baseline, disp: pick.judge.disparity, depthRes: pick.judge.depthRes,
    validRatio: valid / r.depth.length,
    med: e.med, p90: e.p90, badFrac: e.bad / e.n, pts: e.n, ms,
  });
}

const oks = rows.filter((r) => r.ok);
console.log('\n逐帧：');
for (const r of rows.slice(0, 20)) {
  if (!r.ok) { console.log(`  #${r.i}  ✗ ${r.why}`); continue; }
  console.log(
    `  #${r.i} → #${r.idxB}(${r.step > 0 ? '+' : ''}${r.step})  b=${r.baseline.toFixed(2)}m  `
    + `预计视差 ${r.disp.toFixed(0)}px  分辨率 ${(r.depthRes * 100).toFixed(1)}cm/px  `
    + `有效 ${(r.validRatio * 100).toFixed(0)}%  `
    + `误差 中位 ${(r.med * 100).toFixed(1)}cm P90 ${(r.p90 * 100).toFixed(1)}cm  `
    + `>5cm ${(r.badFrac * 100).toFixed(0)}%  ${r.ms}ms`,
  );
}

if (oks.length) {
  const med = (a) => { const b = [...a].sort((x, y) => x - y); return b[b.length >> 1]; };
  console.log('\n=== 汇总 ===');
  console.log(`  成功 ${oks.length}/${rows.length}，退化拒绝 ${rejected}`);
  console.log(`  基线：中位 ${med(oks.map((r) => r.baseline)).toFixed(2)} m  `
    + `范围 ${Math.min(...oks.map((r) => r.baseline)).toFixed(2)}~${Math.max(...oks.map((r) => r.baseline)).toFixed(2)}`);
  console.log(`  深度分辨率：中位 ${(med(oks.map((r) => r.depthRes)) * 100).toFixed(1)} cm/px`);
  console.log(`  有效视差像素：中位 ${(med(oks.map((r) => r.validRatio)) * 100).toFixed(0)}%`);
  console.log(`  精度：中位 ${(med(oks.map((r) => r.med)) * 100).toFixed(1)} cm  `
    + `P90 ${(med(oks.map((r) => r.p90)) * 100).toFixed(1)} cm  `
    + `>5cm 占比 ${(med(oks.map((r) => r.badFrac)) * 100).toFixed(0)}%`);
  console.log(`  耗时：中位 ${med(oks.map((r) => r.ms))} ms`);
  console.log('\n判据：中位 <6cm 才够喂 5cm 体素的 TSDF；>5cm 占比应接近真值路径的 17%。');
}
