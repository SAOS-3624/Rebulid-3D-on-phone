#!/usr/bin/env node
/**
 * probe-mono-stitch.mjs — **单目深度 + 地图锚定尺度 + 自动拼接**，边走边转到底能拼成什么样。
 *
 * 回答三件事：
 *
 * 1. **尺度还漂不漂**：每帧的 s 和"用真值反解的最优 s"比（`sRatio` 应稳在 1 附近）；
 * 2. **能拼出多少**：融合后网格的覆盖率（对照：真值深度 81.2%、单目+逐帧尺度 41.6%）；
 * 3. **s0 弄错会不会自己拉回来**：给个偏 20% 的初值，看它能不能收敛（这决定手机端
 *    只有 IMU 粗尺度时还能不能用）。
 *
 * ## 用法
 *
 *   node packages/visual/tools/probe-mono-stitch.mjs office0 40
 *   node packages/visual/tools/probe-mono-stitch.mjs office0 40 --s0-err 0.2   # s0 故意偏 20%
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRealScene } from '../dataset-real.mjs';
import { PointGT, pointsFromFrame } from '../pointgt.mjs';
import { surfaceNets } from '../surface.js';
import { runMonoStitch, loadInv, solveScale } from '../mono-pipeline.mjs';
import { camOfFrame } from '../dataset-real.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', 'space3d');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? d : process.argv[i + 1];
};
const scene = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'office0';
const frames = Number(process.argv[3] ?? 40);
const s0Err = Number(arg('s0-err', 0));
const res = Number(arg('res', 600));

const s = loadRealScene(path.join(ROOT, 'data-real', scene), { gtStride: 3 });
const invDir = path.join(ROOT, 'data-mono-raw', scene);

// 先看这一帧的"真值最优 s"，用来给 s0 和做偏置
let w = s.w, h = s.h, f = s.f;
while (res * 2 <= w) { w >>= 1; h >>= 1; f /= 2; }
const inv0 = loadInv(invDir, s.frames[0].id);
function downD(d0) {
  const out = new Float32Array(w * h).fill(NaN);
  const k = s.w / w;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let sum = 0, n = 0;
    for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) {
      const v = d0[(y * k + dy) * s.w + x * k + dx];
      if (v === v) { sum += v; n++; }
    }
    out[y * w + x] = n ? sum / n : NaN;
  }
  return out;
}
function downInv(inv) {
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
/**
 * 🔴 `s0` 必须和**实际喂进去的逆深度**同一来源。
 *
 * 第一版在 `--oracle` 模式下仍然拿 ZipDepth 的 inv 算 s0（=7.474），
 * 而 oracle 的 inv 是 `1/真值`、正确尺度是 **1**。起步就错 7.5 倍，
 * 深度整体放大 7.5 倍 ⇒ 地图全错 ⇒ 后面无论怎么修都收不回来（覆盖 0%）。
 * 于是"oracle 也发散"这个结论是假的 —— 看起来像闭环坏了，其实是这个初值没跟着换。
 */
const oracle = process.argv.includes('--oracle');
const sTrue0 = oracle ? 1 : solveScale(downInv(inv0), downD(s.depth(s.frames[0].id))).s;
const s0 = sTrue0 * (1 + s0Err);
console.log(`${scene}  ${w}×${h}  ${frames} 帧  f=${f}`);
console.log(`第一帧真值最优 s=${sTrue0.toFixed(3)}  实际给 s0=${s0.toFixed(3)}${s0Err ? `（故意偏 ${(s0Err * 100).toFixed(0)}%）` : ''}`);

/**
 * `--oracle`：把**真值深度取倒数**当"完美单目"喂进同一个闭环。
 *
 * 这是判定"闭环有 bug"还是"单目深度不够"的关键对照：
 *   · oracle 能收敛（s→1）⇒ 闭环是对的，ZipDepth 达不到只是深度质量问题；
 *   · oracle 也发不散 ⇒ 我的尺度/位姿耦合逻辑写错了，必须先修。
 */
const invOf = oracle
  ? ((fr) => {
    const d = downD(s.depth(fr.id));
    const out = new Float32Array(d.length);
    for (let i = 0; i < d.length; i++) out[i] = d[i] === d[i] && d[i] > 0.1 ? 1 / d[i] : 0;
    return out;
  })
  : undefined;
if (oracle) console.log('模式：oracle（用真值深度取倒数当完美单目，尺度应解出 ≈1）');

const t0 = Date.now();
const r = runMonoStitch(s, invDir, { build: 5, res, s0, frames, invOf, constVel: process.argv.includes('--const-vel'), oraclePose: process.argv.includes('--oracle-pose'), trackEvery: process.argv.includes('--no-track') ? 100000 : 1 });
console.log(`跑完 ${(Date.now() - t0) / 1000}s  地图块 ${r.tsdf.blocks.size}`);

// 尺度日志
console.log('\n尺度（s / 真值最优 s）与跟踪：');
for (const row of r.log) {
  if (row.i > 10 && row.i % Math.max(1, Math.floor(frames / 8)) !== 0) continue;
  const tag = row.trackOk === false ? `✗${row.trackWhy?.slice(0, 14)}` : row.trackOk ? '✓' : '·';
  console.log(
    `  #${String(row.i).padStart(2)} s=${row.s.toFixed(3)} 最优=${row.sTrue?.toFixed(3) ?? '—'} `
    + `比=${row.sRatio?.toFixed(3) ?? '—'} ${tag} `
    + `解=${row.sRaw?.toFixed(2) ?? '—'}(n=${row.sN ?? 0}) 位姿误差=${(row.posErr * 100).toFixed(0)}cm`,
  );
}

const ratios = r.log.map((x) => x.sRatio).filter((v) => v != null);
if (ratios.length) {
  const mn = Math.min(...ratios), mx = Math.max(...ratios);
  const mean = ratios.reduce((a, b) => a + b, 0) / ratios.length;
  console.log(`\n尺度比：中位附近 均值 ${mean.toFixed(3)}  范围 ${mn.toFixed(3)}~${mx.toFixed(3)}  ` +
    `**相对漂移 ${(((mx - mn) / mean) * 100).toFixed(1)}%**`);
  console.log('  （对照：逐帧独立求尺度时漂 36.8%）');
}

// 覆盖率：把真值点云投到重建网格上看"有没有建出来"
const gtPts = [];
for (const fr of s.frames.slice(0, frames)) {
  gtPts.push(pointsFromFrame(s.depth(fr.id), s.w, s.h, camOfFrame(fr, s.meta), { stride: 8, zMax: 16 }).pos);
}
let n = 0;
for (const a of gtPts) n += a.length;
const all = new Float32Array(n);
let off = 0;
for (const a of gtPts) { all.set(a, off); off += a.length; }
const gt = new PointGT({ pos: all, cell: 0.05 });

const mesh = surfaceNets(r.tsdf, { step: 1 });
const mv = mesh.pos;
/**
 * 🔴 用 PointGT 的体素哈希反查「真值点离网格多远」。
 *
 * 第一版写成"每个真值点遍历全部网格顶点"，那是 O(n·m)：几万 × 几万 = 数亿次，
 * 会直接卡死（这个项目已经因为同类问题被 SIGTERM 过一次）。
 * `maxSearch: 0.2` 也顺手把"远处"的查询变成 O(1)。
 */
const meshGT = new PointGT({ pos: mv, cell: 0.05 });
let covered = 0, checked = 0;
for (let i = 0; i < gt.n; i += 3) {
  const d = meshGT.distance(gt.pos[i], gt.pos[i + 1], gt.pos[i + 2], { maxSearch: 0.2 }).d;
  checked++;
  if (d < 0.10) covered++;      // 10 cm 内算"建出来了"（真值深度路线是 5 cm 口径，这里放宽一档）
}
const covPct = (100 * covered) / Math.max(1, checked);
console.log(`\n覆盖：真值点 ${gt.n}  命中 ${covered} → **${covPct.toFixed(1)}%**`);
console.log('  对照：真值深度 81.2% ／ 单目+逐帧尺度 41.6%');
console.log(`  网格 ${mv.length / 3} 顶点`);
