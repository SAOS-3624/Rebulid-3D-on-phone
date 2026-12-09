/**
 * groundprior.mjs — 用**语义地面掩膜**把地面像素拉回地面。
 *
 * ## 两种参考面（2026-12-03 起）
 *
 * | 模式 | 参考 | 能表达 | 用在哪 |
 * |---|---|---|---|
 * | `levels` | 几个**水平面**高度（世界 y） | 台阶、楼层 | MC 这种整数 y 的世界；合成场景 |
 * | `field`  | 一张**地面高度场**（每格一个高度） | 斜坡、起伏、没有整数高度 | **真实世界**（`docs/接现实-20261203.md` T1） |
 *
 * 为什么必须加 `field`：`levels` 的前提是"地面是一个水平面"。真实地面是斜的、
 * 不平的、根本没有"水位"这个东西；MC 里为了把 8 cm 的水位误差消掉花的那些时间，
 * 换到真实相机上一分钱都不值。高度场对两者是同一套代码：MC 上等价于"每列自己定高度"，
 * 顺带把那 8 cm 消掉。
 *
 * ## 为什么这个先验值得做（物理账）
 *
 * 地面上一个像素的深度是被几何锁死的：`Z = (h(x,z) − oy)/dyf`。
 * SGM 在掠射地面上的误差是 `σ_z ∝ Z²/sinθ` 且**空间相关**（一整块一起错），
 * 单靠自身无从纠正；加上"这个像素在地面上" + "这里的地面高度是 h" 两个条件，
 * 误差只剩高度场本身的精度（毫米~厘米级）。
 *
 * ## 三条保守规则（都是实测踩出来的）
 *
 * 1. **只动 mask=1 的像素** —— mask 之外一个都不碰，宁可少修不可修坏。
 * 2. **参考面从图里读**（TSDF 的朝上零交叉），不从单帧深度估
 *    （单帧估出来的水位偏 6 cm，会把好像素弄坏）。
 * 3. **位移超过 `maxShift` 的不动** —— 那不是"深度小误差"，是另一个物体的深度，
 *    硬拉过去会在物体和地面之间造出一层假面。
 */

import { basisOfCam } from './scene/depth.js';

/**
 * 高度场取一格：返回世界高度（NaN = 这一格没数据）。
 * 洞用"最近有效格"兜底（见 `fillR`）。
 *
 * @param {{x0:number,z0:number,cell:number,nx:number,nz:number,h:Float32Array}} f
 * @param {number} x @param {number} z 世界坐标
 * @param {number} [fillR=2] 搜索半径（格）。0 = 不兜底
 * @returns {{h:number, d:number}} `d` = 用了几格外的值（0 = 本格）
 */
export function sampleField(f, x, z, fillR = 2) {
  const ix = Math.floor((x - f.x0) / f.cell);
  const iz = Math.floor((z - f.z0) / f.cell);
  if (ix >= 0 && iz >= 0 && ix < f.nx && iz < f.nz) {
    const v = f.h[iz * f.nx + ix];
    if (v === v) return { h: v, d: 0 };
  }
  // 洞兜底：环形搜索最近的有效格
  for (let r = 1; r <= fillR; r++) {
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const jx = ix + dx, jz = iz + dz;
        if (jx < 0 || jz < 0 || jx >= f.nx || jz >= f.nz) continue;
        const v = f.h[jz * f.nx + jx];
        if (v === v) return { h: v, d: r };
      }
    }
  }
  return { h: NaN, d: Infinity };
}

/**
 * @param {Float32Array} depth 前向深度（米），无效 NaN
 * @param {number} w @param {number} h
 * @param {{pos:number[],yaw:number,pitch:number,f:number,cx:number,cy:number,basis?:number[][]}} cam
 * @param {Uint8Array|null} groundMask 1 = 地面（可以为 null，那就什么都不做）
 * @param {number[]|{x0:number,z0:number,cell:number,nx:number,nz:number,h:Float32Array}|null} ref
 *   `number[]` = 水位列表；带 `h` 的对象 = 高度场（见文件头）
 * @param {object} [o]
 * @param {number} [o.maxPickM=1.2]  与参考面差太多就不认（多水位 / 高度场用错了格子）
 * @param {number} [o.maxShift=1.2]  改动量上限（米）
 * @param {number} [o.minShift=0.02] 改动量小于它就不动（本来就跟参考面一致）
 * @param {number} [o.zMax=16]
 * @param {number} [o.fillR=2]       高度场的洞搜索半径（格）
 * @param {boolean} [o.refine=true]  高度场：按修正后的落点再取一次高度（斜面上必需）
 * @returns {{depth:Float32Array, stats:object}}
 */
export function applyGroundPrior(depth, w, h, cam, groundMask, ref, o = {}) {
  const maxPick = o.maxPickM ?? 1.2;
  const maxShift = o.maxShift ?? 1.2;
  const minShift = o.minShift ?? 0.02;
  const zMax = o.zMax ?? 16;
  const fillR = o.fillR ?? 2;
  const refine = o.refine !== false;

  const out = new Float32Array(depth);
  const field = ref && !Array.isArray(ref) && ref.h ? ref : null;
  const levels = field ? null : ref;
  if (!groundMask || (!field && (!levels || !levels.length))) {
    return { depth: out, stats: { applied: false, levels: levels ?? [], snapped: 0 } };
  }
  const { fwd, right, up } = basisOfCam(cam);

  const ox = cam.pos[0], oy = cam.pos[1], oz = cam.pos[2];
  const { f, cx, cy } = cam;
  let cand = 0, snapped = 0, agree = 0, picked = 0, sumShift = 0, maxShiftSeen = 0;
  let noRef = 0, fromNeighbor = 0;
  const usedLevel = levels ? new Array(levels.length).fill(0) : null;

  for (let v = 0; v < h; v++) {
    const vv = (cy - v) / f;
    const row = v * w;
    for (let u = 0; u < w; u++) {
      const i = row + u;
      if (!groundMask[i]) continue;
      const Z = depth[i];
      if (!(Z > 0.3 && Z <= zMax)) continue;
      cand++;
      const uu = (u - cx) / f;
      // 前向深度为 1 时这个像素的位移变化率
      const dyf = uu * right[1] + vv * up[1] + fwd[1];
      if (Math.abs(dyf) < 0.05) continue;        // 平视地平线附近，平面方程病态
      const y = oy + dyf * Z;                    // 当前深度给出的世界 y

      let Zp;
      if (field) {
        const dxf = uu * right[0] + vv * up[0] + fwd[0];
        const dzf = uu * right[2] + vv * up[2] + fwd[2];
        // 落点 (x,z)：深度有误差时这个点会偏，但对地面像素只偏 1~2 格
        let s = sampleField(field, ox + dxf * Z, oz + dzf * Z, fillR);
        if (!(s.h === s.h)) { noRef++; continue; }
        if (Math.abs(y - s.h) > maxPick) continue;
        Zp = (s.h - oy) / dyf;
        if (!(Zp > 0.3 && Zp <= zMax)) continue;
        // 斜面上按修正后的落点再取一次（一次迭代就够）
        if (refine) {
          const s2 = sampleField(field, ox + dxf * Zp, oz + dzf * Zp, fillR);
          if (s2.h === s2.h && Math.abs(s2.h - s.h) > 1e-4) { s = s2; Zp = (s.h - oy) / dyf; }
          if (!(Zp > 0.3 && Zp <= zMax)) continue;
        }
        picked++;
        if (s.d > 0) fromNeighbor++;
      } else {
        // 在已知水位里挑一个最接近的（**只用来在多个已知水位里选**，不参与"是不是地面"）
        let best = -1, bestD = maxPick;
        for (let k = 0; k < levels.length; k++) {
          const d = Math.abs(y - levels[k]);
          if (d < bestD) { bestD = d; best = k; }
        }
        if (best < 0) continue;
        picked++;
        Zp = (levels[best] - oy) / dyf;
        if (!(Zp > 0.3 && Zp <= zMax)) continue;
        usedLevel[best]++;
      }

      const dZ = Math.abs(Zp - Z);
      if (dZ < minShift) { agree++; continue; }
      if (dZ > maxShift) continue;
      out[i] = Zp;
      snapped++; sumShift += dZ;
      if (dZ > maxShiftSeen) maxShiftSeen = dZ;
    }
  }
  return {
    depth: out,
    stats: {
      applied: true,
      mode: field ? 'field' : 'levels',
      levels: levels ? levels.map((v) => +v.toFixed(3)) : undefined,
      fieldCell: field ? field.cell : undefined,
      cand, picked, snapped, agree, usedLevel, noRef, fromNeighbor,
      meanShift: snapped ? +(sumShift / snapped).toFixed(3) : 0,
      maxShift: +maxShiftSeen.toFixed(3),
      frac: cand ? +(snapped / cand).toFixed(4) : 0,
    },
  };
}
