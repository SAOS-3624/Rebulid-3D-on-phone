/**
 * scan-quality.mjs — **"这里该不该再扫一遍"**：把残差和覆盖缺口变成一张指给用户看的图。
 *
 * ## 为什么必须有这个
 *
 * 帧到模型跟踪能算 `rms`（残差），但**一个数字没法指导动作**：
 * 用户知道"整体差 1.4 cm"，不知道自己该往哪走。所以要把"哪里差"画出来。
 *
 * ## 四种状态（判定顺序不能改）
 *
 * ```
 * 实拍无深度            → NO_DATA   忽略（黑，不提示 —— 镜头对着天空/太远）
 * 实拍有 · 地图无        → UNSEEN    ★该扫：地图缺这一块（青蓝）
 * 实拍有 · 地图有 · 差不 → OK       没问题（原图）
 * 实拍有 · 地图有 · 差大 → BAD      ★重扫：有数据但不准（红，亮度按残差）
 * ```
 *
 * 🔴 **`UNSEEN` 的判据是"实拍看得到、地图里没有"**，不是"raycast 没命中"。
 * 后者会把"超出 `zMax`"和"前面是空的"也算成该扫，让人对着空气扫。
 * 加上"实拍必须有深度"这一条，才等价于"地图确实缺这一块"。
 *
 * ## 一个必须说清的限制
 *
 * `BAD` 里混着三类东西，只有第一类是"重扫能解决"的：
 *   ① 真没扫准（视角偏、深度差）—— 重扫有用；
 *   ② **遮挡边界**（前景物体边缘 1~2 像素）—— 重扫没用，换角度才可能；
 *   ③ **动态物体**（人走过、椅子被挪）—— 地图记的是旧样子。
 *
 * ②③ 不剔除会把红点撒满边缘，用户会觉得"怎么扫都扫不干净"。
 * 所以这里默认做两件事：**边缘膨胀剔除**（`edgeSkip`）+ 预留 `mask` 让动态掩膜进来。
 * 但即便如此，`BAD` 的绝对数值**不能当"重建精度"用** —— 精度看 `eval.mjs`，这里只看"该不该再扫"。
 */

/** 状态码。顺序即绘制优先级（大的覆盖小的）。 */
export const Q_NO_DATA = 0;
export const Q_OK = 1;
export const Q_UNSEEN = 2;
export const Q_BAD = 3;

/**
 * 根据分辨率选一个"够快又够准"的 raycast 步长。
 *
 * ## 为什么需要它
 *
 * 逐像素 raycast 是这一层的**全部**开销：600×340（20 万像素）在办公室场景下要 2.8 s，
 * 一帧 2.8 s 的提示没有任何意义 —— 用户早走过去了。而 `scanQuality` 的输出是一张
 * **给人看的高亮提示**，不是重建精度指标：6 像素的判定粒度完全够"指出该扫哪"。
 *
 * 目标约 6k 条射线（`stride≈6` 时 600×340 冷启动约 100~160 ms，
 * 给 250 ms 预算留出约一倍余量；两个真实场景下 BAD/UNSEEN 与 stride=1 的偏差都在 1.5% 内）。
 * 小图（测试里的 64×48）会算出 0 ⇒ 钳到 1，**与原逐像素行为完全一致**。
 *
 * 🔴 不要把它想成"降采样实拍深度"。实拍深度始终按全分辨率判断，
 * 降采样的只有 raycast；缺掉的预测深度由 `stateFromGrid` 用"状态最近邻"补齐。
 *
 * @param {number} w @param {number} h
 * @returns {number} ≥1 的整数步长
 */
export function autoRayStride(w, h) {
  const targetRays = 6000;
  const s = Math.round(Math.sqrt((w * h) / targetRays));
  return s < 1 ? 1 : s;
}

/**
 * 🔴 **stride>1 时，raycast 只填 `1/stride²` 的像素，其余预测深度是 `NaN`。**
 *
 * 这是本模块最容易踩的坑：若仍按"预测深度是不是 NaN"逐像素判 UNSEEN，
 * 那么 15/16 的像素都会被判成"地图缺这一块"——整张预览图泛青，
 * 用户会对着已经扫好的墙反复扫。实测 stride=4 直接把 19 万像素打成 UNSEEN，
 * 而真值只有 2 千。
 *
 * ## 为什么上采样**状态**而不是深度
 *
 * 试过三种深度上采样（最近邻、双线性、断崖保护双线性），共同问题是
 * **跨遮挡边界混值**：前景 1 m、背景 3 m，插值出的 2 m 和两边都不像，
 * 于是在每个物体轮廓上造出一圈假 BAD/假 OK。而状态是离散的：
 * 在采样点上已经判好"这个方向地图有没有、准不准"，最近邻复制只是把
 * 结论扩展到相邻几个像素，**永远不会把两个面的深度混在一起**。
 *
 * ## 语义边界（必须守住）
 *
 * · `NO_DATA` 仍然逐像素按**实拍深度**判：实拍没深度就是没深度，与地图无关。
 * · 采样点自己实拍无深度时，状态是 `NO_DATA`；不能把这片 NO_DATA 硬扩给
 *   邻居（会把有实拍深度的像素误标成"忽略"）。此时用该采样点的**预测深度**
 *   （raycast 与实拍无关，照样有效）现算这一像素的残差。
 * · 因此 `UNSEEN` 只会在"最近采样射线确实没命中"的邻域出现，不会因为
 *   "没采样到"而出现。
 *
 * @returns {{state:Uint8Array, residual:Float32Array}}
 */
function stateFromGrid(rc, depth, w, h, stride, tol, mask) {
  const gw = Math.floor((w - 1) / stride) + 1;   // 采样列数
  const gh = Math.floor((h - 1) / stride) + 1;   // 采样行数

  // ① 只在采样网格上跑一遍"实拍有没有 / 地图有没有 / 差多少"
  const gState = new Uint8Array(gw * gh);
  const gRes = new Float32Array(gw * gh);
  // 掩膜采样格单独标记：它的判定来自"人/椅子"，不能扩散给周围的静态背景，
  // 否则优化后会在人物边缘多出一圈假 BAD（那正是 mask 想避免的）。
  const gMasked = mask ? new Uint8Array(gw * gh) : null;
  for (let gv = 0; gv < gh; gv++) {
    const v = gv * stride;
    for (let gu = 0; gu < gw; gu++) {
      const u = gu * stride;
      const g = gv * gw + gu;
      const i = v * w + u;
      if (mask && mask[i]) { gMasked[g] = 1; continue; }   // 保持 Q_NO_DATA
      const dr = depth[i];
      if (!(dr === dr)) { gState[g] = Q_NO_DATA; continue; }
      const dp = rc.depth[i];
      if (Number.isNaN(dp)) { gState[g] = Q_UNSEEN; continue; }
      const e = Math.abs(dp - dr);
      gRes[g] = e;
      gState[g] = e > tol ? Q_BAD : Q_OK;
    }
  }

  // ② 全图每个像素预先算好"最近的采样格下标"，避免在主循环里做除法取整
  const guOf = new Int32Array(w);
  const gvOf = new Int32Array(h);
  for (let u = 0; u < w; u++) {
    let gu = Math.round(u / stride);
    if (gu > gw - 1) gu = gw - 1;              // 🔴 不能钳到 w-1：那不是采样列
    guOf[u] = gu;
  }
  for (let v = 0; v < h; v++) {
    let gv = Math.round(v / stride);
    if (gv > gh - 1) gv = gh - 1;
    gvOf[v] = gv;
  }

  // ③ 状态最近邻上采样（离散量复制，不是深度插值）
  const state = new Uint8Array(w * h).fill(Q_NO_DATA);
  const residual = new Float32Array(w * h).fill(NaN);
  for (let v = 0; v < h; v++) {
    const gv = gvOf[v];
    const sv = gv * stride;
    const row = gv * gw;
    for (let u = 0; u < w; u++) {
      const i = v * w + u;
      const dr = depth[i];
      if (!(dr === dr)) continue;              // 实拍无深度：保持 NO_DATA
      const gu = guOf[u];
      const g = row + gu;
      if (gMasked && gMasked[g]) continue;     // 掩膜采样格的判定不向外扩散
      let st = gState[g];
      let e = gRes[g];
      if (st === Q_NO_DATA) {
        // 采样点实拍无深度（传感器空洞），但本像素有 —— 预测深度值得用
        const dp = rc.depth[sv * w + gu * stride];
        if (Number.isNaN(dp)) { st = Q_UNSEEN; e = NaN; }
        else { e = Math.abs(dp - dr); st = e > tol ? Q_BAD : Q_OK; }
      }
      state[i] = st;
      residual[i] = e;
    }
  }

  // ④ 动态掩膜按**全分辨率**盖掉（掩膜本来就是逐像素的，不能跟着采样走）
  if (mask) {
    for (let i = 0; i < w * h; i++) {
      if (mask[i]) { state[i] = Q_NO_DATA; residual[i] = NaN; }
    }
  }
  return { state, residual };
}

/**
 * 给一帧算"扫描质量图"。
 *
 * @param {object} tsdf `Tsdf` 实例（只读）
 * @param {Float32Array} depth 实拍前向深度（米，NaN = 无效）
 * @param {number} w @param {number} h
 * @param {object} cam 这一帧的位姿（`basis` 或 yaw/pitch/roll）
 * @param {object} [opts]
 * @param {number} [opts.tol=0.05]   残差超过多少算 BAD（米）。默认 5 cm —— 和体素同量级
 * @param {number} [opts.rayStride]  raycast 步长。默认由 `autoRayStride(w,h)` 给
 *                                    （600×340 ⇒ 6，冷启动约 100~160 ms；64×48 ⇒ 1）。
 *                                    显式传 1 可强制逐像素（慢，仅用于对拍/基准）。
 * @param {number} [opts.edgeSkip=2]  深度边缘外扩多少像素不算 BAD（剔除遮挡边界）
 * @param {Uint8Array} [opts.mask]    1 = 跳过（动态掩膜），这些像素不给任何提示
 * @returns {{state:Uint8Array, residual:Float32Array, stats:object, ms:number}}
 */
export function scanQuality(tsdf, depth, w, h, cam, opts = {}) {
  const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const t0 = clock();
  const tol = opts.tol ?? 0.05;
  const edgeSkip = opts.edgeSkip ?? 2;
  const mask = opts.mask ?? null;
  const rayStride = Math.max(1, Math.floor(opts.rayStride ?? autoRayStride(w, h)));

  const rc = tsdf.raycastDepth(w, h, cam, { stride: rayStride });

  let state, residual;
  if (rayStride === 1) {
    // 原逐像素路径：小图/显式对拍时保持一模一样的行为
    state = new Uint8Array(w * h).fill(Q_NO_DATA);
    residual = new Float32Array(w * h).fill(NaN);

    // ① 先按"实拍有没有 / 地图有没有"分档
    for (let i = 0; i < w * h; i++) {
      if (mask && mask[i]) continue;           // 动态物体：不给提示
      const dr = depth[i];
      if (!(dr === dr)) { state[i] = Q_NO_DATA; continue; }
      const dp = rc.depth[i];
      if (Number.isNaN(dp)) { state[i] = Q_UNSEEN; continue; }
      const e = Math.abs(dp - dr);
      residual[i] = e;
      state[i] = e > tol ? Q_BAD : Q_OK;
    }
  } else {
    // stride>1：在稀疏网格上判定状态，再最近邻上采样（见 stateFromGrid 的文件注释）
    ({ state, residual } = stateFromGrid(rc, depth, w, h, rayStride, tol, mask));
  }

  /**
   * ② 把深度边缘附近的 BAD 降级成 OK。
   *
   * 前景/背景的界线处，预测深度和实拍深度本来就差一大截（那是**两不同的面**），
   * 但点-面 ICP 和"该不该重扫"都不该把它算成错。
   */
  if (edgeSkip > 0) {
    const isEdge = new Uint8Array(w * h);
    for (let v = 1; v < h - 1; v++) {
      for (let u = 1; u < w - 1; u++) {
        const i = v * w + u;
        const d = depth[i];
        if (!(d === d)) continue;
        // 4 邻域里深度跳变超过 10 cm 就算边缘
        for (const j of [i - 1, i + 1, i - w, i + w]) {
          const dj = depth[j];
          if (dj === dj && Math.abs(dj - d) > 0.10) { isEdge[i] = 1; break; }
        }
      }
    }
    // 外扩 edgeSkip 像素（简单盒式膨胀）
    const near = new Uint8Array(w * h);
    for (let v = 0; v < h; v++) {
      for (let u = 0; u < w; u++) {
        if (!isEdge[v * w + u]) continue;
        for (let dv = -edgeSkip; dv <= edgeSkip; dv++) {
          for (let du = -edgeSkip; du <= edgeSkip; du++) {
            const x = u + du, y = v + dv;
            if (x >= 0 && x < w && y >= 0 && y < h) near[y * w + x] = 1;
          }
        }
      }
    }
    for (let i = 0; i < state.length; i++) {
      if (state[i] === Q_BAD && near[i]) { state[i] = Q_OK; residual[i] = 0; }
    }
  }

  /**
   * ③ **连通域过滤**：零碎的 BAD 撤掉，只留成片的。
   *
   * 🔴 这一步是让提示"能看懂"的关键。实测不滤时红点沿**每一道物体轮廓**撒一圈，
   * 用户扫十遍也扫不干净 —— 因为那些红点是遮挡边界/飞点，**重扫解决不了**，
   * 该换角度才对。而"真的没扫准"是**成片**的（一面墙偏了就是一片）。
   * 所以按最小面积 40 像素（600×340 的 0.02%）切一刀，
   * 既去掉轮廓噪声，又不会误杀一个真正的小偏块。
   *
   * ⚠️ 代价：小于 `minBlob` 的真问题会被忽略。这个取舍是**有意的** ——
   * 提示系统的目的是"指出该扫哪"，不是"统计所有误差"。精度仍然看 `eval.mjs`。
   */
  const minBlob = opts.minBlob ?? 40;
  if (minBlob > 0) {
    const seen = new Uint8Array(w * h);
    const stack = [];
    for (let i0 = 0; i0 < state.length; i0++) {
      if (state[i0] !== Q_BAD || seen[i0]) continue;
      // 洪水填充，收集这一块
      const blob = [];
      stack.length = 0;
      stack.push(i0);
      seen[i0] = 1;
      while (stack.length) {
        const i = stack.pop();
        blob.push(i);
        const u = i % w, v = (i / w) | 0;
        const nb = [
          u > 0 ? i - 1 : -1, u < w - 1 ? i + 1 : -1,
          v > 0 ? i - w : -1, v < h - 1 ? i + w : -1,
        ];
        for (const j of nb) {
          if (j < 0 || seen[j] || state[j] !== Q_BAD) continue;
          seen[j] = 1;
          stack.push(j);
        }
      }
      if (blob.length >= minBlob) continue;
      for (const i of blob) { state[i] = Q_OK; residual[i] = 0; }
    }
  }

  // ③ 统计
  let ok = 0, bad = 0, unseen = 0, noData = 0, badSum = 0;
  for (let i = 0; i < state.length; i++) {
    const s = state[i];
    if (s === Q_OK) ok++;
    else if (s === Q_BAD) { bad++; badSum += residual[i]; }
    else if (s === Q_UNSEEN) unseen++;
    else noData++;
  }
  const judged = ok + bad + unseen;          // 分母只算"有实拍深度"的像素
  const stats = {
    ok, bad, unseen, noData, judged,
    okRatio: judged ? ok / judged : NaN,
    badRatio: judged ? bad / judged : NaN,
    unseenRatio: judged ? unseen / judged : NaN,
    meanResidual: bad ? badSum / bad : NaN,
    /** 这一帧该不该提醒用户重扫：不准 + 没扫 占比超过 `needScanRatio` 就该提醒。 */
    needScan: judged ? (bad + unseen) / judged : NaN,
    ms: clock() - t0,
  };

  return { state, residual, stats, rc };
}

/**
 * 把质量图叠到灰度图上（RGB24，w×h×3）。
 *
 * 配色（判断"该干嘛"，所以用色相区分，不用明度区分）：
 *   · **红**：有数据但不准 → 重扫这块
 *   · **青**：地图缺 → 扫这里
 *   · 其余：原图压暗一点，避免抢眼
 *
 * @param {Uint8Array} gray 灰度底图（w×h）
 * @param {{state:Uint8Array, residual:Float32Array}} q `scanQuality` 的返回
 * @param {object} [opts]
 * @param {number} [opts.badScale=0.10] 残差到多少算"最红"（米）
 * @param {number} [opts.dim=0.55]     原始底图的亮度系数
 */
export function overlayQuality(gray, q, w, h, opts = {}) {
  const badScale = opts.badScale ?? 0.10;
  const dim = opts.dim ?? 0.55;
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const g = gray[i] * dim;
    let r = g, gg = g, b = g;
    const st = q.state[i];
    if (st === Q_BAD) {
      // 残差越大越红；最小也给 0.45 的强度，否则"刚好超阈值"看不见
      const t = Math.min(1, Math.max(0.45, (q.residual[i] ?? 0) / badScale));
      r = g + (235 - g) * t;
      gg = g + (60 - g) * t * 0.8;
      b = g + (60 - g) * t * 0.8;
    } else if (st === Q_UNSEEN) {
      r = g + (60 - g) * 0.55;
      gg = g + (200 - g) * 0.55;
      b = g + (225 - g) * 0.55;
    }
    rgb[i * 3] = r < 0 ? 0 : r > 255 ? 255 : r;
    rgb[i * 3 + 1] = gg < 0 ? 0 : gg > 255 ? 255 : gg;
    rgb[i * 3 + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
  }
  return rgb;
}

/**
 * 把质量图**压成一张粗糙的"该扫哪边"指引**（给"下一步往哪看"用）。
 *
 * 把画面分成 3×3 九宫格，算每格的 needScan 占比，返回**最该看的那个方向**。
 * 这比"整帧 37% 需要重扫"有用得多 —— 用户需要的是一个方向。
 *
 * @returns {{best:number, cells:number[], hint:string}}
 *   `best` 是九宫格下标（0..8，行优先）；-1 表示整体都不需要扫。
 */
export function worstCell(q, w, h, opts = {}) {
  const need = opts.needRatio ?? 0.15;      // 一格超过 15% 才值得提示
  const cells = new Array(9).fill(0);
  const cnt = new Array(9).fill(0);
  for (let v = 0; v < h; v++) {
    const cy = Math.min(2, Math.floor((v * 3) / h));
    for (let u = 0; u < w; u++) {
      const cx = Math.min(2, Math.floor((u * 3) / w));
      const k = cy * 3 + cx;
      const st = q.state[v * w + u];
      if (st === Q_OK || st === Q_BAD || st === Q_UNSEEN) cnt[k]++;
      if (st === Q_BAD || st === Q_UNSEEN) cells[k]++;
    }
  }
  let best = -1, bestR = need;
  const ratios = cells.map((c, i) => {
    const r = cnt[i] ? c / cnt[i] : 0;
    if (r > bestR) { bestR = r; best = i; }
    return r;
  });
  const dir = ['左上', '上', '右上', '左', '正前', '右', '左下', '下', '右下'];
  return {
    best,
    cells: ratios,
    hint: best < 0 ? '这一帧都扫得不错' : `往${dir[best]}再扫一下（该区域 ${Math.round(bestR * 100)}% 需要重扫）`,
  };
}
