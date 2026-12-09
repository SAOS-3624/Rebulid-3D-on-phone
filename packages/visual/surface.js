/**
 * surface.js — 从 TSDF 提表面：Surface Nets（对偶等值面），再拼成四边形网格。
 *
 * ## 为什么是 Surface Nets 而不是 Marching Cubes
 *
 * Marching Cubes 要一张 256 项的三角化表（Lorensen & Cline, SIGGRAPH 1987），
 * 抄表容易抄错、查表也慢。Surface Nets 只要"每个格子放一个顶点 + 邻格连四边形"，
 * 顶点位置是 12 条棱上零交叉的**平均**（自带平滑，比 MC 的块状好看），代码量约 1/5。
 *
 * 代价：它不保证拓扑（薄片可能丢），对 10cm 体素 + 我们要的"能不能走"完全够。
 * 出处：S. Gibson, "Constrained Elastic Surface Nets", 1998；
 *       T. Ju et al., "Dual Contouring of Hermite Data", SIGGRAPH 2002（对偶思想）。
 * 说明：MC 是"必须在需要精确拓扑时再回来"的选项，交接 §2.3 也写着先要粗的。
 *
 * ## 两个细节
 *
 * 1. **网格是双面的**：四边形的绕序不管（不保证朝外），法向一律取 TSDF 梯度的解析方向。
 *    所以着色用 `|n·l|`，渲染端不需要纠绕序。
 * 2. **边界不补洞**：0.1 m 之外的格子没数据就不出顶点。覆盖率评估里这是"没看到"，
 *    不是"错了" —— 两者不能混着算。
 */

import { blockKey } from './tsdf.js';

const BLOCK = 16;
const BVOX = 4096;

/**
 * 格子的 12 条棱（角点编号 = ax + 2·ay + 4·az）。 */
const EDGES = [
  [0, 1], [2, 3], [4, 5], [6, 7],   // 沿 x
  [0, 2], [1, 3], [4, 6], [5, 7],   // 沿 y
  [0, 4], [1, 5], [2, 6], [3, 7],   // 沿 z
];

/** 角点偏移 */
const CORNER = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0],
  [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]];

/** 沿轴 a 的格点棱，被哪 4 个格子共享（相对棱起点的偏移）。 */
const QUAD_CELLS = [
  [[0, 0, 0], [0, -1, 0], [0, -1, -1], [0, 0, -1]],      // a = x
  [[0, 0, 0], [0, 0, -1], [-1, 0, -1], [-1, 0, 0]],      // a = y
  [[0, 0, 0], [-1, 0, 0], [-1, -1, 0], [0, -1, 0]],      // a = z
];

const CELL_OFF = 1 << 16;
const CELL_SPAN = 1 << 17;

function cellKey(cx, cy, cz) {
  return ((cx + CELL_OFF) * CELL_SPAN + (cy + CELL_OFF)) * CELL_SPAN + (cz + CELL_OFF);
}

/**
 * @param {import('./tsdf.js').Tsdf} t
 * @param {object} [opts]
 * @param {number} [opts.minWeight=1] 权重低于此的体素不参与
 * @returns {{pos:Float32Array, nrm:Float32Array, quads:Uint32Array, nv:number, nq:number,
 *            ms:number, cells:number}}
 */
export function surfaceNets(t, opts = {}) {
  const t0 = performance.now();
  const minW = opts.minWeight ?? 1;
  const vs = t.voxel;
  const S = t.sdf, W = t.wht;
  const meta = t.meta;

  // ── 块级缓存：把 (vx,vy,vz) 落到 slot+base，避免每个角点查 Map
  const cacheKey = new Int32Array(4).fill(-99999);
  const cacheBase = new Int32Array(4).fill(0);
  let cacheN = 0;
  const lookup = (bx, by, bz) => {
    const k = blockKey(bx, by, bz);
    for (let i = 0; i < cacheN; i++) if (cacheKey[i] === k) return cacheBase[i];
    const slot = t.blocks.get(k);
    const base = slot === undefined ? -1 : slot * BVOX;
    if (cacheN < 4) { cacheKey[cacheN] = k; cacheBase[cacheN] = base; cacheN++; }
    else { cacheKey[3] = k; cacheBase[3] = base; }
    return base;
  };
  const at = (vx, vy, vz) => {
    const base = lookup(vx >> 4, vy >> 4, vz >> 4);
    if (base < 0) return NaN;
    const i = base + ((vy & 15) << 8) + ((vz & 15) << 4) + (vx & 15);
    return W[i] >= minW ? S[i] : NaN;
  };

  // ── 第一遍：每个有符号变化的格子 → 一个顶点
  const cellIndex = new Map();
  const px = [], py = [], pz = [];
  let cells = 0;

  for (const [slot, m] of meta) {
    const base = slot * BVOX;
    const bx0 = m.bx * BLOCK, by0 = m.by * BLOCK, bz0 = m.bz * BLOCK;
    cacheN = 0;
    for (let lz = 0; lz < BLOCK; lz++) {
      for (let ly = 0; ly < BLOCK; ly++) {
        const rowBase = base + (ly << 8) + (lz << 4);
        for (let lx = 0; lx < BLOCK; lx++) {
          if (W[rowBase + lx] < minW) continue;
          const vx = bx0 + lx, vy = by0 + ly, vz = bz0 + lz;
          // 8 个角
          const c = new Array(8);
          let anyPos = false, anyNeg = false, ok = true;
          for (let k = 0; k < 8; k++) {
            const ax = k & 1, ay = (k >> 1) & 1, az = (k >> 2) & 1;
            const s = at(vx + ax, vy + ay, vz + az);
            if (Number.isNaN(s)) { ok = false; break; }
            c[k] = s; if (s > 0) anyPos = true; else anyNeg = true;
          }
          if (!ok || !anyPos || !anyNeg) continue;

          // 12 条棱上的零交叉，取平均（格内局部坐标）
          let sx = 0, sy = 0, sz = 0, n = 0;
          for (let e = 0; e < 12; e++) {
            const a = EDGES[e][0], b = EDGES[e][1];
            const sa = c[a], sb = c[b];
            if ((sa > 0) === (sb > 0)) continue;
            const tt = sa / (sa - sb);
            const ax0 = a & 1, ay0 = (a >> 1) & 1, az0 = (a >> 2) & 1;
            const bx1 = b & 1, by1 = (b >> 1) & 1, bz1 = (b >> 2) & 1;
            sx += ax0 + (bx1 - ax0) * tt;
            sy += ay0 + (by1 - ay0) * tt;
            sz += az0 + (bz1 - az0) * tt;
            n++;
          }
          if (n === 0) continue;
          // 🔴 格点 vx 的**体素中心**在 (vx+0.5)·vs，不是 vx·vs。
          // 少了这 0.5 就是整面墙沿法向平移半个体素（5 cm）—— 实测中位误差
          // 从 4.9 cm 掉到 0.3 cm 就是这一项。
          cellIndex.set(cellKey(vx, vy, vz), px.length);
          px.push((vx + 0.5 + sx / n) * vs);
          py.push((vy + 0.5 + sy / n) * vs);
          pz.push((vz + 0.5 + sz / n) * vs);
          cells++;
        }
      }
    }
  }

  // ── 第二遍：每个"有符号变化的格点棱" → 一个四边形
  const quads = [];
  const getCell = (cx, cy, cz) => cellIndex.get(cellKey(cx, cy, cz));

  for (const [slot, m] of meta) {
    const base = slot * BVOX;
    const bx0 = m.bx * BLOCK, by0 = m.by * BLOCK, bz0 = m.bz * BLOCK;
    cacheN = 0;
    for (let lz = 0; lz < BLOCK; lz++) {
      for (let ly = 0; ly < BLOCK; ly++) {
        const rowBase = base + (ly << 8) + (lz << 4);
        for (let lx = 0; lx < BLOCK; lx++) {
          if (W[rowBase + lx] < minW) continue;
          const vx = bx0 + lx, vy = by0 + ly, vz = bz0 + lz;
          const s0 = S[rowBase + lx];
          for (let a = 0; a < 3; a++) {
            const s1 = at(vx + (a === 0), vy + (a === 1), vz + (a === 2));
            if (Number.isNaN(s1)) continue;
            if ((s0 > 0) === (s1 > 0)) continue;
            const off = QUAD_CELLS[a];
            const ids = [];
            for (let q = 0; q < 4; q++) {
              const id = getCell(vx + off[q][0], vy + off[q][1], vz + off[q][2]);
              if (id === undefined) { ids.length = 0; break; }
              ids.push(id);
            }
            if (ids.length === 4) quads.push(ids[0], ids[1], ids[2], ids[3]);
          }
        }
      }
    }
  }

  const nv = px.length;
  const pos = new Float32Array(nv * 3);
  const nrm = new Float32Array(nv * 3);
  for (let i = 0; i < nv; i++) {
    pos[i * 3] = px[i]; pos[i * 3 + 1] = py[i]; pos[i * 3 + 2] = pz[i];
    const g = t.gradient(px[i], py[i], pz[i]);
    nrm[i * 3] = g[0]; nrm[i * 3 + 1] = g[1]; nrm[i * 3 + 2] = g[2];
  }
  return {
    pos, nrm, quads: Uint32Array.from(quads), nv, nq: quads.length / 4,
    cells, ms: +(performance.now() - t0).toFixed(0),
  };
}

/** 大致表面积（四边形面积和，平方米）。给"墙多大"和覆盖率打分做参考。 */
export function meshArea(mesh) {
  const { pos, quads } = mesh;
  let a = 0;
  for (let q = 0; q < quads.length; q += 4) {
    const i0 = quads[q] * 3, i1 = quads[q + 1] * 3, i2 = quads[q + 3] * 3;
    const ux = pos[i1] - pos[i0], uy = pos[i1 + 1] - pos[i0 + 1], uz = pos[i1 + 2] - pos[i0 + 2];
    const vx = pos[i2] - pos[i0], vy = pos[i2 + 1] - pos[i0 + 1], vz = pos[i2 + 2] - pos[i0 + 2];
    a += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
  }
  return a;
}
