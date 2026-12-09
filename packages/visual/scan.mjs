/**
 * mc/scan.mjs — **局部深度扇区 → 选一个能走的方向**（机器人上叫 VFH）。
 *
 * ## 为什么不接现成的 `walkmap` / `planMcSteps`
 *
 * 那条链要三样东西：**世界坐标**（TSDF 的体素系）、**方块真值**（`W.solid(x,y,z)`）、
 * **走行图的格子对齐**。纯视觉下第一样就得先做 VO —— 那是另一个工程，
 * 而且一旦位姿漂了，整张图都跟着错。
 *
 * 这里换个便宜得多的做法：**只在相机系里回答一个问题 —— "往哪边走不会撞上"**。
 *
 * ```
 * 双目视差 → 相机系点云（x 右 / y 下 / z 前）
 *    ↓ 只留"比脚面高 0.6 m 以上"的点（地面和能迈上去的台阶不算障碍）
 *    ↓ 按方位角分档，每档取最近的距离
 * 扇区表：[-80°, ..., 0°, ..., +80°] 每个方向最近障碍多远
 *    ↓ 从目标方位向两边试，选第一个"够走一步"的方向
 * 该转向多少度
 * ```
 *
 * ## 为什么不需要世界坐标
 *
 * 因为**动作是相对的**：MCCTP 的 `turn {deg}` 和 `walk {m}` 都是相对量。
 * 人走路也不需要先知道自己在地球上的经纬度。
 *
 * ## 已知边界
 *
 * - **只躲正面 160° 的东西**，不看背后。
 * - **纹理弱的地方测不出深度**：石头的墙面可能一片空白，那一档就是"没数据"。
 *   没数据当**可通行**处理（乐观）—— 这样视觉失效时行为退化回"直着走"，
 *   而不是"哪儿都不敢走"。宁可撞，不可瘫。
 * - **看不见"坑里有什么"**，只能判断"这一档往前还有没有地"。
 */

const DEG = 180 / Math.PI;

/**
 * 点云 → 方位扇区表。
 *
 * ## 地面 / 障碍 / 坑，三者怎么分（不用世界坐标）
 *
 * 相机离脚下地面 `eyeH`，地面在**相机系**里就是 `y = eyeH` 这个平面
 * （`y` 向下为正）。所以一个点是什么，看它的 `y` 就够了：
 *
 * ```
 * y < eyeH − 0.6          障碍（比脚面高 0.6 m 以上；MC 自动迈 0.6 格）
 * |y − eyeH| ≤ 0.25       地面
 * y > eyeH + 0.25         **比脚下还低** ⇒ 坑底 / 沟 / 悬崖下面
 * ```
 *
 * 第二条和第三条是这一版新加的 —— 第一版只统计第一条，**把地面点和坑底点全丢了**，
 * 于是"这个方向脚下还有没有地"根本没人回答，AI 会直接走进坑里。
 *
 * 每档除了"最近障碍多远"，还记：
 * - `floorTo`：**从脚下开始，地面连续覆盖到多远**（断裂就停）
 * - `pts`：这档有多少有效点（用来区分"真的是坑"和"纹理没配上"）
 * - `topH`：障碍最高点（爬到 1.3 m 以内的算坎，可以跳）
 *
 * @param {Float32Array|number[]} xyz 相机系点云（每 3 个数一个点）
 * @param {object} [o]
 * @param {number} [o.binDeg=5]        角度分辨率
 * @param {number} [o.maxDeg=80]       只看 ±这么多度
 * @param {number} [o.zMin=0.35]       比这还近的点不要（自己的手/脚）
 * @param {number} [o.eyeH=1.62]       相机离脚下地面多高
 * @param {number} [o.minObstacleH=0.6] 比脚面高多少才算"挡路"（MC 自动迈 0.6 格台阶）
 * @param {number} [o.groundTol=0.25]  判定"这是地面"的高度容差
 * @param {number} [o.gapTol=0.3]      地面点之间允许多大的空隙仍算连续
 * @returns {{near:Float32Array, topH:Float32Array, floorTo:Float32Array,
 *            floorCover:Float32Array, pitNear:Float32Array, pts:Uint16Array,
 *            binDeg:number, maxDeg:number, nBins:number,
 *            binsHit:number, nPts:number, obstaclePts:number, groundPts:number, pitPts:number}}
 */
export function polarScan(xyz, o = {}) {
  const binDeg = o.binDeg ?? 5;
  const maxDeg = o.maxDeg ?? 80;
  const zMin = o.zMin ?? 0.35;
  const eyeH = o.eyeH ?? 1.62;
  const minObstacleH = o.minObstacleH ?? 0.6;
  const groundTol = o.groundTol ?? 0.25;
  const gapTol = o.gapTol ?? 0.3;
  /**
   * 采样点之间允许多大的空隙仍算"连续地面"。
   *
   * 🔴 这个容差**必须比"最近处的采样间距"大**，否则低头扫描会满屏报坑。
   *
   * 实测：低头 25° 时画面下沿看到 1.2 m 的地面，但那一段的视差是 125 px、
   * MC 的方块在近处就是几块纯色 ⇒ 块匹配大面积失败。0° 档实测地面距离序列是
   * `1.41 1.47 2.02 2.13 ...`，**1.4~2.0 之间整段没有点**。
   * `gapFrac=0.12` 时容差只有 0.47，于是"断点"报在 1.47 —— 而真坑边在 3.5 m。
   *
   * 取 0.3：1.4 m 处容差 0.72（连得上那个空洞），2.8 m 处 1.14（3 格宽的坑连不上）。
   * 代价是**1 格宽的小沟会被连过去** —— 但 1 格深 1 格宽的沟本来就能跳出来，
   * 真正要命的是 2 格以上的坑，那个判得出来。
   */
  const gapFrac = o.gapFrac ?? 0.3;
  const nBins = Math.floor((2 * maxDeg) / binDeg) + 1;

  const near = new Float32Array(nBins).fill(Infinity);
  const topH = new Float32Array(nBins);
  const pitNear = new Float32Array(nBins).fill(Infinity);
  const far = new Float32Array(nBins);
  const pitCnt = new Uint16Array(nBins);
  const pts = new Uint16Array(nBins);
  const floorLists = Array.from({ length: nBins }, () => []);
  const obstLists = Array.from({ length: nBins }, () => []);
  const pitLists = Array.from({ length: nBins }, () => []);

  /** 相机系 y 向下为正 ⇒ 高度超过 minObstacleH 的点，y 要小于这个值 */
  const yMax = eyeH - minObstacleH;
  /**
   * "比脚下低多少才算坑"的容差**必须随距离放大**。
   *
   * 因为深度误差是相对量（`Δz/z ≈ 1~5%`），而 `y_cam = (v−cy)/fy · z` 是按行号
   * 反算的 —— 同一个像素，z 估大 15%，`y_cam` 也大 15%（1.62 → 1.86 m）。
   * 实测：固定容差 0.25 m 时，8~10 m 处一整片**平地**被误判成坑底（772 个点）。
   */
  const pitTolFrac = o.pitTolFrac ?? 0.05;

  let nPts = 0;
  let obstaclePts = 0;
  let groundPts = 0;
  let pitPts = 0;
  /** `o.debugBin`：把那一档的原始距离序列带出去（"采样空缺"这种问题只能看原始数） */
  const dbg = Number.isInteger(o.debugBin) ? { bin: o.debugBin, floor: [], pit: [] } : null;
  for (let i = 0; i + 2 < xyz.length; i += 3) {
    const x = xyz[i];
    const y = xyz[i + 1];
    const z = xyz[i + 2];
    if (!(z > zMin)) continue;
    const ang = Math.atan2(x, z) * DEG;
    if (ang < -maxDeg || ang > maxDeg) continue;
    const b = Math.round((ang + maxDeg) / binDeg);
    if (b < 0 || b >= nBins) continue;

    // 水平距离：判断"会不会撞上 / 走不走得过去"用的都是地面上的距离
    const r = Math.hypot(x, z);
    pts[b] += 1;
    nPts += 1;
    if (r > far[b]) far[b] = r;

    if (y < yMax) {
      obstLists[b].push(r, eyeH - y);     // 距离 + 高度，配对存
      obstaclePts += 1;
    } else if (y > eyeH + groundTol + pitTolFrac * z) {
      if (r < pitNear[b]) pitNear[b] = r;
      pitCnt[b] += 1;
      pitPts += 1;
      pitLists[b].push(r);
      if (dbg && b === dbg.bin) dbg.pit.push(Math.round(r * 100) / 100);
    } else {
      floorLists[b].push(r);
      groundPts += 1;
      if (dbg && b === dbg.bin) dbg.floor.push(Math.round(r * 100) / 100);
    }
  }

  /**
   * 障碍距离/高度用**分位数**，不用 min/max。
   *
   * 深度图里总有零星的野值（误匹配到大视差 ⇒ 报成"1.3 m 处的障碍"）。取最小值的话
   * 一个野值就能把整档判成"正前方 1 m 有东西"，于是每轮都无谓地偏 10° —— 实测就是这样。
   * 取 15% 分位：野值要占满 15% 才影响结果，而真墙（几十个点同距离）不受影响。
   */
  for (let b = 0; b < nBins; b++) {
    const list = obstLists[b];
    if (!list.length) continue;
    const pairs = [];
    for (let i = 0; i < list.length; i += 2) pairs.push([list[i], list[i + 1]]);
    pairs.sort((a, c) => a[0] - c[0]);
    // 至少跳过最小的那个（样本少时纯分位数挡不住单个野值）
    const iNear = Math.min(pairs.length - 1, Math.max(1, Math.floor(pairs.length * 0.15)));
    near[b] = pairs[iNear][0];
    // 高度反过来：取次高（样本够多时），单个"飘在天上的野点"不该把坎说成墙
    const hs = pairs.map((p) => p[1]).sort((a, c) => a - c);
    topH[b] = hs[hs.length >= 6 ? hs.length - 2 : hs.length - 1];
    obstLists[b] = null;
  }

  /**
   * **"障碍之前到底有没有坑底"** —— 专门用来把"1 格坎"和"坑对岸的立面"分开。
   *
   * 两个都是 `topH ≈ 1.0`、`near ≈ 2~5 m`，光看这两条分不开。区别只有一个：
   * 坑对岸的**前面**有一大片比脚面低的点（坑底），1 格坎前面什么都没有。
   *
   * 用**点的个数**而不是"最近的坑底点多远"：后者一个深度野值就能否决整档
   * （实测就是：坎前一个野值报 1.5 m，于是每次都被判成"坑"去绕）。
   */
  const pitBefore = new Uint16Array(nBins);
  for (let b = 0; b < nBins; b++) {
    const ps = pitLists[b];
    if (!ps.length) continue;
    const lim = near[b] - 0.4;
    if (!Number.isFinite(lim)) continue;
    let c = 0;
    for (const r of ps) if (r < lim) c += 1;
    pitBefore[b] = c;
  }

  // 地面连续性：从最近的地面点往外延伸，一旦断开就记下断点
  //
  // 🔴 判据是"**在哪断**"而不是"从脚下覆盖到多远"：
  //    平视时画面下沿只能看到 ~3 m 以外的地面（再近的落到画面外），
  //    从脚下算覆盖长度永远是 0，什么都判不出来。
  const floorTo = new Float32Array(nBins);
  const pitAt = new Float32Array(nBins).fill(Infinity);
  const groundNear = new Float32Array(nBins).fill(Infinity);
  for (let b = 0; b < nBins; b++) {
    const arr = floorLists[b];
    if (!arr.length) {
      // 这档有数据、却**一个地面点都没有**，而且**看到了下面的东西** ⇒ 脚下不是地
      if (pts[b] >= 3 && pitCnt[b] > 0) pitAt[b] = 0;
      continue;
    }
    arr.sort((a, c) => a - c);
    groundNear[b] = arr[0];
    let to = arr[0];
    let broke = false;
    for (let k = 1; k < arr.length; k++) {
      const r = arr[k];
      // 容差随距离放大：远处的采样点在 z 上本来就稀疏（Δz ≈ z²/(fx·B)·stride）
      const tol = gapTol + gapFrac * to;
      if (r <= to + tol) { to = r; } else { broke = true; break; }
    }
    /**
     * 地面在哪断 —— 但要分清**"断了是因为有东西挡着"**和**"断了是因为那儿是个洞"**。
     *
     * 这个区分是实测逼出来的：一道 1 格矮墙立在 4 m，把后面整片地面都挡住了。
     * 只看"地面到 4 m 就没了"会判成坑，于是 AI 明明前面是矮坎（该跳），却以为
     * 是悬崖（该绕）—— 日志里 `地面断点` 打出一片 3。
     *
     * 判据：地面在 to 处消失，如果
     *   · 那一档里**看到过比脚下低的东西**（`pitCnt > 0`）⇒ 真的是坑
     *   · 或者那一档**什么障碍都没有**（`near = ∞`，没东西能挡住视线）⇒ 地面凭空没了，也是坑
     * 否则就是"被挡住了"，不当坑。
     */
    const eof = far[b] > to + gapTol + gapFrac * to;
    if (eof || broke) {
      const explainedByObstacle = Number.isFinite(near[b]) && pitCnt[b] === 0;
      /**
       * **"这一档整个都是空的" 才算近场没地。**
       *
       * 45° 低头只看得见 0.5~2.6 m，这一段里**采样空洞**（方块在近处就是几块纯色，
       * 块匹配大面积失败）和**真坑**在距离序列上长得一模一样。
       * 区别在于：空洞的后面还有东西（`far` 大），真坑的后面什么都没有（`far` 小）。
       *
       * 所以近场扫描传 `minFarForPit`：`far` 都没超过它，才敢说"脚下断了"。
       * 不传（0）就等于旧行为，平视/25° 不受影响。
       */
      const tooNearField = far[b] < (o.minFarForPit ?? 0);
      if (!explainedByObstacle && !tooNearField) pitAt[b] = to;
    }
    floorTo[b] = Number.isFinite(pitAt[b]) ? pitAt[b] : to;
  }

  let binsHit = 0;
  for (let i = 0; i < nBins; i++) if (pts[i] > 0) binsHit += 1;
  return {
    near, topH, floorTo, pitAt, groundNear, pitNear, pts, pitCnt, pitBefore,
    binDeg, maxDeg, nBins,
    binsHit, nPts, obstaclePts, groundPts, pitPts,
    ...(dbg ? { debug: dbg } : {}),
  };
}

/**
 * 把两次扫描（平视 + 低头）合成一张扇区表。
 *
 * ## 为什么必须两次
 *
 * 平视时画面下沿只对应 3 m 外的地面（`z = eyeH·fy/(v_bottom−cy)`），
 * 坑边一旦进了 3 m 就在画面外 —— AI 在坑边是瞎的。低头 25° 能把这个盲区
 * 压到 1.2 m。但低头又看不到远处（上沿只到 ~8 m），所以**两个都要**。
 *
 * ## 合成的原则：每一项都取"更危险"的那个
 *
 * | 字段 | 取 | 为什么 |
 * |---|---|---|
 * | `near` | 小 | 障碍宁可信其有 |
 * | `pitAt` | 小 | 坑宁可信其有 |
 * | `topH` | 大 | 坎宁可当墙（跳过 1 格没事，撞 2 格有事） |
 * | `pts` | 大 | "这档有数据"要松，不然会被误判成坑 |
 *
 * 🔴 但**不能跨扫描借字段**：低头那一扫如果整片失败（`pts=0`），它的 `pitAt` 是 0，
 * 直接取 min 会让整张表变成"到处都是坑"。所以逐档先判"这一扫在这一档到底有没有数据"，
 * 只有两边都有数据时才逐字段合并。
 *
 * @param {Array<ReturnType<polarScan>|null>} scans
 * @param {object} [o]
 * @param {number} [o.minKnown=4] 一档至少这么多点才算"这一扫看过"
 * @returns {ReturnType<polarScan>|null}
 */
export function mergeScans(scans, o = {}) {
  const list = (Array.isArray(scans) ? scans : [scans]).filter(Boolean);
  if (!list.length) return null;
  if (list.length === 1) return list[0];
  const minKnown = o.minKnown ?? 4;
  const a = list[0];
  const nBins = a.nBins;

  const out = {
    ...a,
    near: new Float32Array(nBins).fill(Infinity),
    topH: new Float32Array(nBins),
    pitAt: new Float32Array(nBins).fill(Infinity),
    floorTo: new Float32Array(nBins),
    groundNear: new Float32Array(nBins).fill(Infinity),
    pitNear: new Float32Array(nBins).fill(Infinity),
    pts: new Uint16Array(nBins),
    pitCnt: new Uint16Array(nBins),
    pitBefore: new Uint16Array(nBins),
    binsHit: 0, nPts: 0, obstaclePts: 0, groundPts: 0, pitPts: 0,
    merged: list.length,
    parts: list.slice(),
  };
  const ok = (s, b) => (s.pts ? s.pts[b] : 0) >= minKnown;
  for (let b = 0; b < nBins; b++) {
    const use = list.filter((s) => ok(s, b));
    const src = use.length ? use : list;
    for (const s of src) {
      if (s.near && s.near[b] < out.near[b]) out.near[b] = s.near[b];
      if (s.topH && s.topH[b] > out.topH[b]) out.topH[b] = s.topH[b];
      if (s.pitAt && s.pitAt[b] < out.pitAt[b]) out.pitAt[b] = s.pitAt[b];
      if (s.floorTo && s.floorTo[b] < out.floorTo[b]) out.floorTo[b] = s.floorTo[b];
      if (s.groundNear && s.groundNear[b] < out.groundNear[b]) out.groundNear[b] = s.groundNear[b];
      if (s.pitNear && s.pitNear[b] < out.pitNear[b]) out.pitNear[b] = s.pitNear[b];
      if (s.pts && s.pts[b] > out.pts[b]) out.pts[b] = s.pts[b];
      if (s.pitCnt && s.pitCnt[b] > out.pitCnt[b]) out.pitCnt[b] = s.pitCnt[b];
      if (s.pitBefore && s.pitBefore[b] > out.pitBefore[b]) out.pitBefore[b] = s.pitBefore[b];
    }
  }
  for (const s of list) {
    out.nPts += s.nPts ?? 0;
    out.obstaclePts += s.obstaclePts ?? 0;
    out.groundPts += s.groundPts ?? 0;
    out.pitPts += s.pitPts ?? 0;
  }
  for (let b = 0; b < nBins; b++) if (out.pts[b] > 0) out.binsHit += 1;
  return out;
}

/** 度数 → 扇区下标（越界返回 -1） */
export function binOf(scan, deg) {
  if (!Number.isFinite(deg)) return -1;
  if (deg < -scan.maxDeg || deg > scan.maxDeg) return -1;
  const b = Math.round((deg + scan.maxDeg) / scan.binDeg);
  return b >= 0 && b < scan.nBins ? b : -1;
}

/** 扇区下标 → 度数 */
export function degOf(scan, bin) {
  return -scan.maxDeg + bin * scan.binDeg;
}

/**
 * 从目标方位向两边试，选第一个"能走"的方向。
 *
 * 顺序很重要：**先试目标方向本身**，不行才一档一档往两边偏 —— 这样"前面有柱子"
 * 会自动变成"贴着柱子绕过去"，而不是"离目标越来越远"。
 *
 * ## "能走"有三条（缺一不可）
 *
 * ```
 * ① 这一档没有障碍挡在 needM 以内      （near >= needM）
 * ② 脚下这一路都有地                  （floorTo >= needM）  ← 专治坑/沟/悬崖
 * ③ 这一档确实有数据                  （pts >= minKnown）
 * ```
 *
 * ③ 是**防骗条款**：如果一档里几乎没有有效点（纹理全失败），`floorTo` 是 0，
 * 怎么判都会判成"坑"。所以"没数据"要单独放行 —— 宁可撞，不可瘫。
 *
 * ## 坎（1 格高）不绕，跳
 *
 * 挡路的东西如果**顶高 ≤ hopMaxH（1.3 m）**，那是坎不是墙 —— MC 跳 1.25 格，
 * 一跨就过去，绕一大圈纯属浪费。这时返回 `action:'hop'`，调用方先对准再跳。
 *
 * @param {ReturnType<polarScan>} scan
 * @param {object} [o]
 * @param {number} [o.goalDeg=0]      目标方位（相对当前朝向，正 = 右）
 * @param {number} [o.needM=1.8]      这个方向上至少要有这么空才敢走
 * @param {number} [o.maxTurnDeg=70]  最多偏多少度去找路
 * @param {number} [o.hopMaxH=1.3]    障碍顶高不超过这个 ⇒ 当成坎，跳过去
 * @param {number} [o.minKnown=4]     一档至少这么多点才算"看过"
 * @param {number} [o.preferSide=0]   偏得一样多时先试哪边（+1 右 / −1 左 / 0 先右）
 * @returns {{deg:number, near:number, turnDeg:number, offsetDeg:number,
 *            unknown:boolean, action:'walk'|'hop', floorTo:number, topH?:number}|null}
 *   找不到（两边都堵死）就返回 null
 */
export function pickHeading(scan, o = {}) {
  const needM = o.needM ?? 1.8;
  const goalDeg = o.goalDeg ?? 0;
  const maxTurn = o.maxTurnDeg ?? 70;
  const hopMaxH = o.hopMaxH ?? 1.3;
  const minKnown = o.minKnown ?? 4;
  const preferSide = Math.sign(o.preferSide ?? 0);
  const maxSteps = Math.floor(maxTurn / scan.binDeg);

  /** 读一档的三个判据 */
  const probe = (b) => {
    const nearV = scan.near[b];
    const grounded = scan.pts ? scan.pts[b] >= minKnown : true;
    const pitAt = scan.pitAt ? scan.pitAt[b] : Infinity;
    const pitNear = scan.pitNear ? scan.pitNear[b] : Infinity;
    const pitBefore = scan.pitBefore ? scan.pitBefore[b] : 0;
    const clear = nearV >= needM;
    const hasFloor = !grounded || pitAt >= needM;
    return { nearV, grounded, pitAt, pitNear, pitBefore, clear, hasFloor, topH: scan.topH ? scan.topH[b] : 0 };
  };
  const mk = (deg, p, action) => ({
    deg,
    near: p.nearV,
    turnDeg: deg - goalDeg,
    offsetDeg: deg - goalDeg,
    unknown: !Number.isFinite(p.nearV),
    action,
    pitAt: p.pitAt,
    ...(action === 'hop' ? { topH: p.topH } : {}),
  });

  /**
   * **相邻三档都通**才算通。
   *
   * 单档判据太脆弱：只要某一档碰巧没扫到野值，它就会从两片"堵"中间跳出来，
   * AI 朝那个方向只偏 10°，结果还是撞上去（实测反复如此）。宽 15° 的走廊
   * 才能真正穿过去 —— 这也是 VFH 的标准做法。
   */
  const wideOk = (b) => {
    const span = Math.max(0, o.neighborBins ?? 1);
    for (let d = -span; d <= span; d++) {
      const bb = b + d;
      if (bb < 0 || bb >= scan.nBins) return false;
      const p = probe(bb);
      if (!(p.clear && p.hasFloor)) return false;
    }
    return true;
  };

  /**
   * **这个"矮坎"到底该不该跳。**
   *
   * 光看"顶高 ≤ 1.3 m"不够 —— **坑对岸的立面也只有 1 格高**。
   * 实测就栽在这儿：坑边看不见（平视盲区 3 m），扫描以为前方通；
   * 对岸那 1 m 高的台沿被判成"1 格坎"，于是 AI 朝着坑跳了一下，**跳进坑里**。
   *
   * 判据：**障碍之前有多少个"比脚面低"的点**（`pitBefore`）。
   * 坑对岸的前面有一大片坑底；1 格坎前面一个都没有。
   * （不用 `pitAt`：坎自己就会把地面挡住 ⇒ `pitAt` 落在坎的位置，用它判会把
   * "坎"和"坑"搞混 —— 实测坎在 2.2 m、`pitAt=2`，于是每次都被当成坑去绕。）
   *
   * ```
   * 坑对岸：pitBefore 一大堆（坑底就在障碍之前）  ⇒ 不许跳
   * 真坎：  pitBefore = 0                        ⇒ 跳
   * 已站坑边：pitAt = 0（这一档脚下就没地）        ⇒ 不许跳（实测忘了这条，跳进坑里）
   * ```
   */
  const hopOk = (p) => p.topH > 0 && p.topH <= hopMaxH
    && p.pitAt >= 1.0
    && !(p.pitBefore >= 2);

  // ① 正前方：通畅就走；**只是被矮坎挡着就直接跳**（跳一步比绕一圈便宜，
  //    而且长条坎根本绕不过去 —— 所有档都被它挡着）
  const b0 = binOf(scan, goalDeg);
  if (b0 >= 0) {
    const p = probe(b0);
    if (wideOk(b0)) return mk(goalDeg, p, 'walk');
    if (hopOk(p)) return mk(goalDeg, p, 'hop');
  }

  // ② 正前方不行（墙 / 坑）⇒ 一档一档往两边找能走的方向
  for (let k = 1; k <= maxSteps; k++) {
    const sides = preferSide < 0 ? [-1, 1] : [1, -1];
    for (const s of sides) {
      const deg = goalDeg + s * k * scan.binDeg;
      const b = binOf(scan, deg);
      if (b < 0) continue;
      if (wideOk(b)) return mk(deg, probe(b), 'walk');
    }
  }
  return null;
}

/**
 * 扇区表 → 一行给人看的字符串（调试/日志）。
 *
 * - `mode:'near'`（默认）：障碍距离，`·` = 没障碍
 * - `mode:'floor'`：地面连续到多远，`·` = 看不出地面
 * - `mode:'pit'`：地面在哪儿断（`∞` = 一路连着）
 */
export function scanLine(scan, o = {}) {
  const step = o.step ?? 2;
  const mode = o.mode ?? 'near';
  const parts = [];
  for (let b = 0; b < scan.nBins; b += step) {
    if (mode === 'floor') {
      const v = scan.floorTo?.[b];
      parts.push(v > 0 ? String(Math.min(99, Math.round(v))) : '·');
    } else if (mode === 'pit') {
      const v = scan.pitAt?.[b];
      parts.push(Number.isFinite(v) ? String(Math.round(v)) : '∞');
    } else {
      const r = scan.near[b];
      parts.push(Number.isFinite(r) ? String(Math.min(99, Math.round(r))) : '·');
    }
  }
  return parts.join(' ');
}
