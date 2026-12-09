/**
 * mc/safety.mjs — **硬闸**：放在内环内部，不是外环。
 *
 * 架构文档那句"**走得快 = 走错也快**"就是这一层的理由：
 * 内环把决策频率从 1 Hz 提到 20 Hz，同一个错误也会快 20 倍。所以硬闸必须在**每一拍**
 * 都过一遍，而不是"外环每秒判一次"。
 *
 * ## 三道闸（按危险程度排）
 *
 * | 闸 | 判据 | 动作 |
 * |---|---|---|
 * | `fell-off` | 自位置比台面低 `fallM`（默认 3 格） | **全停**（连转都不转，等外环） |
 * | `dead` | 血 ≤ 0 | **全停** |
 * | `ledge` | 前方地面 < `ledgeM`（默认 0.35 m） | 只砍掉"前进"，**保留转向**（要能退出来） |
 *
 * ## 一个必须说清的设计
 *
 * 硬闸读的是 `state.self`（2 Hz 真值）和 `state.ground`（5 Hz 扫描），**都不是每帧的**。
 * 这不是妥协，是物理：脚下有没有地，单帧画面里只有画面最底部那几十行像素有信息，
 * 而那里的第一人称手/剑正好挡住。所以"脚下空"只能靠扫描/真值降频判断。
 * 代价是刹车有 0.2~0.5 s 的延迟 —— 所以**阈值要保守**（3 格 / 0.35 m）。
 *
 * ## 🔴 一条不许做的事
 *
 * **不许在这里读 RCON。** `self` 由外面每 0.5 s 采一次塞进 `AgentState`。
 * 内环里出现一次 RCON，周期就从 40 ms 变成 100+ ms（一次往返 20~60 ms）。
 */

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export const SAFETY_DEFAULTS = Object.freeze({
  /** 比台面低这么多格 = 掉下去了 */
  fallM: 3,
  /** 前方地面近到这个距离就不许再往前 */
  ledgeM: 0.35,
  /** 血少于这个数就不动（0 = 只剩死亡） */
  minHp: 0.5,
  /** `self` 老到这个程度就只信 `ground`（2 Hz 采样 ⇒ 300 ms 是 1.5 个周期） */
  selfStaleMs: 1200,
});

/**
 * @param {object} [cfg] 见 `SAFETY_DEFAULTS`
 */
export function createSafety(cfg = {}) {
  const c = { ...SAFETY_DEFAULTS, ...cfg };
  let originY = null;
  let lastVeto = null;

  /** 台面高度（建完场设一次；之后 `self.y` 比它低 3 格就是掉下去了） */
  function setOrigin(p) {
    originY = Number.isFinite(p?.y) ? p.y : null;
  }

  /**
   * 过一遍硬闸。
   *
   * @param {object} state `AgentState.get()`
   * @param {object} cmd `servo.step()` 的输出
   * @param {number} nowMs
   * @returns {object} **新的** Command（不改入参）+ `veto: string[]`
   */
  function check(state, cmd, nowMs) {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const out = { ...cmd, veto: [] };
    const self = state?.self;
    const selfFresh = self && Number.isFinite(self.at) ? now - self.at <= c.selfStaleMs : false;

    if (selfFresh) {
      if (Number.isFinite(self.hp) && self.hp <= c.minHp) {
        out.veto.push('dead');
        return hardStop(out);
      }
      if (originY !== null && Number.isFinite(self.y) && self.y < originY - c.fallM) {
        out.veto.push('fell-off');
        return hardStop(out);
      }
    }

    const g = state?.ground;
    if (g && Number.isFinite(g.aheadM) && g.aheadM < c.ledgeM && out.move > 0) {
      /** 只砍前进，**保留转向** —— 不然站在坑边就彻底动不了了 */
      out.move = 0;
      out.sprint = false;
      out.veto.push('ledge');
    }

    lastVeto = out.veto.length ? out.veto.slice() : null;
    return out;
  }

  function hardStop(out) {
    out.turnDeg = 0;
    out.dpitch = 0;
    out.move = 0;
    out.sprint = false;
    out.attack = false;
    out.reason = out.veto[0];
    lastVeto = out.veto.slice();
    return out;
  }

  return {
    check,
    setOrigin,
    get lastVeto() { return lastVeto; },
  };
}

/**
 * **自账本对账**：外环偶尔该问一句"我以为朝 40°，真实多少"。
 *
 * `yawBook` 是内环唯一的方位来源（驱动只写不读）。它一旦和真实朝向脱节，
 * 表现就是"每一刀都朝错方向砍、血一点不掉"，而日志里一切正常 —— 实测踩过一次
 * （日志说朝 52°，实际 0°）。
 *
 * @param {number} bookYaw 自记账
 * @param {number|null} truthYaw 真值（外环每 0.5 s 采）
 * @param {number} [tolDeg=15]
 */
export function yawDrift(bookYaw, truthYaw, tolDeg = 15) {
  if (!Number.isFinite(bookYaw) || !Number.isFinite(truthYaw)) return { drift: null, ok: true };
  let d = ((truthYaw - bookYaw + 180) % 360 + 360) % 360 - 180;
  if (d === -180) d = 180;
  return { drift: d, ok: Math.abs(d) <= tolDeg };
}

export { clamp };
