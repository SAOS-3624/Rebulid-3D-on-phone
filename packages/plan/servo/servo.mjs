/**
 * mc/servo.mjs — **内环**：`AgentState` → `Command`（纯代码，一个 `await` 都没有）。
 *
 * 这就是"0.9 s 一轮"的解药。它只回答三个问题：
 *
 * ```
 * 目标在我画面中心的哪边？  → turnDeg（每拍最多 6°）
 * 我该不该往前走？          → move / sprint
 * 该不该挥刀？              → attack（节拍器管冷却，不是 sleep）
 * ```
 *
 * ## 转向是**按速率限幅**，不是"每拍 6°"
 *
 * 原来是"每拍最多 6°"（按 20 Hz 推的 120°/s）。真机第一跑就炸了：
 * 内环 30 Hz、**感知只有 3.8 Hz**（CPU 推理 260 ms/帧）⇒ 同一个误差被连发 9 次 ⇒
 * 目标偏 3°，实际转了 65°，直接冲出竞技台。
 *
 * 现在两件事一起管住它：
 * 1. 误差来自 `AgentState` 的**绝对方位**（转过就减），不会重复施加（见 `agent-state.mjs`）；
 * 2. 每拍按 `dt` 算上限：`120°/s × dt`。拍慢了转得多、拍快了转得少，**总量**才对。
 *
 * ## 看不见就不要动
 *
 * 感知 3.8 Hz ⇒ 一帧 300 ms，走起来 1.3 m/帧。`move` 只在数据**够新**（≤400 ms）时给，
 * `sprint` 要求更新（≤150 ms）—— 真机上这条直接把疾跑关掉了（300 ms 的旧位置 + 5.6 m/s
 * 等于每帧盲走 1.7 m，那是"走错也快"）。
 *
 * ## 为什么攻击是"计时器"不是"sleep"
 *
 * 驱动老 `attack {n}` 里那 650 ms 是**阻塞**的：4 连挥 = 2.6 s 盲挥，
 * 僵尸 2 m/s 能走 5 m —— 这就是"20~24 下打不死"的算术来源。
 * 这里只发**脉冲**，节奏由 `nextAttackAt` 管：内环一直转，到点才补一刀。
 *
 * ## 三条边界（都是"不许"）
 *
 * - **不许读 `state.self` 做决策**：那是外环的真值（2 Hz、可能过期）。内环只用 `target`。
 * - **不许在死区里动**：|err| < 1.5° 时 `turnDeg = 0`，否则 20 Hz 会把 ±1° 的噪声
 *   放大成可见的抖（"帕金森"）。
 * - **不许外推过期数据**：`target.stale` 就直接不动作，交给外环。
 */

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export const SERVO_DEFAULTS = Object.freeze({
  /** 死区：小于它一律不转（±1° 的噪声 × 20 Hz = 肉眼可见的抖） */
  deadbandDeg: 1.5,
  /** 转向速率上限（度/秒）。比驱动 `turn` 的 150°/s 略慢 —— 故意的 */
  maxTurnDegPerSec: 120,
  /** 单拍硬上限（防止 dt 异常大时一下转飞） */
  maxTurnDegPerTick: 12,
  /** 每拍最多改多少俯仰 */
  maxPitchDegPerTick: 5,
  /** 进这个距离就不前压（HIT_RANGE 2.5 + 0.8，和离散模式同一条线） */
  stopRangeM: 3.3,
  /**
   * **制动距离**：僵尸冲过来时，双向接近速度能到 7 m/s（它 2 + 我 5.6）。
   * 只看"现在多远"必然冲过头 —— 真机跑过：1 s 内从 7.5 m 变成 1.44 m，
   * 直接钻进模型 1.5 m 的盲区，然后两边判据都不成立、白等到超时。
   * 所以按 350 ms 的接近速度提前收油门。
   */
  brakeSec: 0.35,
  /**
   * **太近就后退**。v2b 模型在 1.5 m 以内基本看不见（训练槽位从 1.5 m 起），
   * 而僵尸会一路贴到 0.7 m —— 那时候模型 3 帧没框到、`lastRange` 又 <2.2，
   * 两边判据都不成立，只能干等到超时（真机第二跑就是这么白跑 25 s 的）。
   * 保持 1.8 m 让"看得见"这件事一直成立，比"贴脸硬打"稳。
   */
  keepMinRangeM: 2.0,
  /** 远到这个距离才疾跑 */
  sprintRangeM: 7,
  /** 挥击距离（铁的剑能打到 3 格；`--hit` 默认 2.5，这里再放 0.4 给测距误差） */
  attackRangeM: 2.9,
  /** 挥击的角度窗口（±12°） */
  attackConeDeg: 15,
  /** 攻击冷却（铁剑 0.625 s，取 650 ms） */
  attackCooldownMs: 650,
  /** 目标数据老到这个程度就不许前压（感知 3.8 Hz 时 age 会到 300 ms） */
  moveMaxAgeMs: 400,
  /** 疾跑要求更新鲜：5.6 m/s × 300 ms = 1.7 m 的盲走 */
  sprintMaxAgeMs: 150,
});

/**
 * @param {object} [cfg] 见 `SERVO_DEFAULTS`
 */
export function createServo(cfg = {}) {
  const c = { ...SERVO_DEFAULTS, ...cfg };
  /** 下一次允许挥击的时刻（**计时器**，不是 sleep） */
  let nextAttackAt = 0;
  let lastAttackAt = null;
  let attacks = 0;
  /** 上一拍的时刻（算 dt 用；第一次给一个标称周期） */
  let lastStepAt = null;

  function reset() {
    nextAttackAt = 0;
    lastAttackAt = null;
    attacks = 0;
    lastStepAt = null;
  }

  /**
   * 一拍。
   *
   * @param {object} state `AgentState.get()` 的快照
   * @param {number} nowMs
   * @returns {{turnDeg:number, move:-1|0|1, sprint:boolean, attack:boolean, dpitch:number, reason:string}}
   */
  function step(state, nowMs) {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const cmd = {
      turnDeg: 0, move: 0, sprint: false, attack: false, dpitch: 0, reason: 'no-target',
    };
    const tgt = state?.target;
    if (!tgt || tgt.stale) return cmd;

    /**
     * 🔴 `err` 是**绝对方位误差**（`AgentState` 里现算的），不是"画面里偏多少"。
     * 用画面偏角的话，两帧之间每拍都看到同一个 3°，就会连转 9 次。
     */
    const err = Number.isFinite(tgt.err) ? tgt.err : 0;
    const range = Number.isFinite(tgt.rangePred) ? tgt.rangePred : tgt.range;

    /** 按 dt 算这一拍最多转多少（总量 = 120°/s，不随拍频变） */
    const dt = lastStepAt === null ? 33 : clamp(now - lastStepAt, 8, 120);
    lastStepAt = now;
    const maxStep = clamp((c.maxTurnDegPerSec * dt) / 1000, 1, c.maxTurnDegPerTick);

    // ── 转向（死区 + 速率限幅）
    if (Math.abs(err) >= c.deadbandDeg) {
      cmd.turnDeg = clamp(err, -maxStep, maxStep);
    }

    // ── 俯仰：目标框中心在画面下方 ⇒ 该低头（MC 口径）
    const wantPitch = Number.isFinite(tgt.pitch) ? tgt.pitch : 0;
    const havePitch = Number(state?.applied?.pitch ?? 0);
    const dPitch = wantPitch - havePitch;
    if (Math.abs(dPitch) >= 1.5) cmd.dpitch = clamp(dPitch, -c.maxPitchDegPerTick, c.maxPitchDegPerTick);

    // ── 前进/后退（数据不够新就停下 —— 宁可慢一步，不能盲走）
    const age = Number(tgt.age ?? 1e9);
    /** 接近速度（m/s，正 = 在靠近）。`vRange` 的单位是 m/ms */
    const closing = Number.isFinite(tgt.vRange) ? -tgt.vRange * 1000 : 0;
    const brakeM = clamp(closing * c.brakeSec, 0, 3);
    const holdAt = c.stopRangeM + brakeM;
    if (Number.isFinite(range) && age <= c.moveMaxAgeMs) {
      cmd.move = range > holdAt ? 1 : (range < c.keepMinRangeM ? -1 : 0);
      cmd.sprint = cmd.move === 1 && range > c.sprintRangeM && age <= c.sprintMaxAgeMs;
    }

    // ── 挥击（节拍器）
    if (Number.isFinite(range) && range <= c.attackRangeM
      && Math.abs(err) <= c.attackConeDeg && now >= nextAttackAt) {
      cmd.attack = true;
      nextAttackAt = now + c.attackCooldownMs;
      lastAttackAt = now;
      attacks += 1;
      cmd.reason = 'attack';
    } else if (cmd.turnDeg !== 0) cmd.reason = 'turn';
    else if (cmd.move !== 0) cmd.reason = range > c.sprintRangeM ? 'sprint' : 'approach';
    else if (Number.isFinite(range) && range <= c.attackRangeM) cmd.reason = 'in-range-wait';
    else cmd.reason = 'hold';

    return cmd;
  }

  return {
    step,
    reset,
    get nextAttackAt() { return nextAttackAt; },
    get lastAttackAt() { return lastAttackAt; },
    get attacks() { return attacks; },
  };
}
