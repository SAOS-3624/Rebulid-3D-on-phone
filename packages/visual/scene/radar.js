/**
 * radar.js — 点式地图 + 八方向雷达（查"每个方向多远"）。
 *
 * ## 为什么是"点"，不是体素格
 *
 * 深度实测精度 **0.035 格**，而 1 格体素格会把它量化成 1 格 —— 精度直接扔掉，
 * 真存档上严格 F1 只有 0.067。所以容器存**连续的原始点**，只在查询时用粗粒度
 * （半径 0.9 的管道 + 3 点成簇）：**存用点（保精度），答用管道（要鲁棒）。**
 *
 * ## 为什么不去重
 *
 * 试过 0.25 格哈希合并：看着像个正经地图，却把管道雷达赖以判断的密度抽走了。
 * 417 点 → 272 点之后，要么漏（凑不够 3 点），要么咬噪声（放宽到 2 点就咬到
 * 2.2 格外的假簇）。几百到几千个点根本不需要为省内存去合并。
 *
 * ## 遗忘
 *
 * ```
 * p *= exp(-dt/τ)      ← 忘的是"精度"，不是"结论"
 * p < 0.18 → 丢掉      ← 变回"不知道"，不是变回"空"
 * ```
 *
 * `τ = 2` 站位（幽灵实验标定：τ=1 擦太快，τ=3 就擦不掉幽灵）。一次扫描算一站；
 * 另外**每走 2 格也算一站** —— 走远了旧点必然过期。
 *
 * ## 输出什么、不输出什么
 *
 * 只输出「八个方向各多远」加两种标注：`--` = 看过，16 格内没东西；`?` = 没看过。
 * **不输出点云、不输出坐标** —— 一旦把 xyz 写进提示词，模型就能靠它绕过视觉判断，
 * 这套东西就不再是"看见"了。坐标只活在这个文件里。
 */

/** 八个方向的名字。顺序即输出顺序：正前起，顺时针每 45°。 */
export const DIR_NAMES = Object.freeze(['前', '前右', '右', '右后', '后', '左后', '左', '前左']);

export const RADAR_DEFAULTS = Object.freeze({
  /** 记忆时间常数（站位）。 */
  tau: 2,
  /** 精度低于它就丢掉（归一化后的单位）。 */
  pMin: 0.18,
  /** 管道半径（格）：离射线这么近的点才参与这个方向的判断。 */
  perp: 0.9,
  /** 深度容差（格）：窗口宽度是 2×band。 */
  band: 0.35,
  /** 成簇所需点数。按**个数**判，不按权重 —— 权重会随时间衰减。 */
  need: 3,
  rMin: 1.5,
  rMax: 16,
  /** 一个方向"被看见"之后，隔几站算过期（过期退回 `?`）。 */
  seenLife: 2,
});

/**
 * @param {object} [opts] 见 RADAR_DEFAULTS
 */
export function createRadar(opts = {}) {
  const P = { ...RADAR_DEFAULTS, ...opts };

  // 点的并行数组（追加式；遗忘时原地压缩）
  let cap = 4096;
  let px = new Float32Array(cap);
  let py = new Float32Array(cap);
  let pz = new Float32Array(cap);
  let pw = new Float32Array(cap);
  let n = 0;

  /**
   * 「哪几个方向进过画面」的流水：`{yaw, half, at}`。
   *
   * **必须记世界朝向，不能记"第几个方向"** —— 索引是相对当前朝向的，
   * AI 一转身，同一个索引指的就是另一个方向了。记世界角之后，
   * "我转过去了，之前看过的那面还记不记得"才是对的。
   */
  const seenLog = [];
  let station = 0;

  const stats = { scans: 0, added: 0, dropped: 0 };

  /** 角度归一到 (−180, 180]。 */
  const wrap = (d) => {
    let x = ((d % 360) + 360) % 360;
    if (x > 180) x -= 360;
    return x;
  };

  function grow() {
    cap *= 2;
    const nx = new Float32Array(cap); nx.set(px); px = nx;
    const ny = new Float32Array(cap); ny.set(py); py = ny;
    const nz = new Float32Array(cap); nz.set(pz); pz = nz;
    const nw = new Float32Array(cap); nw.set(pw); pw = nw;
  }

  /**
   * 加一次扫描的结果。
   *
   * @param {Float32Array} pos 3n 个世界坐标
   * @param {Float32Array} wt  n 个权重（已按本次扫描的中位归一化）
   * @param {{yaw?:number, hfovDeg?:number}} [info] 用来看"哪几个方向进了画面"
   * @returns {number} 实际加进去的点数
   */
  function addScan(pos, wt, info = {}) {
    const cnt = wt.length;
    while (n + cnt > cap) grow();
    for (let i = 0; i < cnt; i++) {
      px[n] = pos[i * 3];
      py[n] = pos[i * 3 + 1];
      pz[n] = pos[i * 3 + 2];
      pw[n] = wt[i];
      n += 1;
    }
    stats.scans += 1;
    stats.added += cnt;

    // 记下"这次看见的是哪一段世界朝向"：两侧各留 15% 余量（画面边缘最不可靠）
    if (Number.isFinite(info.yaw) && Number.isFinite(info.hfovDeg)) {
      /**
       * 余量取 0.95 不是随手写的：水平视场 102°（VFOV 70 @16:9）的一半是 51°，
       * 留 5% 刚好把 **±45° 的对角方向**包进来。用 0.85 的话对角方向会被判成
       * "没看过"（`?`），而它明明就在画面里 —— 真机第一次就撞到了这个。
       */
      seenLog.push({ yaw: wrap(info.yaw), half: (info.hfovDeg / 2) * 0.95, at: station });
      if (seenLog.length > 24) seenLog.shift();     // 只留最近的几次，够了
    }
    return cnt;
  }

  /**
   * 走一站：按 `dt` 站遗忘。
   *
   * @param {number} [dt=1] 几站。走 2 格算一站（见文件头）。
   * @returns {number} 剩下的点数
   */
  function tick(dt = 1) {
    if (!(dt > 0)) return n;
    station += dt;
    const dec = Math.exp(-dt / P.tau);
    let k = 0;
    for (let i = 0; i < n; i++) {
      const p = pw[i] * dec;
      if (p >= P.pMin) {                    // 低于阈值 = 忘了 = 变回"不知道"
        px[k] = px[i]; py[k] = py[i]; pz[k] = pz[i]; pw[k] = p;
        k += 1;
      }
    }
    stats.dropped += n - k;
    n = k;
    return n;
  }

  /**
   * 八方向查询。
   *
   * @param {{x:number,y:number,z:number,yaw:number}} pose
   * @returns {{dist:number[], seen:boolean[]}} dist 单位格，`Infinity` = 这个方向没障碍
   */
  function query(pose) {
    const dist = new Array(8).fill(Infinity);
    const seen = new Array(8).fill(false);
    const yaw = wrap(pose?.yaw ?? 0);

    // 一个方向"看过没有" = 最近 seenLife 站内，有哪次扫描的视场盖住过它的世界角
    for (let i = 0; i < 8; i++) {
      const a = wrap(yaw + i * 45);
      seen[i] = seenLog.some((s) => station - s.at <= P.seenLife && Math.abs(wrap(a - s.yaw)) <= s.half);
    }
    if (n === 0) return { dist, seen };

    const y = (yaw * Math.PI) / 180;
    const fx = -Math.sin(y), fz = Math.cos(y);          // 前
    const rx = -Math.cos(y), rz = -Math.sin(y);         // 右
    const ts = new Float32Array(n);

    for (let i = 0; i < 8; i++) {
      const a = (i * 45 * Math.PI) / 180;
      const ca = Math.cos(a), sa = Math.sin(a);
      const dx = fx * ca + rx * sa;                     // 第 i 个方向（世界系）
      const dz = fz * ca + rz * sa;
      let m = 0;
      for (let k = 0; k < n; k++) {
        const qx = px[k] - pose.x;
        const qy = py[k] - pose.y;
        const qz = pz[k] - pose.z;
        const t = qx * dx + qz * dz;
        if (t <= P.rMin || t >= P.rMax) continue;
        // 到射线的距离（含高度）：地面点靠这个"高度差"被自然剔掉
        const ox = qx - t * dx;
        const oz = qz - t * dz;
        if (ox * ox + qy * qy + oz * oz > P.perp * P.perp) continue;
        ts[m] = t;
        m += 1;
      }
      if (m < P.need) continue;
      const arr = ts.subarray(0, m).sort();
      // 宽度 2·band 的滑动窗口：第一个装得下 need 个点的窗口 = 最近的障碍
      let j = 0;
      for (let s = 0; s < m; s++) {
        if (j < s) j = s;
        while (j < m && arr[j] <= arr[s] + 2 * P.band) j += 1;
        if (j - s >= P.need) {
          dist[i] = arr[(s + j - 1) >> 1];
          break;
        }
      }
    }
    return { dist, seen };
  }

  /** 一格方向 → 一个记号：`4.5` / `--`（看过，16 格内没东西）/ `?`（没看过）。 */
  const mark = (d, s) => (d !== Infinity ? d.toFixed(1) : (s ? '--' : '?'));

  /** 轮轮都能塞进提示词的一行。地图还空就返回空串 —— 别拿 8 个问号刷屏。 */
  function line(pose) {
    if (n === 0) return '';
    const { dist, seen } = query(pose);
    return `【周边】${DIR_NAMES.map((name, i) => `${name} ${mark(dist[i], seen[i])}`).join(' · ')}`;
  }

  /** 详细版（scan 动作的回复用）。 */
  function report(pose) {
    if (n === 0) return { text: '一个点都没测出来（纯色墙面 / 贴太近 / 两头都被挡住）。', unknown: 8 };
    const { dist, seen } = query(pose);
    const unknown = [];
    const cells = DIR_NAMES.map((name, i) => {
      if (dist[i] === Infinity && !seen[i]) { unknown.push(name); return `${name} ?`; }
      return `${name} ${mark(dist[i], seen[i])}`;
    });
    const near = dist
      .map((d, i) => ({ name: DIR_NAMES[i], d }))
      .filter((o) => o.d !== Infinity)
      .sort((a, b) => a.d - b.d)
      .slice(0, 2)
      .map((o) => `${o.name} ${o.d.toFixed(1)} 格`);
    const parts = [`【周边】${cells.join(' · ')}`];
    if (near.length) parts.push(`最近的在 ${near.join('、')}。`);
    if (unknown.length) parts.push(`没看过：${unknown.join('、')} —— 转过去再 scan 一次就能补上。`);
    return { text: parts.join('\n'), unknown: unknown.length, dist, seen };
  }

  return {
    addScan,
    tick,
    query,
    line,
    report,
    clear() { n = 0; seenLog.length = 0; },
    get size() { return n; },
    get station() { return station; },
    stats: () => ({ ...stats, points: n, station }),
  };
}
