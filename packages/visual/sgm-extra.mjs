/**
 * sgm-extra.mjs — 在 `packages/visual/scene/sgm.js` 的零件上再包一层，加**唯一性约束**。
 *
 * ## 为什么需要它
 *
 * 贴图是周期性的（MC 一方块 1 m），SGM 的代价在"差一个周期"的地方会出现
 * 和真解几乎一样低的第二个极小值。左右一致检查**抓不到这种错**（反向匹配
 * 也锁在同一个周期上，两边错得一致）。实测：长基线 1 m 时 66% 的像素被
 * 左右一致判无效，剩下的里还有一批整体偏一个周期 —— 单帧视差平均偏差
 * −2.8 px，个别到 −103 px（= 一个完整周期，Z 从 1.25 m 崩到无穷远）。
 *
 * 唯一性约束就是干这个的：**次优极小值必须比最优值明显差**，否则这个像素
 * 存在多个同样好的解释，宁可判无效。这是结构光 / 主动立体里的标准做法，
 * 被动立体里同样有效（代价是有效像素再少一点）。
 *
 * 不动 `packages/visual/scene/sgm.js` 的理由：那是产品线文件（雷达用），
 * 改它的默认行为要重新验证整条 AI 玩家链路；这里只加可选约束，不共享状态。
 *
 * ## 三层拆分（2026-12-02）
 *
 * | 函数 | 干什么 | 谁用 |
 * |---|---|---|
 * | `sgmRaw` | 一个方向的代价体 → 聚合 → WTA → 唯一性置信度。**不做左右一致** | 想自己做 LR 的调用方 |
 * | `sgmRawLR` | `sgmRaw` + 用**外部给的**反向视差做 LR | 前端已经算过反向时 |
 * | `sgmDense` | `sgmRaw` + 自己镜像再算一遍反向 + LR（老行为） | `depthsrc.sgmDepth` |
 *
 * 拆开是为了让"正反两个方向都当 feed 用"的模式能复用反向结果；但实测
 * `sgmDepth(a→b)` 与 `sgmDepth(b→a)` **逐位相同**（基准永远取左边那台相机），
 * 所以真正省下来的是**去重**，不是共享反向。
 */

import { census, costVolume, aggregate, winnerTakeAll, leftRightCheck } from './scene/sgm.js';

const INF = 1 << 28;

/** 左右镜像（反向匹配要把两张图都翻过来，才能落回同一套代价体）。 */
function mir(img, w, h) {
  const o = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const r = y * w;
    for (let x = 0; x < w; x++) o[r + x] = img[r + (w - 1 - x)];
  }
  return o;
}

/**
 * 一个方向的视差求解：代价体 → 四路径聚合 → 赢者通吃 → 唯一性约束。
 *
 * @param {object} [opts]
 * @param {number} [opts.dmax=96]
 * @param {number} [opts.ratio=0.88] 次优/最优 代价比超过它 → 判无效（1 = 关掉）
 * @param {number} [opts.gap=2]      距最优峰多少像素以内不算"次优"
 * @param {number} [opts.soft=0]     1 = 不硬丢，只降置信度
 * @returns {{disp:Float32Array, conf:Uint8Array}}
 */
export function sgmRaw(grayL, grayR, w, h, opts = {}) {
  const dmax = opts.dmax ?? 96;
  const ratio = opts.ratio ?? 0.88;
  const gap = opts.gap ?? 2;
  /** 输出的连续置信度（0..255），会给到 TSDF 当权重。`ratio>=1` 时不硬丢，只降权。 */
  const conf = new Uint8Array(w * h);
  const soft = opts.soft ?? 0;
  const paths = opts.paths ?? 4;
  const P1 = opts.P1 ?? 6;
  const P2 = opts.P2 ?? 24;
  /**
   * census 窗口**边长**（像素）—— 注意不是半径。实际半径 = `值 >> 1`，所以：
   *
   * | 传进来的值 | 实际窗口 | 说明 |
   * |---|---|---|
   * | 1 | 关 | `r=0`，census 位全 0 ⇒ 退化成纯灰度绝对差（AD）匹配 |
   * | 2 或 3 | 3×3 | `r=1` |
   * | 4 或 5 | 5×5 | `r=2`（**2026-12-01 之前的默认值**） |
   * | 7 | 7×7 | `r=3` |
   * | 9 | 9×9 | `r=4` |
   *
   * 🔴 **旧注释写"默认 5 = 11×11"是错的**，而且基于这个错读做了"窗口里有 2~3 个 texel"
   * 的推理 —— 实际一直是 5×5（4 m 处只有 1 个多 texel，描述子几乎是平的）。
   *
   * 2026-12-01 实测（`natopen`，`--consensus 1 --allpairs 1 --fill 1`，373 档）：
   *
   * | 窗口 | 覆盖 | 中位 | P90 | 网格面积 |
   * |---|---|---|---|---|
   * | 关（AD only） | **39.5%** | 7.9 cm | 31.2 cm | 2718 m² |
   * | 3×3 | 30.4% | 5.5 | 24.1 | 966 m² |
   * | 5×5（旧默认） | 17.6% | 5.1 | 20.0 | 310 m² |
   * | 7×7 | 10.2% | 5.1 | 18.3 | 125 m² |
   * | 9×9 | 3.8% | 5.0 | 19.2 | 33 m² |
   *
   * 单调：**窗口越大越差**。原因不是"纹理太大"而是**反过来的** ——
   * census 窗口已经小于一个 texel，描述子本身就是噪声；窗口越大，噪声越多地压过
   * AD 项（`wCensus=0.5` 固定），而 MC 的方块纹理里 AD 恰好很有判别力。
   * 换句话说：这条链子在 MC 上一直是"用一半权重做了个噪声描述子"。
   *
   * 3×3 是拐点（覆盖/精度平衡最好），已在自建房间上复核：
   * `mcroom5` 373 档 86.5%→89.2%，747 档 **90.0% / 0.8 cm / 5.0 cm**。
   */
  const censusR = opts.censusR ?? 3;
  /**
   * census 代价在总代价里的权重（`w·hamming + (1−w)·grayAD`）。
   *
   * 2026-12-01 之前写死 0.5。但 §5.2 的窗口曲线说明这条链子一直在"用一个比 texel 还小的
   * 噪声描述子占掉一半权重"，所以 0.5 大概率偏高。这个旋钮是同一件事的连续版本，
   * 比"整开 / 整关 census"精细。
   */
  const wCensus = opts.wCensus ?? 0.5;

  const cost = costVolume(grayL, grayR, census(grayL, w, h, censusR), census(grayR, w, h, censusR), w, h, dmax, wCensus);
  const total = aggregate(cost, w, h, dmax, P1, P2, paths);
  const disp = winnerTakeAll(total, w, h, dmax);
  if (!(ratio > 0) || ratio >= 1) return { disp, conf };

  // 唯一性：次优极小值（离开最优峰 gap 像素以外的最小值）要明显更差。
  // soft>0 时**不硬丢**，而是把它折算成连续置信度 —— 歧义像素仍会进 TSDF，只是权重低，
  // 这样一来"低置信 → 低权重 → 容易被自由空间侵蚀清掉"就串成了一条线。
  for (let p = 0; p < w * h; p++) {
    const d = disp[p];
    if (d < 0) continue;
    const base = p * dmax;
    const bi = Math.round(d);
    const best = total[base + bi];
    let second = INF;
    const lo = Math.max(0, bi - gap), hi = Math.min(dmax - 1, bi + gap);
    for (let k = 0; k < lo; k++) { const v = total[base + k]; if (v < second) second = v; }
    for (let k = hi + 1; k < dmax; k++) { const v = total[base + k]; if (v < second) second = v; }
    if (!(second < INF) || best <= 0) { conf[p] = 255; continue; }
    const pkr = best / second;
    if (pkr > ratio) {
      if (!soft) { disp[p] = -1; continue; }
      // 软：0.88→1 之间线性降到 0
      const q = (1 - pkr) / Math.max(1e-6, 1 - ratio);
      conf[p] = Math.round(Math.max(0, Math.min(1, 1 - q)) * 200);
    } else conf[p] = 255;
    if (soft && pkr > 0.995) { disp[p] = -1; conf[p] = 0; }
  }
  return { disp, conf };
}

/**
 * 用**外部给的**反向视差做左右一致检查（`dispR` 属于右相机自己的像素栅格）。
 * 省掉 `sgmDense` 里"镜像再算一遍"的那次完整匹配 —— 但只在调用方
 * 真的已经算过反方向时才有意义（见文件头：`sgmDepth` 两个方向其实逐位相同）。
 */
export function sgmRawLR(grayL, grayR, dispR, w, h, opts = {}) {
  const f = sgmRaw(grayL, grayR, w, h, opts);
  const out = leftRightCheck(f.disp, dispR, w, h, opts.lrTol ?? 1.5);
  for (let i = 0; i < out.length; i++) if (!(out[i] >= 0)) f.conf[i] = 0;
  return { disp: out, conf: f.conf };
}

/**
 * 完整一档：正向 + **镜像反向** + 左右一致。老行为，逐位不变。
 *
 * 🔴 2026-12-02 修掉一个静默 bug：原来 `conf` 只有一块，反向那趟会把它**覆盖**成
 * 镜像坐标下的置信度，于是 `--soft 1` 拿到的权重是按镜像位置查的。默认 `soft=0`
 * 时 conf 不进 TSDF（只有 `--soft 1` 才当 weightMap），所以历史数字不受影响。
 */
export function sgmDense(grayL, grayR, w, h, opts = {}) {
  const fwd = sgmRaw(grayL, grayR, w, h, opts);
  if (opts.lr === false) return fwd;
  const rev = sgmRaw(mir(grayR, w, h), mir(grayL, w, h), w, h, opts);
  const dispR = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) dispR[y * w + x] = rev.disp[y * w + (w - 1 - x)];
  }
  const out = leftRightCheck(fwd.disp, dispR, w, h, opts.lrTol ?? 1.5);
  // LR 判死的像素置信度也是 0（它连左右一致都过不了，没有讨论余地）
  for (let i = 0; i < out.length; i++) if (!(out[i] >= 0)) fwd.conf[i] = 0;
  return { disp: out, conf: fwd.conf };
}
