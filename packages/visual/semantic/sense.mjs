/**
 * mc/sense.mjs — **打怪感知链**：模型 → 近身跟踪 → 差分兜底，统一成"目标在哪、多远"。
 *
 * 从 `tools/vision-combat.mjs` 里搬出来的（1699 → 400 行的那一刀）。
 * 搬的时候**一行逻辑都没改**，只把 module-level 的 `let` 收进了一个闭包，
 * 并通过 `deps` 把动作（`backOff`）、真值（`truth`）、自记账朝向（`yaw`）从外面接进来。
 *
 * ## 三级优先（这是 v2b 那一版 PASS 9/12 的结构，别动顺序）
 *
 * ```
 * ① 有模型 → 先问模型（单帧、不需要目标动、不需要相机停）
 * ② 近了   → 外观跟踪（NCC，~20 ms/帧；差分在 1~2 m 上全是噪声）
 * ③ 都不行 → 差分兜底（相机必须静 ⇒ 只在静态时给一两帧的宽限）
 * ```
 *
 * ## 为什么要留"兜底"
 *
 * `--model` 是可选开关（A/B 对照）。没有模型时这一层必须还能用纯差分打完一场 ——
 * 那是 v1 的能力，不能因为 v2 接进来就丢掉。
 *
 * ## 这一层**不产生动作**
 *
 * 唯一的例外是"跟踪丢了退半步"（`backOff`）：那是感知自己的失败恢复，
 * 放在这里比让上层"猜"要诚实。除此之外它只读像素。
 */

import { wrap180, asFrame, dilateMask, fillHoles, bearingOffsetDeg } from './detect.mjs';
import { createTracker, updateTracker } from './track.mjs';
import { mobSilhouetteMask } from './detect-mob.mjs';
import { pickMobTarget, describeMobTarget } from './perceive/mobs.mjs';

/**
 * @param {object} deps
 * @param {() => Promise<object|null>} deps.grab
 * @param {object} deps.vision            `createVision(...)`（差分那套）
 * @param {object|null} [deps.mobdet]     `createMobDetector(...)`；null = 纯差分
 * @param {number} deps.fx
 * @param {number} deps.bodyW             差分团"宽度"当体宽用（拖影校准值 1.0 m）
 * @param {{w:number,h:number}} deps.screen  画面尺寸（"天空带"判据要用 h）
 * @param {() => number} deps.yaw          自己记账的朝向（度）
 * @param {(m:number) => Promise<any>} deps.backOff  后退 m 米（跟踪丢了的恢复动作）
 * @param {(est:object) => Promise<object>} deps.truth 真值打分（**只在决策之后**用于日志）
 * @param {object} [deps.metrics]          共享计数器（`lockSeenAt` / `modelRows`）
 * @param {Array} [deps.rows]              每轮的 row（report 用）
 * @param {Array} [deps.traceRows]         `--trace` 的候选团块
 * @param {(m:string)=>void} [deps.onLog]
 * @param {object} [deps.opts]
 * @param {number} [deps.opts.engageR=6.5]
 * @param {number} [deps.opts.trackMin=0.45]
 * @param {boolean} [deps.opts.allMobs=false]
 * @param {number} [deps.opts.conf=0.2]
 * @param {number} [deps.opts.confOther=0.5]
 * @param {number} [deps.opts.startRange=8]
 * @param {boolean} [deps.opts.trace=false]
 */
export function createSense(deps) {
  const {
    grab, vision, mobdet = null, fx, bodyW, screen, yaw, backOff, truth,
    metrics = {}, rows = [], traceRows = null, onLog = () => {}, opts = {},
  } = deps;

  const engageR = opts.engageR ?? 6.5;
  const trackMin = opts.trackMin ?? 0.45;
  const trace = opts.trace ?? false;
  const pickOpts = { conf: opts.conf ?? 0.2, confOther: opts.confOther ?? 0.5, allMobs: !!opts.allMobs };

  let tracker = null;
  /** 还没被跟踪器消费的"自运动"像素位移 */
  let pendingShiftU = 0;
  /** 刚走完一步/刚挥完（尺度会突变）⇒ 放宽尺度搜索 */
  let needWide = false;
  /** 近身：禁绕障、禁前进（掉下台子就是绕障干的） */
  let closeMode = false;
  let trackCooldownUntil = 0;
  let noBlobClose = 0;
  /** 🔴 自记账的 MC 俯仰基准（正 = 低头）：这一轮**想**瞄多低 */
  let pitchTarget = 0;
  let livenessPrev = null;
  let staticN = 0;
  let modelMissStreak = 0;
  let detFailLogged = false;
  /** 上一轮动作是走（只有这种时候才需要等画面静下来） */
  let justWalked = false;
  let lastRange = opts.startRange ?? 8;
  let lastScan = null;
  let lastScanYaw = null;
  let cycle = 0;
  let t0 = Date.now();
  let tFight0 = Date.now();

  const stamp = (ms) => `${(ms / 1000).toFixed(1)}s`;
  const log = onLog;

  /** 新的一场：重置计时和跟踪器（别的状态保留，和原来一样） */
  function reset(startMs = Date.now()) {
    t0 = startMs;
    tFight0 = startMs;
    cycle = 0;
  }

  /** 活体检查：框内两帧的平均绝对差（活物在动，墙不动） */
  function boxMotion(cur, prev) {
    if (!prev) return null;
    const [x0a, y0a] = prev.box;
    const [x0, y0, x1, y1] = cur.box;
    if (Math.abs(x0 - x0a) > 20 || Math.abs(y0 - y0a) > 20) return null;
    const W = cur.w;
    let sum = 0;
    let n = 0;
    for (let y = Math.max(0, y0); y < Math.min(cur.h, y1); y += 4) {
      for (let x = Math.max(0, x0); x < Math.min(W, x1); x += 4) {
        const i = (y * W + x) * 3;
        sum += Math.abs(cur.data[i] - prev.data[i])
          + Math.abs(cur.data[i + 1] - prev.data[i + 1])
          + Math.abs(cur.data[i + 2] - prev.data[i + 2]);
        n += 3;
      }
    }
    return n ? sum / n : null;
  }

  /** 用"上一轮差分给的实心剪影"当模板种子（**RGB**，见 `mc/track.mjs` 的注释） */
  function seedTracker() {
    const b = vision.last?.blob;
    const fr = vision.last?.frame;
    if (!b || !fr) return false;
    /**
     * 🔴 **种子的质量门**。1 m 处差分经常只剩 40×31 的一块碎片（手臂/影子），
     * 拿它当模板 ⇒ 跟踪器一开始就跟错东西。宁可这次不跟，等下一个像样的团块。
     */
    if (!(b.n >= 500 && b.hPx >= 60 && b.wPx >= 24)) return false;
    const aspect = b.hPx / Math.max(1, b.wPx);
    if (aspect < 0.75 || aspect > 3.2) return false;
    if (b.wPx > fr.w * 0.45) return false;

    const box = [b.x0, b.y0, b.x1, b.y1];
    /** 模板掩膜用**填过洞的实心剪影**（差分给的是"新旧轮廓之间的一圈"） */
    const solid = fillHolesFor(b, fr, box);
    tracker = createTracker({
      img: fr.data, channels: fr.channels ?? 3, w: fr.w, h: fr.h, box, mask: solid,
    });
    if (!tracker) return false;
    needWide = true;   // 第一帧永远是"尺度未知"，必须全搜
    log(`    近身跟踪：种子 ${Math.round(tracker.baseW)}×${Math.round(tracker.baseH)} px`
      + `（${tracker.samples.length} 个采样点）`);
    return true;
  }

  /** `dilateMask + fillHoles`：差分的一圈 → 实心剪影 */
  function fillHolesFor(b, fr, box) {
    return fillHoles(
      dilateMask(b.mask, fr.w, fr.h, 3), fr.w, fr.h,
      { x0: box[0] - 4, x1: box[2] + 4, y0: box[1] - 4, y1: box[3] + 4 },
    );
  }

  /**
   * **用模型的框当跟踪种子**（比差分种子干净得多：贴着碰撞箱，直接裁就是整个人）。
   * 掩膜用 `mobSilhouetteMask` 抠掉四个角上的背景（否则模板会漂到墙上）。
   */
  function seedTrackerFromBox(b, f) {
    if (opts.noTrack) return false;
    const bw = b.x1 - b.x0;
    const bh = b.y1 - b.y0;
    if (!(bw >= 10 && bh >= 16)) return false;
    if (bw > f.w * 0.9) return false;      // 糊满屏的框不适合当模板
    const box = [Math.round(b.x0), Math.round(b.y0), Math.round(b.x1), Math.round(b.y1)];
    const { mask, frac } = mobSilhouetteMask(f, { x0: box[0], y0: box[1], x1: box[2], y1: box[3] });
    const tr = createTracker({
      img: f.data, channels: f.channels ?? 3, w: f.w, h: f.h, box, mask,
    });
    if (!tr) return false;
    tracker = tr;
    needWide = true;
    livenessPrev = null;
    staticN = 0;
    log(`    近身跟踪：种子来自模型 ${Math.round(tr.baseW)}×${Math.round(tr.baseH)} px`
      + `（${tr.samples.length} 采样点，剪影占比 ${(frac * 100).toFixed(0)}%）`);
    return true;
  }

  /**
   * **模型一轮**：抓一帧 → 侧车给框 → 选目标 → 方位/距离。
   *
   * @returns {Promise<object|null|undefined>}
   *   - 对象：这一轮的目标
   *   - `null`：模型没框到任何东西 ⇒ 调用方退回差分
   *   - `undefined`：这一帧不可用（抓帧失败 / 侧车挂了）⇒ 按 `noData` 处理
   */
  async function detectByModel(t) {
    const f = asFrame(await grab());
    if (!f) return undefined;
    const r = await mobdet.detect(f, { conf: pickOpts.conf });
    if (!r.ok) {
      /**
       * 🔴 侧车挂了**不能当成"没看见"**（那会记 miss、三轮就判 `target-gone`）。
       * 当成"这一帧不可用"，让 `noData` 计数兜着；同时打一行日志（只打一次，别刷屏）。
       */
      if (!detFailLogged) { log(`    认怪侧车异常：${r.error ?? '?'} ⇒ 退回差分`); detFailLogged = true; }
      return undefined;
    }
    detFailLogged = false;
    const cands = pickMobTarget(r.boxes, { W: f.w, H: f.h }, pickOpts);
    if (!cands.length) { modelMissStreak += 1; return null; }
    modelMissStreak = 0;

    const b = cands[0];
    const est = describeMobTarget(b, f, fx, yaw());
    pitchTarget = est.pitchTarget;

    /** 锁定耗时的起点：第一次"模型给出目标"。**不要求目标在动**。 */
    if (metrics.lockSeenAt === null || metrics.lockSeenAt === undefined) {
      metrics.lockSeenAt = Date.now();
      log(`    首次锁定：${b.name} conf ${b.conf} · ${est.rangeM.toFixed(1)} m`
        + `（帧 ${(Date.now() - tFight0)} ms）`);
    }

    /**
     * **近身就把这个框变成跟踪种子**（模型 15 ms 一次，但走一步要 400 ms 才静；
     * 跟踪器在"画面在动"的时候还能用，这是它唯一不可替代的地方）。
     * 每 8 轮重种一次，防止模板漂走。
     */
    if (est.rangeM <= engageR && (!tracker || cycle % 8 === 0)) seedTrackerFromBox(b, f);

    const s = await truth({ bearingDeg: est.bearingDeg, rangeM: est.rangeM });
    const row = {
      t: +t, cycle, yaw: +yaw().toFixed(1),
      estBearing: +est.bearingDeg.toFixed(1), estRange: +est.rangeM.toFixed(2),
      src: est.clipped ? 'model-w' : 'model', offDeg: +est.offDeg.toFixed(1),
      disparity: null, matchRate: null, blobPx: null,
      wPx: Math.round(b.x1 - b.x0), hPx: Math.round(b.y1 - b.y0),
      box: [Math.round(b.x0), Math.round(b.y0), Math.round(b.x1), Math.round(b.y1)],
      cls: b.name, conf: b.conf, rangSrc: est.src,
      truth: s.truth,
      errBearing: s.truth ? +(est.bearingDeg - s.truth.bearing).toFixed(1) : null,
      errRange: s.truth ? +(est.rangeM - s.truth.range).toFixed(2) : null,
    };
    rows.push(row);
    metrics.modelRows = (metrics.modelRows ?? 0) + 1;
    log(`  [${stamp(t)}] #${cycle} 模型 ${b.name} ${row.estBearing}°（偏 ${row.offDeg}°）`
      + ` 距离 ${row.estRange}${est.src === 'w' ? '(宽度估)' : ''} conf ${b.conf}`
      + ` [${row.wPx}x${row.hPx} @${row.box.join(',')}]`
      + (s.truth ? `  | 真值 ${s.truth.bearing}° / ${s.truth.range}m 血${s.truth.hp ?? '?'} ⇒ 误差 ${row.errBearing}° / ${row.errRange}m` : ''));
    return { bearingDeg: est.bearingDeg, rangeM: est.rangeM, centroid: [0, 0, 0] };
  }

  /**
   * **近身一轮（跟踪）**：只做"跟踪 → 给方位/距离"，不做差分、不做双目、不做避障扫描。
   *
   * 为什么可以不做：那些东西在 1~2 m 上全是噪声（整屏在动 / 0.5 m 基线配不上 / 手挡着）。
   * 跟踪器只要**一次**成功检测当种子，之后每帧 ~20 ms 就能回答"它现在在哪"。
   *
   * @returns {Promise<object|undefined>} `undefined` = 没有可用的跟踪，让调用方走差分兜底
   */
  async function detectEngaged(t) {
    if (!tracker && Date.now() >= trackCooldownUntil) seedTracker();
    if (!tracker) return undefined;

    const f = asFrame(await grab());
    if (!f) return { noData: true, reason: 'grab' };
    /** 🔴 刚种下的前两帧给宽限（种子是从上一轮的帧裁的，中间隔着一次转向+挥击） */
    const grace = tracker.hits < 2;
    const r = updateTracker(tracker, f.data, f.w, f.h, {
      shiftU: pendingShiftU,
      wide: needWide,
      minScore: grace ? Math.max(0.3, trackMin - 0.1) : trackMin,
      maxMisses: grace ? 5 : 3,
    });
    pendingShiftU = 0;
    needWide = false;

    if (!r.ok) {
      if (r.lost) {
        log(`  [${stamp(t)}] #${cycle} 跟踪丢了（连 ${r.misses} 帧低分）⇒ 退半步 + 差分兜底`);
        tracker = null;
        /**
         * 🔴 **丢了就退半步**（v1 最管用的一条）。但只在**真的很近**的时候退（< 2.5 m）：
         * 远处丢目标时后退纯属帮倒忙（实测每 2 s 退 0.9 m，一路把距离拉到 3 m 以外）。
         */
        if ((lastRange ?? 99) < 2.5) {
          await backOff(0.9);
          lastRange = Math.max(2.0, (lastRange ?? 2) + 0.9);
        }
        needWide = true;
        trackCooldownUntil = Date.now() + 300;
        return { noData: true, reason: 'track-lost' };
      }
      rows.push({ t: +t, cycle, note: 'track-weak', score: +r.score.toFixed(2) });
      return { noData: true, reason: 'track-weak' };
    }

    const offDeg = bearingOffsetDeg(r.cx, f.w, fx);
    const bearingDeg = wrap180(yaw() + offDeg);

    /**
     * **活体检查**：框内连续 10 帧（≈1 s）几乎没有像素变化 ⇒ 这已经不是活物了。
     * 僵尸被打死之后跟踪器会在场景上继续"高分匹配"，只有"动"这个物理事实能戳穿它。
     */
    const mv = boxMotion({ data: f.data, w: f.w, h: f.h, box: r.box }, livenessPrev);
    livenessPrev = { data: f.data, w: f.w, h: f.h, box: r.box };
    if (mv !== null) {
      if (mv < 2) staticN += 1;
      else staticN = 0;
      if (staticN >= 10) {
        log(`  [${stamp(t)}] #${cycle} 框内 ${staticN} 帧没动（${mv.toFixed(1)}）⇒ 不是活物，松手`);
        tracker = null;
        livenessPrev = null;
        staticN = 0;
        lastRange = 99;
        rows.push({ t: +t, cycle, est: null, note: 'not-alive' });
        return null;
      }
    }
    /**
     * 距离用**框宽**：近处双目已经没法用了（0.5 m 基线在 1.4 m 上是 19° 视差）。
     * 框宽在 1~3 m 上可靠；误差主要来自影子/手臂把框撑宽（偏近），而"偏近"是安全方向。
     */
    const rangeM = Math.max(0.7, Math.min(6, (fx * bodyW) / Math.max(8, r.wPx)));
    pitchTarget = Math.max(-10, Math.min(25, (Math.atan2(r.cy - f.h / 2, fx) * 180) / Math.PI));
    const s = await truth({ bearingDeg, rangeM });
    const row = {
      t: +t, cycle, yaw: +yaw().toFixed(1),
      estBearing: +bearingDeg.toFixed(1), estRange: +rangeM.toFixed(2),
      src: 'track', offDeg: +offDeg.toFixed(1),
      disparity: null, matchRate: null, blobPx: null,
      wPx: r.wPx, hPx: r.hPx, box: r.box.map((v) => Math.round(v)),
      score: +r.score.toFixed(2),
      truth: s.truth,
      errBearing: s.truth ? +(bearingDeg - s.truth.bearing).toFixed(1) : null,
      errRange: s.truth ? +(rangeM - s.truth.range).toFixed(2) : null,
    };
    rows.push(row);
    log(`  [${stamp(t)}] #${cycle} 跟踪 方位 ${row.estBearing}°（偏 ${row.offDeg}°）`
      + ` 距离 ${row.estRange} 分数 ${row.score} [${row.wPx}x${row.hPx} @${row.box.join(',')}]`
      + (s.truth ? `  | 真值 ${s.truth.bearing}° / ${s.truth.range}m 血${s.truth.hp ?? '?'} ⇒ 误差 ${row.errBearing}° / ${row.errRange}m` : ''));
    return { bearingDeg, rangeM, centroid: [0, 0, 0] };
  }

  /**
   * **近身兜底（差分）**：跟踪不可用时的 v1 逻辑。
   * 和 v1 的唯一区别是：**不做避障、不前进**（`closeMode`）。
   */
  async function diffClose(t) {
    const v = await vision.detect({ withRange: false, stillTries: justWalked ? 1 : 0, trace });
    justWalked = false;

    if (!v) {
      /** 相机在动 / 抓帧失败 = 这一帧不可用（不计 miss）；干净画面里没东西 = 没看见（计 miss） */
      if (vision.last?.noData) return { noData: true, reason: vision.last.reason ?? 'nodata' };
      log(`  [${stamp(t)}] #${cycle} 贴身但画面里没有团块 ⇒ 当作没看见`);
      rows.push({ t: +t, cycle, est: null, note: 'quiet' });
      return null;
    }
    noBlobClose = 0;

    /**
     * 🔴 **天空带里的团块不是怪**。云一直在动 ⇒ 差分在那一条永远有信号。
     * 物理依据：一只 ≤6.5 m 的怪，质心必定在地平线以下（实测 y≈0.65H）。
     */
    if (v.centroid && v.centroid[1] < screen.h * 0.32) {
      rows.push({ t: +t, cycle, est: null, note: 'sky-blob' });
      return null;
    }

    const aimable = !v.big;
    const aim = aimable ? wrap180(yaw() + v.offDeg) : yaw();
    if (!aimable) {
      await backOff(0.9);
      needWide = true;
    }
    const rangeM = Math.max(0.8, Math.min(8.0, (fx * bodyW) / Math.max(8, v.wPx)));
    pitchTarget = Math.max(-10, Math.min(25, (Math.atan2((v.centroid?.[1] ?? fx) - screen.h / 2, fx) * 180) / Math.PI));
    const s = await truth({ bearingDeg: aim, rangeM });
    const row = {
      t: +t, cycle, yaw: +yaw().toFixed(1), estBearing: +aim.toFixed(1),
      estRange: +rangeM.toFixed(2), src: 'close', offDeg: +v.offDeg.toFixed(1),
      disparity: null, matchRate: null, blobPx: v.n, wPx: v.wPx, hPx: v.hPx,
      box: v.blobBox ?? null, truth: s.truth,
      errBearing: s.truth ? +(aim - s.truth.bearing).toFixed(1) : null,
      errRange: s.truth ? +(rangeM - s.truth.range).toFixed(2) : null,
    };
    rows.push(row);
    log(`  [${stamp(t)}] #${cycle} 近身差分 方位 ${row.estBearing}°（偏 ${row.offDeg}°）`
      + ` 距离 ${row.estRange}(宽度估) [${row.wPx}x${row.hPx} @${row.box ? row.box.join(',') : '?'}]`
      + (s.truth ? `  | 真值 ${s.truth.bearing}° / ${s.truth.range}m 血${s.truth.hp ?? '?'} ⇒ 误差 ${row.errBearing}° / ${row.errRange}m` : ''));
    return { bearingDeg: aim, rangeM, centroid: [0, 0, 0] };
  }

  /** 一轮感知。返回值和 `combat.fight` 的 `detect` 契约完全一致。 */
  async function detect() {
    cycle += 1;
    const t = Date.now() - t0;
    const wasClose = closeMode;
    closeMode = !opts.noEngage && (lastRange ?? 99) <= engageR;
    /** 刚进近身：给一次"新一次近身"的回调（上层用它重置 3 m 的走近额度） */
    if (closeMode && !wasClose && typeof opts.onCloseEnter === 'function') opts.onCloseEnter();

    /**
     * ① **模型优先**（`--model` 才走这条）：
     * 有框 ⇒ 直接给方位/距离；没框 ⇒ 往下走差分；侧车挂了 ⇒ `noData`。
     */
    if (mobdet) {
      const m = await detectByModel(t);
      if (m === undefined) return { noData: true, reason: 'mob-worker' };
      if (m) return finish(m);
    }

    /**
     * 🔴 **模型对跟踪器的一票否决**：打死目标之后跟踪器会在**天空/墙**上继续高分匹配
     * （云在动 ⇒ 活体检查拦不住），于是对着天边一路 approach，把 11 s 能收的工拖到 26 s 超时。
     */
    if (mobdet && tracker && modelMissStreak >= 2 && (lastRange ?? 9) > 2.2) {
      log(`    模型连续 ${modelMissStreak} 轮没看见 ⇒ 丢掉跟踪器（模板漂到天空/墙上了）`);
      tracker = null;
      livenessPrev = null;
      staticN = 0;
      /**
       * 🔴 **丢掉之后必须禁种 3 s**：`seedTracker()` 拿的是 `vision.last.blob`——
       * 近身模式下根本没调过 `vision.detect`，那份 blob 是几分钟前远距模式的残留。
       * 不禁就会变成"否决 → 用旧 blob 重新种 → 又漂到天上 → 再否决"的死循环。
       */
      trackCooldownUntil = Date.now() + 3000;
    }

    /** ── 近身：外观跟踪优先，跟踪不可用才走差分（都不做避障/双目） */
    if (closeMode) {
      if (!opts.noTrack) {
        const r = await detectEngaged(t);
        if (r !== undefined) return finish(r);
      }
      return finish(await diffClose(t));
    }

    const v = await vision.detect({ withRange: true, stillTries: justWalked ? 2 : 0, trace });
    justWalked = false;

    if (!v) {
      /**
       * 🔴 **"这一帧不可用"和"目标没了"要分开报**：前者在 `combat.fight` 里不计数，
       * 否则"走完一步要 398 ms 才静"会直接把 AI 判成 `target-gone`。
       */
      if (vision.last?.noData) return { noData: true, reason: vision.last.reason ?? 'nodata' };
      if (cycle % 2 === 0) {
        log(`  [${stamp(t)}] #${cycle} 没团块（${vision.last?.reason ?? '?'}，变化像素 ${vision.last?.nChanged ?? '?'}）`);
      }
      rows.push({ t: +t, cycle, est: null });
      return null;
    }
    // 扫描是在 f2/f3 那一对帧上做的，那时候还没转过向 —— 记下当时的朝向当基准
    if (v.scan) {
      lastScan = v.scan;
      lastScanYaw = yaw();
    }
    /**
     * 距离：**双目优先**，只在不靠谱时用"已知宽度"兜底。
     * 实测两个线索**误差方向相反**（双目 +20%、宽度 −25%），所以差距大时按可信度融合。
     */
    const widthEst = (fx * bodyW) / Math.max(6, v.wPx);
    let rangeM = v.rangeM;
    let src = v.big ? 'close' : 'stereo';
    if (!(rangeM > 0.5) || rangeM > 15) {
      rangeM = widthEst;
      src = 'width';
    } else if (!v.big && Math.abs(rangeM - widthEst) > 0.8) {
      // 权重：bbox 越宽，宽度估越可信（远处 30 px 的宽度估基本是噪声）
      const w = Math.max(0, Math.min(0.5, (v.wPx - 30) / 150));
      rangeM = rangeM * (1 - w) + widthEst * w;
      src = 'fused';
    }
    rangeM = Math.max(0.6, Math.min(22, rangeM));
    pitchTarget = Math.max(-10, Math.min(25, (Math.atan2((v.centroid?.[1] ?? screen.h / 2) - screen.h / 2, fx) * 180) / Math.PI));
    const bearingDeg = wrap180(yaw() + v.offDeg);
    const s = await truth({ bearingDeg, rangeM });
    const row = {
      t: +t,
      cycle,
      yaw: +yaw().toFixed(1),
      estBearing: +bearingDeg.toFixed(1),
      estRange: +rangeM.toFixed(2),
      src,
      offDeg: +v.offDeg.toFixed(1),
      disparity: v.disparity === null ? null : +v.disparity.toFixed(1),
      matchRate: v.matchRate === null ? null : Math.round(100 * v.matchRate),
      blobPx: v.n,
      wPx: v.wPx,
      hPx: v.hPx,
      box: v.blobBox ?? null,
      truth: s.truth,
      errBearing: s.truth ? +(bearingDeg - s.truth.bearing).toFixed(1) : null,
      errRange: s.truth ? +(rangeM - s.truth.range).toFixed(2) : null,
    };
    rows.push(row);
    /**
     * 诊断产物：把"这一轮的前 5 个候选"连同真值一起存下来（只存最大块看不出"第二名才是对的"）。
     */
    if (trace && v.blobs && traceRows) traceRows.push({ t: +t, cycle, truth: s.truth, pick: row.box, blobs: v.blobs });
    log(`  [${stamp(t)}] #${cycle} 方位 ${row.estBearing}°（测 ${row.offDeg}° 偏移）`
      + ` 距离 ${src === 'stereo' ? row.estRange : `${row.estRange}(宽度估)`}`
      + (row.disparity ? ` 视差 ${row.disparity}px` : '')
      + ` [${row.wPx}x${row.hPx} @${row.box ? row.box.join(',') : '?'}]`
      + (s.truth ? `  | 真值 ${s.truth.bearing}° / ${s.truth.range}m 血${s.truth.hp ?? '?'} ⇒ 误差 ${row.errBearing}° / ${row.errRange}m` : ''));
    return finish({ bearingDeg, rangeM, centroid: [0, 0, 0] });
  }

  /**
   * 出口统一更新 `lastRange`。
   *
   * 原来是 `vision-combat` 外面包一层：`if (r && r.rangeM > 0) lastRange = r.rangeM`。
   * 🔴 `r.rangeM` 可能是 `undefined`（`{noData:true}` 那一类）——
   * 直接赋值会把它写成 `undefined`，然后 `lastRange > hitRange` 恒为 false ⇒ 8 m 外就开挥。
   */
  function finish(r) {
    if (r && r.rangeM > 0) lastRange = r.rangeM;
    return r;
  }

  return {
    detect,
    reset,
    /** 刚走完/刚挥完 ⇒ 下一帧放宽尺度搜索（跟踪器用） */
    scaleChanged() { needWide = true; },
    /** 转过 d 度之后，画面里的东西会左移 —— 告诉跟踪器这个自运动 */
    noteTurn(dYaw) {
      if (Math.abs(dYaw) > 0.2) pendingShiftU -= fx * Math.tan((dYaw * Math.PI) / 180);
    },
    /** 上一轮的动作是"走"（差分要等画面静） */
    noteWalked() { justWalked = true; },
    get tracker() { return tracker; },
    /** 这一场跑了几轮（`act-discrete` 的跳坎记账要对齐这个计数器） */
    get cycleNow() { return cycle; },
    get closeMode() { return closeMode; },
    get lastRange() { return lastRange; },
    set lastRange(v) { lastRange = v; },
    get lastScan() { return lastScan; },
    get lastScanYaw() { return lastScanYaw; },
    get pitchTarget() { return pitchTarget; },
  };
}
