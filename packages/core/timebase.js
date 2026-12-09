/**
 * timebase.js — **所有"每帧"的换算只在这里做。**
 *
 * ## 为什么要单独一层
 *
 * 帧率是可调的：12fps 省电、30fps 跟手、摄像头可能是 25 或 29.97。
 * 如果阈值写成"连续 3 帧"，那 12fps 是 250ms、30fps 是 100ms —— 同一个参数在两种帧率下
 * 表达的是两件事，调了帧率所有行为都变。这是最典型的"改一个参数、全线崩"。
 *
 * 所以约定：
 *
 * 1. **对外只暴露时间**（秒 / 毫秒）。`lagSec`、`confirmMs`、`warmupSec`。
 * 2. 帧数只在构造时算一次，存成 `frames` 之类的派生值，**不参与对外契约**。
 * 3. 状态一律按**绝对时间**（`t` 秒 / `wall` 毫秒）记账，不按"第几帧"。
 *    这样帧率中途变了，已经攒下的数据仍然有效 —— 只有派生常量需要重算。
 *
 * ## 用法
 *
 * ```js
 * const tb = createTimebase({ fps: 12 });
 * tb.frames(2)        // 24
 * tb.sec(24)          // 2
 * tb.atLeast(1, 3)    // 3（3 秒至少 1 帧）
 * tb.setFps(30); tb.frames(2)  // 60
 * ```
 */

/** 帧率合法区间。低于 1 没意义，高于 60 对"看屏幕"这种任务纯属浪费。 */
export const FPS_MIN = 1;
export const FPS_MAX = 60;

export function clampFps(fps) {
  const n = Number(fps);
  if (!Number.isFinite(n)) return 12;
  return Math.max(FPS_MIN, Math.min(FPS_MAX, n));
}

/**
 * @param {{fps?:number}} [opts]
 */
export function createTimebase(opts = {}) {
  let fps = clampFps(opts.fps ?? 12);
  /** 订阅者：帧率变了要重算派生常量的模块。 */
  const watchers = new Set();

  const api = {
    get fps() { return fps; },

    /** 秒 → 帧（四舍五入，至少 1）。 */
    frames(sec) {
      const n = Math.round(Number(sec) * fps);
      return Number.isFinite(n) && n >= 1 ? n : 1;
    },

    /** 秒 → 帧，但允许 0（"关掉这个功能"用它）。 */
    framesOrZero(sec) {
      if (sec === 0) return 0;
      return api.frames(sec);
    },

    /** 帧 → 秒。 */
    sec(frames) { return Number(frames) / fps; },

    /** 帧 → 毫秒。 */
    ms(frames) { return (Number(frames) * 1000) / fps; },

    /** 毫秒 → 帧。 */
    framesMs(ms) { return Math.max(1, Math.round((Number(ms) / 1000) * fps)); },

    /**
     * 改帧率。**不销毁任何已经按绝对时间记下的状态** ——
     * 只通知订阅者重算派生常量（帧数窗口、环形缓冲长度）。
     *
     * 调用方要清楚：需要"按帧数存历史"的模块（novelty 的参照帧环）会因此丢历史，
     * 得重新热身 `lagSec` 秒。这是可以接受的，别为了保住几帧历史去写复杂的重采样。
     */
    setFps(next) {
      const v = clampFps(next);
      if (v === fps) return false;
      fps = v;
      for (const fn of watchers) {
        try { fn(fps); } catch { /* 订阅者不许弄挂 timebase */ }
      }
      return true;
    },

    /** 订阅帧率变化，返回取消函数。 */
    onChange(fn) {
      watchers.add(fn);
      return () => watchers.delete(fn);
    },
  };

  return api;
}
