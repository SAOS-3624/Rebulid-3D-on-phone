#!/usr/bin/env node
/**
 * probe-rescan.mjs — **"多扫几遍有用吗"**。
 *
 * ## 必须先排除的混淆
 *
 * 直接比"40 帧 vs 100 帧"的覆盖率是**错的**：帧多了，覆盖的是**更多区域**，
 * 涨了也不能说明"反复观测同一块地方让误差被平均"。这两件事完全不同。
 *
 * 所以这里**固定评估区域** = 只用前 `base` 帧能看到的真值表面点，
 * 然后拿 40 / 60 / 80 / 100 帧建出来的地图去比这**同一块区域**。
 * 区域不变、观测变多 —— 这才是"多扫"的净效果。
 *
 * ## 判读
 *
 * | 现象 | 结论 |
 * |---|---|
 * | 覆盖率随帧数明显上升 | 多视角观测有效，误差里**随机成分**可被平均 |
 * | 基本不动 | 误差是**系统性**的（尺度偏、模型偏），多扫只是把错的建得更实 |
 *
 * ## 注意 Replica 没有回环
 *
 * 它是单程轨迹，所以**测不了"走回去再扫一遍"**。这里测的是"同一表面被更多不同
 * 视角看到"，是多帧融合的上限估计 —— 真正的重复扫描只会比这个更差（同视角 = 同误差）。
 *
 * 用法：
 *   node packages/visual/tools/probe-rescan.mjs office0 40 40,60,80,100
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRealScene, camOfFrame } from '../dataset-real.mjs';
import { surfaceNets } from '../surface.js';
import { PointGT, pointsFromFrame } from '../pointgt.mjs';
import { runMonoStitch } from '../mono-pipeline.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', 'space3d');

const scene = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'office0';
const base = Number(process.argv[3] ?? 40);
const list = (process.argv[4] ?? '40,60,80,100').split(',').map(Number);
const res = 600;

const s = loadRealScene(path.join(ROOT, 'data-real', scene), { gtStride: 5 });
let w = s.w, h = s.h;
while (res * 2 <= w) { w >>= 1; h >>= 1; }

// ── 固定评估区域：只有前 base 帧能看到的真值表面 ──
const pts = [];
for (let i = 0; i < base; i++) {
  pts.push(pointsFromFrame(s.depth(s.frames[i].id), s.w, s.h, camOfFrame(s.frames[i], s.meta),
    { stride: 10, zMax: 16 }).pos);
}
let n = 0;
for (const a of pts) n += a.length;
const all = new Float32Array(n);
let off = 0;
for (const a of pts) { all.set(a, off); off += a.length; }
const gt = new PointGT({ pos: all, cell: 0.05 });
console.log(`${scene}  评估区域 = 前 ${base} 帧可见的真值表面（${gt.n} 点）\n`);

console.log('帧数   顶点     5cm    10cm    20cm    30cm   50cm   耗时');
for (const frames of list) {
  if (frames > s.frames.length) continue;
  const t0 = Date.now();
  const r = runMonoStitch(s, path.join(ROOT, 'data-mono-raw', scene), { res, frames });
  const ms = Date.now() - t0;
  const m = surfaceNets(r.tsdf, { step: 2 });
  const mg = new PointGT({ pos: m.pos, cell: 0.05 });
  const ds = new Float32Array(gt.n);
  for (let i = 0; i < gt.n; i++) {
    ds[i] = mg.distance(gt.pos[i * 3], gt.pos[i * 3 + 1], gt.pos[i * 3 + 2], { maxSearch: 1.0 }).d;
  }
  const cov = (tol) => {
    let c = 0;
    for (let i = 0; i < gt.n; i++) if (ds[i] <= tol) c++;
    return c / gt.n;
  };
  console.log(
    `${String(frames).padStart(4)}  ${String(m.pos.length / 3).padStart(7)}  `
    + [0.05, 0.10, 0.20, 0.30, 0.50].map((t) => `${(cov(t) * 100).toFixed(1)}%`.padStart(7)).join('')
    + `  ${(ms / 1000).toFixed(0)}s`,
  );
}

console.log('\n判读：同一块区域、观测变多，覆盖率若基本不动 ⇒ 误差是系统性的，多扫救不了。');
