/**
 * gate/vision.js — 「两帧之间，这一格变了多少」。
 *
 * ## 只有一个公式
 *
 * ```
 *   Δ = ( ΔH·S² + ΔS + (ΔV − 漂移) ) / 3  ×  V²
 *        └──┬──┘  └┬┘   └───┬───┘           └┬┘
 *        色相加权  饱和   光照归一           明度衰减
 * ```
 *
 * 三个因子不是三次打补丁，是三个**物理理由**，各自独立、各自可关（关 = 退回老口径）：
 *
 * | 因子 | 治什么 | 依据 |
 * |---|---|---|
 * | `ΔH·S²` | 低**饱和**处色相是纯噪声（灰墙上明度动 1.5、色相翻 200） | 实测 90.7% 的超阈格子来自 S<40 |
 * | `ΔV − 漂移` | 整帧一起变亮/变暗（日落、开灯）不是"这一格变了" | 草地那 10 分钟里 67% 的报警挤在日落那 2 分钟 |
 * | `× V²` | 低**明度**处 S 也失真（V≈2 时 S 能算出 255） | field 27 次报警里 9 次是夜空顶部的纯黑像素 |
 *
 * 注意"低饱和"和"低明度"是两件事，所以是两个因子 —— 这也是之前只治了前者、
 * 漏了后者，导致夜空疯狂报警的原因。写在一个函数里，就不会再有人只改一半。
 *
 * ## 它不管什么
 *
 * 这里只做**单帧对的感知差**，不含任何时间记忆、不含"这格平时有多吵"。
 * 后者在 `scene.js`（每格自适应噪声地板）。
 */

export const PERCEPTION_DEFAULTS = Object.freeze({
  /** 色相项的饱和度权重指数：0=三通道等权（老口径），1=×S，2=×S²。 */
  hueSatPow: 2,
  /** 明度衰减阈值（0–255）。低于它的格子按 (V/darkFadeV)² 缩小。0=关。 */
  darkFadeV: 24,
  /** 整帧明度漂移的扣除强度（0–1）。0=不扣。 */
  lightNormPct: 1,
});

/**
 * @param {Partial<typeof PERCEPTION_DEFAULTS>} [opts]
 */
export function createPerception(opts = {}) {
  const o = { ...PERCEPTION_DEFAULTS, ...opts };
  // 指数只用 0/1/2 三档，避免每格算 Math.pow
  const satWeight = o.hueSatPow === 0 ? null
    : (o.hueSatPow === 1 ? (m) => m : (m) => m * m);

  /** 整帧平均明度（`lightNormPct>0` 才需要，否则返回 0 省一遍全图扫描）。 */
  function meanV(grid, n) {
    if (o.lightNormPct <= 0) return 0;
    let s = 0;
    for (let i = 0; i < n; i += 1) s += grid[i * 3 + 2];
    return s / n;
  }

  /**
   * 这一格变了多少（0–255 量纲）。
   *
   * @param {Float32Array} cur 当前帧（N×3，H/S/V 各 0–255）
   * @param {Float32Array} ref 参照帧
   * @param {number} i 格号
   * @param {number} drift 已经乘过 `lightNormPct` 的整帧明度漂移；不需要时传 0
   */
  function deltaAt(cur, ref, i, drift) {
    const j = i * 3;
    const hc = cur[j];
    const sc = cur[j + 1];
    const vc = cur[j + 2];
    const hr = ref[j];
    const sr = ref[j + 1];
    const vr = ref[j + 2];

    // 色相只在"两帧都比较饱和"的地方才算数
    const w = satWeight ? satWeight((sc < sr ? sc : sr) / 255) : 1;
    // 暗处整体降权（平方，让 V 很小时衰减得更快）
    let vw = 1;
    if (o.darkFadeV > 0) {
      vw = (vc > vr ? vc : vr) / o.darkFadeV;
      if (vw > 1) vw = 1;
      vw *= vw;
    }

    const dH = hc > hr ? hc - hr : hr - hc;
    const dS = sc > sr ? sc - sr : sr - sc;
    const vAdjusted = vc - drift;
    const dV = vAdjusted > vr ? vAdjusted - vr : vr - vAdjusted;

    return ((dH * w + dS + dV) / 3) * vw;
  }

  /** 把"整帧明度差"折成每格该扣多少（`ΔV − drift` 里的 drift）。 */
  function driftOf(curMeanV, refMeanV) {
    return o.lightNormPct > 0 ? o.lightNormPct * (curMeanV - refMeanV) : 0;
  }

  return { deltaAt, meanV, driftOf, opts: o };
}
