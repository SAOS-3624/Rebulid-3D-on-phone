// 架构参考 mc_aiplayer (MIT, © 2026 zoyluo) https://github.com/zoyluoblue/mc_aiplayer
// 照它的是「能力级开关 + 默认关 + fail closed」这三条；实现为本项目自写（Java 实现绑 MC，移植没意义）。
/**
 * safety.js — 宏操作的安全闸。**这一层先于任何"能动手"的代码存在**。
 *
 * ## 为什么不是一个总开关
 *
 * 抄 AIBot 的 operating profile：**每个特权能力独立开关，默认全关**。
 * 一个总开关的问题是「为了让它走路，顺手把挖方块也打开了」—— 那是拆家的起点。
 *
 * | 能力 | 默认 | 管什么 |
 * |---|---|---|
 * | `injectInput`  | 关 | 键鼠注入。不开就永远 dry-run |
 * | `destroyBlocks`| 关 | 挖 / 拆。开了也还要过建筑白名单（P2） |
 * | `teleport`     | 关 | 瞬移类（作弊边界） |
 * | `readHidden`   | 关 | 读视野外的方块（等于透视） |
 *
 * ## 两种模式：simulate（默认）和 execute
 *
 * - `live !== true` → `decide()` 一律返回 `mode:'simulate', allowed:true`，**但会带 `wouldDeny`**：
 *   告诉你在真实模式下这次会被哪道闸拦下。dry-run 的意义就是"跑一遍看会不会被拒"，
 *   不是"跳过安全闸"。
 * - `live === true` → 缺能力就 `capability_disabled`，不放行。
 *
 * ⚠️ **fail closed**：配置读不出来、能力名不认识、值不是布尔、判定过程抛错 ——
 * 一律当"没有这个权限"（AIBot 原话：invalid values fail closed to strict）。
 * 唯一允许"放行"的分支是 `live !== true` 的模拟分支，而它不产生任何真实输入。
 */

import { resolveParams } from '../../../packages/core/params.js';

export const CAPABILITY_KEYS = Object.freeze(['injectInput', 'destroyBlocks', 'teleport', 'readHidden']);

/**
 * risk → 需要哪些能力。`read` 不需要任何能力（纯观察）。
 * 写新的 risk 必须同时改这里和 check-actions.mjs 的 RISKS。
 */
export const RISK_NEEDS = Object.freeze({
  read: [],
  move: ['injectInput'],
  build: ['injectInput'],
  destroy: ['injectInput', 'destroyBlocks'],
});

/**
 * @param {object} [opts]
 * @param {boolean} [opts.live]            只有严格 `true` 才进入真实模式；别的值一律当 dry-run
 * @param {object}  [opts.capabilities]    能力开关，只有严格 `true` 才算开
 * @param {object}  [opts.params]          `resolveParams().values.action`
 * @param {()=>number} [opts.now]          时钟（测试注入）
 */
export function createSafety(opts = {}) {
  const p = opts.params ?? resolveParams().values.action;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const live = opts.live === true;
  const warnings = [];

  const caps = Object.create(null);
  for (const k of CAPABILITY_KEYS) caps[k] = false;

  const raw = opts.capabilities;
  if (raw != null && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (!CAPABILITY_KEYS.includes(k)) {
        warnings.push(`未知能力 ${k}（忽略，按关处理）`);
        continue;
      }
      if (v === true) caps[k] = true;
      else if (v !== false && v != null) warnings.push(`${k}=${JSON.stringify(v)} 不是布尔（按关处理）`);
    }
  } else if (raw != null) {
    warnings.push('capabilities 不是对象（按全关处理）');
  }

  let stopped = false;
  let stopReason = null;
  let lastInjectAt = -Infinity;
  let injectTimes = [];

  const deny = (reason, extra = {}) => ({ mode: live ? 'execute' : 'simulate', allowed: false, reason, ...extra });

  /**
   * 这一次动作该怎么跑。**不抛异常**——判定过程出错也返回拒绝。
   * @param {{id?:string, risk?:string, needs?:string[]}} action
   */
  function decide(action) {
    try {
      if (stopped) return deny('emergency_stop', { detail: stopReason ?? '急停' });
      if (!action || typeof action !== 'object') return deny('unknown_action');

      const risk = action.risk;
      if (!Object.prototype.hasOwnProperty.call(RISK_NEEDS, risk)) return deny('unknown_risk', { detail: String(risk) });

      // 动作还可以自己声明额外能力（teleport / readHidden 只能这么表达）
      const extra = Array.isArray(action.needs) ? action.needs : [];
      const needs = [...new Set([...RISK_NEEDS[risk], ...extra])];
      const missing = needs.filter((k) => !CAPABILITY_KEYS.includes(k) || caps[k] !== true);

      if (!live) {
        return {
          mode: 'simulate',
          allowed: true,
          needs,
          wouldDeny: missing.length ? { reason: 'capability_disabled', capability: missing[0] } : null,
        };
      }
      if (missing.length) return deny('capability_disabled', { capability: missing[0], needs });
      return { mode: 'execute', allowed: true, needs, wouldDeny: null };
    } catch (e) {
      return deny('safety_error', { detail: e?.message ?? String(e) });
    }
  }

  /**
   * 速率闸。返回要等多久（毫秒）。**dry-run 不受限**（没有真实输入可限）。
   * 两道独立的闸：最小间隔 `injectMinGapMs`、每秒上限 `injectMaxPerSec`。
   */
  function throttle() {
    if (!live) return { ok: true, waitMs: 0, reason: null };
    const t = now();
    injectTimes = injectTimes.filter((x) => t - x < 1000);

    let waitMs = 0;
    let reason = null;
    if (injectTimes.length >= p.injectMaxPerSec) {
      const w = 1000 - (t - injectTimes[0]) + 1;
      if (w > waitMs) { waitMs = w; reason = 'max_per_sec'; }
    }
    const gap = p.injectMinGapMs - (t - lastInjectAt);
    if (gap > waitMs) { waitMs = gap; reason = 'min_gap'; }
    return { ok: waitMs <= 0, waitMs: Math.max(0, Math.ceil(waitMs)), reason: waitMs > 0 ? reason : null };
  }

  /** 记一次真实注入（只应在 `mode === 'execute'` 且真的发了之后调）。 */
  function noteInject() {
    const t = now();
    lastInjectAt = t;
    injectTimes.push(t);
    if (injectTimes.length > 512) injectTimes = injectTimes.slice(-256);
  }

  return {
    get live() { return live; },
    get dryRun() { return !live; },
    get stopped() { return stopped; },
    get warnings() { return warnings.slice(); },
    capability: (k) => caps[k] === true,
    capabilities: () => ({ ...caps }),
    /** 只认已知能力和布尔值；返回是否生效。 */
    setCapability(k, v) {
      if (!CAPABILITY_KEYS.includes(k) || typeof v !== 'boolean') return false;
      caps[k] = v;
      return true;
    },
    decide,
    throttle,
    noteInject,
    stop(reason = 'user_stop') { stopped = true; stopReason = reason; },
    reset() { stopped = false; stopReason = null; },
    snapshot() {
      return {
        live,
        dryRun: !live,
        stopped,
        stopReason,
        capabilities: { ...caps },
        injectCount: injectTimes.length,
      };
    },
  };
}
