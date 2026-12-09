#!/usr/bin/env node
/**
 * probe-mask.mjs — 量 YOLO 遮罩够不够用：和数据集自带的真值掩膜比 IoU。
 *
 *   node tools/probe-mask.mjs --scene roomdyn --frames 6
 *
 * 输出逐帧的：检测数 / 覆盖比例 / 真值覆盖 / IoU / 漏遮率（真值有人但 YOLO 没遮）/
 * 误遮率（YOLO 遮了但那个像素其实是静态的）。**漏遮率才是要命的那个数** ——
 * 漏遮会留下幽灵墙，误遮只是少一点覆盖率。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadScene } from '../dataset.mjs';
import { Masker, oracleMask } from '../dynamic.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(HERE, '..', 'data');
const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? d : process.argv[i + 1];
};

const sceneName = arg('scene', 'roomdyn');
const nFrames = Number(arg('frames', 6));
const dir = path.join(DATA, sceneName);
const scene = loadScene(dir);
if (!scene.meta.dynamic) {
  console.log(`${sceneName} 不是动态数据集（缺 meta.dynamic）`);
  process.exit(1);
}

const masker = new Masker();
const ping = await masker.ping();
console.log(`模型 ${ping.model}  ${ping.providers.join(',')}`);
console.log('帧     检出  覆盖%  真值%   IoU    漏遮%  误遮%   ms');

const views = scene.views().slice(0, nFrames);
let sumMiss = 0, sumFalse = 0, sumIoU = 0, n = 0;
for (const v of views) {
  for (const tag of ['a', 'b', 'c']) {
    const fr = v[tag];
    if (!fr) continue;
    const png = path.join(dir, 'rgb', `${fr.id}.png`);
    const r = await masker.mask(png, { dilate: 3 });
    const o = oracleMask(dir, fr.id, scene.w, scene.h);
    if (!o) continue;
    let tp = 0, fp = 0, fn = 0, gt = 0, got = 0;
    for (let i = 0; i < o.length; i++) {
      const g = o[i] ? 1 : 0, p = r.mask[i] ? 1 : 0;
      gt += g; got += p;
      if (g && p) tp++; else if (g) fn++; else if (p) fp++;
    }
    const iou = tp + fp + fn ? tp / (tp + fp + fn) : 1;
    const miss = gt ? fn / gt : 0;
    const fals = got ? fp / got : 0;
    sumMiss += miss; sumFalse += fals; sumIoU += iou; n++;
    console.log(`${fr.id}   ${String(r.n).padStart(2)}  ${(100 * r.cover).toFixed(1).padStart(5)}`
      + `  ${((100 * gt) / o.length).toFixed(1).padStart(5)}  ${iou.toFixed(3)}`
      + `  ${(100 * miss).toFixed(1).padStart(5)}  ${(100 * fals).toFixed(1).padStart(5)}`
      + `  ${r.ms.toFixed(0).padStart(4)}`);
  }
}
console.log(`\n平均 IoU ${(sumIoU / n).toFixed(3)}  平均漏遮 ${(100 * sumMiss / n).toFixed(1)}%`
  + `  平均误遮 ${(100 * sumFalse / n).toFixed(1)}%  单帧 ${masker.stats().msPerFrame} ms`);
masker.close();
