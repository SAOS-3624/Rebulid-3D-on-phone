/**
 * steps/walkplan.mjs — **几何出口（规划侧）**：TSDF → 走行图 → 连通块 → A*。
 *
 * 从 `packages/visual/steps/map.mjs` 搬过来的（2026-12-04 重排）。
 * 为什么在规划包里：它问的是"**这块地方能不能走过去**"，不是"表面建得准不准"。
 * 视觉包不该知道"走"这件事，所以这一半必须住在这儿。
 *
 * A* 的起点/终点取**相机自己站过的位置**，不是"两个最远的可走格"——
 * 后者经常横跨一段断掉的地面，失败只能说明地面没建全，说明不了路通不通。
 */

import {
  buildWalkmap, astar, walkmapImage, cellOf, snapToWalkable, components, snapInComponent, seedWalkable,
} from '../walkmap.js';

/**
 * 走行图 + A*。
 *
 * A* 的起点/终点取**相机自己站过的位置**，不是"两个最远的可走格"——
 * 后者经常横跨一段断掉的地面，失败只能说明地面没建全，说明不了路通不通。
 */
export function walkPlan(tsdf, views, nViews, opts = {}) {
  const wm = buildWalkmap(tsdf, { cell: opts.walkCell });
  // 只保留从相机站过的位置走得到的可走区 —— 见 walkmap.js::seedWalkable。
  // 不做这一步，森林里树冠会被当成地面，走行图碎成两三百块。
  const seedStat = opts.walkSeed
    ? seedWalkable(wm, views.map((v) => ({ x: v.a.pos[0], z: v.a.pos[2], y: v.a.pos[1] })))
    : null;

  const img = walkmapImage(wm);
  const s0 = views[0].a.pos;
  let s1 = views[nViews - 1].a.pos, s1d = Infinity;
  if (opts.goalNearest) {
    for (let i = 1; i < nViews; i++) {
      const p = views[i].a.pos;
      const d = Math.hypot(p[0] - s0[0], p[2] - s0[2]);
      if (d > 0.5 && d < s1d) { s1d = d; s1 = p; }
    }
  }
  const comp = components(wm);
  let sc0 = snapToWalkable(wm, s0[0], s0[2]);
  // 🔴 起点别落在孤岛上。阈值 50%：自然地形有 200+ 个连通块，
  //    5% 的门槛拦不住"起点落在一个 43 格的碎口袋里"（43/632 = 6.8% 就放过了）。
  //    规划器该回答的是"能不能在**主自由区**里走过去"，那就显式落到最大块上。
  if (sc0 >= 0 && comp.sizes[comp.labels[sc0]] < comp.sizes[comp.big] * 0.5) {
    const alt = snapInComponent(wm, comp.labels, comp.big, s0[0], s0[2]);
    if (alt >= 0) sc0 = alt;
  }
  const lab = sc0 >= 0 ? comp.labels[sc0] : -1;
  // 起始吸附距离：起点离主自由区有多远（多远才算"根本没有自由空间"）
  const startMiss = sc0 >= 0
    ? +Math.hypot(wm.x0 + (sc0 % wm.nx) * wm.cell - s0[0],
      wm.z0 + ((sc0 / wm.nx) | 0) * wm.cell - s0[2]).toFixed(2)
    : -1;
  const gc = lab >= 0 ? snapInComponent(wm, comp.labels, lab, s1[0], s1[2]) : -1;

  let aw = null;
  if (lab >= 0 && gc >= 0) {
    const gx = wm.x0 + (gc % wm.nx) * wm.cell, gz = wm.z0 + ((gc / wm.nx) | 0) * wm.cell;
    const r = astar(wm, [s0[0], s0[2]], [gx, gz]);
    if (r) {
      aw = {
        length: +r.length.toFixed(2),
        componentCells: comp.sizes[lab],
        bigCells: comp.sizes[comp.big],
        goalMiss: +Math.hypot(gx - s1[0], gz - s1[2]).toFixed(2),
        straight: +Math.hypot(s1[0] - s0[0], s1[2] - s0[2]).toFixed(2),
        startMiss,
      };
      for (const p of r.path) {                          // 画路径
        const i = cellOf(wm, p.x, p.z);
        if (i < 0) continue;
        for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
          const x = (i % wm.nx) + dx, z = ((i / wm.nx) | 0) + dz;
          if (x < 0 || z < 0 || x >= wm.nx || z >= wm.nz) continue;
          const o = (z * wm.nx + x) * 3;
          img.rgb[o] = 255; img.rgb[o + 1] = 245; img.rgb[o + 2] = 90;
        }
      }
    }
  }
  wm.comp = { n: comp.n, startCells: lab >= 0 ? comp.sizes[lab] : 0, bigCells: comp.sizes[comp.big], seed: seedStat };
  return { wm, aw, img };
}
