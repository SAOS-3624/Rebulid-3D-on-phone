#!/usr/bin/env node
/**
 * probe-depth.mjs — 拿真值深度当尺子，量 SGM 到底错在哪。
 *
 *   node tools/probe-depth.mjs --scene room --res 320
 *
 * 输出：逐视角的"有效像素率 / 与真值的误差中位与 P90 / 按深度分档的误差"。
 * 分档很关键 —— 视差测深的误差 ∝ Z²，混在一起看只会看到一个没意义的平均数。
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadScene } from '../dataset.mjs';
import { sgmDepth } from '../depthsrc.mjs';
import { encodePNG } from '../png.mjs';
import { depthPreview } from '../render.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(HERE, '..', 'data');
const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? d : process.argv[i + 1];
};

const scene = loadScene(path.join(DATA, arg('scene', 'room')));
const res = Number(arg('res', 320));
const views = scene.views();
const hw = res, hh = Math.max(1, Math.round((res * scene.h) / scene.w));

function downGT(id) {
  const gt = scene.depth(id);
  if (hw === scene.w) return gt;
  // 通用盒式降采样（别写死 640：真帧是 747×405）
  const sx = scene.w / hw, sy = scene.h / hh;
  const g = new Float32Array(hw * hh);
  for (let y = 0; y < hh; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.min(scene.h, Math.max(y0 + 1, Math.floor((y + 1) * sy)));
    for (let x = 0; x < hw; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.min(scene.w, Math.max(x0 + 1, Math.floor((x + 1) * sx)));
      let s = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) {
        const q = gt[yy * scene.w + xx];
        if (q === q) { s += q; n++; }
      }
      g[y * hw + x] = n ? s / n : NaN;
    }
  }
  return g;
}

const bins = [[0, 2], [2, 4], [4, 6], [6, 9], [9, 12], [12, 16]];
const acc = bins.map(() => []);
let totValid = 0, totErr = [], msSum = 0;

console.log(`场景 ${scene.name} · ${res}px · ${views.length} 个视角`);
console.log('视角  有效%   中位(cm)  P90(cm)   按深度档的中位误差(cm)');

const dumpView = arg('dump', null);
if (dumpView !== null) {
  const v = views[Number(dumpView)];
  for (const pair of ['b', 'c']) {
    if (!v[pair]) continue;
    const r = sgmDepth(scene, v, { res, pair });
    const rgb = depthPreview(r.depth, hw, hh, 16);
    const out = path.resolve(HERE, '..', `probe-depth-${scene.name}-${dumpView}-${pair}.png`);
    fs.writeFileSync(out, encodePNG(rgb, hw, hh, 'rgb'));
    console.log(`  ${pair}: 有效 ${(100 * r.valid).toFixed(1)}%  b=${r.baseline.toFixed(2)}m `
      + `dmax=${r.dmax} → ${out}`);
  }
}
for (const v of views) {
  const r = sgmDepth(scene, v, { res });
  msSum += r.ms;
  const g = downGT(r.refId);
  let valid = 0;
  const errs = [];
  const per = bins.map(() => []);
  for (let i = 0; i < hw * hh; i++) {
    const z = r.depth[i];
    if (!(z === z)) continue;
    valid++;
    const t = g[i];
    if (!(t === t) || t > 16) continue;
    const e = Math.abs(z - t);
    errs.push(e);
    for (let b = 0; b < bins.length; b++) {
      if (t >= bins[b][0] && t < bins[b][1]) { per[b].push(e); break; }
    }
  }
  errs.sort((a, b) => a - b);
  for (let b = 0; b < bins.length; b++) acc[b].push(...per[b]);
  totValid += valid;
  totErr.push(...errs);
  const f = (a, q) => (a.length ? (a[Math.floor(a.length * q)] * 100).toFixed(1) : '  -  ');
  console.log(`${String(v.view).padStart(4)}  ${(100 * valid / (hw * hh)).toFixed(0).padStart(4)}%  `
    + `${f(errs, 0.5).padStart(8)}  ${f(errs, 0.9).padStart(7)}   `
    + bins.map((_, b) => f(per[b], 0.5).padStart(6)).join(''));
}
totErr.sort((a, b) => a - b);
const f = (a, q) => (a.length ? (a[Math.floor(a.length * q)] * 100).toFixed(1) : '-');
console.log(`\n合计 中位 ${f(totErr, 0.5)} cm  P90 ${f(totErr, 0.9)} cm  `
  + `有效像素 ${(100 * totValid / (views.length * hw * hh)).toFixed(1)}%  `
  + `SGM 平均 ${(msSum / views.length).toFixed(0)} ms/帧`);
console.log('按深度档（中位 / 点数）：');
bins.forEach((b, i) => {
  const a = acc[i].sort((x, y) => x - y);
  console.log(`  ${b[0]}~${b[1]} m  ${f(a, 0.5).padStart(6)} cm  n=${a.length}`);
});
