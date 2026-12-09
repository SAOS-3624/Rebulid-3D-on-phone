#!/usr/bin/env node
/**
 * probe-change.mjs — 「世界变了，地图跟不跟得上」的量化测试。
 *
 *   node tools/probe-change.mjs                 # 默认两条都跑
 *   node tools/probe-change.mjs --carve 0       # 只跑不侵蚀
 *   node tools/probe-change.mjs --before 6      # 只看前 6 个视角（A 还在的时候）
 *
 * 数据集 `changing`：一条走廊，前一半有个方块 A（后面被挖掉），后一半冒出个方块 B。
 * 判据是**顶点落点**，不是图像：
 *   A 里的顶点数 → "幽灵还剩多少"（应该是 0）
 *   B 里的顶点数 → "新方块建出来没有"（应该接近它自己的表面积 / 体素²）
 *
 * 这条测试之所以必须存在：TSDF 只在表面 ±μ 的壳子里更新，A 被挖掉之后
 * 它那 1 m³ 体素离新表面 1 m 远，**没有任何观测能进到那里** ——
 * 不做自由空间侵蚀，幽灵墙就永远在那儿，而且任何"加权/遗忘/权重上限"都救不了。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadScene } from '../dataset.mjs';
import { Tsdf, edgeMask } from '../tsdf.js';
import { surfaceNets, meshArea } from '../surface.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(HERE, '..', 'data');
const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? d : process.argv[i + 1];
};

// 和数据源里的 CHANGE_BOXES 保持一致
const A = [0.2, 0, 3.0, 1.2, 1.0, 4.0];
const B = [2.0, 0, 8.0, 3.0, 1.0, 9.0];

const scene = loadScene(path.join(DATA, 'changing'));
const views = scene.views();
const nViews = Number(arg('before', views.length));

/**
 * 顶点是否落在盒子里。
 * 🔴 竖直方向**故意留 0.2 m 余量**：方块被挖掉之后，它底下那块地面会第一次被看见、
 * 并且应该被重建出来 —— 那些顶点是"挖掉之后正确的收益"，不是幽灵。
 * 把它们算进幽灵里会让修复看起来比实际差（实测 138 vs 12）。
 */
function inBox(v, b, pad = 0.05, yPad = 0.20) {
  return v[0] > b[0] - pad && v[0] < b[3] + pad
    && v[1] > b[1] + yPad && v[1] < b[4] - pad
    && v[2] > b[2] - pad && v[2] < b[5] + pad;
}

function run(carve) {
  const t = new Tsdf({ trunc: 0.2, carve: carve !== 0, log: () => {} });
  for (let i = 0; i < nViews; i++) {
    const v = views[i];
    const d = scene.depth(v.a.id);
    t.integrate(d, scene.w, scene.h, v.camA, {
      stride: 2, mask: edgeMask(d, scene.w, scene.h),
    });
  }
  t.prune(40);
  const m = surfaceNets(t);
  let nA = 0, nB = 0;
  for (let i = 0; i < m.nv; i++) {
    const p = [m.pos[i * 3], m.pos[i * 3 + 1], m.pos[i * 3 + 2]];
    if (inBox(p, A)) nA++;
    if (inBox(p, B)) nB++;
  }
  // B 的 5 个可见面（底面贴地看不见）面积 ≈ 1+1+1+1+1 = 5 m²，10 cm 体素 ⇒ 约 500 个顶点
  return { nA, nB, nv: m.nv, area: meshArea(m), carved: t.stats.carved ?? 0, ms: t.statsOut().lastMs };
}

console.log(`场景 changing · ${nViews} 视角 · A = 先有后挖掉 · B = 后出现`);
console.log('模式        总顶点   面积m²   A里顶点(幽灵)   B里顶点(新方块)   侵蚀次数');
for (const carve of [0, 1]) {
  const r = run(carve);
  console.log(`${carve ? '自由空间侵蚀' : '不侵蚀    '}  ${String(r.nv).padStart(6)}  `
    + `${r.area.toFixed(1).padStart(6)}  ${String(r.nA).padStart(12)}  ${String(r.nB).padStart(15)}`
    + `  ${String(r.carved).padStart(9)}`);
}
