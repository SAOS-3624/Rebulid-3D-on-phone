#!/usr/bin/env node
/**
 * check-calib.mjs — **数据集内参体检**：用图像自己验 `f` 对不对。
 *
 * ## 为什么必须有这个工具
 *
 * 2026-12-01 踩的坑：客户区其实是 1495×810，脚本按 1280×720 算 `f`，
 * 于是**整条链的深度差一个 13% 的固定比例**。而 `--depth gt` 一点异常都没有
 * （0.2 cm）—— 因为真值深度是用**同一个错 f** 渲的，自洽。
 * 这种错会一路静默到"重建出来的墙比真墙近 30 cm"，而所有自检都显示"通过"。
 *
 * ## 怎么验（不依赖任何内参）
 *
 * 在一段**正对相机、深度平坦**的区域上，用 NCC 直接量两张图的横向位移 `d`（像素）。
 * 那一点的深度 `Z` 由真值深度给出（真值深度与相机模型无关，是几何量），于是
 *
 *     f·b = d · Z          →        f = d · Z / b
 *
 * 和 `meta.f` 比。**只看平坦区**是关键：倾斜面上窗口匹配会系统性偏向近处
 * （实测偏 5~9%），会把体检本身带歪。
 *
 * ## 用法
 *
 *   node tools/check-calib.mjs --scene mcroom5
 *   node tools/check-calib.mjs --scene mcroom5 --views 8 --tol 0.02
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadScene } from '../dataset.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? d : process.argv[i + 1];
};

const scene = loadScene(path.join(path.resolve(HERE, '..'), 'data', arg('scene', 'room')));
const NVIEW = Number(arg('views', 6));
const TOL = Number(arg('tol', 0.02));
const FLAT = Number(arg('flat', 0.04));   // 3 像素邻域的深度差容忍（米）
const R = Number(arg('radius', 7));
const W = scene.w, H = scene.h;

/** 在 a 图的 (x,y) 处，用 NCC 找它在 b 图里的横向位移（搜 [lo,hi]）。 */
function nccPeak(gL, gR, x, y, lo, hi) {
  let best = -2, bidx = -1;
  for (let d = lo; d <= hi; d++) {
    let n = 0, sL = 0, sR = 0, sLL = 0, sRR = 0, sLR = 0;
    for (let j = -R; j <= R; j++) {
      for (let i = -R; i <= R; i++) {
        const p = gL[(y + j) * W + (x + i)];
        const q = gR[(y + j) * W + (x + i - d)];
        n++; sL += p; sR += q; sLL += p * p; sRR += q * q; sLR += p * q;
      }
    }
    const mL = sL / n, mR = sR / n;
    const vL = sLL / n - mL * mL, vR = sRR / n - mR * mR, cov = sLR / n - mL * mR;
    const c = cov / Math.sqrt(Math.max(1e-6, vL * vR));
    if (c > best) { best = c; bidx = d; }
  }
  return { d: bidx, c: best };
}

const ratios = [];
const perView = [];
for (const v of scene.views().slice(0, NVIEW)) {
  if (!v.b) continue;
  const gL = scene.gray(v.a.id);
  const gR = scene.gray(v.b.id);
  const gt = scene.depth(v.a.id);
  const b = Math.hypot(v.b.pos[0] - v.a.pos[0], v.b.pos[2] - v.a.pos[2]);
  const fs = [];
  for (let y = R + 2; y < H - R - 2; y += 9) {
    for (let x = 120; x < W - 120; x += 11) {
      const z = gt[y * W + x];
      if (!(z > 1.0 && z < 9)) continue;
      // 只看**平坦**区：3 邻域深度差都 < 1.5 cm
      const zx = gt[y * W + x + 3], zy = gt[(y + 3) * W + x];
      if (!(Math.abs(zx - z) < FLAT && Math.abs(zy - z) < FLAT)) continue;
      const dExp = (scene.f * b) / z;
      if (dExp < 12 || dExp > 240) continue;
      const r = nccPeak(gL, gR, x, y, Math.max(0, Math.round(dExp) - 10), Math.round(dExp) + 10);
      if (r.c < 0.92) continue;
      fs.push((r.d * z) / b);              // = f 的实测值
    }
  }
  if (fs.length < 5) continue;
  fs.sort((a, b2) => a - b2);
  const med = fs[Math.floor(fs.length / 2)];
  perView.push({ id: v.a.id, n: fs.length, f: med });
  ratios.push(med / scene.f);
}
if (!ratios.length) {
  console.error('没找到可用的平坦区域（场景太小/太斜/纹理太弱），体检失败');
  process.exit(2);
}
ratios.sort((a, b) => a - b);
const med = ratios[Math.floor(ratios.length / 2)];
const lo = ratios[Math.floor(ratios.length * 0.1)], hi = ratios[Math.floor(ratios.length * 0.9)];

console.log(`${scene.name}: meta.f = ${scene.f.toFixed(2)}，${scene.w}×${scene.h}`);
for (const p of perView) console.log(`  ${p.id}: 实测 f = ${p.f.toFixed(1)}（${p.n} 个平坦点）→ 比值 ${(p.f / scene.f).toFixed(3)}`);
console.log(`\n实测/meta 比值：p10 ${lo.toFixed(3)} · 中位 ${med.toFixed(3)} · p90 ${hi.toFixed(3)}`);
const ok = Math.abs(med - 1) <= TOL;
console.log(ok
  ? `✓ 内参通过（偏差 ${((med - 1) * 100).toFixed(1)}% ≤ ${(TOL * 100).toFixed(0)}%）`
  : `✗ 内参不对：偏 ${((med - 1) * 100).toFixed(1)}%。深度会整体差这个比例 —— `
    + `正确的 f 应该是 ${(scene.f * med).toFixed(2)}（检查抓帧尺寸 / FOV / 是否被拉伸）`);
process.exit(ok ? 0 : 1);
