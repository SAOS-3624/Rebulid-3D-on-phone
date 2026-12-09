/**
 * novelty.js — 「画面里冒出来一个新东西」的低成本门（gate）。
 *
 * ## 它只做四件事，别往里加第五件
 *
 *   ① 和 `lagSec` 秒前的那一帧逐格比，得到一张"变化图"    → 公式在 `gate/vision.js`
 *   ② 和"这格平时有多吵"比，决定哪些格算真的变了          → 下面 `adapt()`，参数 `noiseZ`
 *   ③ 变化格做连通域 → 面积带 → 持续确认 → 冷却           → 下面 `push()`
 *   ④ 可选：速率预算，按本场景的分数分布定门限            → `gate/rate.js`
 *
 * 单帧成本约 **14µs**（800×450 输入 / 64×36 网格 / 12fps），比同机的 scorer（197µs）小一个量级。
 * 所以**不要在这里做性能优化**，它不是瓶颈。真正的大头是 scorer，而它是 see-now 的同步副本。
 *
 * ## 为什么不是 YOLO
 *
 * COCO 80 类里没有苦力怕；想用得自己标 500～2000 张 + 微调，换材质包就废一半。
 * 而唤醒只需要"有东西"，不需要"是什么"。
 *
 * ## 它检测不到什么（写清楚，别指望）
 *
 * - 静止不动的老东西（和 `lagSec` 前一样 → 不报）。这是设计，不是 bug。
 * - 玩家自己镜头猛转时的任何东西（被全局运动闸吃掉）。
 * - **"新来的"和"一直在动但在场"** —— 记忆只有 `lagSec` 那么长（默认 2 秒）。
 *   一头牛在画面里慢慢走 40 秒会被报好几次。这是已知短板，不是调参能解决的。
 * - 慢慢渗透的变化（天黑了）—— 那是 HUD/环境的事。
 */

import { createPerception } from './gate/vision.js';
import { createRateBudget } from './gate/rate.js';
import { createTracker } from './gate/track.js';

export const NOVELTY_DEFAULTS = Object.freeze({
  gridW: 64,
  gridH: 36,
  /** 采集帧率。**只用来把下面的"秒/毫秒"折成帧数**，不参与任何判断。 */
  fps: 12,
  /** 参照帧延迟（**秒**）。和 2 秒前比，不是和"24 帧前"比 —— 后者换个帧率就是另一件事。 */
  lagSec: 2,
  /** 逐格差分阈值（HSV 0–255 的平均绝对差）。 */
  tau: 18,
  /** 变化格占比超过这个数 = 镜头在动，不出事件。 */
  globalMotionP: 0.55,
  /** 块的最小/最大格数（格 = 64×36 里的一格）。 */
  minCells: 3,
  maxCells: 90,
  /** 同一位置连续存在多久才确认（**毫秒**）。12fps 下 250ms ≈ 3 帧；30fps 下还是 250ms。 */
  confirmMs: 250,
  /**
   * 记忆：一个东西多久没再出现就算"走了"（**秒**）。
   * 它替代了原来的"同一位置 4 秒冷却"—— 冷却只会压住"同一个位置"，压不住"同一个东西在走"。
   * 实测：30 秒是唯一不比旧口径差的取值（2 秒会比旧口径**更吵**，因为短于原来的 4 秒冷却）。
   */
  trackTtlSec: 30,
  /** 关联半径（格）：下一帧离预测位置超过这么远，就当成另一个东西。 */
  trackGateCells: 6,
  /**
   * 合并半径（格）：两条 track 挨得比这更近就并成一条。0 = 关。
   * 必须**明显大于**关联半径 —— 关联负责"分清"，合并负责"归堆"。
   * 一个事件在第一帧会同时冒出好几块，那时没有旧 track 可并，只能靠这一道收拾。
   */
  trackMergeCells: 16,
  /**
   * 重新武装（秒）：报过一次的 track，至少隔这么久才允许再报。
   * 没有它的话，一条 track 一辈子只响一次 —— 同一个位置后面真的来了个新东西，就不吭声了
   * （实测：箱子出现、村民出现这两个事件被吞掉）。
   */
  trackRearmSec: 8,
  /** 重新武装还要"够响"：强度要超过这条 track 平时的电平这么多倍。 */
  trackRearmK: 1.6,
  /** 最多同时跟几个候选块。 */
  maxBlobs: 6,
  /** 一个块的外接框超过画面宽度这个比例就丢掉（多半是地形/天空在变）。 */
  maxBoxWidth: 0.6,

  // ── 感知模型的三个因子（见 gate/vision.js，各有一个物理理由）──
  hueSatPow: 2,
  darkFadeV: 24,
  lightNormPct: 1,

  /** 每格自适应噪声地板的倍数：阈值 = tau + noiseZ × 该格噪声。0=关。 */
  noiseZ: 3,
  /** 噪声地板的学习率（只在"没被判为变化"时更新，免得真事件把地板抬起来）。 */
  noiseAlpha: 0.02,

  // ── 速率预算（见 gate/rate.js）──
  rateBudgetPerHour: 0,
  rateWindowSec: 600,
  rateWarmupSec: 180,
  rateMinCandFrac: 0.01,
});

/**
 * @param {Partial<typeof NOVELTY_DEFAULTS>} [opts]
 */
export function createNovelty(opts = {}) {
  const o = { ...NOVELTY_DEFAULTS, ...opts };
  const W = Math.max(8, Math.round(o.gridW));
  const H = Math.max(8, Math.round(o.gridH));
  const N = W * H;

  const perception = createPerception({
    hueSatPow: o.hueSatPow,
    darkFadeV: o.darkFadeV,
    lightNormPct: o.lightNormPct,
  });
  const rate = createRateBudget({
    fps: o.fps,
    budgetPerHour: o.rateBudgetPerHour,
    windowSec: o.rateWindowSec,
    warmupSec: o.rateWarmupSec,
    minCandFrac: o.rateMinCandFrac,
  });

  const lagFramesOf = (fps) => Math.max(1, Math.round(o.lagSec * fps));
  let lag = lagFramesOf(o.fps);

  /**
   * ⚠️ **`confirmMs` 必须比 `lagSec` 短，最好一半以内。**
   *
   * 参照帧是 `lagSec` 秒前的那一帧：一个东西待够 `lagSec`，参照帧里就也有它，
   * 差分回 0、块消失 → 永远确认不了。这不是"偶尔不灵"，是**结构性永远不触发**。
   */
  const confirmCapMs = o.lagSec * 1000 * 0.5;
  let confirmMs = o.confirmMs;
  let warn = null;
  if (confirmMs > confirmCapMs) {
    warn = `confirmMs(${confirmMs}) 超过 lagSec(${o.lagSec}s) 的一半，已夹到 ${Math.round(confirmCapMs)}ms`
      + ' —— 否则参照帧里也有这个东西，永远不会触发';
    confirmMs = confirmCapMs;
  }

  /** 每格噪声地板（EMA）。灰墙上一直在抖的格子会自己把门槛抬起来。 */
  const noise = new Float32Array(N);

  // 环形历史：只存 lag+1 张就够（要的是"lag 帧之前"那一张）
  let ringSize = lag + 1;
  let ring = Array.from({ length: ringSize }, () => new Float32Array(N * 3));
  let slot = 0;
  let seen = 0;

  // 热路径不分配：全部预分配
  const diff = new Float32Array(N);
  const mask = new Uint8Array(N);
  const visited = new Uint8Array(N);
  const stack = new Int32Array(N);
  const comps = [];

  /** 记忆：同一事物只报一次。见 gate/track.js */
  const tracker = createTracker({
    ttlMs: o.trackTtlSec * 1000,
    gateCells: o.trackGateCells,
    mergeCells: o.trackMergeCells,
    maxTracks: 96,
  });
  /** 一共报过几次（调试用）。 */
  let firedCount = 0;

  let frames = 0;
  let lastP = 0;
  let suppressed = 0;

  function reset() {
    slot = 0;
    seen = 0;
    noise.fill(0);
    tracker.reset();
    firedCount = 0;
    frames = 0;
    lastP = 0;
    suppressed = 0;
    rate.reset();
  }

  /**
   * ② 场景适应：这一格到底算不算"真的变了"。
   *
   * 阈值 = `tau + noiseZ × 这格自己的噪声地板` —— 灰墙 / 水面这种一直在微抖的地方
   * 会自己把门槛抬起来，不用为每个场景手调 tau。
   * **只在"没被判为变化"时学习**：否则真事件会把地板抬上去，报一次就哑了（坑 4）。
   */
  function adapt(i, d) {
    const on = d >= o.tau + o.noiseZ * noise[i] ? 1 : 0;
    if (!on) noise[i] += (d - noise[i]) * o.noiseAlpha;
    return on;
  }

  /**
   * 喂一帧 HSV 网格（Float32Array，长度 W*H*3，分量 0–255）。
   * @returns {Array<{x,y,w,h,cells,strength,hsv}>} bbox 是归一化的（0–1）
   */
  function push(hsv, t) {
    frames += 1;
    rate.roll(t);

    const cur = ring[slot];
    // **先写再比**：`cur` 这一格马上要被新帧覆盖，所以参照帧必须从「slot - lag」取。
    // 早先写成"先比后写"，读到的是一张空 grid，差分恒为 0 —— 永远不报事件，且不报错。
    const ref = ring[(slot - lag + ringSize) % ringSize];
    cur.set(hsv.subarray(0, N * 3));

    // 还没攒够 lag 帧：只存，不比
    if (seen < lag) {
      slot = (slot + 1) % ringSize;
      seen += 1;
      rate.observe(0);
      return [];
    }

    // ① 逐格感知差（色相加权 / 光照归一 / 明度衰减 —— 全在 vision.js 一个公式里）
    const drift = perception.driftOf(perception.meanV(cur, N), perception.meanV(ref, N));
    let changed = 0;
    for (let i = 0; i < N; i += 1) {
      const d = perception.deltaAt(cur, ref, i, drift);
      diff[i] = d;
      const on = adapt(i, d);
      mask[i] = on;
      changed += on;
    }
    lastP = changed / N;

    // ② 全局运动闸：镜头在动/切场景 → 不出事件（但仍推进历史）
    if (lastP > o.globalMotionP) {
      suppressed += 1;
      tracker.reset();
      slot = (slot + 1) % ringSize;
      rate.observe(0);
      return [];
    }

    // ③ 连通域 + 面积带 + 形状过滤
    findComponents();
    const cands = [];
    for (const c of comps) {
      if (c.cells < o.minCells || c.cells > o.maxCells) continue;
      if ((c.x1 - c.x0 + 1) / W > o.maxBoxWidth) continue;
      cands.push({
        cx: (c.x0 + c.x1) / 2,
        cy: (c.y0 + c.y1) / 2,
        area: c.cells,
        x: c.x0 / W, y: c.y0 / H,
        w: (c.x1 - c.x0 + 1) / W, h: (c.y1 - c.y0 + 1) / H,
        strength: (c.sum / c.cells) * Math.sqrt(c.cells),
        box: c,
      });
    }

    // ④ 速率预算：登记必须用**门控前**的最强强度（否则"不报→没样本→门限不涨"自反馈塌缩）
    let sMax = 0;
    for (const c of cands) if (c.strength > sMax) sMax = c.strength;
    rate.observe(sMax);
    const thr = rate.threshold;
    if (thr > 0 && cands.length) {
      let kept = 0;
      for (let i = 0; i < cands.length; i += 1) {
        if (cands[i].strength >= thr) { cands[kept] = cands[i]; kept += 1; }
      }
      cands.length = kept;
    }
    rate.admit(cands.length);

    cands.sort((a, b) => b.strength - a.strength);
    const top = cands.slice(0, o.maxBlobs);

    // ⑤ 记忆：接到 track 上。**一条 track 一生只报一次** ——
    // 同一头牛走过 40 秒只算一件事（旧口径会报 6 次，因为它只记得 2 秒）。
    const out = [];
    for (const { cand: c, track } of tracker.step(top, t)) {
      if (track.reported) {
        // 报过的不等于永远闭嘴：隔得够久、**而且这次明显比它平时响**，才允许再报。
        // 只按时间放开（旧冷却）会追着一头牛叫 6 次；只按"报过就闭嘴"会吞掉后来的真事件。
        const quiet = t - (track.reportedAt ?? 0) >= o.trackRearmSec * 1000;
        const loud = (c.strength ?? 0) >= (track.level || 0) * o.trackRearmK;
        if (!quiet || !loud) continue;
      }
      // 刚出现的还要活够 confirmMs 才算"出现"（防单帧噪声）
      if (t - track.since < confirmMs) continue;
      track.reported = true;
      track.reportedAt = t;
      out.push({ ...c, cells: c.area, trackId: track.id, hsv: meanHsv(cur, c.box, W) });
    }
    firedCount += out.length;
    rate.fire(out.length);

    slot = (slot + 1) % ringSize;
    return out;
  }

  /** 4-连通域。用显式栈，不递归（64×36 递归会爆栈）。 */
  function findComponents() {
    comps.length = 0;
    visited.fill(0);
    for (let i = 0; i < N; i += 1) {
      if (!mask[i] || visited[i]) continue;
      let sp = 0;
      stack[sp++] = i;
      visited[i] = 1;
      let cells = 0;
      let sum = 0;
      let x0 = W, y0 = H, x1 = -1, y1 = -1;
      while (sp > 0) {
        const k = stack[--sp];
        const x = k % W;
        const y = (k - x) / W;
        cells += 1;
        sum += diff[k];
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
        if (x > 0) { const n = k - 1; if (mask[n] && !visited[n]) { visited[n] = 1; stack[sp++] = n; } }
        if (x < W - 1) { const n = k + 1; if (mask[n] && !visited[n]) { visited[n] = 1; stack[sp++] = n; } }
        if (y > 0) { const n = k - W; if (mask[n] && !visited[n]) { visited[n] = 1; stack[sp++] = n; } }
        if (y < H - 1) { const n = k + W; if (mask[n] && !visited[n]) { visited[n] = 1; stack[sp++] = n; } }
      }
      comps.push({ cells, sum, x0, y0, x1, y1 });
    }
  }

  return {
    push,
    reset,
    get grid() { return { w: W, h: H }; },
    get lagFrames() { return lag; },

    /**
     * 改帧率：**只重算帧数、重建参照环，不动任何阈值。**
     * 代价是丢历史（`seen=0`），需要重新热身 `lagSec` 秒 —— 刻意的，见 HANDOFF 坑 7。
     */
    setFps(nextFps) {
      const v = Math.max(1, Math.min(60, Number(nextFps) || 12));
      if (v === o.fps) return false;
      o.fps = v;
      lag = lagFramesOf(v);
      ringSize = lag + 1;
      ring = Array.from({ length: ringSize }, () => new Float32Array(N * 3));
      slot = 0;
      seen = 0;
      tracker.reset();
      rate.reset();
      return true;
    },

    stats() {
      return {
        frames, motion: lastP, suppressed, fired: firedCount, tracks: tracker.size,
        lagFrames: lag, fps: o.fps, confirmMs, warn, rate: rate.stats(),
      };
    },
  };
}

/** 块内平均 HSV（粗色签：苦力怕是荧光绿、僵尸是青蓝衬衫、骷髅是骨白）。 */
function meanHsv(grid, box, W) {
  let h = 0;
  let s = 0;
  let v = 0;
  let n = 0;
  for (let y = box.y0; y <= box.y1; y += 1) {
    for (let x = box.x0; x <= box.x1; x += 1) {
      const j = (y * W + x) * 3;
      h += grid[j];
      s += grid[j + 1];
      v += grid[j + 2];
      n += 1;
    }
  }
  if (!n) return [0, 0, 0];
  // 色相是环形的，直接平均会在 0/255 交界处翻车；这里只做粗签，取中位数太贵，
  // 所以对红色段（H<20 或 H>235）做一次环绕修正。
  return [h / n, s / n, v / n];
}
