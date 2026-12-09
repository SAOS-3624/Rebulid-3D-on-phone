/**
 * tsdf.js — 截断符号距离场（TSDF），块哈希 + 滚动窗口。零依赖（只用 node:fs 存取盘）。
 *
 * ## 为什么是 TSDF（不是点云，也不是 NeRF/3DGS）
 *
 * 只有 TSDF 同时给三样东西：**去噪的表面**（沿光线平均掉了深度噪声）、
 * **可查询的距离场**（第 2 步的规划器要吃 ESDF）、**可增量更新**（边走边建）。
 * 点云三个都给不了；NeRF/3DGS 的产出是"给人看的"，不是"能查询的几何"。
 *
 * ## 算法来源（抄公式，没抄代码）
 *
 * 1. **TSDF 融合**：B. Curless, M. Levoy, "A Volumetric Method for Building Complex
 *    Models from Range Images", SIGGRAPH 1996；工程化（沿光线步进、μ 取值、加权平均）
 *    见 Newcombe et al., "KinectFusion", ISMAR 2011, DOI 10.1109/ISMAR.2011.6092378。
 *    本文件用 `s = clamp(dist/μ, -1, 1)`、`s = (s·w + s'·w')/(w + w')`、`w ≤ wMax`。
 *    没用它的帧到模型 ICP —— 我们的位姿是外给的。
 * 2. **块哈希**：M. Nießner et al., "Real-time 3D Reconstruction at Scale using Voxel
 *    Hashing", TOG 32(6) 2013, DOI 10.1145/2508363.2508374。
 *    16³ 体素一块，只分配光线真的贴近表面的块；块 key 打包成一个整数（不产生字符串）。
 * 3. **体素级光线遍历**：Amanatides & Woo, "A Fast Voxel Traversal Algorithm for Ray
 *    Tracing", EG 1987。每根光线每个体素**只访问一次** —— 用 0.5 体素步进重复更新会让
 *    近处体素在一帧里被加两次权，那是系统性偏差，不是小误差。
 *
 * ## 三个写死的约定
 *
 * 1. **体素 10 cm**。不是品味，是账：5cm 做 100m³ 全密是 24 GB；10cm 只存表面块约 40 MB，
 *    而门宽 80cm 这个尺度上 10cm 体素够用。见交接 §2.2 的表。
 * 2. **符号**：`s > 0` = 空（在表面之前），`s < 0` = 实体（表面之后）。
 *    零交叉就是表面，梯度方向朝外。
 * 3. **坐标是机器人起点的局部系**（米，y 向上，与 MC 一致），不是经纬度也不是 MC 世界坐标。
 *    100m 立方做成跟着机器人走的滚动窗口；出窗的块按"最久没看到"淘汰，**淘汰会打日志**。
 *
 * ## 内存账
 *
 * 一块 = 16³ = 4096 体素：sdf Int16（归一化 ±1 → ±32767，约 12 µm 分辨率）8 KB
 * + 权重 Uint8 4 KB = 12 KB/块。4000 块 = 48 MB，这就是硬上限。
 * 用一块大 TypedArray 做池 + 空闲链表，避免每块一个 ArrayBuffer 的 GC 抖动。
 */

import fs from 'node:fs';
import { basisOf } from './scene/depth.js';

/**
 * 3×3 矩阵（**列** = [right up fwd]）→ 三轴向量。
 * 给整流后的立体对用：那种朝向一般带一点滚转，`(yaw,pitch)` 表达不了。
 */
export function basisFromMatrix(M) {
  return {
    right: [M[0][0], M[1][0], M[2][0]],
    up: [M[0][1], M[1][1], M[2][1]],
    fwd: [M[0][2], M[1][2], M[2][2]],
  };
}

const BLOCK = 16;
const BVOX = BLOCK * BLOCK * BLOCK;
const KEY_OFF = 512;
const KEY_SPAN = 1024;

/** 块坐标 → 整数 key。越界返回 -1（±512 块 = ±819 m @10cm 体素）。 */
export function blockKey(bx, by, bz) {
  const x = bx + KEY_OFF, y = by + KEY_OFF, z = bz + KEY_OFF;
  if (x < 0 || y < 0 || z < 0 || x >= KEY_SPAN || y >= KEY_SPAN || z >= KEY_SPAN) return -1;
  return (x * KEY_SPAN + y) * KEY_SPAN + z;
}

export const TSDF_DEFAULTS = Object.freeze({
  voxel: 0.10,        // 体素边长（米）
  // 截断距离 μ（米）。教科书（KinectFusion）默认 4 体素，这里**实测 2 体素更好**：
  // room 场景 GT 深度下，μ 0.2 / 0.3 / 0.4 / 0.5 的覆盖率是 90 / 88 / 86 / 85%，
  // P90 是 2.5 / 2.8 / 3.0 / 3.4 cm。原因是我们的观测比 Kinect 密（20~80 帧揉在一起），
  // 宽带子唯一的作用是把深度不连续处的前景/背景糊到同一批体素里 —— 纯负收益。
  // SGM 稀疏深度上结论一致（μ 0.2 → 覆盖率 68.8% vs 0.4 → 60.1%）。
  trunc: 0.20,
  maxBlocks: 4000,    // 硬上限（48 MB）
  windowM: 100,       // 滚动窗口边长（米）
  wMax: 255,
  zMin: 0.30,
  zMax: 16.0,         // σ_Z ∝ Z²，16 m 处已经 0.4 m，再远的信息是负的
  carve: true,        // 自由空间侵蚀（世界会变的时候必须开）
  carveEvery: 1,      // 侵蚀时每 N 条光线取一条。2 会把幽灵从 0 涨回 126，不能用
});

/**
 * 深度边缘掩码：把"深度跳变太大"的像素标成不可用。
 *
 * 为什么必须有：物体轮廓上相邻两个像素可能一个在近物、一个在远墙，
 * 融进去以后两个表面之间会被插出一层**假墙面**（silhouette bleed）。
 * 实测这一步把"离真值 5 cm 以外的顶点"从 5.9% 压到 1%（room 场景）。
 *
 * 阈值要跟着深度走（`0.08·Z + 0.12`）：用固定米数的话，5 m 处的地面
 * 上相邻像素本来就能差 6 cm（掠射角），会被整片毙掉；16 m 处又能差 0.6 m。
 *
 * @returns {Uint8Array} 1 = 这个像素别用
 */
export function edgeMask(depth, w, h, opts = {}) {
  const rel = opts.rel ?? 0.08;
  const absMin = opts.absMin ?? 0.12;
  const m = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const z = depth[i];
      if (!(z === z)) { m[i] = 1; continue; }
      const th = rel * z + absMin;
      let bad = false;
      for (let dy = -1; dy <= 1 && !bad; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const v = depth[yy * w + xx];
          if (!(v === v) || Math.abs(v - z) > th) { bad = true; break; }
        }
      }
      m[i] = bad ? 1 : 0;
    }
  }
  return m;
}

export class Tsdf {
  constructor(opts = {}) {
    const o = { ...TSDF_DEFAULTS, ...opts };
    Object.assign(this, {
      voxel: o.voxel, trunc: o.trunc, maxBlocks: o.maxBlocks, windowM: o.windowM,
      wMax: o.wMax, zMin: o.zMin, zMax: o.zMax,
      carve: o.carve !== false, carveEvery: Math.max(1, o.carveEvery ?? 2),
    });
    this.log = o.log ?? (() => {});
    this.cap = Math.min(o.maxBlocks, 512);
    this.sdf = new Int16Array(this.cap * BVOX);
    this.wht = new Uint8Array(this.cap * BVOX);
    this.blocks = new Map();       // key → slot
    this.meta = new Map();         // slot → {bx,by,bz,last}
    this.freeSlots = [];
    this.used = 0;
    this.frame = 0;
    this.center = [0, 0, 0];
    this.stats = { evictedWindow: 0, evictedLRU: 0, rays: 0, updates: 0, frames: 0 };
    this.lastMs = 0;
  }

  get blockMeters() { return this.voxel * BLOCK; }

  // ─────────────────────────────────────────────── 池 / 块
  _reserve(need) {
    if (need <= this.cap) return;
    const cap = Math.min(Math.max(this.cap * 2, need), this.maxBlocks);
    if (cap === this.cap) return;
    const s = new Int16Array(cap * BVOX);
    const w = new Uint8Array(cap * BVOX);
    s.set(this.sdf.subarray(0, this.used * BVOX));
    w.set(this.wht.subarray(0, this.used * BVOX));
    this.sdf = s; this.wht = w; this.cap = cap;
  }

  /** 取块槽位；create=false 且不存在 → -1。 */
  slot(bx, by, bz, create = false) {
    const k = blockKey(bx, by, bz);
    if (k < 0) return -1;
    const s = this.blocks.get(k);
    if (s !== undefined) return s;
    if (!create) return -1;

    // 只有"新块本身就在窗外"才需要扫一遍 —— 否则每次分配都扫全表，2445 块时
    // 一帧就是 6M 次比较。窗口整体的淘汰由 integrate 里每 8 帧一次兜底。
    this._evictForWindow();
    let slot;
    if (this.freeSlots.length) slot = this.freeSlots.pop();
    else {
      if (this.used >= this.cap) {
        this._reserve(this.used + 1);
        if (this.used >= this.cap) this._evictLRU();      // 真到顶了
        if (this.freeSlots.length) return this.slot(bx, by, bz, true);
      }
      slot = this.used++;
      this._reserve(slot + 1);
    }
    const base = slot * BVOX;
    this.sdf.fill(0, base, base + BVOX);
    this.wht.fill(0, base, base + BVOX);
    this.blocks.set(k, slot);
    this.meta.set(slot, { bx, by, bz, last: this.frame, wr: this.frame });
    return slot;
  }

  _free(slot) {
    const m = this.meta.get(slot);
    if (!m) return;
    this.blocks.delete(blockKey(m.bx, m.by, m.bz));
    this.meta.delete(slot);
    this.freeSlots.push(slot);
  }

  /** (bx,by,bz) 这个块在不在滚动窗口外。`_evictForWindow` 和 `slot` 共用同一套判定。 */
  _outsideWindow(bx, by, bz) {
    const bm = this.blockMeters;
    const half = this.windowM / 2 / bm;
    return Math.abs(bx + 0.5 - this.center[0] / bm) > half
      || Math.abs(by + 0.5 - this.center[1] / bm) > half
      || Math.abs(bz + 0.5 - this.center[2] / bm) > half;
  }

  _evictForWindow() {
    if (this.meta.size === 0) return;
    let n = 0;
    for (const [slot, m] of this.meta) {
      if (this._outsideWindow(m.bx, m.by, m.bz)) {
        this._free(slot);
        if (++n > 256) break;                             // 摊到多帧做，别卡一帧
      }
    }
    if (n) {
      this.stats.evictedWindow += n;
      this.log(`TSDF 滚动窗口淘汰 ${n} 块（窗口 ${this.windowM}m，剩 ${this.blocks.size} 块）`);
    }
  }

  _evictLRU() {
    let bestSlot = -1, best = Infinity;
    for (const [slot, m] of this.meta) if (m.last < best) { best = m.last; bestSlot = slot; }
    if (bestSlot < 0) return;
    const m = this.meta.get(bestSlot);
    this._free(bestSlot);
    this.stats.evictedLRU++;
    this.log(`TSDF 超上限淘汰最久未见的块 (${m.bx},${m.by},${m.bz})，最后一次在第 ${best} 帧`);
  }

  // ─────────────────────────────────────────────── 融合
  /**
   * 把一帧深度图融进 TSDF。
   *
   * @param {Float32Array} depth 逐像素前向深度（米），无效用 NaN / <=0
   * @param {number} w @param {number} h
   * @param {{pos:number[], yaw:number, pitch:number, f:number, cx:number, cy:number}} cam
   * @param {object} [opts]
   * @param {number} [opts.stride=1]   像素步长
   * @param {number} [opts.wInc=1]     每帧权重增量上限（1..16）
   * @param {(z:number)=>number} [opts.weightOf] 置信度 0..1，乘到 wInc 上
   * @param {Uint8Array} [opts.mask]   非 0 = 这个像素不要
   * @param {number} [opts.t0]         计时起点（复用外部计时器）
   */
  integrate(depth, w, h, cam, opts = {}) {
    const tStart = performance.now();
    const stride = opts.stride ?? 1;
    const wInc0 = Math.max(1, Math.min(16, Math.round(opts.wInc ?? 1)));
    const weightOf = opts.weightOf;
    const mask = opts.mask;
    /** 逐像素置信度 0..255（乘到权重增量上）。0 = 这个像素完全不信。 */
    const weightMap = opts.weightMap;
    /** 整帧权重缩放（默认 1）。见下方 wInc 处的注释。 */
    const wScale = opts.wScale ?? 1;
    const oblique = opts.oblique !== false;
    const obliqueMin = opts.obliqueMin ?? 0.50;
    // 自由空间侵蚀（"方块被挖掉了"靠它）。详见 integrate 里的注释。
    const carve = opts.carve ?? this.carve;
    const carveEvery = Math.max(1, opts.carveEvery ?? this.carveEvery);
    let carved = 0;

    // 相机三轴：默认由 (yaw,pitch) 算。给了 `cam.basis`（3×3，列 = [right up fwd]）
    // 就直接用 —— 整流后的立体对一般带一点滚转，那两个角度表达不了。
    // `basisOf` 的 [right up fwd] 行列式是 −1，这里照抄同一套约定（见 rectify.mjs）。
    const { fwd, right, up } = cam.basis ? basisFromMatrix(cam.basis) : basisOf(cam.yaw, cam.pitch);
    /**
     * 多帧一致性检验（可选）：`(x, y, z) => boolean`。
     *
     * 为什么需要：单帧立体在**重复纹理**上会自信地锁到相邻一个周期上（MC 里
     * 每块树叶长得一模一样，周期正好 1 m），错值有 50% 上下，比"没数据"毒得多。
     * 先在只信得过的那部分像素上建一张粗略地图，再把新帧的每个点反问一遍
     * "你声称这里有表面，地图同意吗" —— 不一致的直接丢。
     *
     * 这一步**不能替代前端**：地图错了它只会自我确认。所以只在两趟里的第二趟用。
     */
    const consistency = opts.consistency;
    const ox = cam.pos[0], oy = cam.pos[1], oz = cam.pos[2];
    // 🔴 窗口中心要在**分配任何块之前**就位：`slot(create)` 里的 `_evictForWindow()`
    //    读的是 `this.center`，默认 [0,0,0]。MC 存档在 (-800,-288) 这种远离原点的地方
    //    时，第 0 帧每分配一个新块就把上一个块判成"出窗"淘汰掉（`gt-natopen` 实测
    //    271830 行日志，每行都"剩 0 块"）。合成场景都在原点附近，所以接 MC 才现形。
    this.center = [ox, oy, oz];
    const f = cam.f, cx = cam.cx, cy = cam.cy;
    const vs = this.voxel, mu0 = this.trunc, invVs = 1 / vs;
    // 逐像素截断（可选）：μ 随深度走。不给就是常数（老行为）。
    const muOf = opts.muOf;
    // 🔴 用 `let`：块池会在帧中途扩容（`_reserve` 换掉 this.sdf/wht 两个数组），
    //    扩容之后如果还往这里的旧引用写，**那一帧剩下的体素全写进垃圾数组** ——
    //    不报错、不报警，只是地图少一块。`cap` 初始只有 512 块，natopen 要 2400+ 块，
    //    一帧里必扩几次，所以这个洞一直在吃数据（实测：修好窗口之后覆盖率反而从
    //    74.1% 掉到 68.5%，就是它露出来了）。分配块之后 `S !== this.sdf` 就重取。
    let S = this.sdf, W = this.wht;
    const zMin = this.zMin, zMax = this.zMax;
    const blocks = this.blocks, meta = this.meta, frame = this.frame;

    let rays = 0, updates = 0;
    /** 走格子的迭代次数。正常应该 ≈ 带内体素数；远大于它就是上界写错了（见 tb 的注释） */
    let iters = 0;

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
        const dx = uu * right[0] + vv * up[0] + fwd[0];
        const dy = uu * right[1] + vv * up[1] + fwd[1];
        const dz = uu * right[2] + vv * up[2] + fwd[2];
        // d·fwd = 1（right/up ⊥ fwd 且都是单位向量）⇒ 参数 t 就是前向深度，不需要归一化

        // 一致性门：在**测量点**上问一遍先验地图。参数 t = 前向深度 Z，除以 L 归一化后
        // 才是沿射线的真实距离，但我们只要位置，用 Z 就行（d 的长度已经吸收在 Z 里）。
        if (consistency && !consistency(ox + dx * Z, oy + dy * Z, oz + dz * Z)) continue;

        // 重投式截断 → **垂直距离**（掠射角救星）。
        //
        // 投影式 TSDF 的截断带是"深度差 ±μ"，垂直于视线方向的表面（正对的墙）没问题，
        // 但掠射面（脚底下的地面、头顶的天花板）上，0.1 m 的垂直空间对应 0.1/sinθ 的
        // 深度差。θ=9° 时是 0.64 m —— 早就超出 μ 了，于是那一片**只有一侧有数据，
        // 出不了零交叉**，地面就成片地漏（实测 open 场景远地面就是这么掉的）。
        //
        // 修法：用深度梯度估出表面倾角，把深度差折算成垂直距离再比 μ：
        //   表面 Z = Z(x,y) ⇒ 法向 n ∝ (−f·∂Z/∂u, −f·∂Z/∂v, 1)
        //   dist⊥ = ΔZ·|n·r|/|n|，r = (u', v', 1)
        // 代价是每像素 4 次额外读 + 一次 sqrt。系数夹在 [0.15, 1]：
        // 只允许把带宽"折回"垂直方向，不允许把深度不连续处的噪声放大成更大的带。
        let slopeK = 1;
        if (oblique) {
          const iu0 = i + 1, iu1 = i - 1, iv0 = i + w, iv1 = i - w;
          let du = 0, dv = 0, curv = 0;
          if (u + 1 < w && u > 0) {
            const a = depth[iu0], b = depth[iu1];
            if (a === a && b === b) { du = (a - b) * 0.5; curv += Math.abs(a - 2 * Z + b); }
          }
          if (v + 1 < h && v > 0) {
            const a = depth[iv0], b = depth[iv1];
            if (a === a && b === b) { dv = (a - b) * 0.5; curv += Math.abs(a - 2 * Z + b); }
          }
          // 试过再加一道"局部共面"门控（二阶差分小才放宽），实测更差：
          // 它恰好让最不可靠的远处掠射面拿到最大的放宽量（room P90 24 cm、
          // stairs 18 cm）。**限制放宽幅度本身（obliqueMin）才是对的控制点。**
          if (du !== 0 || dv !== 0) {
            const nx = -du * f, ny = -dv * f;
            const nn = Math.sqrt(nx * nx + ny * ny + 1);
            // uu, vv 在这里还没算出来，用像素偏移直接算
            const px2 = (u - cx) / f, py2 = (cy - v) / f;
            const nd = Math.abs(nx * px2 + ny * py2 + 1) / nn;
            slopeK = nd > obliqueMin ? (nd < 1 ? nd : 1) : obliqueMin;
          }
        }

        // 截断窗口：深度差 ±μ/slopeK == 垂直距离 ±μ
        const mu = muOf ? muOf(Z) : mu0;
        const muK = mu / slopeK;
        let ta = Z - muK;
        if (ta < 0) ta = 0;
        /**
         * 🔴 走格子的**上界必须是相对起点的**。
         *
         * `tmx/tmy/tmz` 是"从起点再走多远到下一个体素边界"，而起点在 `Z − μ`。
         * 原来上界写的是绝对深度 `Z + μ`，于是每根光线都要从起点往前走 `Z + μ` 米 ——
         * 相当于一路走到相机到表面距离的**两倍多**，其中一百来步全在表面之后的空区里，
         * 既更新不到体素也不报错。实测 natopen 373：**112.8 次迭代/光线，只有 ~12 次
         * 落在带内**，融合白白慢 5~10 倍（`docs/交接-20261202-晚.md` §4 的"瓶颈是
         * 分配和 GC"是错的 —— GC 只占 2.6%，这里是纯计算浪费）。
         *
         * ⚠️ 但**不能简单写成 `2μ`**：带子判据用的是**体素中心**的深度，而 t 是
         * 光线的参数，两者差一个 voxel-center 偏移 δ = (体素中心 − 光线点)·fwd，
         * 每轴 ≤ 半个体素。按 `2μ` 截止会把带子边缘那一层削掉（实测覆盖率 82.4→82.8
         * 以外的前 3 个指标全变、更新数少 3.8%）。所以上界要留出 δ 的**严格上界**：
         * `0.5·vs·(|fwd_x|+|fwd_y|+|fwd_z|)` ≤ 0.087 m，代价是每根光线多走不到一格。
         */
        const tb = Z + muK - ta + 0.5 * vs * (Math.abs(fwd[0]) + Math.abs(fwd[1]) + Math.abs(fwd[2]));

        const px = ox + dx * ta, py = oy + dy * ta, pz = oz + dz * ta;
        let vx = Math.floor(px * invVs), vy = Math.floor(py * invVs), vz = Math.floor(pz * invVs);

        const ddx = dx * invVs, ddy = dy * invVs, ddz = dz * invVs;
        const sx = ddx > 0 ? 1 : -1, sy = ddy > 0 ? 1 : -1, sz = ddz > 0 ? 1 : -1;
        const adx = Math.abs(ddx), ady = Math.abs(ddy), adz = Math.abs(ddz);
        const tdx = adx > 1e-12 ? 1 / adx : Infinity;
        const tdy = ady > 1e-12 ? 1 / ady : Infinity;
        const tdz = adz > 1e-12 ? 1 / adz : Infinity;
        let tmx = adx > 1e-12 ? ((sx > 0 ? vx + 1 : vx) - px * invVs) / ddx : Infinity;
        let tmy = ady > 1e-12 ? ((sy > 0 ? vy + 1 : vy) - py * invVs) / ddy : Infinity;
        let tmz = adz > 1e-12 ? ((sz > 0 ? vz + 1 : vz) - pz * invVs) / ddz : Infinity;
        // 起点的体素索引可能因为浮点落在 -1，兜一下
        if (tmx < 0) tmx = 0; if (tmy < 0) tmy = 0; if (tmz < 0) tmz = 0;

        let wInc = weightOf ? Math.max(1, Math.round(wInc0 * weightOf(Z))) : wInc0;
        if (weightMap) {
          const q = weightMap[i];
          if (q === 0) continue;                 // 零置信 = 等于没用
          wInc = Math.max(1, Math.round((wInc * q) / 255));
        }
        // 整帧权重（按这一帧本身有多可信缩放）。<1 的帧贡献低，但**不消失** ——
        // 硬丢会连它独有的覆盖一起丢掉，软缩只是让它更难压过别的帧。
        if (wScale !== 1) {
          wInc = Math.round(wInc * wScale);
          if (wInc < 1) continue;
        }
        // 体素深度的**增量**维护：沿 axis k 走一格，dot(V−C, fwd) 变化 vs·fwd[k]。
        // 每格只剩一次加法，比每格三次乘加省一半算术。
        let depthV = ((vx + 0.5) * vs - ox) * fwd[0] + ((vy + 0.5) * vs - oy) * fwd[1]
          + ((vz + 0.5) * vs - oz) * fwd[2];
        const stepDepthX = vs * fwd[0] * sx, stepDepthY = vs * fwd[1] * sy, stepDepthZ = vs * fwd[2] * sz;

        let curKey = -2, curBase = 0;

        for (;;) {
          iters++;
          const tm = tmx < tmy ? (tmx < tmz ? tmx : tmz) : (tmy < tmz ? tmy : tmz);
          if (!(tm <= tb)) break;

          const dist = (Z - depthV) * slopeK;                 // 折成垂直距离
          if (dist < mu && dist > -mu) {
            const bx = vx >> 4, by = vy >> 4, bz = vz >> 4;
            const key = blockKey(bx, by, bz);
            if (key !== curKey) {
              const slot = this.slot(bx, by, bz, true);
              if (slot < 0) break;
              if (S !== this.sdf) { S = this.sdf; W = this.wht; }   // 池扩容过，重取
              curKey = key;
              curBase = slot * BVOX;
              const m = meta.get(slot);
              if (m) { m.last = frame; m.wr = frame; }
            }
            const idx = curBase + ((vy & 15) << 8) + ((vz & 15) << 4) + (vx & 15);
            const sNew = (dist / mu) * 32767;
            let w0 = W[idx];
            // 🔴 **强矛盾打折**：新观测和旧信念符号相反、且旧值很"自信"（离表面远）时，
            // 把旧权重砍半而不是照常加权平均。不然一个被看过 20 次的体素，
            // 要 20 次相反观测才能翻过来 —— 那是几十秒，方块早又变了。
            // 只在"深"处打折（|s|>0.45），靠近表面的插值不受影响。
            if (w0 > 0 && (sNew > 0) !== (S[idx] > 0) && Math.abs(S[idx]) > 14745) {
              w0 = w0 >> 1; W[idx] = w0;
            }
            if (w0 === 0) { S[idx] = sNew; W[idx] = wInc; }
            else {
              S[idx] = (S[idx] * w0 + sNew * wInc) / (w0 + wInc);
              const nw = w0 + wInc;
              W[idx] = nw > this.wMax ? this.wMax : nw;
            }
            updates++;
          }

          if (tmx <= tmy && tmx <= tmz) { vx += sx; tmx += tdx; depthV += stepDepthX; }
          else if (tmy <= tmz) { vy += sy; tmy += tdy; depthV += stepDepthY; }
          else { vz += sz; tmz += tdz; depthV += stepDepthZ; }
        }
      }
    }

    // ── 自由空间侵蚀（这块是"方块被挖掉"能不能跟上的关键）
    //
    // TSDF 只在表面 ±μ 的壳子里更新。方块被挖掉之后，那块体素离**新**表面 1 m 远，
    // 永远落不进带子 ⇒ 没有任何观测能改它 ⇒ 网格里留一堵幽灵墙，而且**不会自己消失**。
    // （加权、遗忘因子、提高权重上限都救不了 —— 因为根本没有观测进来。）
    //
    // 所以必须显式清：沿每条光线把"表面前方"的**已存在**体素往下打折。
    // 三个设计点：
    //   · 只处理**已经分配**的体素 —— 自由空间不分配块，绝大多数遍历都是"块不存在"直接跳过；
    //   · 光线抽稀（默认每 2 条取 1 条）：相邻光线的覆盖是重叠的，不必每条都清；
    //   · 打折而不是直接清零：一次坏观测不该抹掉一堵真墙，连续 4~5 次才清零。
    if (carve) {
      carved = this._carve(depth, w, h, cam, { stride: stride * carveEvery, mu: mu0, oblique, obliqueMin });
      this.stats.carved = (this.stats.carved ?? 0) + carved;
    }

    if (frame % 8 === 0) this._evictForWindow();
    this.frame++;
    this.center = [ox, oy, oz];
    this.stats.frames++; this.stats.rays += rays; this.stats.updates += updates;
    this.lastMs = performance.now() - tStart;
    return { rays, updates, iters, ms: this.lastMs };
  }

  /**
   * 光线从块 (bx,by,bz) 穿出的参数 t（世界系，`pos = o + d·t`；t 就是前向深度）。
   * 三个轴取最早的那个；平行于某轴时该轴给 Infinity。
   */
  _blockExitT(bx, by, bz, ox, oy, oz, dx, dy, dz, invVs, tNow) {
    const p0x = ox * invVs, p0y = oy * invVs, p0z = oz * invVs;
    const kx = dx * invVs, ky = dy * invVs, kz = dz * invVs;
    let best = Infinity;
    if (kx > 1e-12) { const v = ((bx + 1) * 16 - p0x) / kx; if (v < best) best = v; }
    else if (kx < -1e-12) { const v = (bx * 16 - p0x) / kx; if (v < best) best = v; }
    if (ky > 1e-12) { const v = ((by + 1) * 16 - p0y) / ky; if (v < best) best = v; }
    else if (ky < -1e-12) { const v = (by * 16 - p0y) / ky; if (v < best) best = v; }
    if (kz > 1e-12) { const v = ((bz + 1) * 16 - p0z) / kz; if (v < best) best = v; }
    else if (kz < -1e-12) { const v = (bz * 16 - p0z) / kz; if (v < best) best = v; }
    return best > tNow ? best : tNow;
  }

  /**
   * 沿光线把"表面前方"的已分配体素砍权重（自由空间侵蚀）。
   *
   * 单独一趟、单独的光线抽稀，和融合主循环解耦 —— 主循环是延迟敏感路径，
   * 这里可以慢一点但不能把主循环拖慢。
   *
   * 2026-12-02：加了**整块跳过**。自由空间本来就不分配块，绝大多数光线有 8 成以上
   * 的步数走在"块不存在"的空档里；原来每步都要算三次 Math.floor + 一次 blockKey 才发现
   * 没事干。现在一旦确认块不存在，就用 `t += tStep` 的**同一条浮点序列**把这束光推到
   * 块出口之后（只做加法、不碰体素），访问到的体素完全不变，输出逐位不变。
   *
   * @returns {number} 被侵蚀的体素次数
   */
  _carve(depth, w, h, cam, opts) {
    const { fwd, right, up } = cam.basis ? basisFromMatrix(cam.basis) : basisOf(cam.yaw, cam.pitch);
    const ox = cam.pos[0], oy = cam.pos[1], oz = cam.pos[2];
    const f = cam.f, cx = cam.cx, cy = cam.cy;
    const vs = this.voxel, invVs = 1 / vs;
    const S = this.sdf, W = this.wht;
    const step = opts.stride ?? 2;
    const mu = opts.mu;
    const zMin = this.zMin, zMax = this.zMax;
    let n = 0, skipped = 0;

    for (let v = 0; v < h; v += step) {
      const vv = (cy - v) / f;
      const row = v * w;
      for (let u = 0; u < w; u += step) {
        const Z = depth[row + u];
        if (!(Z >= zMin && Z <= zMax)) continue;
        const uu = (u - cx) / f;
        const dx = uu * right[0] + vv * up[0] + fwd[0];
        const dy = uu * right[1] + vv * up[1] + fwd[1];
        const dz = uu * right[2] + vv * up[2] + fwd[2];
        // d·fwd = 1 ⇒ t 就是前向深度；L 只用来把"1.2 个体素"折算成 t 的步长
        const L = Math.sqrt(dx * dx + dy * dy + dz * dz);
        // 只清"表面前方"：走到 Z 前 1.5μ 就停（带子内归融合管）
        const tEnd = Z - 1.5 * mu;
        if (tEnd <= 0) continue;
        // 步长取 1.2 体素（沿光线方向的米数 = tStep*L）
        const tStep = (1.2 * vs) / L;
        let curKey = -2, curBase = -1;
        let t = 0.25;
        while (t < tEnd) {
          const px = ox + dx * t, py = oy + dy * t, pz = oz + dz * t;
          const vx = Math.floor(px * invVs), vy = Math.floor(py * invVs), vz = Math.floor(pz * invVs);
          const key = blockKey(vx >> 4, vy >> 4, vz >> 4);
          if (key !== curKey) {
            curKey = key;
            const slot = this.blocks.get(key);
            curBase = slot === undefined ? -1 : slot * BVOX;
            // 🔴 侵蚀也算"写过这个块"。增量走行图（`WalkmapBuilder`）拿 `m.last`
            //    当块版本——漏了这里，被挖掉的方块在走行图上永远清不掉。
            // 🔴 用**单独的 `wr`**，不能改 `last`：`last` 是 LRU 淘汰的依据，
            //    侵蚀去动它会把"哪些块该被淘汰"整个改掉（实测 room 场景可走格 5359→5247）。
            if (slot !== undefined) {
              const m = this.meta.get(slot);
              if (m) m.wr = this.frame;
            }
          }
          if (curBase < 0) {
            // 空块（含越界块）：只推进 t，一步都不碰体素
            const exit = this._blockExitT(vx >> 4, vy >> 4, vz >> 4, ox, oy, oz, dx, dy, dz, invVs, t);
            const lim = exit < tEnd ? exit : tEnd;
            const t0 = t;
            while (t < lim) t += tStep;
            if (t === t0) t += tStep;      // 防御：出口算到当前位置之前时别卡死
            curKey = -2;                   // 跳完必须重算块
            skipped++;
            continue;
          }
          const idx = curBase + ((vy & 15) << 8) + ((vz & 15) << 4) + (vx & 15);
          const w0 = W[idx];
          if (w0 === 0) { t += tStep; continue; }
          if (S[idx] >= 0) { t += tStep; continue; }   // 已经是空的，不用清
          // 🔴 清成**未知（W=0）**，不是"自由（S=+1）"。
          // 把实体改成自由会在实体内部造出符号翻转，Surface Nets 会在那儿长出一层新面 ——
          // 实测幽灵顶点从 570 涨到 765，越清越多。W=0 是"没数据"，几何直接就没了。
          W[idx] = (w0 >> 1);
          if (W[idx] <= 1) { W[idx] = 0; S[idx] = 0; }
          n++;
          t += tStep;
        }
      }
    }
    this.stats.carveSkipped = (this.stats.carveSkipped ?? 0) + skipped;
    return n;
  }

  // ─────────────────────────────────────────────── 查询
  /** 单个体素的 sdf（米）；块不存在或权重 0 → NaN。 */
  sdfAt(vx, vy, vz) {
    const slot = this.slot(vx >> 4, vy >> 4, vz >> 4, false);
    if (slot < 0) return NaN;
    const idx = slot * BVOX + ((vy & 15) << 8) + ((vz & 15) << 4) + (vx & 15);
    if (this.wht[idx] === 0) return NaN;
    return (this.sdf[idx] / 32767) * this.trunc;
  }

  /** 三线性插值（世界点，米）。有数据的角参与归一化；几乎全无 → NaN。 */
  sdfWorld(x, y, z) {
    const gx = x / this.voxel - 0.5, gy = y / this.voxel - 0.5, gz = z / this.voxel - 0.5;
    const x0 = Math.floor(gx), y0 = Math.floor(gy), z0 = Math.floor(gz);
    const fx = gx - x0, fy = gy - y0, fz = gz - z0;
    let acc = 0, wsum = 0;
    for (let c = 0; c < 8; c++) {
      const ax = c & 1, ay = (c >> 1) & 1, az = (c >> 2) & 1;
      const s = this.sdfAt(x0 + ax, y0 + ay, z0 + az);
      if (Number.isNaN(s)) continue;
      const wgt = (ax ? fx : 1 - fx) * (ay ? fy : 1 - fy) * (az ? fz : 1 - fz);
      acc += s * wgt; wsum += wgt;
    }
    return wsum > 0.05 ? acc / wsum : NaN;
  }

  /** 朝外的法向（中心差分，单位向量）。任一侧无数据 → [0,1,0]。 */
  gradient(x, y, z) {
    const e = this.voxel;
    const gx = this.sdfWorld(x + e, y, z) - this.sdfWorld(x - e, y, z);
    const gy = this.sdfWorld(x, y + e, z) - this.sdfWorld(x, y - e, z);
    const gz = this.sdfWorld(x, y, z + e) - this.sdfWorld(x, y, z - e);
    const n = Math.sqrt(gx * gx + gy * gy + gz * gz);
    if (!(n > 1e-9)) return [0, 1, 0];
    return [gx / n, gy / n, gz / n];
  }

  /**
   * ## 从地图反投影出"预测深度"（frame-to-model 跟踪的地基）
   *
   * 这是铺"帧到图"那条路必须有的第一块：**沿每个像素的射线问地图"表面在哪"**。
   * 拿到预测深度图后，把它和实拍深度做点-面 ICP，就得到"当前帧相对整张地图"的位姿，
   * 而不是"相对上一帧"—— 误差不再逐帧累乘（`vo.mjs:13` 自己承认帧到帧漂得更多）。
   *
   * ## 为什么要按**块**跳而不是按体素
   *
   * 按体素步进（0.1 m 步长、8 m 射程）= 每像素 80 步、每步一次三线性插值。
   * 640×360 = 23 万像素 ⇒ 上千万次 `sdfWorld`，JS 上几十秒，手机上更不可能。
   * 而地图是**稀疏**的（只分配被看到过的块）⇒ 大部分射线穿过的是**空块**。
   * 所以先按块走：块不存在就一步跳到块出口（射线-盒求交，O(1)），
   * 只有真进了有数据的块才降到体素粒度找零穿越。
   *
   * ## 输出约定
   *
   * `depth[i]` 是**前向深度**（沿 `fwd` 的分量，米），和 `depthsrc.mjs` / `tsdf.integrate`
   * 吃的口径一致。没打到表面 / 块没数据 → `NaN`（**不是 0，也不是 Infinity** ——
   * 0 会被当成"贴脸"，Infinity 会污染后面的统计）。
   *
   * @param {number} w @param {number} h
   * @param {object} cam `{pos, basis|yaw/pitch/roll, f, cx, cy}`
   * @param {object} [opts]
   * @param {number} [opts.stride=1]  像素步长（手机端跟踪用 2~4：14400 条射线量级）
   * @param {number} [opts.zMin] @param {number} [opts.zMax]
   * @returns {{depth:Float32Array, hit:Uint8Array, ms:number, rays:number, hits:number}}
   */
  raycastDepth(w, h, cam, opts = {}) {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const stride = Math.max(1, opts.stride ?? 1);
    const zMin = opts.zMin ?? this.zMin;
    const zMax = opts.zMax ?? this.zMax;

    const { fwd, right, up } = cam.basis ? basisFromMatrix(cam.basis) : basisOf(cam.yaw, cam.pitch);
    const C = cam.pos;
    const f = cam.f, cx = cam.cx, cy = cam.cy;

    const depth = new Float32Array(w * h).fill(NaN);
    const hit = new Uint8Array(w * h);

    const vs = this.voxel;
    const bm = this.blockMeters;      // 块边长（米）
    const halfStep = vs * 0.5;         // 块内步长：半个体素，够细且不会跳穿薄面
    let rays = 0, hits = 0;

    for (let v = 0; v < h; v += stride) {
      const yc = (cy - v) / f;
      for (let u = 0; u < w; u += stride) {
        const xc = (u - cx) / f;
        rays++;
        // 未归一化的射线方向：right·xc + up·yc + fwd·1
        let dx = right[0] * xc + up[0] * yc + fwd[0];
        let dy = right[1] * xc + up[1] * yc + fwd[1];
        let dz = right[2] * xc + up[2] * yc + fwd[2];
        const len = Math.hypot(dx, dy, dz);
        if (!(len > 1e-9)) continue;
        dx /= len; dy /= len; dz /= len;
        // 沿射线的 t 与前向深度 z 的关系：z = t·(d·fwd)
        const cosT = dx * fwd[0] + dy * fwd[1] + dz * fwd[2];
        if (!(cosT > 1e-6)) continue;

        const tEnd = zMax / cosT;
        let t = Math.max(0, (zMin / cosT) * 0.5);
        let prevS = NaN, prevT = NaN, found = false;

        while (t < tEnd) {
          const px = C[0] + dx * t, py = C[1] + dy * t, pz = C[2] + dz * t;
          const bx = Math.floor(px / bm), by = Math.floor(py / bm), bz = Math.floor(pz / bm);
          /**
           * 🔴 `_blockExitT` 返回的是**从这里到块出口的相对距离**，不是绝对 t。
           * 第一版直接当成绝对 t 用（`t = tn`），于是从 0.15 走到 1.46 后
           * `tn=0.14 > t=1.46` 为假 ⇒ 当场 `break` ⇒ **一条射线都打不中**，
           * 而测试只报了「应该有命中」，看不出是这一步错的。
           * 正确的递推是 `t += tn`。
           */
          const tn = this._blockExitT(px, py, pz, dx, dy, dz, bx, by, bz, bm);

          if (this.slot(bx, by, bz, false) < 0) {
            // 空块：直接跳到这个块盒的出口，省掉块内全部步进
            if (!(tn > 0)) break;
            t += tn + vs * 0.1;     // 越过块边界一点点，避免停在边界上反复同一块
            prevS = NaN;
            continue;
          }

          // 有数据的块：按半体素步进，找 sdf 由正变负（或已经为负）的穿越
          const tBlockEnd = Math.min(t + (tn > 0 ? tn : bm), tEnd);
          while (t < tBlockEnd) {
            const qx = C[0] + dx * t, qy = C[1] + dy * t, qz = C[2] + dz * t;
            const s = this.sdfWorld(qx, qy, qz);
            if (!Number.isNaN(s)) {
              if (s <= 0) {
                // 穿越了：在上一个采样点与这里之间二分，细到 1/8 体素
                let lo = Number.isNaN(prevS) ? t : prevT, hi = t;
                let loS = Number.isNaN(prevS) ? s : prevS;
                if (loS > 0) {
                  for (let k = 0; k < 12 && hi - lo > vs * 0.125; k++) {
                    const mid = 0.5 * (lo + hi);
                    const sm = this.sdfWorld(C[0] + dx * mid, C[1] + dy * mid, C[2] + dz * mid);
                    if (Number.isNaN(sm)) break;
                    if (sm > 0) { lo = mid; loS = sm; } else { hi = mid; }
                  }
                }
                const tSurf = 0.5 * (lo + hi);
                const z = tSurf * cosT;
                if (z >= zMin && z <= zMax) { depth[v * w + u] = z; hit[v * w + u] = 1; hits++; }
                found = true;
                break;
              }
              prevS = s; prevT = t;
            }
            t += halfStep;
          }
          if (found) break;
        }
      }
    }

    const ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    return { depth, hit, ms, rays, hits };
  }

  /**
   * 射线从 `p`（在块 bx,by,bz 内）沿 `d` 走，离开该块盒的 t（沿射线的距离）。
   * 用平板法（slab）取最小正值。退化时返回 Infinity。
   */
  _blockExitT(px, py, pz, dx, dy, dz, bx, by, bz, bm) {
    let tExit = Infinity;
    const lo = [bx * bm, by * bm, bz * bm];
    const p = [px, py, pz], d = [dx, dy, dz];
    for (let k = 0; k < 3; k++) {
      if (Math.abs(d[k]) < 1e-12) continue;
      const wall = d[k] > 0 ? lo[k] + bm : lo[k];
      const tk = (wall - p[k]) / d[k];
      if (tk > 1e-9 && tk < tExit) tExit = tk;
    }
    return tExit;
  }

  statsOut() {
    const bytes = this.cap * BVOX * 3;
    return {
      blocks: this.blocks.size, cap: this.cap, mib: +(bytes / 2 ** 20).toFixed(1),
      frames: this.frame, evictedWindow: this.stats.evictedWindow,
      evictedLRU: this.stats.evictedLRU, rays: this.stats.rays,
      updates: this.stats.updates, lastMs: +this.lastMs.toFixed(1),
    };
  }

  /**
   * 丢掉"没什么支撑"的块。
   *
   * 一个真的表面块，带内会有上千个体素被更新过；一个由单个坏像素长出来的
   * 假块只有十来个。实测（room + SGM）：块数 314 → 190，走行图的包围盒从
   * **1390 m² 塌回 60 m²**（假块会把包围盒撑爆，接着走行图整张偏小看不清）。
   *
   * @param {number} [minVoxels=40] 有效体素数下限
   * @returns {number} 丢掉的块数
   */
  prune(minVoxels = 40) {
    let dropped = 0;
    for (const [slot] of this.meta) {
      const base = slot * BVOX;
      let n = 0;
      for (let i = 0; i < BVOX; i++) if (this.wht[base + i]) n++;
      if (n < minVoxels) { this._free(slot); dropped++; }
    }
    if (dropped) this.log(`TSDF 剪掉 ${dropped} 个支撑不足的块（有效体素 < ${minVoxels}）`);
    return dropped;
  }

  // ─────────────────────────────────────────────── 落盘（原子写）
  /**
   * 格式：`u32 headerLen | JSON header | n×16B 块表 | n×4096×3B 体素数据`。
   * 先写 `.tmp` 再 rename —— 崩在中间只会留个临时文件，不会把好档写坏。
   */
  save(file) {
    const head = Buffer.from(JSON.stringify({
      magic: 'TSDF', version: 1, voxel: this.voxel, trunc: this.trunc,
      blocks: this.blocks.size, frame: this.frame, center: this.center,
    }), 'utf8');
    const n = this.blocks.size;
    const metaBuf = Buffer.alloc(n * 16);
    const body = Buffer.alloc(n * BVOX * 3);
    let i = 0;
    for (const [slot, m] of this.meta) {
      metaBuf.writeInt32LE(m.bx, i * 16);
      metaBuf.writeInt32LE(m.by, i * 16 + 4);
      metaBuf.writeInt32LE(m.bz, i * 16 + 8);
      metaBuf.writeInt32LE(m.last, i * 16 + 12);
      const sd = Buffer.from(this.sdf.buffer, slot * BVOX * 2, BVOX * 2);
      const wt = Buffer.from(this.wht.buffer, slot * BVOX, BVOX);
      sd.copy(body, i * BVOX * 3);
      wt.copy(body, i * BVOX * 3 + BVOX * 2);
      i++;
    }
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(head.length, 0);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, Buffer.concat([lenBuf, head, metaBuf, body]));
    fs.renameSync(tmp, file);
    return { file, blocks: n, bytes: 4 + head.length + metaBuf.length + body.length };
  }

  static load(file, opts = {}) {
    const buf = fs.readFileSync(file);
    const hlen = buf.readUInt32LE(0);
    const head = JSON.parse(buf.subarray(4, 4 + hlen).toString('utf8'));
    if (head.magic !== 'TSDF') throw new Error(`不是 TSDF 档: ${file}`);
    const n = head.blocks;
    const t = new Tsdf({ ...opts, voxel: head.voxel, trunc: head.trunc });
    t._reserve(n);
    const mOff = 4 + hlen;
    const dOff = mOff + n * 16;
    for (let i = 0; i < n; i++) {
      const bx = buf.readInt32LE(mOff + i * 16);
      const by = buf.readInt32LE(mOff + i * 16 + 4);
      const bz = buf.readInt32LE(mOff + i * 16 + 8);
      const last = buf.readInt32LE(mOff + i * 16 + 12);
      const slot = t.slot(bx, by, bz, true);
      t.meta.get(slot).last = last;
      const src = dOff + i * BVOX * 3;
      Buffer.from(t.sdf.buffer, slot * BVOX * 2, BVOX * 2).set(buf.subarray(src, src + BVOX * 2));
      Buffer.from(t.wht.buffer, slot * BVOX, BVOX).set(buf.subarray(src + BVOX * 2, src + BVOX * 3));
    }
    t.frame = head.frame;
    if (head.center) t.center = head.center;
    if (head.carve === false) t.carve = false;
    return t;
  }
}
