/**
 * window.js — 帧缓冲 + 选帧 + 出图。**一段窗口 = 一个动作，或者一次待机事件。**
 *
 * ## 为什么不是 see-now 的「定时出图」
 *
 * see-now 的边界是时间（攒够一箱 / 等够 20 秒就发）。玩游戏的边界是**动作**：
 * 按下 W 之前是一张、走完 0.7 秒之后是一张。中间那 8 帧不是"视频"，是"过程"。
 * 所以这里有两个窗口：
 *
 * | 窗口 | 边界 | 谁在跑 scorer |
 * |---|---|---|
 * | 动作 | `pool.submit` → 动作结束 | pipeline 自己的 scorer（`manual: true`，不自动出图） |
 * | 待机 | novelty 确认有变化 / 7 秒兜底 | window 自己的 scorer，把 `hsv` 喂给 novelty |
 *
 * **同一帧只跑一份 scorer**（方案 §3.1）：`busy` 时走 pipeline，空闲时走 idle scorer。
 * 两个实例存在，但永远不会同时跑 —— 空闲时 pipeline 收不到帧。
 *
 * ## 谁出图（别在别处补）
 *
 * | 事件 | 方法 | 帧数 |
 * |---|---|---|
 * | `frame_changed` | `idleEvent` | ≥2（变化前 + 过程 + 末帧），≤ idleMaxCells |
 * | `action_done` / `action_failed` | `endAction` | 首帧 + 末帧（+ 中途） |
 * | `action_mid` | `midAction` | 首帧 + 当前帧 |
 * | `user_text` | `now` | 1 |
 * | `timeout`（7 秒） | `idleTimeout` | 1 |
 * | `must_act` | `now` | 1 |
 */

import { createScorer, BAR_WINDOW } from './frames/cuts.js';
import { createPipeline } from './frames/pipeline.js';
import { composeSheet } from './frames/compose.js';
import { normalizeOverlay } from './overlay.js';
import { createNovelty } from './novelty.js';

export const WINDOW_DEFAULTS = Object.freeze({
  width: 800,
  height: 450,
  fps: 12,
  /** 动作图最多几格。 */
  maxCells: 16,
  /** 待机图最多几格（省 token）。 */
  idleMaxCells: 6,
  /** manual 模式下 pipeline 的帧缓冲上限。 */
  maxBufferFrames: 64,
  /** 首帧固定档位（仅操作）。 */
  firstTier: 2,
  /** 末帧固定档位（两条路都强制）。 */
  lastTier: 2,
  /** 待机环形缓冲时长（秒）。 */
  idleRingSec: 5,
  /** 环形缓冲采样间隔（毫秒）。 */
  idleSnapMs: 250,
  /** 待机事件图最少帧数（兜底图例外）。 */
  idleMinFrames: 2,
  /** 待机参照帧在多少秒前（"变化前"那张）。 */
  lagSec: 2,
  /** 待机兜底唤醒（毫秒）。没动静这么久就出一张"现在"。 */
  idleWakeMs: 7000,
  /**
   * 待机出图的**最小间隔（秒）**。
   *
   * 为什么要有：方案 §11.8 给了成本口径"每分钟决策 6~12 次"，而 P0 的验收是
   * "30 秒素材 ≤6 张" —— 也就是最密 5 秒一张。novelty 自己只做 track 去重
   * （同一头牛只报一次），挡不住"一段视频里连着 8 个镜头"这种密度。
   * 这里是一道**全局速率闸**，被挡掉的计入 `rateSkipped`，不是静默丢弃。
   */
  idleEventMinGapSec: 5,
  /** 环形缓冲硬上限（张）。5 秒 × 250ms = 20，留点余量。 */
  maxRingFrames: 24,
  /** 出图用的装箱参数（和 see-now 一致）。 */
  binCost: 1000,
  packMode: 'rows',
  /** 参考线参数；`null` = 不画。 */
  overlay: null,
});

const round3 = (v) => Math.round(Number(v) * 1000) / 1000;

/**
 * 这一帧是不是**纯色**（渲染还没完成 / DWM 抓到半合成）。
 *
 * ## 为什么需要它
 *
 * 2026-11-29 实测：`turn 90` 改成匀速转之后，拼图里**中间那一格是纯灰的**。
 * PrintWindow 抓的是 DWM 的合成表面，窗口在快速重绘时有几帧还没画完 ——
 * 抓回来就是一片均匀的灰。模型看到"转的时候中间变成一片灰"，
 * 只会得出"我转过一片虚空"这种错误结论。
 *
 * ## 为什么不担心误杀"贴脸看墙"
 *
 * 贴脸看墙还有纹理（方块边缘、明暗差），采样方差远大于 2。
 * 真的纯色帧是**所有采样点几乎一样**，那种帧没有任何信息。
 */
function isFlatFrame(buf, width, height) {
  const stepX = Math.max(1, Math.floor(width / 24));
  const stepY = Math.max(1, Math.floor(height / 24));
  let lo = 255;
  let hi = 0;
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const i = (y * width + x) * 3;
      const v = (buf[i] + buf[i + 1] + buf[i + 2]) / 3;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  /**
   * 用**亮度极差**而不是方差。
   *
   * 第一版用方差 < 2，实测**一次都没触发**（`flatDropped: 0`），而那帧明明是纯灰。
   * 原因是 DWM 半合成的那一帧带一点点噪点，方差刚好过 2 —— 方差对"几乎全平
   * 但有一两个杂点"特别不敏感。极差看的是"最亮和最暗差多少"：
   * 纯灰帧 < 5，**贴脸看墙**也有 20+（方块边缘、阴影、准星），分得很开。
   */
  return (hi - lo) < 14;
}


export function createWindow(opts = {}) {
  const o = { ...WINDOW_DEFAULTS, ...opts };
  const {
    width, height, fps, maxCells, idleMaxCells, maxBufferFrames,
    firstTier, lastTier, idleRingSec, idleSnapMs, idleMinFrames, lagSec, idleWakeMs,
  } = o;

  const overlay = normalizeOverlay(o.overlay);
  const isBusy = typeof o.isBusy === 'function' ? o.isBusy : () => false;
  const onSig = typeof o.onSig === 'function' ? o.onSig : null;

  /**
   * 空闲时用的 scorer。
   *
   * 只用到它的 `hsv`（喂 novelty），但**必须走 cuts.js 这一份**：
   * 另写一份 HSV 提取就是"两份 scorer"，阈值和光照归一都会各走一路（方案 §11.9）。
   * 参数和 pipeline 里的口径一致，避免"同一帧在两条路上分数不同"。
   */
  const idleScorer = createScorer({
    width,
    height,
    scoreMode: 'abs',
    mcTau: 15,
    mcRadius: 2,
    gateMcRadius: 4,
    bgWindow: 6,
    bgModel: false,
    bgRefWindow: 0,
    scoreNormalize: true,
    barWindow: BAR_WINDOW,
  });

  const novelty = o.novelty === false ? null : createNovelty({
    fps,
    lagSec,
    ...(typeof o.novelty === 'object' && o.novelty ? o.novelty : {}),
  });

  /** manual：动作窗口里 pipeline 绝不自动出图。 */
  const pipeline = createPipeline({
    width,
    height,
    fps,
    manual: true,
    maxBufferFrames,
    scoreNormalize: true,
    ...(typeof o.frames === 'object' && o.frames ? o.frames : {}),
  });

  /** 最近一帧（永远有拷贝）。 */
  let lastFrame = null;
  /** 待机环形缓冲：`{t, wall, buf}`，按 idleSnapMs 采样。 */
  let ring = [];
  /** 动作窗口的首帧（"做之前"）。 */
  let segFirst = null;
  let inAction = false;
  /** 上一次"出图/兜底"的墙钟 ms —— 7 秒从这儿算。 */
  let lastSigAt = 0;
  /** 上一次待机事件的时间轴秒（速率闸用）。 */
  let lastEventAt = null;
  /** 等"下一帧"的人（`waitNextFrame`）。每帧 push 完清空一次。 */
  let frameWaiters = [];

  const stats = {
    frames: 0,
    idleFrames: 0,
    actionFrames: 0,
    idleEvents: 0,
    timeouts: 0,
    actions: 0,
    sheets: 0,
    rateSkipped: 0,
    /** 纯色帧（渲染没完成）丢掉的张数。 */
    flatDropped: 0,
    ringMax: 0,
    lastPushAt: 0,
  };

  function ringPush(f) {
    ring.push(f);
    const hard = Math.max(2, Number(o.maxRingFrames) || 24);
    const span = Math.max(0.5, idleRingSec);
    while (ring.length > hard) ring.shift();
    while (ring.length > 2 && f.t - ring[0].t > span) ring.shift();
    if (ring.length > stats.ringMax) stats.ringMax = ring.length;
  }

  /** 环形缓冲里找"变化前"那张：refT 之前最近的一张；找不到就最老的。 */
  function pickRef(refT) {
    if (!ring.length) return null;
    let best = null;
    for (const f of ring) {
      if (f.t <= refT + 1e-6) best = f;
      else break;
    }
    return best ?? ring[0];
  }

  /** 等间隔抽若干张（保首尾）。过程帧要覆盖整段，不是取最近的几张。 */
  function sampleEvenly(list, n) {
    if (n <= 0 || list.length === 0) return [];
    if (list.length <= n) return list.slice();
    const out = [];
    for (let i = 0; i < n; i += 1) {
      const idx = Math.round((i * (list.length - 1)) / Math.max(1, n - 1));
      out.push(list[idx]);
    }
    return out.filter((f, i) => i === 0 || f !== out[i - 1]);
  }

  function compose(frames, max) {
    const sheet = composeSheet({
      frames,
      width,
      height,
      maxCells: max,
      binCost: o.binCost,
      packMode: o.packMode,
      overlay,
    });
    stats.sheets += 1;
    return sheet;
  }

  /**
   * 喂一帧。**内部先拷一次**（方案 §5.2）：see-now 的 push 按引用存 buf，
   * 而采集源（ffmpeg 的 chunk / 复用的 scratch）随时会覆盖它。
   */
  function push({ t, wall, buf }) {
    if (!buf || buf.length < width * height * 3) return { ok: false, signals: [] };
    const copy = Buffer.from(buf.subarray(0, width * height * 3));
    const at = Number.isFinite(t) ? t : (lastFrame ? lastFrame.t + 1 / fps : 0);
    const ms = Number.isFinite(wall) ? wall : Date.now();
    lastFrame = { t: at, wall: ms, buf: copy };
    stats.frames += 1;
    stats.lastPushAt = ms;
    if (frameWaiters.length) {
      for (const w of frameWaiters.splice(0)) w.fire();
    }

    // ── 动作窗口：只喂 pipeline，**不跑 novelty**（§14.10 第 4 条）──
    if (isBusy() || inAction) {
      stats.actionFrames += 1;
      /**
       * 纯色帧丢掉（见 `isFlatFrame` 的注释）。
       *
       * 序列帧里夹一张纯灰，模型会以为"转到一半世界没了"。
       * 丢帧要计数，不能静默 —— `flatDropped` 会出现在 `/status` 里。
       */
      if (isFlatFrame(copy, width, height)) {
        stats.flatDropped = (stats.flatDropped ?? 0) + 1;
        return { ok: false, busy: true, flat: true, signals: [] };
      }
      pipeline.push({ t: at, buf: copy });
      return { ok: true, busy: true, signals: [] };
    }

    // ── 空闲：一份 scorer → hsv 喂 novelty + 环形缓冲 ──
    stats.idleFrames += 1;
    const r = idleScorer(copy);
    /**
     * novelty 的时间轴用**时间轴秒 × 1000**，不用墙钟。
     *
     * 用墙钟会在"离线/回放"时全挤在同一毫秒：`confirmMs` 永远满足不了、
     * `trackRearmSec` 永远不放开（整个素材只报一次）。时间轴秒对实时采集是等价的
     * （t 本来就跟着墙钟走），对回放才是对的。
     */
    const events = novelty ? novelty.push(Float32Array.from(r.hsv), at * 1000) : [];

    if (!ring.length || at - ring[ring.length - 1].t >= idleSnapMs / 1000 - 1e-9) {
      ringPush({ t: at, wall: ms, buf: copy });
    }

    const signals = [];
    if (events.length) {
      const gap = Math.max(0, Number(o.idleEventMinGapSec) || 0);
      if (lastEventAt !== null && at - lastEventAt < gap - 1e-9) {
        // 速率闸：间隔没到就压住（计数，不静默丢）
        stats.rateSkipped += 1;
        lastSigAt = ms;
      } else {
        lastEventAt = at;
        lastSigAt = ms;
        const sheet = idleEvent({ t: at, refT: at - lagSec });
        if (sheet) {
          stats.idleEvents += 1;
          signals.push({ kind: 'frame_changed', sheet, event: events[0], events });
        }
      }
    } else if (lastSigAt && ms - lastSigAt >= idleWakeMs) {
      lastSigAt = ms;
      const sheet = idleTimeout(at);
      if (sheet) {
        stats.timeouts += 1;
        signals.push({ kind: 'timeout', sheet });
      }
    }

    if (onSig) for (const s of signals) onSig(s);
    return { ok: true, busy: false, signals, events };
  }

  /**
   * 待机事件图：变化前 + 过程（等间隔抽 0~4 张）+ 末帧，≤ idleMaxCells。
   *
   * 档位退化（§14.2）：帧少（2~5）全部 2 档；≥6 帧时中间帧 3 档。末帧永远 2 档。
   */
  function idleEvent({ t, refT } = {}) {
    if (!lastFrame) return null;
    const now = lastFrame;
    const at = Number.isFinite(t) ? t : now.t;
    const ref = pickRef(Number.isFinite(refT) ? refT : at - lagSec);
    const midSlots = Math.max(0, idleMaxCells - 2);
    const proc = ring.filter((f) => f.t > (ref?.t ?? -Infinity) + 1e-6 && f.t < now.t - 1e-6);
    const mids = sampleEvenly(proc, midSlots);

    const list = [];
    const seen = new Set();
    const add = (f, role) => {
      if (!f) return;
      const key = round3(f.t);
      if (seen.has(key)) return;
      seen.add(key);
      list.push({ t: f.t, buf: f.buf, role, score: null, tier: 2 });
    };
    add(ref, 'before');
    for (const f of mids) add(f, 'mid');
    add(now, 'last');

    if (list.length < idleMinFrames) return null;
    if (list.length >= 6) for (let i = 1; i < list.length - 1; i += 1) list[i].tier = 3;
    return compose(list, idleMaxCells);
  }

  /** 7 秒兜底：**允许只有 1 帧**（§3.3 的例外）。 */
  function idleTimeout(t) {
    if (!lastFrame) return null;
    return compose([{ t: lastFrame.t, buf: lastFrame.buf, role: 'last', score: null, tier: lastTier }], 1);
  }

  /** "现在"一帧：用户插话 / 必须动时用。 */
  function now(t) {
    return idleTimeout(t);
  }

  /**
   * 动作开始：抓首帧（**拷贝**）+ `pipeline.reset()` + 清空环形缓冲。
   *
   * 首帧必须是拷贝：动作一跑起来，采集源会反复覆盖工作缓冲，
   * 而这一帧要活到动作结束（可能 90 秒后）。
   */
  function beginAction(t) {
    inAction = true;
    stats.actions += 1;
    segFirst = lastFrame ? { t: lastFrame.t, buf: Buffer.from(lastFrame.buf) } : null;
    pipeline.reset({ keepModels: true });
    ring = [];
    return segFirst ? true : false;
  }

  /** 长动作中途开箱（早退 `action_mid`）。之后 segFirst = 当前帧，下一段才有"做之前"。 */
  function midAction(t) {
    if (!inAction) return now(t);
    const sheet = pipeline.flushNow(t, 'action_mid', {
      force: segFirst ? [segFirst] : [],
      firstTier,
      lastTier,
      maxCells,
      overlay,
    });
    if (sheet) stats.sheets += 1;
    segFirst = lastFrame ? { t: lastFrame.t, buf: Buffer.from(lastFrame.buf) } : null;
    return sheet ?? now(t);
  }

  /**
   * 动作结束：出图 + 回到待机。
   *
   * `novelty.reset()` 是必须的（§3.3）：动作期间的画面和动作前完全不同，
   * 不清的话回到待机第一帧就会拿动作前的参照帧比，必误报。
   */
  function endAction(t, why = 'action_done') {
    if (!inAction) return now(t);
    const sheet = pipeline.flushNow(t, why, {
      force: segFirst ? [segFirst] : [],
      firstTier,
      lastTier,
      maxCells,
      overlay,
    });
    if (sheet) stats.sheets += 1;
    inAction = false;
    segFirst = null;
    ring = [];
    if (lastFrame) ringPush({ t: lastFrame.t, wall: lastFrame.wall, buf: Buffer.from(lastFrame.buf) });
    novelty?.reset();
    lastSigAt = Date.now();
    lastEventAt = null;
    return sheet ?? now(t);
  }

  /**
   * 等"比 `t0` 更新的那一帧"，最多 `ms` 毫秒。
   *
   * 为什么需要（2026-11-29 P2 实测）：`turn` 只跑 140ms，而抓帧只有 9.5fps（105ms/帧），
   * 于是 **31% 的动作图只有"做之前"那一张** —— 模型看不出自己转没转，就会连着 turn 五次。
   * 等一个"之后"的帧（通常 30~100ms 就到）能把 1 格变 2 格，代价远小于多跑一轮模型。
   *
   * ⚠️ 上限必须小（默认 150ms）：这不是"硬等凑 2 帧"，是"别在动作刚结束的那一瞬间截图"。
   *
   * @returns {Promise<boolean>} 等到了没有
   */
  function waitNextFrame(t0, ms = 150) {
    const from = Number.isFinite(t0) ? t0 : -Infinity;
    if (lastFrame && lastFrame.t > from + 1e-9) return Promise.resolve(true);
    const cap = Math.max(0, Number(ms) || 0);
    if (cap <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      const entry = {
        fire() {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(true);
        },
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        frameWaiters = frameWaiters.filter((x) => x !== entry);
        resolve(false);
      }, cap);
      frameWaiters.push(entry);
    });
  }

  return {
    push,
    waitNextFrame,
    beginAction,
    midAction,
    endAction,
    idleEvent,
    idleTimeout,
    now,
    get hasFrame() { return lastFrame !== null; },
    get last() { return lastFrame; },
    get busy() { return inAction; },
    get ring() { return ring.slice(); },
    novelty,
    pipeline,
    stats() {
      return {
        ...stats,
        inAction,
        ring: ring.length,
        maxCells,
        idleMaxCells,
        novelty: novelty ? novelty.stats() : null,
        pipeline: { kept: pipeline.stats.kept, frames: pipeline.stats.frames, sheets: pipeline.stats.sheets },
      };
    },
  };
}
