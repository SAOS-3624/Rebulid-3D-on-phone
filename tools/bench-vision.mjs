#!/usr/bin/env node
/**
 * bench.mjs — 连续融合的节奏与内存（M4 的验收工具）。
 *
 *   node tools/bench-vision.mjs --scene room --res 320 --stride 2 --frames 600
 *
 * 量的是**边走边建**，不是"扫一次多快"：把 20 个视角循环转，看
 *   · 每帧融合耗时的中位 / P95
 *   · 等效帧率（1 / P95 —— 排队场景看的是最慢那一档，不是平均值）
 *   · 块数与内存会不会一直涨（涨了就是没淘汰）
 * 同时做一次"存盘 → 读盘"往返，验证落盘没坏。
 */
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadScene } from '../packages/visual/dataset.mjs';
import { Tsdf, edgeMask } from '../packages/visual/tsdf.js';
import { surfaceNets } from '../packages/visual/surface.js';
import { buildWalkmap } from '../packages/plan/walkmap.js';
import { pct } from '../packages/visual/measure.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(HERE, '..', 'data');
const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? d : process.argv[i + 1];
};

const scene = loadScene(path.join(DATA, arg('scene', 'room')));
const res = Number(arg('res', 320));
const stride = Number(arg('stride', 2));
const frames = Number(arg('frames', 600));
const views = scene.views();

// 预先把降采样好的深度图算好，只量融合本身
const depths = views.map((v) => {
  const d0 = scene.depth(v.a.id);
  if (res === 640) return { d: d0, w: 640, h: 360, cam: v.camA };
  const w = 320, h = 180;
  const d = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0, n = 0;
      for (const i of [(2 * y) * 640 + 2 * x, (2 * y) * 640 + 2 * x + 1,
        (2 * y + 1) * 640 + 2 * x, (2 * y + 1) * 640 + 2 * x + 1]) {
        const q = d0[i]; if (q === q) { s += q; n++; }
      }
      d[y * w + x] = n ? s / n : NaN;
    }
  }
  return { d, w, h, cam: { ...v.camA, f: scene.f / 2, cx: w / 2 - 0.5, cy: h / 2 - 0.5 } };
});
const masks = depths.map(({ d, w, h }) => edgeMask(d, w, h));

const t = new Tsdf({ carve: arg('carve', '1') !== '0', log: () => {} });
const times = [];
const blockTrack = [];
const t0 = performance.now();
for (let f = 0; f < frames; f++) {
  const k = f % depths.length;
  const { d, w, h, cam } = depths[k];
  const r = t.integrate(d, w, h, cam, { stride, mask: masks[k] });
  // 预热 5 帧不计（JIT）
  if (f >= 5) times.push(r.ms);
  if (f % 50 === 0) blockTrack.push(t.blocks.size);
}
const wall = performance.now() - t0;

times.sort((a, b) => a - b);
const med = times[times.length >> 1];
const p95 = pct(times, 0.95);
const nFuse = surfaceNets(t);
t0;
const wm = buildWalkmap(t);
const st = t.statsOut();

console.log(`场景 ${scene.name} · ${res}px · stride ${stride} · ${frames} 帧（${depths.length} 视角循环）`);
console.log(`  单帧融合  中位 ${med.toFixed(1)} ms   P95 ${p95.toFixed(1)} ms   最大 ${times[times.length - 1].toFixed(1)} ms`);
console.log(`  等效帧率  ${(1000 / p95).toFixed(1)} fps（按 P95）/ ${(1000 / med).toFixed(1)} fps（按中位）`);
console.log(`  墙面      ${nFuse.nv} 顶点 / ${nFuse.nq} 面，提取 ${nFuse.ms} ms`);
console.log(`  走行图    ${wm.stats.walkable} 格空地，建图 ${wm.stats.cells} 格`);
console.log(`  内存      ${st.mib} MiB / ${st.blocks} 块 / 上限 ${st.cap} 块`);
console.log(`  块数轨迹  ${blockTrack.join(' → ')}`);
console.log(`  淘汰      窗口 ${st.evictedWindow} 块 / LRU ${st.evictedLRU} 块`);
console.log(`  墙钟      ${(wall / 1000).toFixed(2)} s（含每 50 帧一次建图统计）`);

// 存盘 / 读盘
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'space3d-'));
const file = path.join(dir, 'world.tsdf');
const s0 = performance.now();
const info = t.save(file);
const s1 = performance.now();
const t2 = Tsdf.load(file);
const s2 = performance.now();
let maxDiff = 0;
for (let i = 0; i < 5000; i++) {
  const x = (Math.random() - 0.5) * 12, y = Math.random() * 3, z = (Math.random() - 0.5) * 12;
  const a = t.sdfWorld(x, y, z), b = t2.sdfWorld(x, y, z);
  if (Number.isNaN(a) && Number.isNaN(b)) continue;
  maxDiff = Math.max(maxDiff, Math.abs(a - b));
}
console.log(`  落盘      ${(info.bytes / 1024 / 1024).toFixed(1)} MiB，写 ${(s1 - s0).toFixed(0)} ms，读 ${(s2 - s1).toFixed(0)} ms，`
  + `回读最大差 ${maxDiff.toExponential(1)} m（应为 0）`);
fs.rmSync(dir, { recursive: true, force: true });
