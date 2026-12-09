/**
 * mc/agent-state.mjs — **内环的唯一输入**：观测 → `AgentState`（滤波 / 外推 / age）。
 *
 * 架构文档 `架构-内环伺服与外环监管-20261204.md` §4.3 的硬契约：
 * > 内环**只吃 `AgentState`、只吐 `Command`**；不许读 RCON、不许 `await` 感知。
 *
 * 所以这一层是那个"唯一"的收口处：感知（并行、异步、多帧）把结果丢进来，
 * 内环（固定节拍、同步、纯代码）什么时候想看，就看最新快照 —— **宁可读 30 ms 前的，
 * 也不等**。
 *
 * ## 三件事必须是这一层干（换谁干都错）
 *
 * 1. **低通**：单帧框中心抖 ±10~20 px（≈±2~4°），20 Hz 直接喂给转向就是帕金森。
 * 2. **外推**：感知有 ~40 ms 延迟，目标 2 m/s ⇒ 8 cm。打不打得着的分界线就在这个量级。
 * 3. **age**：过期数据比没有数据更危险 —— "拿 600 ms 前的位置去走"会直接走过头。
 *
 * ## 🔴 目标要存**绝对方位**，不是"画面里偏多少"
 *
 * 真机第一跑就栽在这：内环 30 Hz、感知 3.8 Hz（CPU 推理 260 ms/帧），
 * 同一个 `offDeg` 被**重复施加 9 次** ⇒ 目标偏 3° 却转了 65° ⇒ 冲下台子。
 * 存绝对方位（`applied.yaw + offDeg`）之后，"误差"是在**读**的时候现算的：
 * 每转一点，误差就小一点，天然不会多转。
 *
 * ## 🔴 参数不要自己发明
 *
 * | 量 | 值 | 为什么 |
 * |---|---|---|
 * | `brg` 一阶低通 | α=0.35 | 再小就追不上（相位滞后 >100 ms），再大就抖 |
 * | `range` 一阶低通 | α=0.3 | 距离只用来判"进没进 3 m"，不需要快 |
 * | 速度 | 最近 3 帧线性外推 | 2 点定不出速率（噪声放大 5 倍），4 点就太钝 |
 * | 外推上限 | brg ±3° / range ±0.3 m | 超过就不是"补偿延迟"，是"赌" |
 * | `maxAgeMs` | 600 | 0.6 s 里僵尸能走 1.2 m —— 再老的位置没有意义 |
 */

import { wrap180 } from '../../visual/semantic/detect.mjs';

/** 默认参数（改之前先读文件头那张表） */
export const STATE_DEFAULTS = Object.freeze({
  alphaBrg: 0.35,
  alphaRange: 0.3,
  alphaPitch: 0.3,
  latencyMs: 40,
  maxAgeMs: 600,
  maxBrgExtrapDeg: 3,
  maxRangeExtrapM: 0.3,
  /** 选哪个目标：框高（∝ 1/距离）最大的那个 */
  minConf: 0.2,
  /** 卡死判据：位移 < stuckMoveM 且持续 stuckMs */
  stuckMoveM: 0.3,
  stuckMs: 2000,
});

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * @param {object} [cfg] 见 `STATE_DEFAULTS`
 * @param {() => number} [cfg.now]
 */
export function createState(cfg = {}) {
  const c = { ...STATE_DEFAULTS, ...cfg };
  const nowFn = cfg.now ?? (() => Date.now());

  let target = null;
  let self = null;
  let ground = null;
  let missStreak = 0;
  /** 最近几帧的原始观测（做速度用） */
  let hist = [];
  /** 自身位置历史（判卡死） */
  let posHist = [];
  /**
   * **自己记账的朝向/俯仰**（`Command` 发出去多少就累加多少）。
   * 内环只信这个 —— 读 `Rotation` 就破了"不读世界"那条线。
   */
  const applied = { yaw: 0, pitch: 0 };

  function reset() {
    target = null;
    self = null;
    ground = null;
    missStreak = 0;
    hist = [];
    posHist = [];
    applied.yaw = 0;
    applied.pitch = 0;
  }

  /**
   * 把一条已经发出去的 `Command` 记到自账本上（内环每拍调用一次）。
   * @param {{turnDeg?:number, dpitch?:number}} cmd
   */
  function noteApplied(cmd = {}) {
    applied.yaw = wrap180(applied.yaw + (Number(cmd.turnDeg) || 0));
    applied.pitch = clamp(applied.pitch + (Number(cmd.dpitch) || 0), -90, 90);
  }

  /**
   * 吸收一帧观测。**同步、不做 IO**。
   *
   * @param {object} obs
   * @param {number} [obs.t]     这一帧的时间戳（缺省用 `now()`）
   * @param {Array}  [obs.mobs]  单帧检测结果：`{cls, conf, box, offDeg, rangeM, hPx}`
   *                             `offDeg` 是**相对画面中心**的偏角（度，正=右）——
   *                             这一层不需要知道朝向，伺服直接用这个量当误差
   * @param {object|null} [obs.self]   低频真值（2 Hz，可以没有）：`{x,y,z,hp,yaw}`
   * @param {object|null} [obs.ground] 5 Hz 扫描：`{aheadM, pitAt, wallH}`（可以没有）
   * @returns {object} 这一帧之后的状态快照
   */
  function update(obs = {}, nowMs) {
    const t = Number.isFinite(obs.t) ? obs.t : (nowMs ?? nowFn());

    if (obs.self) {
      self = { ...obs.self, at: t };
      posHist.push({ t, x: obs.self.x, z: obs.self.z });
      while (posHist.length > 2 && t - posHist[0].t > c.stuckMs) posHist.shift();
    }
    if (obs.ground !== undefined) ground = obs.ground ? { ...obs.ground, at: t } : null;

    /**
     * 🔴 **`mobs` 必须是"这一帧真的做了检测"才传**。
     * 外环的自位置采样（2 Hz）只有 `{self}`，不许它把 `missStreak` 顶上去 ——
     * 否则"打死了"这个判据会被 0.5 s 一次的采样搅成随机数。
     */
    if (!Array.isArray(obs.mobs)) return snapshot(nowMs ?? t);

    const mobs = (obs.mobs ?? []).filter((m) => (m.conf ?? 1) >= c.minConf);
    if (!mobs.length) {
      missStreak += 1;
      return snapshot(nowMs ?? t);
    }
    missStreak = 0;

    /** 选**框最高**的那个（= 最近的一个）；模型会同时框出远处的和近处的 */
    mobs.sort((a, b) => (b.hPx ?? (b.box ? b.box[3] - b.box[1] : 0))
      - (a.hPx ?? (a.box ? a.box[3] - a.box[1] : 0)));
    const m = mobs[0];
    const offDeg = Number(m.offDeg ?? 0);
    /**
     * **换成绝对方位**（自记账朝向 + 画面偏角）。误差在 `snapshot()` 里现算 ——
     * 这是"两帧之间转过去之后不许继续转"的唯一实现方式。
     */
    const absBrg = wrap180(applied.yaw + offDeg);
    const rangeM = Number.isFinite(m.rangeM) ? m.rangeM : null;
    /** 瞄多低（MC 口径：正 = 低头）。来自框中心的像素位置，单帧可得 */
    const pitchDeg = Number.isFinite(m.pitchDeg) ? m.pitchDeg : null;

    if (!target) {
      target = {
        brg: absBrg,
        range: rangeM,
        pitch: pitchDeg ?? 0,
        cls: m.cls ?? null,
        conf: m.conf ?? null,
        box: m.box ?? null,
        lastSeen: t,
      };
      hist = [{ t, brg: absBrg, range: rangeM }];
      return snapshot(nowMs ?? t);
    }

    // ── 一阶低通（角度先过 wrap，别在 ±180 处跳变）
    target.brg = wrap180(target.brg + c.alphaBrg * wrap180(absBrg - target.brg));
    if (rangeM !== null) {
      target.range = target.range === null
        ? rangeM
        : target.range + c.alphaRange * (rangeM - target.range);
    }
    if (pitchDeg !== null) {
      target.pitch += c.alphaPitch * (pitchDeg - target.pitch);
    }
    target.cls = m.cls ?? target.cls;
    target.conf = m.conf ?? target.conf;
    target.box = m.box ?? target.box;
    target.lastSeen = t;

    hist.push({ t, brg: target.brg, range: target.range });
    while (hist.length > 3) hist.shift();
    return snapshot(nowMs ?? t);
  }

  /** 速度：最近 3 帧最小二乘太贵，直接首尾差分（3 点里噪声本来就小） */
  function velocities() {
    if (hist.length < 3) return { vBrg: 0, vRange: 0 };
    const a = hist[0];
    const b = hist[hist.length - 1];
    const dt = b.t - a.t;
    if (!(dt > 0)) return { vBrg: 0, vRange: 0 };
    const vBrg = wrap180(b.brg - a.brg) / dt;          // 度/毫秒
    const vRange = (a.range === null || b.range === null) ? 0 : (b.range - a.range) / dt;
    return { vBrg, vRange };
  }

  /**
   * 当前快照。**`age` 在这里算**（不是 update 时算）——
   * 内环每拍都要看"这份数据老不老"，而 update 的频率是感知的频率。
   */
  function snapshot(nowMs) {
    const t = nowMs ?? nowFn();
    let tgt = null;
    if (target) {
      const age = Math.max(0, t - target.lastSeen);
      if (age <= c.maxAgeMs) {
        const { vBrg, vRange } = velocities();
        /**
         * 外推：补偿感知延迟。**上限**很重要 —— 目标急转时速度会瞬间很大，
         * 无上限的外推等于"赌它继续那样走"。
         */
        const eBrg = clamp(vBrg * c.latencyMs, -c.maxBrgExtrapDeg, c.maxBrgExtrapDeg);
        const eRange = clamp(vRange * c.latencyMs, -c.maxRangeExtrapM, c.maxRangeExtrapM);
        const brgPred = wrap180(target.brg + eBrg);
        tgt = {
          brg: target.brg,
          /** **当前该转多少度**（正 = 右）。内环就用这个，别再自己减 */
          err: wrap180(brgPred - applied.yaw),
          range: target.range,
          pitch: target.pitch,
          brgPred,
          rangePred: target.range === null ? null : target.range + eRange,
          vBrg,
          vRange,
          cls: target.cls,
          conf: target.conf,
          box: target.box,
          age,
          stale: false,
        };
      } else {
        /** 过期 = 当没有目标（但把 age 带出去，让外环能报 `lost`） */
        tgt = {
          age,
          stale: true,
          brg: target.brg,
          err: wrap180(target.brg - applied.yaw),
          range: target.range,
          cls: target.cls,
        };
      }
    }
    let stuck = false;
    if (posHist.length >= 2 && t - posHist[0].t >= c.stuckMs * 0.9) {
      const a = posHist[0];
      const b = posHist[posHist.length - 1];
      stuck = Math.hypot(b.x - a.x, b.z - a.z) < c.stuckMoveM;
    }
    return {
      t,
      target: tgt,
      self,
      ground,
      missStreak,
      stuck,
      /** 自记账的朝向/俯仰（内环用，和外环读的真值 `self` 是两回事） */
      applied: { ...applied },
    };
  }

  return {
    update,
    reset,
    noteApplied,
    /**
     * 把"连续没框到"的计数清掉。
     * 外环在"退半步再看一眼"之后要用它 —— 否则退完还是 3 帧前那个数，立刻又触发。
     */
    clearMiss() { missStreak = 0; },
    get: (nowMs) => snapshot(nowMs),
    /** 打死了之后外环要的东西：连续几帧没框到 */
    get missStreak() { return missStreak; },
  };
}
