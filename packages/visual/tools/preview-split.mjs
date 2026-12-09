#!/usr/bin/env node
/**
 * preview-split.mjs — **分屏预览**：左边"该扫哪"，右边"现在建成了什么样"。
 *
 * ```
 * ┌──────────────────┬──────────────────┐
 * │  实拍 + 质量高亮   │   3D 重建视图     │
 * │  红 = 有数据但不准 │  陶土渲染 + 相机  │
 * │  青 = 地图缺这块   │                  │
 * └──────────────────┴──────────────────┘
 * ```
 *
 * 左半边是**给用户的指令**（该往哪走），右半边是**给用户的反馈**（建到什么程度）。
 * 两者分开是有意的：高亮画在 3D 视图上人看不懂"自己该干嘛"，画在实拍上才指得动。
 *
 * ## 用法
 *
 *   node packages/visual/tools/preview-split.mjs office0 60 70
 *       场景  建图帧数  预览帧
 *   node packages/visual/tools/preview-split.mjs office0 20 40   # 故意建得少：看"地图缺"提示
 *
 * 产物：`space3d/out/preview-<scene>-<帧>.png`
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRealScene, camOfFrame } from '../dataset-real.mjs';
import { Tsdf } from '../tsdf.js';
import { surfaceNets } from '../surface.js';
import { renderMesh, hstack } from '../render.mjs';
import { encodePNG } from '../png.mjs';
import { scanQuality, overlayQuality, worstCell, Q_BAD, Q_UNSEEN } from '../scan-quality.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REAL = path.resolve(HERE, '..', '..', '..', 'space3d', 'data-real');
const OUT = path.resolve(HERE, '..', '..', '..', 'space3d', 'out');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? d : process.argv[i + 1];
};
const scene = arg('scene', process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'office0');
const build = Number(arg('build', process.argv[3] ?? 60));
const probe = Number(arg('probe', process.argv[4] ?? Math.min(build + 10, 99)));
const tol = Number(arg('tol', 0.05));

const s = loadRealScene(path.join(REAL, scene), { gtStride: 2 });

/** 2×2 盒式降采样（忽略 NaN）。 */
function halfBy(depth, w, h) {
  const w2 = w >> 1, h2 = h >> 1;
  const out = new Float32Array(w2 * h2);
  for (let y = 0; y < h2; y++) {
    for (let x = 0; x < w2; x++) {
      const i = (2 * y) * w + 2 * x;
      const v = [depth[i], depth[i + 1], depth[i + w], depth[i + w + 1]].filter((q) => q === q);
      out[y * w2 + x] = v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN;
    }
  }
  return { depth: out, w: w2, h: h2 };
}

const hd = halfBy(s.depth(s.frames[0].id), s.w, s.h);
const W = hd.w, H = hd.h, F = s.f / 2, CX = W / 2 - 0.5, CY = H / 2 - 0.5;
const camOf = (i) => ({ ...camOfFrame(s.frames[i], s.meta), f: F, cx: CX, cy: CY });
const depthOf = (i) => halfBy(s.depth(s.frames[i].id), s.w, s.h).depth;
const grayOf = (i) => {
  // gray 是原始分辨率，2×2 均值降到和深度一致
  const g0 = s.gray(s.frames[i].id);
  const g = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i0 = (2 * y) * s.w + 2 * x;
      g[y * W + x] = (g0[i0] + g0[i0 + 1] + g0[i0 + s.w] + g0[i0 + s.w + 1]) >> 2;
    }
  }
  return g;
};

console.log(`${scene}  ${W}×${H}  建图前 ${build} 帧，预览第 ${probe} 帧`);

const tsdf = new Tsdf({ voxel: 0.05, zMax: 16 });
let t0 = Date.now();
for (let i = 0; i < build; i++) tsdf.integrate(depthOf(i), W, H, camOf(i));
console.log(`  建图 ${Date.now() - t0} ms  块 ${tsdf.blocks.size}`);

// ── 左：质量图 ──
const camP = camOf(probe);
const q = scanQuality(tsdf, depthOf(probe), W, H, camP, { tol });
const st = q.stats;
console.log(`  质量：OK ${st.ok} (${(st.okRatio * 100).toFixed(1)}%)  `
  + `不准 ${st.bad} (${(st.badRatio * 100).toFixed(1)}%)  `
  + `地图缺 ${st.unseen} (${(st.unseenRatio * 100).toFixed(1)}%)  `
  + `平均残差 ${(st.meanResidual * 100).toFixed(1)} cm  ${st.ms.toFixed(0)} ms`);
const cell = worstCell(q, W, H);
console.log(`  提示：${cell.hint}`);

const left = overlayQuality(grayOf(probe), q, W, H);

// ── 右：3D 视图 ──
const mesh = surfaceNets(tsdf, { step: 2 });
console.log(`  网格 ${mesh.pos.length / 3} 顶点`);
/**
 * 🔴 相机位置必须**从网格自己的包围盒**算。
 * 第一版写的是 `tsdf.bounds()` —— `Tsdf` 根本没有这个方法（只有 `PointGT` 有），
 * 于是 `bb` 恒为 null、退回默认的 `pos=[3,4,5] yaw=0 pitch=30`，
 * 从那儿朝 +z 低头看，而网格在原点 ⇒ **右半边全黑**，日志里一个错都没有。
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
const bb = mesh.pos.length ? meshBounds(mesh) : { lo: [-1, -1, -1], hi: [1, 1, 1], center: [0, 0, 0] };
const diag = Math.hypot(bb.hi[0] - bb.lo[0], bb.hi[1] - bb.lo[1], bb.hi[2] - bb.lo[2]) || 4;
// 相机放在包围盒斜上方外侧，看向中心
const cam3d = {
  pos: [bb.center[0] + diag * 0.75, bb.center[1] + diag * 0.65, bb.center[2] + diag * 0.55],
  yaw: 0, pitch: 0, f: F, cx: CX, cy: CY,
};
{
  const dx = bb.center[0] - cam3d.pos[0];
  const dy = bb.center[1] - cam3d.pos[1];
  const dz = bb.center[2] - cam3d.pos[2];
  // 本项目：fwd=(-sin y·cos p, -sin p, cos y·cos p) ⇒ yaw=atan2(-dx,dz)、pitch=-asin(dy/|d|)
  cam3d.yaw = Math.atan2(-dx, dz) * 180 / Math.PI;
  cam3d.pitch = -Math.atan2(dy, Math.hypot(dx, dz)) * 180 / Math.PI;
}
/**
 * 🔴 `renderMesh` 返回的是**裸 Uint8Array**（RGB24），不是 `{rgb,w,h}` 对象。
 * （`{rgb,w,h}` 是 `supersample` 那类包装函数的返回。）
 * 第一版写成 `right.rgb` ⇒ undefined ⇒ `new Uint8Array(undefined)` ⇒ 空数组 ⇒ 右半边全黑。
 */
const right = renderMesh(mesh, cam3d, W, H, { sky: true });

// 右下角叠一个九宫格"该扫哪"指引（最该扫的格子填红）
const withHint = new Uint8Array(right);
{
  const bx = W - 100, by = H - 100, cs = 28, gap = 2;
  for (let k = 0; k < 9; k++) {
    const r = Math.floor(k / 3), c = k % 3;
    const x0 = bx + c * (cs + gap), y0 = by + r * (cs + gap);
    const isBest = k === cell.best;
    const ratio = cell.cells[k] || 0;
    for (let y = y0; y < y0 + cs; y++) {
      for (let x = x0; x < x0 + cs; x++) {
        if (x < 0 || x >= W || y < 0 || y >= H) continue;
        const o = (y * W + x) * 3;
        if (isBest) {
          // 最该扫的格子：红，越严重越亮
          const t = Math.min(1, 0.45 + ratio);
          withHint[o] = 235 * t; withHint[o + 1] = 60 * t; withHint[o + 2] = 60 * t;
        } else {
          // 其它格子：按比例给一点灰蓝
          const t = Math.min(0.6, ratio * 1.6);
          withHint[o] = 30 + 40 * t; withHint[o + 1] = 34 + 60 * t; withHint[o + 2] = 40 + 70 * t;
        }
      }
    }
  }
}

// 🔴 `hstack(a, b, w, h, gap)` 收的是**裸 Uint8Array**，不是 `{rgb,w,h}` 对象。
//    第一版传了对象 ⇒ `a[s]` 是 undefined ⇒ 全写 0 ⇒ 整张图全黑，而统计还一切正常。
const composed = hstack(left, withHint, W, H, 8);
fs.mkdirSync(OUT, { recursive: true });
const file = path.join(OUT, `preview-${scene}-${String(probe).padStart(2, '0')}.png`);
fs.writeFileSync(file, encodePNG(composed.rgb, composed.w, composed.h, 'rgb'));
console.log(`  → ${file}`);

// 顺手把数字写一份 JSON，方便批量对比
fs.writeFileSync(file.replace(/\.png$/, '.json'), JSON.stringify({
  scene, build, probe, w: W, h: H, tol,
  stats: st, hint: cell.hint, cells: cell.cells.map((v) => +v.toFixed(3)),
  legend: { red: 'BAD 有数据但不准 → 重扫', cyan: 'UNSEEN 地图缺 → 扫这里' },
}, null, 1));
