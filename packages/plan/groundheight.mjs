/**
 * groundheight.mjs — **地面高度场**：每格一个世界高度，允许倾斜/起伏。
 *
 * ## 为什么是"局部高度场"而不是"全局水位"（T1 的核心）
 *
 * `visual/planeprior.mjs` 的 `estimateLevelsFromTsdf` 给出的是几个**水平面**高度，
 * 它的全部适用性是"地面是一个水平面" —— MC 的地面正好是整数 y，所以能用；
 * 真实世界的地面是斜的、不平的、还带台阶，**不存在"水位"这个量**。
 *
 * 所以先验的参考面换成一张格子高度场：`Z_plane = (h(x,z) − oy)/dyf`。
 * 在 MC 上它自动把"水位读偏 8 cm"这件事消掉（每列自己定高度），
 * 在真实世界直接可用（坡道、草地起伏都只是 h 的梯度）。
 *
 * ## 来源只有两种（都要能报清楚）
 *
 * | 来源 | 函数 | 用途 |
 * |---|---|---|
 * | TSDF 的**朝上零交叉**按列取 | `heightFieldFromTsdf` | **端到端**（产品口径） |
 * | 真值方块的列顶 | `heightFieldFromBoxes` | **上界**（只用来分清"方法不行"和"高度场不准"） |
 *
 * 🔴 两者必须分开报。混在一起，数字不好就看不出是方法没用还是高度场不行。
 *
 * ## 为什么直接借 `buildWalkmap` 的列扫描
 *
 * "每列的地面"这件事 `walkmap.js` 已经做完了（朝上零交叉 + 净空 + `maxFloorJump`），
 * 而且它是全项目唯一被单测守住的那一份。再写一份扫描只会多一个会静默跑偏的地方。
 * 这里只是把它的 `floor` 换成高度场，顺带把"这列有没有数据"（NaN）保留下来。
 */

import { buildWalkmap } from './walkmap.js';

/**
 * TSDF → 地面高度场。
 *
 * @param {import('../visual/tsdf.js').Tsdf} t
 * @param {object} [o]
 * @param {number} [o.cell=0.25]        格子边长（米）。0.5 更平滑、0.25 更贴合台阶
 * @param {'lowest'|'highest'} [o.floorMode='lowest'] 一列有多个朝上表面时取哪个
 * @param {number} [o.minClearance=1.85]
 * @param {number} [o.maxFloorJump=1.5]
 * @param {number} [o.upDot=0.55]
 * @param {boolean} [o.walkableOnly=false] 只保留判成"可走"的列（默认留全部，让先验保守地多修一点）
 * @returns {{x0:number,z0:number,cell:number,nx:number,nz:number,h:Float32Array,walk:Uint8Array,floorPts:number}}
 */
export function heightFieldFromTsdf(t, o = {}) {
  const cell = o.cell ?? 0.25;
  /**
   * 🔴 **只传给了的值**。`buildWalkmap` 是 `{...WALK_DEFAULTS, ...opts}`，
   * 显式写一个 `minClearance: undefined` 会把默认值覆盖成 undefined ——
   * 于是 `ny > undefined` 恒为 false、一个零交叉都不收，整张场全空，
   * 而且**不报错**（第一次跑就是这样拿到一张全 0 的高度场）。
   */
  const wmOpts = { cell, floorMode: o.floorMode ?? 'lowest' };
  for (const k of ['minClearance', 'maxFloorJump', 'upDot']) {
    if (o[k] !== undefined) wmOpts[k] = o[k];
  }
  const wm = buildWalkmap(t, wmOpts);
  // 🔴 必须 **NaN 初始化**：Float32Array 默认是 0，而 0 是个"像样的高度"（海平面），
  //    sampleField 会把每一格空洞都当成 y=0 的地面 —— 比没有数据毒得多。
  const h = new Float32Array(wm.floor.length).fill(NaN);
  let n = 0;
  for (let i = 0; i < h.length; i++) {
    const f = wm.floor[i];
    if (!(f === f)) continue;
    if (o.walkableOnly && !wm.walk[i]) continue;
    h[i] = f; n++;
  }
  return { x0: wm.x0, z0: wm.z0, cell, nx: wm.nx, nz: wm.nz, h, walk: wm.walk, floorPts: n };
}

/**
 * 真值方块 → 地面高度场（**上界**，只用来验收）。
 *
 * 判据：每列取"最高的实心方块顶"（`y + 1`）。世界里没有悬空平台时这就是地面。
 *
 * @param {Array<{c:number[]}>} boxes `world.json`（MC 方块坐标，整数）
 * @param {{cell?:number, x0?:number,z0?:number,nx?:number,nz?:number, like?:object, yMax?:number}} [o]
 *   `like` = 另一张高度场，用来对齐格子（评测时必须对齐，否则两张图在比不同位置）
 */
export function heightFieldFromBoxes(boxes, o = {}) {
  const cell = o.cell ?? o.like?.cell ?? 0.25;
  let x0, z0, nx, nz;
  if (o.like) { ({ x0, z0, nx, nz } = o.like); }
  else {
    let bx0 = Infinity, bx1 = -Infinity, bz0 = Infinity, bz1 = -Infinity;
    for (const b of boxes) {
      const x = b.c[0], z = b.c[2];
      if (x < bx0) bx0 = x; if (x > bx1) bx1 = x;
      if (z < bz0) bz0 = z; if (z > bz1) bz1 = z;
    }
    x0 = o.x0 ?? Math.floor(bx0 / cell) * cell;
    z0 = o.z0 ?? Math.floor(bz0 / cell) * cell;
    nx = o.nx ?? (Math.ceil((bx1 + 1 - x0) / cell) + 1);
    nz = o.nz ?? (Math.ceil((bz1 + 1 - z0) / cell) + 1);
  }
  const h = new Float32Array(nx * nz).fill(NaN);
  const yMax = o.yMax ?? Infinity;
  for (const b of boxes) {
    const bx = Math.round(b.c[0]), by = Math.round(b.c[1]), bz = Math.round(b.c[2]);
    const top = by + 1;
    if (top > yMax) continue;
    const ia = Math.floor((bx - x0) / cell), ib = Math.floor((bx + 1 - 1e-9 - x0) / cell);
    const ja = Math.floor((bz - z0) / cell), jb = Math.floor((bz + 1 - 1e-9 - z0) / cell);
    for (let j = ja; j <= jb; j++) {
      if (j < 0 || j >= nz) continue;
      for (let i = ia; i <= ib; i++) {
        if (i < 0 || i >= nx) continue;
        const p = j * nx + i;
        if (!(h[p] >= top)) h[p] = top;
      }
    }
  }
  return { x0, z0, cell, nx, nz, h };
}

/** 高度场诊断：有多少格有值、高度范围、平坦度（用来一眼看出这张场可不可用）。 */
export function fieldStats(f) {
  let n = 0, lo = Infinity, hi = -Infinity;
  const vals = [];
  for (let i = 0; i < f.h.length; i++) {
    const v = f.h[i];
    if (!(v === v)) continue;
    n++; if (v < lo) lo = v; if (v > hi) hi = v;
    if (vals.length < 20000) vals.push(v);
  }
  vals.sort((a, b) => a - b);
  const med = vals.length ? vals[vals.length >> 1] : NaN;
  let mad = 0;
  if (vals.length) {
    for (const v of vals) mad += Math.abs(v - med);
    mad /= vals.length;
  }
  return {
    cells: f.nx * f.nz, filled: n, frac: +(n / Math.max(1, f.nx * f.nz)).toFixed(3),
    lo: Number.isFinite(lo) ? +lo.toFixed(3) : null,
    hi: Number.isFinite(hi) ? +hi.toFixed(3) : null,
    med: Number.isFinite(med) ? +med.toFixed(3) : null,
    mad: +mad.toFixed(3),
  };
}
