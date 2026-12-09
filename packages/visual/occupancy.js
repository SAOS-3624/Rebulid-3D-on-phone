/**
 * occupancy.js — 三态占据栅格（自由 / 占用 / 未知），**和 TSDF 平行**、只吃深度图。
 *
 * ## 为什么必须有它（这是重建侧最缺的一块）
 *
 * TSDF 只在表面前后 ±μ 的壳子里分配体素；壳子以外**没有分配 = NaN**。
 * 而 `NaN` 在语义上是"没有观测"，可它跟"我确认这里是空的"在读的时候完全同义 ——
 * 下游（走行图 / 规划器）根本分不出这两件事。
 *
 * 现实里的后果是二选一：
 *   · 把未知当**墙** ⇒ 永远不去探索（AI 卡在墙角）；
 *   · 把未知当**能走** ⇒ 一头撞上去（真车）。
 *
 * 所以自由空间必须是**一等公民**：每条光线经过的格子记一次"空"的证据，
 * 打中表面的那一格记一次"被占"的证据，按 log-odds 累加，三态可查询。
 *
 * ## 为什么不复用 TSDF 的体素
 *
 * ① 10 cm 的自由空间要 3900 万格（一字节就是 39 MB），而且"空"的地方本来就没有表面，
 *    TSDF 那套"只在表面附近分配"的设计正好相反；
 * ② 导航对自由空间的分辨率需求比几何低一个量级（25 cm 够用），
 *    降一档分辨率换来"整片空间都能查"。
 *
 * 所以这里用**独立的一层粗栅格**（默认 25 cm），块结构照抄 tsdf.js 的哈希块
 * （16³ int8 = 4 KB/块），只有光线扫到的地方才分配。
 *
 * ## 状态判据（写死，别再调）
 *
 * `lMiss=-3` / `lHit=+4`，`l` 夹在 ±10。判据：`l ≤ -6` 算自由（两次观测），
 * `l ≥ +4` 算占用（一次观测）。**不对称是故意的** —— 一次误判"占用"只是浪费一点空间，
 * 一次误判"自由"是撞车。
 *
 * ## 别做的事
 *
 * · 别指望它替代 TSDF：它是**粗的**，几何还得靠 TSDF。
 * · 别用它算精度：25 cm 的格子算不了 5 cm 的面。
 */

import { blockKey, basisFromMatrix } from './tsdf.js';
import { basisOf } from './scene/depth.js';

const CS = 16;              // 每块 16³ 格
const BVOX = CS * CS * CS;

export const OCC_DEFAULTS = Object.freeze({
  cell: 0.25,               // 格子边长（米）。0.25 = 1/4 格方块，够走行判断
  trunc: 0.30,              // 和 TSDF 对齐：表面 ±trunc 内不算"空"
  zMin: 0.30,
  maxRange: 16.0,           // 再远的信息是负的（σ_z ∝ z²）
  stride: 4,                // 每 N 条光线取 1 条。4 @373px ≈ 12 m 处 18 cm 间距 < 格子
  lHit: 4,
  lMiss: -3,
  lClamp: 10,
  freeThresh: -6,
  occThresh: 4,
});

export const OCC_UNKNOWN = 0;
export const OCC_FREE = 1;
export const OCC_OCCUPIED = 2;

export class OccGrid {
  constructor(opts = {}) {
    const o = { ...OCC_DEFAULTS, ...opts };
    Object.assign(this, {
      cell: o.cell, trunc: o.trunc, zMin: o.zMin, maxRange: o.maxRange,
      stride: Math.max(1, o.stride | 0),
      lHit: o.lHit, lMiss: o.lMiss, lClamp: o.lClamp,
      freeThresh: o.freeThresh, occThresh: o.occThresh,
    });
    this.chunks = new Map();     // key → Int8Array(4096)
    this.stats = { frames: 0, rays: 0, marks: 0, ms: 0 };
  }

  get chunkMeters() { return this.cell * CS; }

  _arr(cx, cy, cz, create = false) {
    const k = blockKey(cx, cy, cz);
    if (k < 0) return null;
    let a = this.chunks.get(k);
    if (!a && create) this.chunks.set(k, (a = new Int8Array(BVOX)));
    return a || null;
  }

  /** 单格 log-odds。没分配 = 0（未知）。 */
  logOdds(ix, iy, iz) {
    const a = this._arr(ix >> 4, iy >> 4, iz >> 4, false);
    if (!a) return 0;
    return a[((ix & 15) << 8) | ((iy & 15) << 4) | (iz & 15)];
  }

  _add(ix, iy, iz, dl) {
    const cx = ix >> 4, cy = iy >> 4, cz = iz >> 4;
    const a = this._arr(cx, cy, cz, true);
    if (!a) return;
    const i = ((ix & 15) << 8) | ((iy & 15) << 4) | (iz & 15);
    let v = a[i] + dl;
    if (v > this.lClamp) v = this.lClamp;
    else if (v < -this.lClamp) v = -this.lClamp;
    a[i] = v;
  }

  /** 世界坐标 → 三态。 */
  state(x, y, z) {
    const l = this.logOdds(Math.floor(x / this.cell), Math.floor(y / this.cell), Math.floor(z / this.cell));
    if (l >= this.occThresh) return OCC_OCCUPIED;
    if (l <= this.freeThresh) return OCC_FREE;
    return OCC_UNKNOWN;
  }

  /**
   * 一帧深度 → 自由/占用证据。
   *
   * 光线从相机出发，`[zMin, Z-trunc]` 这一段经过的格子记 `lMiss`，
   * `Z + cell/2` 处那一格记 `lHit`（往里偏半格，避免把表面正中判成"空"）。
   *
   * 光线方向约定和 `tsdf.js` 完全一致：`d = uu·right + vv·up + fwd`，`|d·fwd| = 1`，
   * 所以参数 `t` 就是**前向深度**；真实距离 = `t·|d|`。
   */
  integrate(depth, w, h, cam, opts = {}) {
    const t0 = performance.now();
    const { fwd, right, up } = cam.basis
      ? basisFromMatrix(cam.basis)
      : basisOf(cam.yaw, cam.pitch);
    const ox = cam.pos[0], oy = cam.pos[1], oz = cam.pos[2];
    const f = cam.f, cx = cam.cx, cy = cam.cy;
    const cs = this.cell, inv = 1 / cs;
    const stride = Math.max(1, opts.stride ?? this.stride);
    const mask = opts.mask || null;
    const zMin = this.zMin, zMax = opts.maxRange ?? this.maxRange;
    const trunc = opts.trunc ?? this.trunc;
    let rays = 0, marks = 0;

    for (let v = 0; v < h; v += stride) {
      const vv = (cy - v) / f;
      const row = v * w;
      for (let u = 0; u < w; u += stride) {
        const i = row + u;
        if (mask && mask[i]) continue;
        const Z = depth[i];
        if (!(Z >= zMin && Z <= zMax)) continue;
        rays++;

        const uu = (u - cx) / f;
        let dx = uu * right[0] + vv * up[0] + fwd[0];
        let dy = uu * right[1] + vv * up[1] + fwd[1];
        let dz = uu * right[2] + vv * up[2] + fwd[2];
        const L = Math.hypot(dx, dy, dz);
        dx /= L; dy /= L; dz /= L;              // 单位方向

        const T = Z * L;                        // 到表面的**真实**距离
        const tFree = T - trunc;                // 这段算"空"
        if (tFree <= 0) continue;

        // ── Amanatides-Woo：从相机所在格开始逐格走
        const px = ox * inv, py = oy * inv, pz = oz * inv;
        let ix = Math.floor(px), iy = Math.floor(py), iz = Math.floor(pz);
        const stepX = dx > 0 ? 1 : -1, stepY = dy > 0 ? 1 : -1, stepZ = dz > 0 ? 1 : -1;
        const adx = Math.abs(dx), ady = Math.abs(dy), adz = Math.abs(dz);
        const tdx = adx > 1e-9 ? cs / adx : Infinity;
        const tdy = ady > 1e-9 ? cs / ady : Infinity;
        const tdz = adz > 1e-9 ? cs / adz : Infinity;
        let tmx = adx > 1e-9 ? ((stepX > 0 ? ix + 1 - px : px - ix) * cs) / adx : Infinity;
        let tmy = ady > 1e-9 ? ((stepY > 0 ? iy + 1 - py : py - iy) * cs) / ady : Infinity;
        let tmz = adz > 1e-9 ? ((stepZ > 0 ? iz + 1 - pz : pz - iz) * cs) / adz : Infinity;
        if (tmx < 0) tmx = 0;
        if (tmy < 0) tmy = 0;
        if (tmz < 0) tmz = 0;

        for (let guard = 0; guard < 4096; guard++) {
          const tm = tmx < tmy ? (tmx < tmz ? tmx : tmz) : (tmy < tmz ? tmy : tmz);
          if (!(tm <= tFree)) break;
          this._add(ix, iy, iz, this.lMiss);
          marks++;
          if (tm === tmx) { ix += stepX; tmx += tdx; }
          else if (tm === tmy) { iy += stepY; tmy += tdy; }
          else { iz += stepZ; tmz += tdz; }
        }

        // ── 表面那一格：往里偏半格，别把面正中算成空
        const th = T + cs * 0.5;
        this._add(Math.floor((ox + dx * th) * inv), Math.floor((oy + dy * th) * inv),
          Math.floor((oz + dz * th) * inv), this.lHit);
        marks++;
      }
    }

    const ms = performance.now() - t0;
    this.stats.frames++;
    this.stats.rays += rays;
    this.stats.marks += marks;
    this.stats.ms += ms;
    this.lastMs = ms;
    return { rays, marks, ms };
  }

  /**
   * 遍历所有**非零**格子（世界坐标 + log-odds）。验收和调试都从这里走，
   * 免得各处自己拼 chunk/局部索引 —— 那套下标错了不会报错，只会静默少一半数据。
   */
  forEachCell(fn) {
    const cs = this.cell;
    for (const [k, a] of this.chunks) {
      // 反解 chunk 坐标：和 blockKey 同一套编码
      const z = (k % 1024) - 512;
      const y = (Math.floor(k / 1024) % 1024) - 512;
      const x = Math.floor(k / 1024 / 1024) - 512;
      if (x < -512 || y < -512 || z < -512) continue;
      for (let i = 0; i < BVOX; i++) {
        const l = a[i];
        if (l === 0) continue;
        const lx = (i >> 8) & 15, ly = (i >> 4) & 15, lz = i & 15;
        fn((x * CS + lx) * cs, (y * CS + ly) * cs, (z * CS + lz) * cs, l);
      }
    }
  }
  /** 统计（也用于汇总行/JSON）。 */
  statsOut() {
    let cells = 0;
    for (const a of this.chunks.values()) {
      for (let i = 0; i < BVOX; i++) if (a[i] !== 0) cells++;
    }
    const bytes = this.chunks.size * BVOX;
    return {
      cell: this.cell, chunks: this.chunks.size, touchedCells: cells,
      mib: +(bytes / 2 ** 20).toFixed(2),
      frames: this.stats.frames, rays: this.stats.rays, marks: this.stats.marks,
      msTotal: +this.stats.ms.toFixed(1),
      msPerFrame: +(this.stats.ms / Math.max(1, this.stats.frames)).toFixed(2),
    };
  }
}
