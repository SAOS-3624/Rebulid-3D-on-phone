/**
 * gate/rate.js — 速率预算：把"每小时最多吵几次"翻译成一个**本场景**的强度门限。
 *
 * ## 为什么要有这一层
 *
 * 三个待机场景的原始报警率差 **27 倍**（6 / 162 / 108 次每小时）。一个固定的 `tau`
 * 不可能同时服务"待机时压掉云和草"和"有事件时别压掉真东西" —— 换场景、换游戏只会更糟。
 *
 * 所以不看绝对分数，看**这个场景最近几分钟的分数分布**：把门限钉在高分位上，
 * 让放行率正好等于预算。换场景不用重新调参，只调"每小时最多几次"（这个数域无关）。
 *
 * ## 三条容易踩空的
 *
 * 1. **登记必须在门控之前。** 否则"不报 → 没样本 → 门限不涨"自反馈塌缩，一次都叫不出来。
 * 2. **门限只过滤候选**，不改差分/连通域。改阈值会让 blob 碎成另一批形状，历史统计就不可比了。
 * 3. **要补偿"放行 ≠ 触发"。** 持续确认和冷却还会吃掉一部分，不补偿预算会严重低报。
 */

const BINS = 256;
/** strength 的对数刻度上限（1～4096），覆盖实测 46～280 的量程还有余量。 */
const TOP = 4096;
const LN_TOP = Math.log(TOP);
const SLICES = 12;

/**
 * @param {object} o
 * @param {number} o.fps
 * @param {number} o.budgetPerHour 0 = 关
 * @param {number} o.windowSec
 * @param {number} o.warmupSec
 * @param {number} o.minCandFrac
 */
export function createRateBudget(o) {
  const enabled = o.budgetPerHour > 0;
  const sliceMs = Math.max(500, (o.windowSec * 1000) / SLICES);
  const warmupMs = o.warmupSec * 1000;

  let slices = [];
  let sumHist = new Float64Array(BINS);
  let frames = 0;
  let total = 0;
  let cand = 0;
  let admitted = 0;
  let fired = 0;
  let sliceIdx = -1;
  let thr = 0;

  const newSlice = () => ({ hist: new Uint32Array(BINS), frames: 0, cand: 0, adm: 0, fire: 0, total: 0 });

  function binOf(s) {
    if (!(s > 1)) return 0;
    const b = Math.floor((Math.log(s) / LN_TOP) * BINS);
    return b < 0 ? 0 : (b >= BINS ? BINS - 1 : b);
  }

  const binLower = (b) => Math.exp((b / BINS) * LN_TOP);
  const binUpper = (b) => Math.exp(((b + 1) / BINS) * LN_TOP);

  function reset() {
    slices = [];
    sumHist = new Float64Array(BINS);
    frames = 0; total = 0; cand = 0; admitted = 0; fired = 0;
    sliceIdx = -1;
    thr = 0;
  }

  /** 由窗口内的强度分布反解门限。 */
  function recompute(t) {
    thr = 0;
    if (!enabled) return;
    if (t < warmupMs) return;
    if (frames < 1 || total < 30) return;
    const candFrac = cand / frames;
    if (!(candFrac > 0)) return;

    // 预算折成"每帧允许触发几次"，再折成"有候选的帧里该放行多大比例"
    const pFrame = o.budgetPerHour / (3600 * o.fps);
    // 观察到的 触发/放行 比：持续确认和冷却会再吃掉一部分
    const eff = admitted >= 4 ? Math.min(1, Math.max(0.05, fired / admitted)) : 1;
    const pCand = Math.min(0.5, pFrame / Math.max(candFrac, o.minCandFrac) / eff);
    const need = Math.max(1, Math.round(pCand * total));
    if (need >= total) return;

    let acc = 0;
    for (let b = BINS - 1; b >= 0; b -= 1) {
      acc += sumHist[b];
      if (acc < need) continue;
      // 桶内插值：这一桶只保留最强的 k 个，别整桶放过（整桶 = 一刀切）
      const k = Math.max(1, need - (acc - sumHist[b]));
      const frac = Math.min(1, k / sumHist[b]);
      const lo = binLower(b);
      thr = lo * Math.pow(binUpper(b) / lo, 1 - frac);
      return;
    }
  }

  /** 每帧调一次（推进窗口）。 */
  function roll(t) {
    if (!enabled) return;
    const idx = Math.floor(t / sliceMs);
    if (sliceIdx < 0) {
      sliceIdx = idx;
      slices = [newSlice()];
      return;
    }
    while (sliceIdx < idx) {
      sliceIdx += 1;
      slices.push(newSlice());
      while (slices.length > SLICES) {
        const old = slices.shift();
        for (let i = 0; i < BINS; i += 1) sumHist[i] -= old.hist[i];
        frames -= old.frames; cand -= old.cand;
        admitted -= old.adm; fired -= old.fire; total -= old.total;
      }
      recompute(t);
    }
  }

  /** 每帧调一次：`sMax` = **门控前**本帧最强候选的强度（0 = 没有候选）。 */
  function observe(sMax) {
    if (!enabled) return;
    if (!slices.length) slices = [newSlice()];
    const cur = slices[slices.length - 1];
    cur.frames += 1;
    frames += 1;
    if (sMax > 0) {
      const b = binOf(sMax);
      cur.hist[b] += 1; cur.total += 1;
      sumHist[b] += 1; total += 1; cand += 1;
    }
  }

  const bump = (key, n) => {
    if (!enabled || !n || !slices.length) return;
    slices[slices.length - 1][key] += n;
    if (key === 'adm') admitted += n; else fired += n;
  };

  return {
    roll, observe, reset,
    /** 候选放行（门控后还剩几个）。 */
    admit: (n) => bump('adm', n),
    /** 实际出事件（用于补偿 放行→触发 的损耗）。 */
    fire: (n) => bump('fire', n),
    get threshold() { return thr; },
    get on() { return enabled; },
    stats() {
      if (!enabled) return null;
      return {
        budgetPerHour: o.budgetPerHour, thr: +thr.toFixed(2), windowSec: o.windowSec,
        frames, cand, admitted, triggers: fired,
      };
    },
  };
}
