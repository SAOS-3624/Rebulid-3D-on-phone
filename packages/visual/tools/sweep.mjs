#!/usr/bin/env node
/**
 * sweep.mjs — 一次只改一个变量，跑同一批场景，把账记下来。
 *
 * 交接 §2.3 最后一句是"每次只改一个变量，改完跑同一批场景"——上一轮最大的时间
 * 浪费就是同时改三处然后不知道哪处起作用。这个文件就是那句话的工具化。
 *
 *   node tools/sweep.mjs --scene room --param trunc --values 0.3,0.4,0.6,0.8
 *   node tools/sweep.mjs --scene room --param voxel --values 0.1,0.15
 *   node tools/sweep.mjs --scene room --param wMax  --values 8,32,255
 *
 * 参数：trunc / voxel / wInc / minWeight / stride / zMax
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadScene } from '../dataset.mjs';
import { Tsdf } from '../tsdf.js';
import { surfaceNets } from '../surface.js';
import { accuracy, visibleSamples, coverage } from '../measure.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(HERE, '..', 'data');
const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? d : process.argv[i + 1];
};

const scene = loadScene(path.join(DATA, arg('scene', 'room')));
const param = arg('param', 'trunc');
const values = arg('values', '0.4').split(',').map(Number);
const views = scene.views();
const samples = scene.gt.surfaceSamples(0.1);
const vis = visibleSamples(scene, samples);

console.log(`场景 ${scene.name} · ${views.length} 视角 · 扫 ${param} = ${values.join(', ')}`);
console.log('值       顶点    面积m²  中位cm  P90cm  覆盖%   地/顶/竖');
for (const v of values) {
  const opts = { voxel: 0.1, trunc: 0.4 };
  let stride = 1, minWeight = 1;
  if (param === 'stride') stride = v;
  else if (param === 'minWeight') minWeight = v;
  else opts[param] = v;

  const t = new Tsdf(opts);
  for (const vw of views) {
    const d = scene.depth(vw.a.id);
    t.integrate(d, scene.w, scene.h, vw.camA, { stride });
  }
  const m = surfaceNets(t, { minWeight });
  const acc = accuracy(m, scene.gt);
  const cov = coverage(t, samples, vis);
  const pctU = cov.by.up[1] ? (100 * cov.by.up[0] / cov.by.up[1]).toFixed(0) : '-';
  const pctD = cov.by.down[1] ? (100 * cov.by.down[0] / cov.by.down[1]).toFixed(0) : '-';
  const pctS = cov.by.side[1] ? (100 * cov.by.side[0] / cov.by.side[1]).toFixed(0) : '-';
  let area = 0;
  for (let q = 0; q < m.quads.length; q += 4) area += 1;
  console.log(`${String(v).padEnd(7)} ${String(m.nv).padStart(6)}  ${String(m.nq)
    .padStart(6)}  ${(acc.med * 100).toFixed(1).padStart(5)}  ${(acc.p90 * 100).toFixed(1).padStart(5)}`
    + `  ${(cov.ratio * 100).toFixed(1).padStart(5)}   ${pctU}%/${pctD}%/${pctS}%   ${t.statsOut().mib}MiB`);
}
