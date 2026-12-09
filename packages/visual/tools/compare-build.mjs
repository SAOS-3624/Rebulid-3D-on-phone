#!/usr/bin/env node
/**
 * compare-build.mjs — **同一视角、同一帧数**，把两条深度来源的建图结果并排放。
 *
 * 只有并排看才知道"45% 覆盖"到底是什么观感 —— 单看数字会被"精度中位 2.1cm"骗到，
 * 以为差不多；实际是**大片空洞 + 浮空碎片**。
 *
 * 用法：
 *   node packages/visual/tools/compare-build.mjs office0 40
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRealScene, camOfFrame } from '../dataset-real.mjs';
import { Tsdf } from '../tsdf.js';
import { surfaceNets } from '../surface.js';
import { renderMesh, hstack } from '../render.mjs';
import { encodePNG } from '../png.mjs';
import { runMonoStitch } from '../mono-pipeline.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', 'space3d');
const scene = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'office0';
const frames = Number(process.argv[3] ?? 40);
const res = 600;

const s = loadRealScene(path.join(ROOT, 'data-real', scene), { gtStride: 4 });
let w = s.w, h = s.h, f = s.f;
while (res * 2 <= w) { w >>= 1; h >>= 1; f /= 2; }
const cx = w / 2 - 0.5, cy = h / 2 - 0.5;

function halfBy(depth) {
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
  const fr = s.frames[i], c = camOfFrame(fr, s.meta);
  return { ...c, f, cx, cy };
};

/**
 * 统一相机视角：从重建范围斜上方看。
 * 两个网格用**同一个相机**才有可比性 —— 各自挑视角的话，"哪个好看"取决于运气。
 */
function meshBounds(m) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < m.pos.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = m.pos[i + k];
      if (v < lo[k]) lo[k] = v;
      if (v > hi[k]) hi[k] = v;
    }
  }
  return { lo, hi, center: [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2] };
}
function lookAt(bb, f) {
  const diag = Math.hypot(bb.hi[0] - bb.lo[0], bb.hi[1] - bb.lo[1], bb.hi[2] - bb.lo[2]) || 4;
  const pos = [bb.center[0] + diag * 0.72, bb.center[1] + diag * 0.62, bb.center[2] + diag * 0.52];
  const dx = bb.center[0] - pos[0], dy = bb.center[1] - pos[1], dz = bb.center[2] - pos[2];
  return {
    pos,
    yaw: Math.atan2(-dx, dz) * 180 / Math.PI,
    pitch: -Math.atan2(dy, Math.hypot(dx, dz)) * 180 / Math.PI,
    f, cx: w / 2 - 0.5, cy: h / 2 - 0.5,
  };
}

// ── 真值深度 ──
console.log(`[1/2] 真值深度建图（${frames} 帧）…`);
const tGt = new Tsdf({ voxel: 0.05, zMax: 16 });
for (let i = 0; i < frames; i++) {
  tGt.integrate(halfBy(s.depth(s.frames[i].id)), w, h, camOf(i));
}
const mGt = surfaceNets(tGt, { step: 2 });
console.log(`  网格 ${mGt.pos.length / 3} 顶点`);

// ── 单目深度（闭环，默认配置）──
console.log(`[2/2] 单目 ZipDepth 建图（同一批帧）…`);
const t0 = Date.now();
const r = runMonoStitch(s, path.join(ROOT, 'data-mono-raw', scene), { res, frames });
console.log(`  ${((Date.now() - t0) / 1000).toFixed(0)}s  地图块 ${r.tsdf.blocks.size}`);
const mMono = surfaceNets(r.tsdf, { step: 2 });
console.log(`  网格 ${mMono.pos.length / 3} 顶点`);

// ── 同一相机渲染 ──
const bbGt = meshBounds(mGt);
const cam = lookAt(bbGt, f);
const imgGt = renderMesh(mGt, cam, w, h, { sky: true });
const imgMono = renderMesh(mMono, cam, w, h, { sky: true });

const composed = hstack(imgGt, imgMono, w, h, 8);
const out = path.join(ROOT, 'out', `compare-${scene}.png`);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, encodePNG(composed.rgb, composed.w, composed.h, 'rgb'));
console.log(`\n→ ${out}`);
console.log(`  左：真值深度  右：单目 ZipDepth（闭环）`);
console.log(`  顶点数 ${mGt.pos.length / 3} vs ${mMono.pos.length / 3}`);
