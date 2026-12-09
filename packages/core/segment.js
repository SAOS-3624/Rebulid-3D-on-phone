/**
 * segment.js — 动作窗口的**纯策略**：什么时候开窗、什么时候收窗、什么时候中途开箱。
 *
 * 这个文件里没有一帧像素，全部是时间判断 —— 所以它可以在没有游戏、没有采集的情况下单测。
 * 像素和排布在 `pipeline.js` / `select.js` / `layout.js`。
 *
 * ## 为什么窗口边界是"动作"而不是"画面变化"
 *
 * see-now 的切点是视觉事件（这一帧和上一帧差多少）。陪玩要的边界是语义事件（这个动作做完了）。
 * 差别不在精度，在**因果**：一张"变化很大"的图只能说明画面动了，说明不了"我让你挖 64 个石头，
 * 你到底挖到没有"。所以窗口必须由动作开始/结束来定，画面只在窗内负责挑帧。
 *
 * ## 三个必须由策略层管住的边界情况
 *
 * 1. **长动作**（挖一套铁要 3 分钟）：一张图塞不下，也要不得 —— 45 秒中途先出一张。
 * 2. **短动作**（挪两步就结束）：2 帧图没有信息量，还白占一次视觉预算 → 不 flush，carry 到下一窗。
 * 3. **假结束**（超时、被打断、玩家插话）：必须 `abort()` 且标 `aborted`，
 *    否则这段帧会跟下一个动作混在一张图里，模型会以为"我挖矿挖出了个箱子"。
 */

/** 默认参数。改之前先看 `scripts/sim.mjs --sweep` 的对照。 */
export const DEFAULTS = Object.freeze({
  /** 一张图最多几帧。9 = 3×3；再多每格就认不出画面了。 */
  maxFrames: 9,
  /** 窗活过这么久就中途开箱（秒）。0 = 不中途开箱。 */
  midFlushSec: 45,
  /** 短于这个时长、且帧数不够的动作，不单独出图（秒）。 */
  minActionSec: 3,
  /** 和 `minActionSec` 配套：帧数少于这个也不单独出图。 */
  minFrames: 3,
});

/**
 * @param {typeof DEFAULTS} [opts]
 */
export function createSegmenter(opts = {}) {
  const o = { ...DEFAULTS, ...opts };

  /** `idle` = 没有动作在跑；`open` = 有窗正在攒帧。 */
  let state = 'idle';
  let label = null;
  let t0 = 0;
  let wall0 = 0;
  let frames = 0;
  /** 同一个动作被 midFlush 切成了几段（从 0 起）。写进 label，模型才知道是同一件事。 */
  let part = 0;

  function reset() {
    state = 'idle';
    label = null;
    t0 = 0;
    wall0 = 0;
    frames = 0;
    part = 0;
  }

  return {
    /**
     * 开窗。如果已经有一个开着的窗，**先按 carry 关掉它**（不 flush）——
     * 上一个动作没有正常 end 就来了新动作，说明它已经被打断了；帧并入新窗比丢掉好。
     */
    begin(nextLabel, wall) {
      const carried = state === 'open' ? frames : 0;
      state = 'open';
      label = String(nextLabel ?? `action-${wall}`);
      t0 = wall;
      wall0 = wall;
      frames = 0;
      part = 0;
      return { carried };
    },

    /**
     * 每收一帧调一次。返回 `{ midFlush: boolean }`。
     * 只在**窗开着**的时候计数 —— 空闲期的帧是 see-now 的，不属于任何动作。
     */
    note(wall) {
      if (state !== 'open') return { midFlush: false };
      frames += 1;
      if (o.midFlushSec > 0 && wall - t0 >= o.midFlushSec * 1000) {
        return { midFlush: true };
      }
      return { midFlush: false };
    },

    /**
     * 中途开箱：窗**不关**，只把计时和段号推进，后面的帧进下一段。
     * 返回这一段的 label（`mine#0` / `mine#1` …）。
     */
    split(wall, labelOverride) {
      const seg = `${labelOverride ?? label}#${part}`;
      part += 1;
      t0 = wall;
      frames = 0;
      return seg;
    },

    /**
     * 正常收窗。返回 `{ action, reason, label, outcome, parts }`。
     *
     * - `flush`：出一张图
     * - `carry`：太短/太少，不单独出图，帧并进下一个动作
     */
    /**
     * 结束。
     * @param {number} wall
     * @param {{force?:boolean}} [opts] `force` = **动作层驱动的窗口别 carry**。
     *   短动作（说一句话 200ms）本来该并进下一窗，但陪玩闭环要的是"我做完这个动作，
     *   画面现在什么样"，必须出图给模型看；没有这张图，AI 就不知道自己做成了没有。
     */
    end(wall, opts = {}) {
      if (state !== 'open') return { action: 'none', reason: 'not-open' };
      const dur = (wall - wall0) / 1000;
      const n = frames;
      const out = {
        action: 'flush',
        reason: 'end',
        label: part > 0 ? `${label}#${part}` : label,
        outcome: 'ok',
        dur,
        frames: n,
        parts: part + 1,
      };
      if (!opts.force && dur < o.minActionSec && n < o.minFrames) {
        out.action = 'carry';
        out.reason = 'too-short';
      }
      reset();
      return out;
    },

    /**
     * 打断。**一定要 flush**，但结论标 `aborted` —— 让模型知道"这不是我想要的结果"，
     * 而不是"我做到了"。被玩家打断、被怪打断、超时，都走这里。
     */
    abort(wall, why = 'aborted') {
      if (state !== 'open') return { action: 'none', reason: 'not-open' };
      const out = {
        action: 'flush',
        reason: why,
        label: part > 0 ? `${label}#${part}` : label,
        outcome: 'aborted',
        dur: (wall - wall0) / 1000,
        frames,
        parts: part + 1,
      };
      reset();
      return out;
    },

    state() {
      return { state, label, part, frames, elapsedMs: state === 'open' ? Date.now() - t0 : 0 };
    },

    get limits() { return o; },
  };
}
