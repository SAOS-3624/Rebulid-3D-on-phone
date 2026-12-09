/**
 * select.js — 一个动作窗口里，哪几帧进图。**纯函数**，输入是帧元数据，输出是选择结果。
 *
 * ## 规则只有四条，顺序不能换
 *
 * 1. **首帧必进**（动作开始前的世界，对照组）
 * 2. **末帧必进**（动作结束后的世界，实验组）
 * 3. **事件帧优先**（受击 / 掉血 / 新东西出现 / 开 GUI）—— 这几帧是"为什么结果长这样"的原因
 * 4. 剩下的空位**按画面变化强度排序**挑（see-now 的切点思路），同一处变化隔 minGapSec 只取一帧
 *
 * 第 1、2 条是这套东西的命根子：现有的取帧规则只留"变化大的帧"，
 * 而一个 40 秒的挖矿动作，首尾两帧往往**变化都不大**（缓慢推进），
 * 结果就是"过程拍得很清楚、结果一张没有"。所以首尾是**强制**，不参与打分竞争。
 *
 * ## 权重是怎么来的
 *
 * - 首/末帧：`weight = 1`（通栏）
 * - 事件帧：`weight = 0.85`
 * - 过程帧：`0.35 + 0.5 × 归一化分数`（变化越大越宽，但最宽不超过 0.85）
 *
 * `weight` 只决定**宽度占比**，排版在 `layout.js`。`tier` 由宽度反推（1/2、1/3…），
 * 只给人看，不参与计算 —— 免得出现"档位说是 2、宽度其实是 0.37"这种两套事实。
 */

export const ROLE = Object.freeze({ FIRST: 'first', LAST: 'last', EVENT: 'event', MID: 'mid' });

/** 事件预算：一张图里最多放几帧"事件帧"。放多了就变成过程帧了。 */
export const EVENT_BUDGET = 3;

/** 权重档：只用来给事件帧排序、给排版一个初值。 */
const W_FIRST = 1;
const W_EVENT = 0.85;
const W_MID_MIN = 0.35;
const W_MID_SPAN = 0.5;

/**
 * @param {Array<{t:number, score:number|null, tags?:string[]}>} frames 窗内帧（按 t 升序）
 * @param {{maxFrames?:number, eventBudget?:number}} [opts]
 */
export function selectFrames(frames, opts = {}) {
  const maxFrames = Math.max(2, opts.maxFrames ?? 9);
  const eventBudget = Math.max(0, opts.eventBudget ?? EVENT_BUDGET);
  if (!Array.isArray(frames) || frames.length === 0) return { picks: [], dropped: 0 };

  const first = frames[0];
  const last = frames[frames.length - 1];
  const picks = [{ frame: first, role: ROLE.FIRST, weight: W_FIRST }];

  // 只有一帧：别把它同时当首帧和末帧放两遍
  const single = frames.length === 1;
  if (!single) picks.push({ frame: last, role: ROLE.LAST, weight: W_FIRST });

  const used = new Set([first, last]);
  const middles = frames.filter((f) => !used.has(f));

  // 分数归一化：全窗最高分当 1。没有分数的帧（scorer 还没热身）一律按 0.5 算，
  // 免得第一帧 score=null 把整条曲线压成 0。
  let maxScore = 0;
  for (const f of middles) if (Number.isFinite(f.score) && f.score > maxScore) maxScore = f.score;
  const norm = (f) => {
    if (!Number.isFinite(f.score) || maxScore <= 0) return 0.5;
    return Math.max(0, Math.min(1, f.score / maxScore));
  };

  // 3) 事件帧：带标签的优先，最多 eventBudget 帧
  //
  // **事件要按时间拉开**：一次受击会在连续几帧里都触发 novelty / 掉血标签，
  // 三张间隔 200ms 的图摆在一起等于一张 —— 白占格子还误导因果。
  // 所以同一条链上只取第一帧，后面的要隔 `eventGapSec` 才收。
  const eventGap = Math.max(0, opts.eventGapSec ?? 1.5);
  const sorted = middles
    .filter((f) => Array.isArray(f.tags) && f.tags.length)
    .sort((a, b) => (norm(b) - norm(a)) || (a.t - b.t));
  const events = [];
  for (const f of sorted) {
    if (events.length >= eventBudget) break;
    if (events.some((e) => Math.abs(e.t - f.t) < eventGap)) continue;
    events.push(f);
  }
  events.sort((a, b) => a.t - b.t);
  for (const f of events) {
    picks.push({ frame: f, role: ROLE.EVENT, weight: W_EVENT, tags: f.tags });
    used.add(f);
  }

  // 4) 剩下的空位：**按变化强度排序**（see-now 的切点思路），不再均匀铺
  //
  // 为什么改：均匀铺保证的是时间均匀，不是信息量。实测一段 10 秒窗口里，
  // 画面炸开的那两秒各连着 3 帧一帧没取到，倒是平静时段取了两张几乎一样的空镜。
  // 模型要看的是刚才那一下发生了什么，那就按变化大小排。
  // 但同一处变化会在连续几帧里都很高分 —— 隔 minGapSec 只取一帧，别让 3 格拍同一下。
  const slots = maxFrames - picks.length;
  if (slots > 0) {
    const pool = middles.filter((f) => !used.has(f));
    const gap = Math.max(0, opts.minGapSec ?? 0.8);
    for (const f of pickByChange(pool, slots, { minGapSec: gap, avoid: picks.map((p) => p.frame.t) })) {
      picks.push({
        frame: f,
        role: ROLE.MID,
        weight: W_MID_MIN + W_MID_SPAN * norm(f),
      });
      used.add(f);
    }
  }

  // 时间顺序：排版是从左到右、从上到下读的，乱了就读不懂因果
  picks.sort((a, b) => a.frame.t - b.frame.t);
  return { picks, dropped: frames.length - picks.length };
}

/**
 * **按变化强度挑帧**（see-now 的切点思路）：分数高的先进，同一处变化隔 minGapSec 只留一帧。
 *
 * 两轮：
 * 1. 严格轮：按分数降序，离已选帧太近的跳过 —— 一次爆点会在连续帧里都很高分，
 *    不隔开的话 3 格全拍同一秒，白占格子还误导因果（这个坑事件帧那边也踩过）。
 * 2. 补位轮：还不够就放宽间隔，纯粹按分数补齐 —— 宁可挨着，也别留空格。
 *
 * @param {Array<{t:number, score:number|null}>} pool
 * @param {number} k 要几帧
 * @param {{minGapSec?:number}} [o]
 */
export function pickByChange(pool, k, { minGapSec = 0.8, avoid = [] } = {}) {
  if (k <= 0 || !pool.length) return [];
  if (k >= pool.length) return pool.slice();
  const sc = (f) => (Number.isFinite(f.score) ? f.score : -1);
  const byScore = pool.slice().sort((a, b) => (sc(b) - sc(a)) || (a.t - b.t));
  const out = [];
  // 已经被别的规则选走的时刻（首帧/末帧/事件帧）也要避开，否则会出现「首帧和后一帧差 0.1 秒」
  const taken = avoid.slice();
  // 间隔逐轮放宽到 1/4 就停：再挤下去就是"两格拍同一秒"，白占格子。
  // 凑不够就少放几帧 —— 版式跟着帧数变，3 格比 6 格里 3 格重复好。
  let gap = Math.max(0, minGapSec);
  for (let pass = 0; pass < 2 && out.length < k; pass += 1) { // 最多放宽到 1/2：0.4 → 0.2
    for (const f of byScore) {
      if (out.length >= k) break;
      if (gap > 0 && taken.some((tt) => Math.abs(tt - f.t) < gap)) continue;
      if (out.includes(f)) continue;
      out.push(f);
      taken.push(f.t);
    }
    gap = gap > 0 ? gap / 2 : 0;
    if (gap < 0.25) break; // 0.2s = 12fps 下隔 2 帧，再近就是同一张了
  }
  return out;
}

/**
 * 按时间等分成 k 段，每段挑分数最高的那帧。
 *
 * 为什么不是"按分数排序取前 k"：那会把 8 帧全挑在同一个爆点附近，
 * 前面 30 秒一帧都没有 —— 模型只能看见"炸了"，看不见"怎么炸的"。
 */
export function pickEven(pool, k) {
  if (k <= 0 || pool.length === 0) return [];
  if (k >= pool.length) return pool.slice();

  const t0 = pool[0].t;
  const t1 = pool[pool.length - 1].t;
  const span = t1 - t0;
  // 时间跨度为 0（全部同一时刻）时退化成均匀取下标，别除零
  if (!(span > 0)) {
    const step = pool.length / k;
    return Array.from({ length: k }, (_, i) => pool[Math.min(pool.length - 1, Math.floor(i * step))]);
  }

  const out = [];
  for (let i = 0; i < k; i += 1) {
    const lo = t0 + (span * i) / k;
    const hi = t0 + (span * (i + 1)) / k;
    const mid = (lo + hi) / 2;
    let best = null;
    let bestScore = -Infinity;
    for (const f of pool) {
      if (f.t < lo || f.t > hi) continue;
      const sc = Number.isFinite(f.score) ? f.score : -1;
      // 分数相同就取**离这一段中点最近**的那帧。
      // 不这么写的话，全平分局（画面上没人动）会每段都取第一帧，
      // 5 段全挤在前半段 —— 看着像"只拍了开头"。
      if (!best || sc > bestScore || (sc === bestScore && Math.abs(f.t - mid) < Math.abs(best.t - mid))) {
        best = f;
        bestScore = sc;
      }
    }
    // 边界上取不到（浮点误差 / 段内无帧）就退到最近的一帧
    if (!best) best = pool[Math.min(pool.length - 1, Math.round(((pool.length - 1) * (i + 0.5)) / k))];
    if (!out.includes(best)) out.push(best);
  }
  return out;
}

/** 宽度 → 档位（只给人读）。0.5 → 2，0.333 → 3。 */
export function tierOf(weightOrWidth) {
  const w = Number(weightOrWidth) || 1;
  return Math.max(1, Math.min(8, Math.round(1 / w)));
}
