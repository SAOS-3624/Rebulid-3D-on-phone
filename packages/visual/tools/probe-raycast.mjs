#!/usr/bin/env node
/**
 * probe-raycast.mjs — **帧到模型跟踪的验收判据**：从地图反投影出的预测深度，
 * 和实拍深度差多少？
 *
 * ## 为什么这就是判据
 *
 * 帧到模型跟踪（scan-to-map）的全部前提是：**地图能预测"从这里看应该看到什么"**。
 * 拿前 N 帧建图，再从第 M 帧的位置 raycast 回去，和那一帧的实拍深度逐像素比：
 *
 *   · 差值中位 ≲ 1 个体素 ⇒ 地图和实拍一致 ⇒ ICP 只剩几毫米要收，跟踪会很稳；
 *   · 差值分米级 ⇒ 地图本身歪了，跟踪会"确认自己的错"（`tsdf.js::consistency` 那条警告）。
 *
 * ## 实测（2026-12-09，office0，体素 5 cm，前 60 帧建图，问第 70 帧）
 *
 * ```
 * 命中 201743/204000 (98.9%)
 * 预测 vs 实拍：中位 0.3 cm   P75 0.6 cm   P90 2.6 cm   P99 68.3 cm
 * 分距离：0~2 m → 0.6 cm   2~4 m → 0.2 cm
 * ```
 *
 * P99 那 68 cm 是**遮挡边界**（地图里没被看到的部分 / 物体边缘的飞点），不是几何错。
 * raycast 全分辨率 600×340 要 **2051 ms** ⇒ **手机端必须 `--stride 4`**（约 130 ms）。
 *
 * ## 用法
 *
 *   node packages/visual/tools/probe-raycast.mjs office0 60 70
 *   node packages/visual/tools/probe-raycast.mjs room0 80 90 --voxel 0.05 --stride 2
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRealScene, camOfFrame } from '../dataset-real.mjs';
import { Tsdf } from '../tsdf.js';

/** 场景目录相对**模块位置**解析，不依赖 cwd（否则从别的目录跑就找不到）。
 *  和 `pipeline.mjs:55` 的 `ROOT` 同一个基准：`packages/visual/tools` → `space3d`。 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REAL = path.resolve(HERE, '..', '..', '..', 'space3d', 'data-real');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = Number(process.argv[i + 1]);
  return Number.isFinite(v) ? v : d;
};
const pos = process.argv.slice(2).filter((a) => !a.startsWith('--') && !Number.isFinite(Number(a)) || a.startsWith('--') === false);

const name = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'office0';
const build = Number(process.argv[3]) || 60;   // 用前 N 帧建图
const probe = Number(process.argv[4]) || Math.min(build + 10, 99);  // 从第 M 帧的位置问地图
const voxel = arg('voxel', 0.05);
const stride = arg('stride', 1);

const s = loadRealScene(path.join(REAL, name), { gtStride: 2 });

/** 2×2 盒式降采样（忽略 NaN，避免一个无效像素毒掉整格）。 */
function halfBy(depth, w, h) {
  const w2 = w >> 1, h2 = h >> 1;
  const out = new Float32Array(w2 * h2);
  for (let y = 0; y < h2; y++) {
    for (let x = 0; x < w2; x++) {
      const i = (2 * y) * w + 2 * x;
      const vals = [depth[i], depth[i + 1], depth[i + w], depth[i + w + 1]].filter((v) => v === v);
      out[y * w2 + x] = vals.length ? vals.reduce((p, q) => p + q, 0) / vals.length : NaN;
    }
  }
  return { depth: out, w: w2, h: h2 };
}

const hd0 = halfBy(s.depth(s.frames[0].id), s.w, s.h);
const Wd = hd0.w, Hd = hd0.h, Fd = s.f / 2, CXd = Wd / 2 - 0.5, CYd = Hd / 2 - 0.5;
console.log(`${name}  原始 ${s.w}×${s.h} → 用 ${Wd}×${Hd}  f=${Fd.toFixed(1)}`);

const camAt = (i) => ({ ...camOfFrame(s.frames[i], s.meta), f: Fd, cx: CXd, cy: CYd });

const t = new Tsdf({ voxel, zMax: 16 });
const t0 = Date.now();
for (let i = 0; i < build; i++) {
  t.integrate(halfBy(s.depth(s.frames[i].id), s.w, s.h).depth, Wd, Hd, camAt(i));
}
const st = t.statsOut();
console.log(`建图 ${build} 帧 ${(Date.now() - t0)} ms  块 ${st.blocks}  内存 ${st.mib} MiB`);

const t1 = Date.now();
const rc = t.raycastDepth(Wd, Hd, camAt(probe), { stride });
const ms = Date.now() - t1;
console.log(`raycast ${Wd}×${Hd} stride=${stride}  ${ms} ms  命中 ${rc.hits}/${rc.rays} (${(100 * rc.hits / rc.rays).toFixed(1)}%)`);

const real = halfBy(s.depth(s.frames[probe].id), s.w, s.h).depth;
const errs = [];
let common = 0;
for (let i = 0; i < rc.depth.length; i++) {
  const p = rc.depth[i], r = real[i];
  if (Number.isNaN(p) || Number.isNaN(r)) continue;
  common++;
  errs.push(Math.abs(p - r));
}
errs.sort((a, b) => a - b);
const q = (x) => (errs.length ? errs[Math.floor(errs.length * x)] : NaN);
const fmt = (v) => (Number.isNaN(v) ? '—' : `${(v * 100).toFixed(1)} cm`);
console.log(`预测 vs 实拍（共同有效 ${common} 像素）：中位 ${fmt(q(0.5))}  P75 ${fmt(q(0.75))}  P90 ${fmt(q(0.9))}  P99 ${fmt(q(0.99))}`);
console.log('分距离中位误差：');
for (const [a, b] of [[0, 2], [2, 4], [4, 8], [8, 16]]) {
  const sel = [];
  for (let i = 0; i < rc.depth.length; i++) {
    const p = rc.depth[i], r = real[i];
    if (Number.isNaN(p) || Number.isNaN(r)) continue;
    if (r >= a && r < b) sel.push(Math.abs(p - r));
  }
  sel.sort((x, y) => x - y);
  console.log(`  ${a}~${b} m: ${fmt(sel.length ? sel[sel.length >> 1] : NaN)} (${sel.length} 像素)`);
}

