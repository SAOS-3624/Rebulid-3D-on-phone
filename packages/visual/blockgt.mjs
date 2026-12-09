/**
 * mc/blockgt.mjs — 当世界是**自然地形**时用的真值：直接以大网格代替盒子列表。
 *
 * ## 为什么不能直接用 `gt.js::GT`
 *
 * `GT.distance()` 是"遍历所有盒子取最小"。自己搭的房间只有 ~800 个方块，无所谓；
 * 一片 32×32 的自然地形光**表面**方块就有 1 万上下（草皮、树叶、斜坡、水面），
 * 每个重建顶点扫 1 万次 ⇒ 4 万顶点 × 1 万 = 4 亿次盒测，单场景十几秒，
 * 而且我们要跑的是一整张消融表。
 *
 * 这里利用一个旧 `GT` 没用上的事实：**所有盒子都是整数格上的单位立方体**。
 * 于是"点到并集表面的距离"可以在格子上做**环形搜索**：
 *  - 点所在格若是实心 → 点在实体内部，语义与 `GT` 一致（到包含它的立方体面的最小距离）；
 *  - 否则最近实心格一定在 `k−1 < 当前最优` 的环内，环长到就停 —— **精确，不是近似**。
 *
 * 对外接口和 `GT` 一模一样（`distance / inside / bounds / surfaceSamples / raycast`），
 * 所以 `measure.mjs` / `step1.mjs` 一行不用改。`dataset.mjs` 按 `meta.gtKind` 选实现。
 */

const K = (x, y, z) => `${x},${y},${z}`;

/** 点到单位格 [x,x+1]³ 的欧氏距离（点在内部时返回 0）。 */
function distToCell(x, y, z, px, py, pz) {
  const dx = px < x ? x - px : (px > x + 1 ? px - x - 1 : 0);
  const dy = py < y ? y - py : (py > y + 1 ? py - y - 1 : 0);
  const dz = pz < z ? z - pz : (pz > z + 1 ? pz - z - 1 : 0);
  return (dx || dy || dz) ? Math.hypot(dx, dy, dz) : 0;
}

export class BlockGT {
  /**
   * @param {Iterable<string>} cells `"x,y,z"`（整数格）
   * @param {Map<string,string>} [names] 可选，只用于 `surfaceSamples` 报材质
   */
  constructor(cells, names = null) {
    this.set = new Set(cells);
    this.names = names;
    this.n = this.set.size;
  }

  /** 从 `world.json`（`[{c:[x,y,z,x+1,y+1,z+1],t}]`）建，和 `GT.fromFile` 同一个输入格式。 */
  static fromBoxes(boxes) {
    const cells = new Set();
    const names = new Map();
    for (const b of boxes) {
      const x = b.c[0], y = b.c[1], z = b.c[2];
      cells.add(K(x, y, z));
      if (b.t) names.set(K(x, y, z), b.t);
    }
    return new BlockGT(cells, names);
  }

  has(x, y, z) { return this.set.has(K(x, y, z)); }

  bounds() {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const k of this.set) {
      const [x, y, z] = k.split(',').map(Number);
      const c = [x, y, z], d = [x + 1, y + 1, z + 1];
      for (let i = 0; i < 3; i++) {
        if (c[i] < lo[i]) lo[i] = c[i];
        if (d[i] > hi[i]) hi[i] = d[i];
      }
    }
    return { lo, hi };
  }

  inside(x, y, z, eps = 1e-6) {
    const cx = Math.floor(x), cy = Math.floor(y), cz = Math.floor(z);
    if (!this.set.has(K(cx, cy, cz))) return false;
    // 与 `GT.inside` 一致：**边界算外面**。差这一点会让 `insideSolid` 那栏虚高
    // （重建顶点本来就落在面上，全被算成"长进实体里"）。
    return x > cx + eps && x < cx + 1 - eps
      && y > cy + eps && y < cy + 1 - eps
      && z > cz + eps && z < cz + 1 - eps;
  }

  /**
   * 点到并集表面的距离。
   * @returns {{d:number, inside:boolean}}
   */
  distance(x, y, z) {
    const cx = Math.floor(x), cy = Math.floor(y), cz = Math.floor(z);
    // ① 在实体里：最近表面 = 包含它的那些立方体里最薄的那一面（与 GT 语义一致）
    if (this.set.has(K(cx, cy, cz))) {
      const thin = Math.min(x - cx, cx + 1 - x, y - cy, cy + 1 - y, z - cz, cz + 1 - z);
      return { d: thin, inside: thin > 1e-6 };
    }
    // ② 在空处：环形扩张。环 k 里任何格到点至少 (k−1) 远，所以 k−1 ≥ best 就能停。
    let best = Infinity;
    for (let k = 0; k <= 12; k++) {
      if (k > 0 && k - 1 >= best) break;
      for (let dx = -k; dx <= k; dx++) {
        for (let dy = -k; dy <= k; dy++) {
          for (let dz = -k; dz <= k; dz++) {
            // 只扫环（切比雪夫距离恰好 = k）
            const m = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz));
            if (m !== k) continue;
            if (!this.set.has(K(cx + dx, cy + dy, cz + dz))) continue;
            const d = distToCell(cx + dx, cy + dy, cz + dz, x, y, z);
            if (d < best) best = d;
          }
        }
      }
    }
    return { d: best, inside: false };
  }

  /** 射线最近命中（整数格 DDA）。自然地形不需要它，留给寻路真值用。 */
  raycast(ox, oy, oz, dx, dy, dz, maxT = 1e9) {
    let ix = Math.floor(ox), iy = Math.floor(oy), iz = Math.floor(oz);
    const sx = dx > 0 ? 1 : -1, sy = dy > 0 ? 1 : -1, sz = dz > 0 ? 1 : -1;
    const adx = Math.abs(dx), ady = Math.abs(dy), adz = Math.abs(dz);
    let tx = adx > 1e-9 ? ((sx > 0 ? ix + 1 - ox : ox - ix) / adx) : Infinity;
    let ty = ady > 1e-9 ? ((sy > 0 ? iy + 1 - oy : oy - iy) / ady) : Infinity;
    let tz = adz > 1e-9 ? ((sz > 0 ? iz + 1 - oz : oz - iz) / adz) : Infinity;
    const ddx = adx > 1e-9 ? 1 / adx : Infinity;
    const ddy = ady > 1e-9 ? 1 / ady : Infinity;
    const ddz = adz > 1e-9 ? 1 / adz : Infinity;
    let t = 0, guard = 0;
    while (t <= maxT && guard++ < 4096) {
      const k = K(ix, iy, iz);
      if (this.set.has(k)) return { i: k, t };
      if (tx <= ty && tx <= tz) { t = tx; tx += ddx; ix += sx; }
      else if (ty <= tz) { t = ty; ty += ddy; iy += sy; }
      else { t = tz; tz += ddz; iz += sz; }
    }
    return { i: null, t: Infinity };
  }

  /**
   * GT 表面采样（剔除内部面）。语义与 `GT.surfaceSamples` 一致：
   * 六个面里，邻居不是实心的那些才是表面。
   */
  surfaceSamples(step = 0.06) {
    const P = [], N = [];
    const n1 = Math.max(1, Math.round(1 / step));
    for (const k of this.set) {
      const [x, y, z] = k.split(',').map(Number);
      for (let axis = 0; axis < 3; axis++) {
        for (const upper of [false, true]) {
          const nb = [x, y, z];
          nb[axis] += upper ? 1 : -1;
          if (this.set.has(K(nb[0], nb[1], nb[2]))) continue;      // 内部面
          const plane = upper ? [x, y, z][axis] + 1 : [x, y, z][axis];
          const f1 = (axis + 1) % 3, f2 = (axis + 2) % 3;
          const o = [x, y, z];
          const sgn = upper ? 1 : -1;
          for (let u = 0; u < n1; u++) {
            for (let v = 0; v < n1; v++) {
              const p = [0, 0, 0];
              p[axis] = plane;
              p[f1] = o[f1] + (u + 0.5) / n1;
              p[f2] = o[f2] + (v + 0.5) / n1;
              P.push(p[0], p[1], p[2]);
              const n = [0, 0, 0]; n[axis] = sgn;
              N.push(n[0], n[1], n[2]);
            }
          }
        }
      }
    }
    return { pos: Float32Array.from(P), nrm: Float32Array.from(N), n: P.length / 3 };
  }
}
