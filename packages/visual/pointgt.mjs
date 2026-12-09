/**
 * pointgt.mjs — **点云真值**，替代 `gt.js` 的盒子真值，用于真实扫描数据集（Replica 等）。
 *
 * ## 为什么需要
 *
 * `gt.js` 的 `GT` 要 `world.json` —— 一堆轴对齐盒子 `{c:[x0,y0,z0,x1,y1,z1], t:材质}`。
 * 那是 MC 渲染产物的副产品：世界本来就是盒子拼的。**真实扫描没有盒子**，
 * 它只有一张密集点云（从真值深度反投影 + 位姿得到）。
 *
 * 硬把点云塞成"一堆薄盒子"是错的：盒子是轴对齐的，斜面/圆弧会被切成一格格台阶，
 * 精度数字会凭空变好看（重建只要贴着台阶就算对）。
 *
 * ## 契约（必须和 `GT` 完全一致，否则 `eval.mjs` / `measure.mjs` / `shots.mjs` 要分叉）
 *
 * ```
 * distance(x,y,z) → { d: number, inside: boolean }
 * inside(x,y,z)   → boolean
 * raycast(ox,oy,oz,dx,dy,dz,maxT) → { i: number, t: number }
 * surfaceSamples(step) → Float32Array   // 3n 个坐标
 * bounds()        → { lo:number[], hi:number[] }
 * ```
 *
 * 🔴 **`inside` 在点云上没有定义**（点云不封闭，判断不了内外）。
 * 所以 `inside()` 一律返回 `false`，`distance().inside` 也一律 `false`。
 * 这意味着**「重建多长出来的肉」这一类指标在点云真值下量不了** ——
 * 这是真实的限制，不要用别的办法假装补上。幽灵顶点只能靠"离任何 GT 点都远"近似，
 * 而那和"多长肉"是两件事（前者是浮空，后者是填错内部）。
 *
 * ## 加速
 *
 * 均匀体素哈希（边长 `cell`）。查询时先看本格，再按距离逐环外扩，
 * 直到「最近环的最小可能距离 > 当前最优」为止。室内点云（几百万点、cell=5cm）
 * 单次查询通常只碰 1~3 格，比线性扫描快三四个数量级。
 */
export class PointGT {
  /**
   * @param {{pos:Float32Array|number[], cell?:number, cellForRaycast?:number}} o
   *   `pos` 是 3n 个坐标（米，世界系）。`cell` 是哈希格边长，默认 0.05。
   */
  constructor(o) {
    const pos = o.pos;
    const n = (pos.length / 3) | 0;
    this.n = n;
    this.pos = pos instanceof Float32Array ? pos : Float32Array.from(pos);
    this.cell = o.cell ?? 0.05;
    this.cellRay = o.cellForRaycast ?? Math.max(this.cell, 0.1);

    // 包围盒
    let lo0 = Infinity, lo1 = Infinity, lo2 = Infinity;
    let hi0 = -Infinity, hi1 = -Infinity, hi2 = -Infinity;
    for (let i = 0; i < n; i++) {
      const x = this.pos[i * 3], y = this.pos[i * 3 + 1], z = this.pos[i * 3 + 2];
      if (x < lo0) lo0 = x; if (x > hi0) hi0 = x;
      if (y < lo1) lo1 = y; if (y > hi1) hi1 = y;
      if (z < lo2) lo2 = z; if (z > hi2) hi2 = z;
    }
    this.lo = [lo0, lo1, lo2];
    this.hi = [hi0, hi1, hi2];
    this.center = [(lo0 + hi0) / 2, (lo1 + hi1) / 2, (lo2 + hi2) / 2];
    /**
     * 🔴 **能力标记：内外不可判**。
     *
     * `measure.mjs::occupancyScore()` 靠 `gt.inside()` 区分"真值实心格"和"真正的空"。
     * 点云没有封闭曲面，`inside()` 只能恒 false ⇒ 那样算出来的"说空正确率"**恒为 0%**，
     * 是**假红灯**（比假绿灯更糟：会让人去修一个不存在的问题）。
     *
     * 所以这里显式声明能力，让调用方直接跳过三态评分、报 `—`。
     * 符合项目铁律：「没观测给 —，不给假绿灯」。
     */
    this.canInside = false;

    /** 体素 → 点索引数组（普通 Map，不引三方库）。 */
    this.grid = new Map();
    const c = this.cell;
    for (let i = 0; i < n; i++) {
      const k = this._key(
        Math.floor(this.pos[i * 3] / c),
        Math.floor(this.pos[i * 3 + 1] / c),
        Math.floor(this.pos[i * 3 + 2] / c),
      );
      let a = this.grid.get(k);
      if (!a) { a = []; this.grid.set(k, a); }
      a.push(i);
    }
    /** 每格点数的上限统计 —— 太密说明 cell 选小了（查询会慢），留一个读数供体检。 */
    let maxPer = 0;
    for (const a of this.grid.values()) if (a.length > maxPer) maxPer = a.length;
    this.maxPerCell = maxPer;
  }

  _key(ix, iy, iz) {
    // 三质数异或（同 `vo.mjs` 的 hashCloud）：室内坐标落在 ±几千格，碰撞率可忽略
    return (ix * 73856093) ^ (iy * 19349663) ^ (iz * 83492791);
  }

  bounds() {
    return { lo: this.lo.slice(), hi: this.hi.slice(), center: this.center.slice() };
  }

  /**
   * 点到最近 GT 点的距离。
   *
   * 🔴 `inside` 恒为 `false`（点云不封闭，内外不可判，见文件头）。
   *
   * @param {number} x @param {number} y @param {number} z
   * @param {object} [opts]
   * @param {number} [opts.maxSearch=1.0] 搜索半径上限（米）。超出直接返回 `Infinity`。
   *
   *   🔴 **这个上限是必需的，不是优化。** 没有它，一个"浮空点"（重建长出去的幽灵）
   *   会让 `_nearest` 逐环外扩到包围盒对角线 —— 那是 O(环数³) 的格子扫描。
   *   实测评估运动基线立体的 5 万点里只要有几百个浮空点，
   *   **单次 `errStats` 就从秒级变成几分钟**（任务直接被 SIGTERM 掉，日志里什么都没有）。
   *   而在精度评估里 >1 m 的距离本来就没有区分度（都算"错"）。
   */
  distance(x, y, z, opts = {}) {
    const best = this._nearest(x, y, z, opts.maxSearch ?? 1.0);
    return { d: best, inside: false };
  }

  /** 最近点距离（米）。逐环外扩，剪枝条件是「环的最小可能距离 > 当前最优」。 */
  _nearest(x, y, z, maxSearch = 1.0) {
    const c = this.cell;
    /**
     * 🔴 **O(1) 包围盒粗筛，必须在扫格之前。**
     *
     * 只加"环数上限"是不够的：`maxSearch=1 m` / `cell=5 cm` ⇒ 21 环，
     * 扫下来是 `(2·21+1)³ ≈ 8 万` 个格子。实测 2 万次远点查询要 **110 秒**
     * （就是它把上一轮评估任务顶到 SIGTERM）。
     * 而"点根本不在地图附近"这件事，一次比较就能判出来 —— 先做它，99% 的浮空点瞬间返回。
     */
    if (x < this.lo[0] - maxSearch || x > this.hi[0] + maxSearch
      || y < this.lo[1] - maxSearch || y > this.hi[1] + maxSearch
      || z < this.lo[2] - maxSearch || z > this.hi[2] + maxSearch) return Infinity;

    const cx = Math.floor(x / c), cy = Math.floor(y / c), cz = Math.floor(z / c);
    let best = Infinity;
    // 环半径上限：包围盒对角线（超出去必然无点）+ **调用方给的搜索上限**
    const ringCap = Math.ceil(
      Math.hypot(this.hi[0] - this.lo[0], this.hi[1] - this.lo[1], this.hi[2] - this.lo[2]) / c,
    ) + 2;
    const ringLimit = Math.min(ringCap, maxSearch > 0 ? Math.ceil(maxSearch / c) + 1 : ringCap);
    for (let r = 0; r <= ringLimit; r++) {
      /**
       * 剪枝：第 r 环里任意点到 (x,y,z) 的距离下界。
       * 点在第 r 环 ⇒ 至少有一个轴向差 ≥ (r-1)·cell ⇒ 下界 (r-1)·cell。
       * r=0 时下界 0。
       */
      const lower = r <= 1 ? 0 : (r - 1) * c;
      if (lower > best) break;
      let found = false;
      for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
          for (let dz = -r; dz <= r; dz++) {
            // 只扫"壳"：至少一个分量到边界
            if (Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) !== r) continue;
            const a = this.grid.get(this._key(cx + dx, cy + dy, cz + dz));
            if (!a) continue;
            found = true;
            for (const i of a) {
              const px = this.pos[i * 3] - x, py = this.pos[i * 3 + 1] - y, pz = this.pos[i * 3 + 2] - z;
              const d2 = px * px + py * py + pz * pz;
              if (d2 < best * best) best = Math.sqrt(d2);
            }
          }
        }
      }
      // 剪枝全靠上面那句 `lower > best`；这里**不要再加"连续空环就退出"** ——
      // 远处可能还有点，提前退出会漏掉更近的解（第一版写过一句空的 if，纯是逻辑垃圾）。
    }
    return best;
  }

  /**
   * 点是否在实体内部 —— **点云下恒 false**。
   *
   * 保留这个方法是让调用方（`measure.mjs:195`）不用改；
   * 但语义要说清：它回答"不知道"，不是"不在里面"。
   */
  inside() {
    return false;
  }

  /**
   * 射线是否很快碰到点（用于 `verify` 之类的遮挡判断，不是精密 raycast）。
   *
   * 点云没有面，真正的"命中"没有定义。这里按步长沿射线走，走到某个点附近
   * （< `cell` 的 0.75 倍）就算命中，返回该点的索引与 t。
   * **这个结果只能用于"这里有没有东西"，不能用于"表面在哪"**。
   */
  raycast(ox, oy, oz, dx, dy, dz, maxT = 1e9) {
    const step = this.cellRay * 0.5;
    const hitR2 = (this.cellRay * 0.75) ** 2;
    let bestI = -1, bestT = maxT;
    for (let t = step; t <= maxT; t += step) {
      const x = ox + dx * t, y = oy + dy * t, z = oz + dz * t;
      const c = this.cellRay;
      const a = this.grid.get(this._key(Math.floor(x / c), Math.floor(y / c), Math.floor(z / c)));
      if (!a) continue;
      for (const i of a) {
        const px = this.pos[i * 3] - x, py = this.pos[i * 3 + 1] - y, pz = this.pos[i * 3 + 2] - z;
        if (px * px + py * py + pz * pz < hitR2) { bestI = i; bestT = t; break; }
      }
      if (bestI >= 0) break;
    }
    return { i: bestI, t: bestT };
  }

  /**
   * 表面采样（给覆盖率用）。返回 `{ pos, nrm, n }` —— **和 `GT.surfaceSamples` 完全同形**。
   *
   * 🔴 第一版只返回裸 `Float32Array`，`eval.mjs` 拿 `samples.n` 得到 `undefined`，
   *    覆盖率打印成 `0/undefined → 0.0%`。而 `measure.mjs` 里 `vis = new Uint8Array(samples.n)`
   *    会静默造一个 0 长数组 ⇒ **一个字都不报**，只有覆盖率是 0。
   *
   * 点云本身就是表面采样，但直接全给会：
   *   ① 几百万点 → `eval.mjs` 的逐点查询跑几十分钟；
   *   ② 分布极不均匀（墙根密、远处疏）→ 覆盖率被采样密度带偏。
   * 所以按 `step` 做体素去重（每格留一个代表）。
   *
   * `nrm` 由邻域 PCA 太贵，这里给**零向量**并明确注释：
   * `eval.mjs` 目前完全不用 `nrm`（只用 `pos` 和 `n`），但要满足契约免得以后
   * 有人拿它做光照/法向一致性检查时读到 undefined 而静默崩。
   *
   * 🔴 这不是"更准"，是"更省" —— 别拿它的数量当真实表面面积。
   */
  surfaceSamples(step = 0.06) {
    const s = Math.max(step, this.cell);
    const seen = new Set();
    const out = [];
    for (let i = 0; i < this.n; i++) {
      const x = this.pos[i * 3], y = this.pos[i * 3 + 1], z = this.pos[i * 3 + 2];
      const k = this._key(Math.floor(x / s), Math.floor(y / s), Math.floor(z / s));
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(x, y, z);
    }
    const pos = Float32Array.from(out);
    return { pos, nrm: new Float32Array(pos.length), n: pos.length / 3 };
  }
}

/**
 * 从深度图 + 位姿反投影出世界点云 —— 造 `PointGT` 的输入。
 *
 * `cam` 必须带 `basis`（或 yaw/pitch/roll 齐全）才准；这里直接用 `basisOfCam`
 * 保证和融合链路同一套约定（`scene/depth.js`）。
 */
export function pointsFromFrame(depth, w, h, cam, opts = {}) {
  const stride = Math.max(1, opts.stride ?? 2);
  const zMin = opts.zMin ?? 0.1;
  const zMax = opts.zMax ?? 50;
  const B = opts.basis
    ? { fwd: opts.basis.fwd, right: opts.basis.right, up: opts.basis.up }
    : basisOfCamLocal(cam);
  const out = [];
  const idx = [];
  for (let v = 0; v < h; v += stride) {
    const yc = (cam.cy - v) / cam.f;
    for (let u = 0; u < w; u += stride) {
      const Z = depth[v * w + u];
      if (!(Z >= zMin && Z <= zMax)) continue;
      const xc = (u - cam.cx) / cam.f;
      const p = cam.pos;
      out.push(
        p[0] + B.right[0] * xc * Z + B.up[0] * yc * Z + B.fwd[0] * Z,
        p[1] + B.right[1] * xc * Z + B.up[1] * yc * Z + B.fwd[1] * Z,
        p[2] + B.right[2] * xc * Z + B.up[2] * yc * Z + B.fwd[2] * Z,
      );
      idx.push(v * w + u);
    }
  }
  return { pos: Float32Array.from(out), idx: Int32Array.from(idx) };
}

/** `basisOfCam` 的本地副本（避免从 `scene/depth.js` 反向依赖，保持本文件可独立单测）。 */
function basisOfCamLocal(cam) {
  if (cam && cam.basis) {
    const M = cam.basis;
    return {
      right: [M[0][0], M[1][0], M[2][0]],
      up: [M[0][1], M[1][1], M[2][1]],
      fwd: [M[0][2], M[1][2], M[2][2]],
    };
  }
  const y = ((cam?.yaw ?? 0) * Math.PI) / 180;
  const p = ((cam?.pitch ?? 0) * Math.PI) / 180;
  const cy = Math.cos(y), sy = Math.sin(y), cp = Math.cos(p), sp = Math.sin(p);
  const fwd = [-sy * cp, -sp, cy * cp];
  const right = [-cy, 0, -sy];
  const up = [
    right[1] * fwd[2] - right[2] * fwd[1],
    right[2] * fwd[0] - right[0] * fwd[2],
    right[0] * fwd[1] - right[1] * fwd[0],
  ];
  return { fwd, right, up };
}
