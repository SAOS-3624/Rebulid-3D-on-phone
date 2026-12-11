#!/usr/bin/env node
/**
 * probe-texture.mjs — 各场景的纹理量（决定旋转可不可观）。
 *
 * 灰度梯度 < 2 算"无纹理"（颜色项提供不了约束）。
 * 实测：纹理越多的场景，光度 ICP 的旋转修正越好（office2 20% → 修 90%；office0 7% → 几乎不动）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadRealScene } from '../dataset-real.mjs';
const ROOT = 'space3d/data-real';
for (const sc of fs.readdirSync(ROOT).sort()) {
  if (!fs.existsSync(path.join(ROOT, sc, 'meta.json'))) continue;
  try {
    const s = loadRealScene(path.join(ROOT, sc), { gtStride: 8 });
    const w = s.w, h = s.h, g = s.gray(s.frames[0].id), d = s.depth(s.frames[0].id);
    let okD = 0, okDT = 0, flat = 0, n = 0;
    for (let y = 2; y < h - 2; y += 2) for (let x = 2; x < w - 2; x += 2) {
      const i = y * w + x;
      const m = Math.hypot((g[i + 1] - g[i - 1]) / 2, (g[i + w] - g[i - w]) / 2);
      n++; if (m < 2) flat++;
      if (!(d[i] > 0.3 && d[i] < 16)) continue;
      okD++; if (m >= 5) okDT++;
    }
    console.log(`${sc.padEnd(10)} 无纹理 ${(flat / n * 100).toFixed(0).padStart(3)}%   `
      + `有效深度里有纹理 ${(okDT / Math.max(1, okD) * 100).toFixed(0).padStart(3)}%`);
  } catch (e) { console.log(sc, '跳过'); }
}
