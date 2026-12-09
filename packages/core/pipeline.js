/**
 * pipeline.js — 把「动作窗口」和「取帧规则」接起来。
 *
 *   push(帧) ──▶ scorer 打分 ──▶ novelty 找新东西 ──▶ 进候选池（首帧/末帧永远留）
 *                                                        │
 *              begin(动作) ──▶ 开窗 ────────────────────┤
 *              end()       ──▶ 收窗 ──▶ select ──▶ layout ──▶ PNG
 *
 * ## 三件必须守住的事
 *
 * 1. **只留候选帧，不留全部帧。** 12fps × 45 秒 = 540 帧 × 1.08MB = 583MB。
 *    所以每帧先打分，只把"变化大的 / 带事件的 / 首末"留下来，候选池封顶（默认 27 帧）。
 * 2. **留下来的帧必须拷贝。** ffmpeg 那边整帧落在一个 socket chunk 里时是**零拷贝视图**，
 *    下一帧就把同一块内存覆盖了。不拷贝的话一张图里会出现同一个画面好几遍。
 * 3. **末帧用"最近快照"而不是每帧都拷。** 每 `snapSec` 秒存一张就够。
 *
 * ## 帧率是可调的（这一条决定了整个模块的形状）
 *
 * 所有旋钮都在 `params.js`，**单位是秒/毫秒**，构造时用 `timebase` 折成帧数。
 * `setFps()` 只重算派生常量、不动任何阈值；状态一律按绝对时间（`t` 秒 / `wall` 毫秒）记，
 * 所以改帧率不会把已经攒下的动作窗口搞坏 —— 只有"按帧数存历史"的参照环会重新热身。
 */

import { createScorer } from './rules/score.js';
import { createSegmenter } from './segment.js';
import { selectFrames } from './select.js';
import { layoutSheet } from './layout.js';
import { composePackedSheet } from './pack/index.js';
import { LEVEL_THRESHOLDS } from './pack/tiers.js';
import { createNovelty } from './novelty.js';
import { createTimebase, clampFps } from './timebase.js';
import { resolveParams } from './params.js';

/** 构造参数（非可调项：这些是"接线"，不是"旋钮"）。 */
export const PIPELINE_DEFAULTS = Object.freeze({
  width: 800,
  height: 450,
  /** 事件回调 `(events, frame) => void`。像素门一确认就同步调用，用来并行启动语义编码/出图。 */
  onEvent: null,
});

export function createPlayPipeline(opts = {}) {
  const width = Math.round(opts.width || PIPELINE_DEFAULTS.width);
  const height = Math.round(opts.height || PIPELINE_DEFAULTS.height);

  /** 参数：扁平 key → 值，进 `resolveParams` 校验后变成按组嵌套的 `cfg`。 */
  let resolved = resolveParams(opts.params ?? {});
  let cfg = resolved.values;
  const warnings = [...resolved.warnings];

  const tb = createTimebase({ fps: cfg.capture.fps });

  /** scorer 依赖 fps（黑边窗口按帧算），改帧率要重建。 */
  function makeScorer(fps) {
    return createScorer({
      width, height,
      // see-now 的口径：黑边窗口 24 帧 @12fps ≈ 2 秒。按秒折，换帧率不漂。
      barWindow: Math.max(4, Math.round(2 * fps)),
      ...(opts.scoreOpts ?? {}),
    });
  }
  let scorer = makeScorer(cfg.capture.fps);

  const segment = createSegmenter({
    maxFrames: cfg.wake.maxFrames,
    midFlushSec: cfg.action.midFlushSec,
    minActionSec: cfg.action.minSec,
    minFrames: cfg.action.minFrames,
  });

  const novelty = opts.novelty === false ? null : createNovelty({
    fps: cfg.capture.fps,
    gridW: 64,
    gridH: 36,
    lagSec: cfg.gate.lagSec,
    tau: cfg.gate.tau,
    globalMotionP: cfg.gate.globalMotionPct,
    minCells: cfg.gate.minCells,
    maxCells: cfg.gate.maxCells,
    confirmMs: cfg.gate.confirmMs,
    trackTtlSec: cfg.gate.trackTtlSec,
    trackGateCells: cfg.gate.trackGateCells,
    trackMergeCells: cfg.gate.trackMergeCells,
    trackRearmSec: cfg.gate.trackRearmSec,
    trackRearmK: cfg.gate.trackRearmK,
    maxBlobs: cfg.gate.maxBlobs,
    maxBoxWidth: cfg.gate.maxBoxWidthPct,
    hueSatPow: cfg.gate.hueSatPow,
    darkFadeV: cfg.gate.darkFadeV,
    lightNormPct: cfg.gate.lightNormPct,
    noiseZ: cfg.gate.noiseZ,
    noiseAlpha: cfg.gate.noiseAlpha,
    rateBudgetPerHour: cfg.gate.rateBudgetPerHour,
    rateWindowSec: cfg.gate.rateWindowSec,
    rateWarmupSec: cfg.gate.rateWarmupSec,
    rateMinCandFrac: cfg.gate.rateMinCandFrac,
    // 逃生口：`noveltyOpts` 原样覆盖上面所有映射。
    // 单元测试和调试时不想经过 params 的校验/夹取，就从这儿进。
    ...(opts.noveltyOpts ?? {}),
  });

  /** 按帧数存的派生量 —— 只在改帧率/参数时重算，别处不许再乘 fps。 */
  let snapFrames = tb.frames(cfg.wake.snapSec);
  let lookbackFrames = tb.frames(cfg.wake.lookbackSec);
  let cutAbs = cfg.wake.cutAbs;
  let coverageMs = cfg.wake.coverageSec * 1000;
  let maxCandidates = cfg.wake.maxCandidates;
  let maxFrames = cfg.wake.maxFrames;
  let longEdge = cfg.wake.longEdgePx;

  /** 窗内候选（不含首/末）。 */
  let candidates = [];
  /** 窗的对照帧（拷贝后长期持有）。 */
  let firstFrame = null;
  /** 最近快照环（每 `snapFrames` 帧一张，已拷贝）。 */
  let recent = [];
  let sinceSnap = 0;
  /** 上一张覆盖帧的 wall（毫秒）。 */
  let lastCoverWall = 0;

  let frames = 0;
  let sheets = 0;
  let lastScore = null;
  let lastT = 0;

  const latest = () => recent.length ? recent[recent.length - 1] : null;

  function keep(buf, t, wall, score, tags) {
    return { t, wall, buf: Buffer.from(buf), width, height, score, tags: tags ?? [] };
  }

  function admit(frame) {
    if (firstFrame && frame.t === firstFrame.t) return;
    if (candidates.some((c) => c.t === frame.t)) return;
    candidates.push(frame);
    if (candidates.length <= maxCandidates) return;
    // 淘汰：先淘汰分数最低的**非覆盖帧**（覆盖帧是为了撑时间跨度，不能先死）；
    // 全是覆盖帧时，淘汰最老的那个，首帧不在池里所以永远动不到。
    let worst = -1;
    for (let i = 0; i < candidates.length; i += 1) {
      if (candidates[i].tags.includes('cover')) continue;
      if (worst < 0 || (candidates[i].score ?? -1) < (candidates[worst].score ?? -1)) worst = i;
    }
    if (worst < 0) worst = 0;
    candidates.splice(worst, 1);
  }

  function build(framesIn, limit, meta) {
    const list = framesIn.filter(Boolean).slice().sort((a, b) => a.t - b.t);
    const uniq = [];
    for (const f of list) if (!uniq.length || f.t !== uniq[uniq.length - 1].t) uniq.push(f);
    if (!uniq.length) return null;

    /**
     * **帧数跟着密度走**（see-now 的 7 道阈值）：这一窗里每秒留下几帧，就决定一张图放几帧。
     * 平静时 2~4 帧，打起来十几帧 —— 不再写死 9。末帧不参与这个数（它固定占右下角）。
     */
    const span = Math.max(0.5, uniq[uniq.length - 1].t - uniq[0].t);
    // **只数真变化**：candidates 里还混着"每 coverageSec 兜底留一张"的 cover 帧，
    // 把那些算成"密度"会让平静画面也顶到上限（实测 15 张里 8 张占满 16 格）。
    // 注意 cover 帧也带 tags（['cover']），所以要排掉它，只数有真事件的帧
    const changed = uniq.filter((f) => (f.tags?.some((x) => x !== 'cover'))
      || (Number.isFinite(f.score) && f.score >= cutAbs)).length;
    const rate = changed / span;
    const level = 1 + LEVEL_THRESHOLDS.filter((v) => rate >= v).length;
    // 帧数还有第二个上限：**别超过真变化次数**。画面一直在小幅动（动物走动、光影）时，
    // 分数排出来的前 16 帧可能长得一模一样 —— 实测一段夜戏 16 格里 15 格是同一张。
    const target = Math.min(limit, Math.max(2, level * level), changed + 2);
    const { picks } = selectFrames(uniq, { maxFrames: target, eventGapSec: 1.5 });

    const { png, width: W, height: H } = composePackedSheet(picks, { width: longEdge });
    sheets += 1;
    return {
      png, width: W, height: H,
      label: meta.label,
      outcome: meta.outcome,
      t0: uniq[0].t,
      t1: uniq[uniq.length - 1].t,
      frames: uniq.length,
      picks: picks.map((p) => ({ t: p.frame.t, role: p.role, weight: +p.weight.toFixed(3) })),
      cells: picks.length, level,
    };
  }

  function resetWindow() {
    candidates = [];
    firstFrame = null;
    lastCoverWall = 0;
  }

  /** 参数变了之后重算所有派生常量。**不碰任何已攒下的帧。** */
  function retune() {
    cutAbs = cfg.wake.cutAbs;
    coverageMs = cfg.wake.coverageSec * 1000;
    maxCandidates = cfg.wake.maxCandidates;
    maxFrames = cfg.wake.maxFrames;
    longEdge = cfg.wake.longEdgePx;
    snapFrames = tb.frames(cfg.wake.snapSec);
    lookbackFrames = tb.frames(cfg.wake.lookbackSec);
  }

  const api = {
    /** 派发一个动作时调。 */
    begin(label, wall = Date.now()) {
      const r = segment.begin(label, wall);
      // carry 过来的帧不清：上一个动作太短没出图，它的首帧就是这一窗的"做之前"
      if (!r.carried) resetWindow();
      // **开窗先垫一张"做之前"**：动作层驱动的窗口可能只有几十毫秒（说一句话、按一下键），
      // 等不到帧进来就结束了。不垫这张，出来的图只有"现在"一格，模型看不出变化。
      if (!firstFrame) firstFrame = latest();
      return r;
    },

    /**
     * 喂一帧。**同步**——调用方（ffmpeg 回调）在这一帧里跑完所有事，天然形成背压。
     *
     * @returns {{score:number|null, events:Array, sheet:object|null}}
     */
    push({ t, wall = Date.now(), buf }) {
      frames += 1;
      lastT = t;
      const r = scorer(buf);
      const score = r.score;
      lastScore = score;

      const events = novelty ? novelty.push(r.hsv, wall) : [];
      const tags = events.length ? ['novel'] : [];

      /**
       * **事件一确认就立刻交出去**，不等 `push` 返回 —— 让调用方立刻启动语义编码/出图，
       * 三者并行跑，而不是串行相加。详见 docs/COST.md「关键路径」。
       *
       * ⚠️ `frame.buf` 是 ffmpeg 的**零拷贝视图**，只在这次回调里有效。要留就自己拷。
       */
      if (events.length && typeof opts.onEvent === 'function') {
        try { opts.onEvent(events, { t, wall, buf, hsv: r.hsv, score }); } catch { /* 回调不许弄挂管线 */ }
      }

      // 最近快照：只在需要时拷
      sinceSnap += 1;
      if (!recent.length || sinceSnap >= snapFrames) {
        sinceSnap = 0;
        recent.push(keep(buf, t, wall, score, tags));
        while (recent.length > Math.max(2, lookbackFrames)) recent.shift();
      }

      const open = segment.state().state === 'open';
      if (open) {
        if (!firstFrame) firstFrame = keep(buf, t, wall, score, []);

        // 两套收帧逻辑：变化够大（cut），或者纯粹为了撑时间跨度（cover）。
        const wantCut = (score ?? 0) >= cutAbs || tags.length > 0;
        const wantCover = coverageMs > 0 && wall - lastCoverWall >= coverageMs;
        if (wantCut || wantCover) {
          const all = wantCover ? [...tags, 'cover'] : tags;
          admit(keep(buf, t, wall, score, all));
          if (wantCover) lastCoverWall = wall;
        }

        const { midFlush } = segment.note(wall);
        if (midFlush) {
          const label = segment.split(wall);
          const sheet = build([firstFrame, ...candidates, latest()], maxFrames, { label, outcome: 'ok' });
          resetWindow();
          return { score, events, sheet };
        }
        return { score, events, sheet: null };
      }

      // 待机 + 确认出现新东西 → 立刻出一张小图（之前 / 中途 / 现在）
      if (events.length) {
        const shots = recent.slice(-lookbackFrames);
        const sheet = build(shots, 3, { label: 'watch', outcome: 'event' });
        if (sheet) return { score, events, sheet };
      }

      return { score, events, sheet: null };
    },

    /** 动作正常结束。 */
    end(wall = Date.now(), opts = {}) {
      const verdict = segment.end(wall, opts);
      if (verdict.action !== 'flush') return null;   // carry：帧留着并入下一个动作
      const sheet = build([firstFrame, ...candidates, latest()], maxFrames, {
        label: verdict.label, outcome: 'ok',
      });
      resetWindow();
      return sheet;
    },

    /** 动作被打断。**照样出图**，但结论是 aborted。 */
    abort(why = 'aborted', wall = Date.now()) {
      const verdict = segment.abort(wall, why);
      if (verdict.action !== 'flush') return null;
      const sheet = build([firstFrame, ...candidates, latest()], maxFrames, {
        label: verdict.label, outcome: 'aborted',
      });
      resetWindow();
      return sheet;
    },

    /** 换场景 / 换游戏时清空。 */
    reset() {
      resetWindow();
      recent = [];
      sinceSnap = 0;
    },

    /**
     * **改帧率**（不需要重建管线）。
     *
     * 会做的：重算 `snapSec`/`lookbackSec` 折出来的帧数、重建 scorer、重建 novelty 参照环。
     * 不会做的：不动动作窗口、不动候选帧、不动任何阈值 —— 它们记的都是绝对时间。
     *
     * @returns {boolean} 是否真的变了
     */
    setFps(next) {
      const v = clampFps(next);
      if (v === tb.fps) return false;
      tb.setFps(v);
      cfg.capture.fps = v;
      resolved.flat['capture.fps'] = v;
      scorer = makeScorer(v);
      novelty?.setFps(v);
      sinceSnap = 0;
      retune();
      return true;
    },

    /**
     * 改任意参数（扁平 key，见 `params.js`）。
     * 只有 `capture.fps` 会走 `setFps`；其余只重算派生常量，**不打断当前动作窗口**。
     *
     * @returns {string[]} warnings（越界被夹、未知键被忽略）
     */
    setParams(partial = {}) {
      const before = { ...resolved.flat };
      const next = resolveParams({ ...before, ...partial });
      resolved = next;
      cfg = next.values;

      if (cfg.capture.fps !== Number(before['capture.fps'])) {
        tb.setFps(cfg.capture.fps);
        scorer = makeScorer(cfg.capture.fps);
        novelty?.setFps(cfg.capture.fps);
        sinceSnap = 0;
      }

      // segment 的参数是构造时定死的，就地改它的 limits（策略层每次读的是 limits）
      Object.assign(segment.limits, {
        maxFrames: cfg.wake.maxFrames,
        midFlushSec: cfg.action.midFlushSec,
        minActionSec: cfg.action.minSec,
        minFrames: cfg.action.minFrames,
      });

      retune();
      return next.warnings;
    },

    stats() {
      return {
        frames, sheets, lastScore, lastT,
        fps: tb.fps,
        snapFrames, lookbackFrames,
        segment: segment.state(),
        novelty: novelty ? novelty.stats() : null,
        candidates: candidates.length,
        recent: recent.length,
      };
    },

    /** 当前生效的参数（扁平 key → 值），给 UI 回显 / 存盘。 */
    get params() { return { ...resolved.flat, 'capture.fps': tb.fps }; },
    get warnings() { return warnings; },
    get dimensions() { return { width, height }; },
  };

  return api;
}
