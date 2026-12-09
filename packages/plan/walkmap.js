/**
 * walkmap.js — 从 TSDF 长出"能不能站、能不能走过去"的 2.5D 地图，并在它上面跑 A*。
 *
 * 这一步才是第 1 步真正的验收对象（交接 §2.1）：**不是"能出点云"，是"能回答空间问题"**。
 *
 * ## 为什么是 2.5D 而不是 3D ESDF
 *
 * 走路由的是"地面高度 + 净空"，这两个量每个 (x,z) 格只有一个值。3D ESDF 能表达更多
 * （悬空平台、桥），但代价是每帧几百万体素的传播，而且对"走过去"没有额外信息。
 * 第 2 步接 MC（人形、只能走）就该用 2.5D。真要 3D 的时候（比如飞行）再换。
 *
 * ## 怎么从 TSDF 里取地面
 *
 * TSDF 只在表面 ±μ 内分配体素，房间中间的空气**没有数据**（NaN）。
 * 所以不能"沿 y 扫符号变化"——中段全是 NaN。正确做法是只看**真的存在表面**的地方：
 *   地面 = 该 (x,z) 上，法向朝上的零交叉里最高的那个
 *   天花板/障碍 = 该 (x,z) 上，法向朝下、且在地面之上的零交叉里最低的那个
 * 法向取 TSDF 梯度的 y 分量（sdf 由实体指向空，所以地面法向朝上）。
 *
 * ## 森林/山坡上为什么 A* 不通（2026-12-02 量过，别怀疑是这里写错）
 *
 * `natforest`（真值深度、373 档）：**83% 的栅格列根本没有地面数据**
 * （树冠把地面挡了），有地面的 52992 列里**净空判死 0 格** —— 也就是说
 * `minClearance` / `maxFloorJump` 一个都没卡，碎是**没数据**碎的：
 * 318 个连通块，最大 16162 格；20 个相机脚下有 14 个测不到脚下地面。
 * `--walk-seed 1` 能把树冠孤岛切干净（318 → 20 块），但只能保住走过的那一片。
 *
 * ⇒ 想走通森林只有一条路：**补地面观测**（前端/机位），不是调这里的参数。
 * `natopen`（开阔地）同一个函数跑得很好：A* 9.19 m / 直线 8.25 m。
 *
 * ## 增量（2026-12-03，T3）
 *
 * `WalkmapBuilder` 把"扫体素"这一步按**块**做成增量的：只有这一帧真的写过的块
 * （`Tsdf.meta.get(slot).last` 变了）才需要重扫，其余块的零交叉贡献直接复用。
 * 铺格 / 补孔 / 判可走这三步是 O(格数)，很快，仍然每次全量重算 —— 这样增量版
 * 和全量版**逐位一致**（不是"误差 0.5% 以内"，是同一个函数算出来的）。
 *
 * 必须重扫的不只是脏块：零交叉在**块的边界上**要用到上一/下一层的体素
 * （`sdfAtV` 会跨块查），法向也要 ±1 体素。所以脏块要扩到**6 邻域**再扫。
 *
 * ## 已知边界
 *
 * · 一个 (x,z) 格里如果有两级台阶（0.1 m 的格子里通常没有），只记最高那级。
 * · 悬空结构（桥、屋檐）下面能走，但"桥面到天花板的净空"会算成 0 → 判不可走。
 *   第 1 步的场景里没有这种东西；第 2 步真需要时把 ceil 换成"从地面往上第一个阻挡"。
 */

import { blockKey } from '../visual/tsdf.js';

const WALK_DEFAULTS = Object.freeze({
  cell: 0.10,          // 栅格边长（米），和 TSDF 体素一致
  /**
   * 只在"离某个高度带"里找地面。
   *
   * ⚠️ 原来是写死的 `-0.5 ~ 3.2`（合成场景里地面在 y=0、人眼 1.62）。
   * 接真 MC 时地面在 y=101，整张走行图直接 0 格 —— 而且**不报错**，
   * 只是"0 块空地、A* 无路"，看起来像重建塌了。现在默认取 TSDF 自己的 y 范围。
   */
  yMin: null,
  yMax: null,
  /** 玩家高 1.8 m，留 5 cm 余量 */
  minClearance: 1.85,
  /** MC 自动上台阶 0.6 格 */
  maxStepUp: 0.62,
  /**
   * 每列取哪一层做地面。
   *
   * · `lowest`（默认）—— **最低的、且有足够净空的那层朝上表面**。
   * · `highest` —— 最高的朝上表面（2026-12-01 之前的唯一行为）。
   *
   * 🔴 为什么必须改：房间里最高的朝上表面就是地板，没歧义。**森林里不是** ——
   * 每一块树叶的顶面都是朝上表面，于是整片树冠被当成了地面：
   * 实测 `natforest` 的地面高度横跨 **30 m**（相机 y 的 -22 ~ +8），
   * 走行图碎成 **1330 个连通块**，A* 永远无路。而这不是覆盖率问题 ——
   * 同一批帧用真值深度重建，走行图一样碎。
   */
  floorMode: 'lowest',
  /**
   * 允许选中的地面比本列**最低**的朝上表面高多少（米）。
   * 超过就判这列不可走 —— 防止把树冠顶面当成地面。
   */
  maxFloorJump: 1.5,
  /** 法向 y 分量阈值：> 0.55 算地面，< -0.55 算天花板 */
  upDot: 0.55,
});

/** 原地升序插入排序（小数组比 `Array#sort` 快得多，见 `resolveMap` 里的注释） */
function insertionSortAsc(a) {
  for (let i = 1; i < a.length; i++) {
    const v = a[i];
    let j = i - 1;
    while (j >= 0 && a[j] > v) { a[j + 1] = a[j]; j--; }
    a[j + 1] = v;
  }
}

/** 二维格 key（和 `2026-12-02` 之前的写法一致，改它等于改全套数字） */
const cellKeyOf = (ix, iz) => (ix + 8192) * 65536 + (iz + 8192);

/**
 * 扫一个块，把"沿 y 的零交叉"按**格**记进 `ups` / `downs`。
 *
 * 🔴 块外面那层要看邻居：`s1` 是 (vy+1) 的 sdf，跨块时用 `sdfAtV` 查；
 * 法向的 4 个差分也都跨块。所以**块边界上的结果依赖邻居块** → 增量更新要把脏块
 * 扩到 6 邻域（见 `WalkmapBuilder.update`）。
 */
function scanBlock(t, o, slot, m, yLo, yHi, ups, downs) {
  const S = t.sdf, W = t.wht, vs = t.voxel;
  const base = slot * 4096;
  const bx0 = m.bx * 16, by0 = m.by * 16, bz0 = m.bz * 16;
  const cell = o.cell;
  const sdfAtV = (vx, vy, vz) => {
    const s2 = t.blocks.get(blockKey(vx >> 4, vy >> 4, vz >> 4));
    if (s2 === undefined) return NaN;
    const i2 = s2 * 4096 + ((vy & 15) << 8) + ((vz & 15) << 4) + (vx & 15);
    return W[i2] ? S[i2] : NaN;
  };
  for (let lz = 0; lz < 16; lz++) {
    for (let ly = 0; ly < 16; ly++) {
      const row = base + (ly << 8) + (lz << 4);
      for (let lx = 0; lx < 16; lx++) {
        const i = row + lx;
        if (!W[i]) continue;
        const s0 = S[i];
        // 只需要朝上那一侧：与 +y 邻居比较
        const si = i + 256;
        const s1 = (ly < 15) ? (W[si] ? S[si] : NaN)
          : sdfAtV(bx0 + lx, by0 + ly + 1, bz0 + lz);
        if (Number.isNaN(s1)) continue;
        if ((s0 > 0) === (s1 > 0)) continue;
        const vx = bx0 + lx, vy = by0 + ly, vz = bz0 + lz;
        // 体素 vy 的采样点在**中心** (vy+0.5)·vs，零交叉再插值 t·vs。
        // 少了 0.5 就是整张地面高度偏 5 cm —— 和 surface.js 里同一个坑。
        const y = (vy + 0.5 + s0 / (s0 - s1)) * vs;
        if (y < yLo || y > yHi) continue;
        // 法向 y（中心差分；用体素级近似，省掉三线性）
        const gx = sdfAtV(vx + 1, vy, vz) - sdfAtV(vx - 1, vy, vz);
        const gy = sdfAtV(vx, vy + 1, vz) - sdfAtV(vx, vy - 1, vz);
        const gz = sdfAtV(vx, vy, vz + 1) - sdfAtV(vx, vy, vz - 1);
        const gl = Math.sqrt(gx * gx + gy * gy + gz * gz);
        if (!(gl > 0)) continue;
        const ny = gy / gl;
        const wx = (vx + 0.5) * vs, wz = (vz + 0.5) * vs;
        const k = cellKeyOf(Math.floor(wx / cell), Math.floor(wz / cell));
        if (ny > o.upDot) ups.push(k, y);
        else if (ny < -o.upDot) downs.push(k, y);
      }
    }
  }
}

/** y 带的上下界（默认跟着 TSDF 已分配的块走，见 `WALK_DEFAULTS.yMin`） */
function yBandOf(t, o) {
  let extY0 = Infinity, extY1 = -Infinity;
  for (const m of t.meta.values()) {
    if (m.by < extY0) extY0 = m.by;
    if (m.by > extY1) extY1 = m.by;
  }
  const vs = t.voxel;
  return {
    yLo: o.yMin ?? (extY0 * 16 - 16) * vs,
    yHi: o.yMax ?? (extY1 * 16 + 32) * vs,
  };
}

/** TSDF 已分配块的 xz 范围 → 栅格几何 */
function geometryOf(t, cell) {
  if (t.meta.size === 0) throw new Error('TSDF 是空的，没法建走行图');
  let bx0 = Infinity, bx1 = -Infinity, bz0 = Infinity, bz1 = -Infinity;
  for (const m of t.meta.values()) {
    if (m.bx < bx0) bx0 = m.bx; if (m.bx > bx1) bx1 = m.bx;
    if (m.bz < bz0) bz0 = m.bz; if (m.bz > bz1) bz1 = m.bz;
  }
  const cellM = t.blockMeters;
  const x0 = bx0 * cellM, z0 = bz0 * cellM;
  const nx = Math.ceil(((bx1 + 1) * cellM - x0) / cell) + 1;
  const nz = Math.ceil(((bz1 + 1) * cellM - z0) / cell) + 1;
  return { x0, z0, nx, nz };
}

/**
 * 把"每块贡献的零交叉"合成走行图（铺格 + 每列选地面 + 补孔 + 判可走）。
 * 这一段是 O(格数)，很快，增量和全量共用同一份代码 —— 这是"逐位一致"的来源。
 */
function resolveMap(t, o, blockCols) {
  const DBG = !!process.env.DSH_WM_DEBUG;
  const T0 = performance.now();
  const cell = o.cell;
  const floorMap = new Map();   // cellKey → 朝上表面 y 列表
  const ceilMap = new Map();    // cellKey → 朝下表面 y 列表
  let crossings = 0;
  for (const { ups, downs } of blockCols.values()) {
    for (let i = 0; i < ups.length; i += 2) {
      const k = ups[i], y = ups[i + 1];
      let a = floorMap.get(k);
      if (!a) floorMap.set(k, (a = []));
      a.push(y); crossings++;
    }
    for (let i = 0; i < downs.length; i += 2) {
      const k = downs[i], y = downs[i + 1];
      let a = ceilMap.get(k);
      if (!a) ceilMap.set(k, (a = []));
      a.push(y); crossings++;
    }
  }

  if (DBG) console.log(`      merge ${(performance.now() - T0).toFixed(1)} ms（${floorMap.size} 格）`);
  const { x0, z0, nx, nz } = geometryOf(t, cell);
  const floor = new Float32Array(nx * nz).fill(NaN);
  const ceil = new Float32Array(nx * nz).fill(NaN);
  const walk = new Uint8Array(nx * nz);

  // ── 逐列选地面
  //
  // 🔴 这里是这一层对"自然地形"唯一真正的适配点，见 `WALK_DEFAULTS.floorMode`：
  //    一列里可能有**好几个**朝上表面（森林：地面 + 层层树叶的顶面）。
  //    取"最低的、且头顶有够净空的那一层"才是机器人真正能站的；
  //    取"最高的"在房间里等价（房间只有地板），在森林里会选到树冠。
  for (const [k, ups] of floorMap) {
    const ix = Math.floor(k / 65536) - 8192;
    const iz = (k % 65536) - 8192;
    const gx = Math.round((ix * cell - x0) / cell), gz = Math.round((iz * cell - z0) / cell);
    if (gx < 0 || gz < 0 || gx >= nx || gz >= nz) continue;
    const p = gz * nx + gx;
    const downs = ceilMap.get(k);
    // 🔴 不要 `arr.sort(比较器)`：12000 个列 × 两个数组，`sort` 的函数调用开销比
    //    排序本身大一个量级（实测这一处占 6 ms）。列里通常只有 1~5 个数，插入排序。
    if (downs) insertionSortAsc(downs);
    insertionSortAsc(ups);

    if (o.floorMode === 'highest') {
      floor[p] = ups[ups.length - 1];
      if (downs && downs.length) ceil[p] = downs[0];
      continue;
    }
    for (const u of ups) {
      // 头顶最近的一层朝下表面；**没有就是天空**，净空算无穷（户外场景全靠这条，
      // 少了它整张图会 0 格 —— 一开始就是这样，单测 31~34 立刻炸出来）
      let c;
      if (downs) { for (const d of downs) if (d > u + 0.05) { c = d; break; } }
      if (c !== undefined && c - u < o.minClearance) continue;
      // 不许"跳到树冠上当地面"：比本列最低的朝上表面高太多，说明脚下那层被挡住了、
      // 机器人根本站不上去，宁可判"不可走"也别造一个假的可走孤岛。
      if (u - ups[0] > o.maxFloorJump) break;
      floor[p] = u;
      if (c !== undefined) ceil[p] = c;
      break;
    }
  }

  // ── 小孔补全（free-space completion）
  //
  // 门上/墙根那几格地面经常"没测到"：相机贴得近、俯仰只有 ±6°，那 0.3 m 宽的
  // 一条正好夹在可视区之间。结果就是**整条走廊变成孤岛，A* 从客厅走不进去** ——
  // 实测 trunc=0.2 时 room 场景门洞处断一条 0.4 m 的带，A* 只能退到 4.5 m 外。
  // 这不是算法该纠结的地方：占据栅格建图里"补小孔"是标准动作。
  // 判据：5×5 邻域里 ≥8 个有地面，且它们的高度极差 < 0.25 m（不跨越台阶）。
  if (DBG) console.log(`      cols ${(performance.now() - T0).toFixed(1)} ms`);
  const FR = 2, FMIN = 8;
  /**
   * 🔴 这里**不许每格 `const vals = []`**：53550 格 × 2 遍 × 每遍一个数组 =
   * 十万次分配，实测这一块占了 `resolveMap` 的一半以上（`--tick 1` 时单次更新
   * 从 25.7 ms 掉到 15 ms 就是靠这一条）。改成复用一块 scratch + 手写插入排序
   * （最多 24 个数，插入排序比 `sort` 还快），**结果逐位不变**。
   */
  const scratch = new Float64Array((FR * 2 + 1) * (FR * 2 + 1));
  const near = new Uint8Array(nx * nz);
  const cand = [];
  /** 把"有地面的格"周围 FR 格标成候选（补孔只可能发生在那儿，别的一格能省 24 次读） */
  const markCandidates = (src) => {
    cand.length = 0;
    near.fill(0);
    for (let z = 0; z < nz; z++) {
      for (let x = 0; x < nx; x++) {
        const p = z * nx + x;
        const v = src[p];
        if (!(v === v)) continue;
        /**
         * 🔴 **不许** `|| near[p] === 1` 跳过：`near` 是"候选"标记，不是"处理过"标记。
         * 一个有效格如果已经被别人的邻域覆盖过，跳过它就会漏标**它自己**的 ±2 邻域
         * —— 外圈那几格补不出来，实测 room 场景可走格 5359 → 5247（少 112 格）。
         */
        for (let dz = -FR; dz <= FR; dz++) {
          const zz = z + dz;
          if (zz < 0 || zz >= nz) continue;
          for (let dx = -FR; dx <= FR; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= nx) continue;
            near[zz * nx + xx] = 1;
          }
        }
      }
    }
    // 候选里**只留空洞**（有地面的格本来就跳过，放进候选集只是让循环白转）
    for (let p = 0; p < near.length; p++) {
      if (!near[p]) continue;
      const v = src[p];
      if (!(v === v)) cand.push(p);
    }
  };
  for (let pass = 0; pass < 2; pass++) {
    const src = Float32Array.from(floor);
    markCandidates(src);
    let filled = 0;
    for (let ci = 0; ci < cand.length; ci++) {
      const p = cand[ci];
      {
        if (src[p] === src[p]) continue;
        const z = (p / nx) | 0, x = p - z * nx;
        let cnt = 0;
        for (let dz = -FR; dz <= FR; dz++) {
          const zz = z + dz;
          if (zz < 0 || zz >= nz) continue;
          for (let dx = -FR; dx <= FR; dx++) {
            if (!dx && !dz) continue;
            const xx = x + dx;
            if (xx < 0 || xx >= nx) continue;
            const v = src[zz * nx + xx];
            if (v === v) scratch[cnt++] = v;
          }
        }
        if (cnt < FMIN) continue;
        // 插入排序（前 cnt 个），顺便拿到 min/max
        for (let a = 1; a < cnt; a++) {
          const v = scratch[a];
          let b = a - 1;
          while (b >= 0 && scratch[b] > v) { scratch[b + 1] = scratch[b]; b--; }
          scratch[b + 1] = v;
        }
        if (scratch[cnt - 1] - scratch[0] > 0.25) continue;
        floor[p] = scratch[cnt >> 1];
        filled++;
      }
    }
    if (!filled) break;
  }

  if (DBG) console.log(`      holefill ${(performance.now() - T0).toFixed(1)} ms`);
  // ── 判"空地"：有地面 + 净空够。
  //
  // 🔴 高差**不在这里判**。旧版"任一邻格高差 > 0.62 m 就把本格判死"会在
  // 有噪声的地面上切出一圈圈假薄墙：street 场景被切成 583 个连通块，
  // A* 从起点根本走不出去。高差是**边**的属性，不是**格**的属性 ——
  // 放到 A* 的连边上判（见 astar 里的掉/爬上限）。
  let nWalk = 0;
  for (let z = 0; z < nz; z++) {
    for (let x = 0; x < nx; x++) {
      const p = z * nx + x;
      const fy = floor[p];
      if (!(fy === fy)) continue;
      const cy = ceil[p];
      if (cy === cy && cy - fy < o.minClearance) continue;
      walk[p] = 1; nWalk++;
    }
  }

  if (DBG) console.log(`      walk ${(performance.now() - T0).toFixed(1)} ms`);
  return {
    x0, z0, nx, nz, cell, floor, ceil, walk, crossings,
    stats: { cells: nx * nz, walkable: nWalk, floorPts: floorMap.size, ceilPts: ceilMap.size },
  };
}

/**
 * 全量：从零建一张走行图。
 * @param {import('../visual/tsdf.js').Tsdf} t
 * @returns {{x0:number,z0:number,nx:number,nz:number,cell:number,
 *            floor:Float32Array, ceil:Float32Array, walk:Uint8Array, stats:object}}
 */
export function buildWalkmap(t, opts = {}) {
  const o = { ...WALK_DEFAULTS, ...opts };
  const { yLo, yHi } = yBandOf(t, o);
  const blockCols = new Map();
  for (const [slot, m] of t.meta) {
    const ups = [], downs = [];
    scanBlock(t, o, slot, m, yLo, yHi, ups, downs);
    blockCols.set(blockKey(m.bx, m.by, m.bz), { ups, downs });
  }
  return resolveMap(t, o, blockCols);
}

/**
 * **增量**走行图：只重扫"这一帧真的写过"的块（以及它们的 6 邻域）。
 *
 * ## 增量到什么程度（这是 T3 的验收口径）
 *
 * · **体素扫描**：只扫脏块。这是原来的大头（`trajopen` 320 档 1022 块 ≈ 4.2 M 体素，
 *   占 `buildWalkmap` 78.9 ms 里的大部分）。
 * · **铺格 / 每列选地面 / 补孔 / 判可走**：仍然全量重算（O(格数)，几毫秒）。
 *   这样增量版和全量版**完全相同** —— 不是"差 0.5% 以内"，是同一个函数。
 *
 * `Tsdf` 侧不需要新字段：`meta.get(slot).last` 本来就是"最后一次写到这个块的帧号"
 * （`integrate` 和 `_carve` 都会更新它），拿来当块版本正好。
 */
export class WalkmapBuilder {
  constructor(t, opts = {}) {
    this.t = t;
    this.o = { ...WALK_DEFAULTS, ...opts };
    this.cols = new Map();       // blockKey → { ups:number[], downs:number[] }（扁平 [key,y,...]）
    this.lastFrame = -1;
    this.wm = null;
    this.stats = { updates: 0, fullScans: 0, dirtyBlocks: 0, lastMs: 0, lastScanMs: 0 };
  }

  /** 元信息：这一版地图的"版本号"（给重规划缓存用） */
  get version() { return this.stats.updates; }

  /**
   * @param {{full?:boolean}} [o] `full` 强制全量重扫（TSDF 被整体换过时用）
   * @returns {object} 走行图（`floor`/`walk`/`ceil`/`x0`… 与 `buildWalkmap` 同构）
   */
  update(o = {}) {
    const t = this.t, O = this.o;
    const tAll = Date.now();
    const { yLo, yHi } = yBandOf(t, O);
    /**
     * 🔴 y 带变了就**必须全量重扫**：缓存里每块贡献的零交叉是按当时的 y 带裁过的，
     * 带子一放宽（新块更高/更低），旧块里被裁掉的那些交叉就永远补不回来了 ——
     * 表现是"增量图和全量图不一致"，而且只在场景长大时才出现。
     */
    const bandChanged = this.band && (this.band.yLo !== yLo || this.band.yHi !== yHi);
    const full = o.full === true || !this.wm || bandChanged;
    this.band = { yLo, yHi };

    // 1) 脏块：这一帧写过（`last` 变了）、或者整块消失了
    const dirty = new Set();
    if (full) {
      for (const [slot, m] of t.meta) dirty.add(blockKey(m.bx, m.by, m.bz));
    } else {
      for (const [slot, m] of t.meta) {
        if ((m.wr ?? m.last) > this.lastFrame) dirty.add(blockKey(m.bx, m.by, m.bz));
      }
      for (const k of this.cols.keys()) if (!t.blocks.has(k)) dirty.add(k);
    }

    // 2) 扩到 6 邻域（块的边界体素要用邻居的 sdf，法向差分也跨块）
    if (!full && dirty.size) {
      const extra = [];
      for (const k of dirty) {
        const z0 = (k % 65536) - 8192;
        const y0 = (Math.floor(k / 65536) % 65536) - 8192;
        const x0 = Math.floor(k / 65536 / 65536) - 8192;
        for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
          const kk = blockKey(x0 + dx, y0 + dy, z0 + dz);
          if (kk >= 0) extra.push(kk);
        }
      }
      for (const kk of extra) dirty.add(kk);
    }

    // 3) 重扫脏块
    const tScan = Date.now();
    let scanned = 0;
    for (const k of dirty) {
      const slot = t.blocks.get(k);
      if (slot === undefined) { this.cols.delete(k); continue; }
      const m = t.meta.get(slot);
      if (!m) { this.cols.delete(k); continue; }
      const ups = [], downs = [];
      scanBlock(t, O, slot, m, yLo, yHi, ups, downs);
      this.cols.set(k, { ups, downs });
      scanned++;
    }
    const scanMs = Date.now() - tScan;

    // 4) 铺格（全量，但只是合并 + O(格数)）
    this.wm = resolveMap(t, O, this.cols);
    this.lastFrame = t.frame - 1;      // 这一帧之前写过的都算扫过了
    this.stats.updates++;
    if (full) this.stats.fullScans++;
    this.stats.dirtyBlocks = scanned;
    this.stats.lastScanMs = scanMs;
    this.stats.lastMs = Date.now() - tAll;
    this.wm.stats = { ...this.wm.stats, incremental: { dirty: scanned, scanMs, ms: this.stats.lastMs }, version: this.stats.updates };
    return this.wm;
  }
}

export function seedWalkable(wm, seeds, opts = {}) {
  const eyeH = opts.eyeH ?? 1.62;
  const step = opts.maxStepUp ?? 0.62;
  const N = wm.nx * wm.nz;
  const seen = new Uint8Array(N);
  const st = [];
  let seeded = 0;
  for (const s of seeds) {
    const c = cellOf(wm, s.x, s.z);
    if (c < 0) continue;
    const y = s.y - eyeH;
    // 种子列的地面用相机高度**覆盖**测出来的值：脚底下那格常常根本没被看到，
    // 而"我站在这儿"比任何测量都可靠。
    wm.floor[c] = y;
    wm.walk[c] = 1;
    if (!seen[c]) { seen[c] = 1; st.push(c); seeded++; }
  }
  // 4 邻接 + 斜角（与 components 一致），只准小高差
  const D = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  while (st.length) {
    const cur = st.pop();
    const fy = wm.floor[cur];
    const x = cur % wm.nx, z = (cur / wm.nx) | 0;
    for (const [dx, dz] of D) {
      const xx = x + dx, zz = z + dz;
      if (xx < 0 || zz < 0 || xx >= wm.nx || zz >= wm.nz) continue;
      const j = zz * wm.nx + xx;
      if (seen[j] || !wm.walk[j]) continue;
      const f = wm.floor[j];
      if (!(f === f) || Math.abs(f - fy) > step) continue;
      seen[j] = 1; st.push(j);
    }
  }
  let kept = 0, dropped = 0;
  for (let i = 0; i < N; i++) {
    if (!wm.walk[i]) continue;
    if (seen[i]) kept++; else { wm.walk[i] = 0; dropped++; }
  }
  wm.stats.walkable = kept;
  wm.stats.seedDropped = dropped;
  return { seeded, kept, dropped };
}

/** 世界坐标 → 栅格下标（越界返回 -1）。 */
export function cellOf(wm, x, z) {
  const ix = Math.round((x - wm.x0) / wm.cell), iz = Math.round((z - wm.z0) / wm.cell);
  if (ix < 0 || iz < 0 || ix >= wm.nx || iz >= wm.nz) return -1;
  return iz * wm.nx + ix;
}

/**
 * 可走区域的连通块（4 邻接 flood fill）。
 *
 * 为什么要它：光看"可走格总数"完全不能说明路通不通 —— 街景一次实测
 * 有 579 个连通块，最大的 2.8 万格，其余都是零碎小口袋。**规划器只关心
 * "起点的那个块有多大、终点能不能落在同一个块里"**。
 * @returns {{labels:Int32Array, n:number, sizes:Int32Array, big:number}}
 */
export function components(wm) {
  const N = wm.nx * wm.nz;
  const labels = new Int32Array(N).fill(-1);
  const sizes = [];
  let n = 0;
  const st = [];
  for (let i = 0; i < N; i++) {
    if (!wm.walk[i] || labels[i] >= 0) continue;
    st.length = 0; st.push(i); labels[i] = n;
    let c = 0;
    while (st.length) {
      const cur = st.pop(); c++;
      const x = cur % wm.nx, z = (cur / wm.nx) | 0;
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dz) continue;
          const xx = x + dx, zz = z + dz;
          if (xx < 0 || zz < 0 || xx >= wm.nx || zz >= wm.nz) continue;
          const j = zz * wm.nx + xx;
          if (wm.walk[j] && labels[j] < 0) { labels[j] = n; st.push(j); }
        }
      }
    }
    sizes.push(c); n++;
  }
  const arr = Int32Array.from(sizes);
  let big = 0;
  for (let i = 1; i < arr.length; i++) if (arr[i] > arr[big]) big = i;
  return { labels, n, sizes: arr, big };
}

/** 找离 (x,z) 最近、且属于指定连通块的可走格。 */
export function snapInComponent(wm, labels, label, x, z, maxR = 200) {
  const cx = Math.round((x - wm.x0) / wm.cell), cz = Math.round((z - wm.z0) / wm.cell);
  for (let r = 0; r <= maxR; r++) {
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        if (r > 0 && Math.abs(dx) !== r && Math.abs(dz) !== r) continue;
        const ix = cx + dx, iz = cz + dz;
        if (ix < 0 || iz < 0 || ix >= wm.nx || iz >= wm.nz) continue;
        const i = iz * wm.nx + ix;
        if (wm.walk[i] && labels[i] === label) return i;
      }
    }
  }
  return -1;
}
/**
 * 找离 (x,z) 最近的可走格。**必须做这一步**：机器人的脚下那块地面
 * 常常正好是"看不见的"（相机俯仰只有 ±6°，1.6 m 正下方根本不在画面里），
 * 于是起点格的 floor 是 NaN。规划器本来就该吸附到最近的自由格上。
 * @returns {number} 栅格下标，找不到 → -1
 */
export function snapToWalkable(wm, x, z, maxR = 60) {
  const c = cellOf(wm, x, z);
  if (c >= 0 && wm.walk[c]) return c;
  const cx = Math.round((x - wm.x0) / wm.cell), cz = Math.round((z - wm.z0) / wm.cell);
  for (let r = 1; r <= maxR; r++) {
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.abs(dx) !== r && Math.abs(dz) !== r) continue;      // 只扫环
        const ix = cx + dx, iz = cz + dz;
        if (ix < 0 || iz < 0 || ix >= wm.nx || iz >= wm.nz) continue;
        const i = iz * wm.nx + ix;
        if (wm.walk[i]) return i;
      }
    }
  }
  return -1;
}

/**
 * A*（8 邻接，斜走 √2，上台阶额外加价）。第 3 步换 D* Lite 时这个接口不用变。
 * @returns {{path:{x:number,z:number,y:number}[], length:number, cost:number, expanded:number} | null}
 */
export function astar(wm, start, goal, opts = {}) {
  const maxStep = opts.maxStepUp ?? WALK_DEFAULTS.maxStepUp;
  const maxDrop = opts.maxDrop ?? 1.2;               // 可以跳下去，但要有限度
  // 起点/终点都吸附到最近的可走格（见 snapToWalkable 的注释）
  const s = snapToWalkable(wm, start[0], start[1]);
  const g = snapToWalkable(wm, goal[0], goal[1]);
  if (s < 0 || g < 0) return null;

  const N = wm.nx * wm.nz;
  const gScore = new Float32Array(N).fill(Infinity);
  const from = new Int32Array(N).fill(-1);
  const closed = new Uint8Array(N);
  const gx = (i) => i % wm.nx, gz = (i) => (i / wm.nx) | 0;
  const h = (i) => {
    const dx = Math.abs(gx(i) - gx(g)), dz = Math.abs(gz(i) - gz(g));
    return (dx + dz) + (Math.SQRT2 - 2) * Math.min(dx, dz);
  };
  // 简单二叉堆
  const heap = [s];
  const cost = [0];
  gScore[s] = 0;
  const push = (i, c) => {
    let k = heap.length;
    heap.push(i); cost.push(c);
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (cost[p] <= cost[k]) break;
      [heap[p], heap[k]] = [heap[k], heap[p]];
      [cost[p], cost[k]] = [cost[k], cost[p]];
      k = p;
    }
  };
  const pop = () => {
    const top = heap[0], tc = cost[0];
    const li = heap.pop(), lc = cost.pop();
    if (heap.length) {
      heap[0] = li; cost[0] = lc;
      let k = 0;
      for (;;) {
        const l = 2 * k + 1, r = l + 1;
        let m = k;
        if (l < heap.length && cost[l] < cost[m]) m = l;
        if (r < heap.length && cost[r] < cost[m]) m = r;
        if (m === k) break;
        [heap[m], heap[k]] = [heap[k], heap[m]];
        [cost[m], cost[k]] = [cost[k], cost[m]];
        k = m;
      }
    }
    return [top, tc];
  };

  for (let it = 0; it < N; it++) {
    if (!heap.length) return null;
    const [cur] = pop();
    if (cur === g) break;
    if (closed[cur]) continue;
    closed[cur] = 1;
    const cz = gz(cur), cx = gx(cur);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dz) continue;
        const x = cx + dx, z = cz + dz;
        if (x < 0 || z < 0 || x >= wm.nx || z >= wm.nz) continue;
        const nb = z * wm.nx + x;
        if (!wm.walk[nb] || closed[nb]) continue;
        const dh = wm.floor[nb] - wm.floor[cur];
        if (dh > maxStep || dh < -maxDrop) continue;
        const step = (dx && dz ? Math.SQRT2 : 1) + Math.max(0, dh) * 1.5;
        const ng = gScore[cur] + step;
        if (ng < gScore[nb]) {
          gScore[nb] = ng;
          from[nb] = cur;
          push(nb, ng + h(nb));
        }
      }
    }
  }
  if (!Number.isFinite(gScore[g])) return null;

  const path = [];
  for (let i = g; i >= 0; i = from[i]) {
    path.push({ x: wm.x0 + gx(i) * wm.cell, z: wm.z0 + gz(i) * wm.cell, y: wm.floor[i] });
    if (i === s) break;
  }
  path.reverse();
  let len = 0;
  for (let i = 1; i < path.length; i++) {
    len += Math.hypot(path[i].x - path[i - 1].x, path[i].z - path[i - 1].z,
      path[i].y - path[i - 1].y);
  }
  return { path, length: len, cost: gScore[g], expanded: 0 };
}

/**
 * 走行图 → RGB 图（给肉眼验收用）。
 * 可走 = 按地面高度上色（低=蓝，高=红），不可走 = 深灰，无地面 = 黑。
 */
export function walkmapImage(wm, opts = {}) {
  const { nx, nz } = wm;
  const rgb = new Uint8Array(nx * nz * 3);
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < wm.floor.length; i++) {
    const f = wm.floor[i];
    if (!(f === f) || !wm.walk[i]) continue;
    if (f < lo) lo = f; if (f > hi) hi = f;
  }
  if (!(hi > lo)) { lo = 0; hi = 1; }
  for (let i = 0; i < nx * nz; i++) {
    const f = wm.floor[i];
    const o = i * 3;
    if (!(f === f)) { rgb[o] = 12; rgb[o + 1] = 12; rgb[o + 2] = 16; continue; }
    if (!wm.walk[i]) { rgb[o] = 58; rgb[o + 1] = 54; rgb[o + 2] = 60; continue; }
    const t = (f - lo) / (hi - lo);
    rgb[o] = 30 + 220 * t;
    rgb[o + 1] = 90 + 120 * Math.sin(Math.PI * t);
    rgb[o + 2] = 230 - 200 * t;
  }
  return { rgb, w: nx, h: nz, lo, hi };
}
