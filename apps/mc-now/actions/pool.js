/**
 * pool.js — **动作池：唯一入口 + 执行检测**。
 *
 * ## 为什么要有这一层（方案 §3.5 的"雪崩"）
 *
 * 模型的动作预测是开环的（±15%），每个动作的结果只能靠**下一张图**确认。
 * 允许叠动作 = 图里的因果混在一起：A 没做完就做了 B，模型会把 B 的结果当成 A 的。
 * 误差不是相加，是**相乘**，而且没法归因。
 *
 * 所以「一个动作 → 一张图 → 一次决策」是闭环的最小单位，入口就拒，不靠队列兜底：
 *
 * | 状态 | 允许 | 拒绝 |
 * |---|---|---|
 * | `idle` | 任何动作 + `wait` | — |
 * | `busy` | `say`（直发）、`stop`（清空） | 其它一切（`reason:"busy"`） |
 *
 * `busy = running !== null || pending > 0`。**`pending` 必须恒为 0** ——
 * 入口就拒了，队列里不可能有排队项。发现 `pending > 0` 就是 bug（`stats.pendingBug++`），
 * 当 bug 查，不要"顺手修一下让它能跑"。
 *
 * ## 三条"看起来多余"的规矩
 *
 * 1. **`say` / `stop` 先判**：不做这一步的话，busy 时调 say 会被上面那条 busy 挡掉 ——
 *    而"只能 say/stop"正是 busy 时唯一的出口，那就死锁了。
 * 2. **`say` / `stop` 永远不出图、不叫醒 AI、不产生事件**：它们不是"做过的事"，
 *    是"说句话"和"别做了"。给它们出图 = 自己喂自己（§14.10 第 13 条）。
 * 3. **`wait` 不经过 pool**：它只是阻塞（hub 的事），发给 driver 就变成"让角色原地站着"，
 *    而 wait 的语义是"我什么都不做，等画面变化"。
 * 4. **`scan` 走 pool、不走队列**：驱动那边没有这个动作（它是一串"抓帧 + 侧移 + 算"），
 *    但**它会占住 `running`、会出图、会真的挪身体**，所以照样吃 busy 闸门，不许并行。
 */

import { resolveParams } from '../../../packages/core/params.js';

export const POOL_DEFAULTS = Object.freeze({
  /** `say` 自己的超时（毫秒）。它是直发的，不能拖住调用方。 */
  sayTimeoutMs: 3000,
});

/**
 * @param {object} o
 * @param {object} o.queue    createQueue()
 * @param {object} o.driver   驱动（mcctp / dryrun ...）
 * @param {object} o.safety   createSafety()（必需 —— 没闸不许动）
 * @param {object} o.catalog  createCatalog()
 * @param {object} [o.scan]   几何感知（`createScan()`）；不给则 `scan` 动作直接报 unavailable
 * @param {()=>number} [o.now]
 * @param {(info:object)=>void} [o.onStart]  动作真正开始前（抓首帧）
 * @param {(info:object)=>object|null} [o.onEnd] 动作结束（出图），返回值会挂到结果上
 */
export function createPool(o = {}) {
  const { queue, driver, safety, catalog } = o;
  if (!queue || typeof queue.push !== 'function') throw new Error('pool 需要 queue');
  if (!driver || typeof driver.run !== 'function') throw new Error('pool 需要 driver.run');
  if (!safety) throw new Error('pool 需要 safety —— 安全闸不是可选项');
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const onStart = typeof o.onStart === 'function' ? o.onStart : null;
  const onEnd = typeof o.onEnd === 'function' ? o.onEnd : null;
  const params = o.params ?? resolveParams().values.action;
  const sayTimeoutMs = Number(o.sayTimeoutMs) || POOL_DEFAULTS.sayTimeoutMs;

  /** @type {{id:string, startedAt:number, token:number}|null} */
  let running = null;
  let token = 0;

  const stats = {
    submitted: 0,
    done: 0,
    failed: 0,
    rejected_by_busy: 0,
    pendingBug: 0,
    said: 0,
    sayFailed: 0,
    stops: 0,
    /** 出图抛错的次数 / 最后一条错误 —— 静默失败是最贵的 bug。 */
    composeErrors: 0,
    composeError: null,
  };

  /** `busy = running !== null || pending > 0`（§14.4）。 */
  function busy() {
    return running !== null || (queue.pendingCount ?? 0) > 0;
  }

  function runningInfo() {
    if (!running) return null;
    return { id: running.id, elapsedMs: Math.max(0, now() - running.startedAt) };
  }

  /**
   * `say`：直发，不进队列、不打断动作。
   *
   * ⚠️ 失败**不许** releaseAll —— 那会把正在跑的动作按停（mcctp 的通用 catch 会松手，
   * 驱动层已经为 `say` 单开了一条不松手的路，见 §14.9）。
   */
  async function say(text) {
    const msg = String(text ?? '').trim();
    if (!msg) return { ok: false, reason: 'bad_action', detail: 'say 要 text' };
    const dec = safety.decide({ id: 'say', risk: 'read' });
    if (!dec.allowed) return { ok: false, reason: dec.reason, detail: dec.detail ?? dec.reason };

    const t0 = now();
    let res = null;
    try {
      res = await Promise.race([
        driver.run('say', { text: msg.slice(0, 120) }, { timeoutMs: sayTimeoutMs, dryRun: dec.mode !== 'execute' }),
        new Promise((r) => setTimeout(() => r({ ok: false, reason: 'timeout', detail: 'say 超时' }), sayTimeoutMs + 200)),
      ]);
    } catch (e) {
      res = { ok: false, reason: 'failed', detail: e?.message ?? String(e) };
    }
    const out = {
      ok: res?.ok === true,
      reason: res?.ok === true ? null : (res?.reason ?? 'failed'),
      detail: res?.detail ?? null,
      elapsedMs: now() - t0,
      simulated: dec.mode !== 'execute',
    };
    if (out.ok) stats.said += 1; else stats.sayFailed += 1;
    return out;
  }

  /**
   * `stop`：清空队列（含 pending）→ 停驱动 → **立刻**可以接新动作。
   *
   * 队列的 `cancelAll` 会 abort 当前 attempt 的 signal；驱动 ≤80ms 内返回 cancelled，
   * 于是不会触发 `cancelGraceMs` 那条"强制关队列"的路（§14.9 修的正是这个）。
   */
  async function stop() {
    stats.stops += 1;
    const victim = token;
    let cancelled = 0;
    try { cancelled = queue.cancelAll('user_stop'); } catch { /* 队列自己炸了不该带崩池 */ }
    try { driver.cancel?.('user_stop'); } catch { /* 同上 */ }
    // 队列里已经没有排队项了，正在跑的那次也被 abort —— 立即放开入口，
    // 否则"stop 之后要等 80ms 才能接新动作"会变成一个看不见的随机失败。
    if (token === victim) running = null;
    return { ok: true, reason: null, detail: `清空队列（${cancelled}）并停下`, cancelled };
  }

  /**
   * `scan`：池自己执行，**不经过 driver、不进队列**。
   *
   * 它和 `wait` 的区别只有一个字：**wait 什么都不做，scan 会动身体**。
   * 所以 scan 要过安全闸（risk=move → 需要 injectInput）、要占 `running`、
   * 要出图 —— 只有"不排队"这一条和 wait 一样（排队会让它和别的动作叠在一起）。
   */
  async function runScan(def, args) {
    if (!o.scan || typeof o.scan.run !== 'function') {
      return { ok: false, reason: 'unavailable', detail: '这个环境没有扫描能力（没接抓帧通道）' };
    }
    const dec = safety.decide({ id: 'scan', risk: def.risk });
    if (!dec.allowed) return { ok: false, reason: dec.reason, detail: dec.detail ?? dec.reason };
    if (dec.mode !== 'execute') return { ok: true, simulated: true, detail: 'dry-run：没有真的扫' };
    try {
      const r = await o.scan.run(args);
      return {
        ok: r.ok === true,
        reason: r.reason ?? null,
        detail: r.detail ?? null,
        elapsedMs: r.ms ?? 0,
        scan: r,
      };
    } catch (e) {
      return { ok: false, reason: 'failed', detail: e?.message ?? String(e) };
    }
  }

  /**
   * 提交一个动作。
   *
   * @returns {Promise<{ok:boolean, reason:string|null, elapsedMs:number, sheet?:object|null}>}
   */
  async function submit(id, args = {}) {
    // ① say / stop 先判 —— 否则 busy 时它们会被下面那条挡掉（这是个真 bug，§14.4 伪代码有注释）
    if (id === 'say') return say(args?.text);
    if (id === 'stop') return stop();
    // ② wait 只是阻塞，永远不发给 driver
    if (id === 'wait') return { ok: false, reason: 'wait_is_hub', elapsedMs: 0 };

    // ③ busy：直接拒，不排队
    if (busy()) {
      stats.rejected_by_busy += 1;
      return { ok: false, reason: 'busy', elapsedMs: 0 };
    }

    const def = catalog?.get?.(id);
    if (!def) return { ok: false, reason: 'unknown_action', elapsedMs: 0 };

    stats.submitted += 1;
    const myToken = ++token;
    running = { id, startedAt: now(), token: myToken };

    // 首帧要在**驱动收到指令之前**抓（否则"做之前"已经是做了一半的画面）
    let started = null;
    try {
      started = onStart ? onStart({ id, args, at: now() }) : null;
    } catch { /* 抓首帧失败不该让动作不发 */ }
    if (started === false && o.requireFirstFrame === true) {
      if (running?.token === myToken) running = null;
      return { ok: false, reason: 'no_frame', elapsedMs: 0 };
    }

    let res;
    const t0 = now();
    try {
      res = id === 'scan' ? await runScan(def, args) : await queue.push({
        actionId: id,
        args,
        risk: def.risk,
        timeoutMs: def.timeoutMs,
        decidedBy: 'model',
      });
    } catch (e) {
      res = { ok: false, reason: 'queue_error', detail: e?.message ?? String(e) };
    }
    const elapsedMs = now() - t0;

    // 出图（onEnd 返回 sheet）。**say/stop 走不到这里**，所以不可能自己喂自己。
    let sheet = null;
    let ended = null;
    try {
      // onEnd 可以是 async（比如"等动作之后的第一帧"再出图）
      ended = onEnd
        ? await onEnd({ id, args, ok: res?.ok === true, reason: res?.reason ?? null, elapsedMs })
        : null;
      sheet = ended?.png ? ended : null;
    } catch (e) {
      /**
       * 出图失败**不许把动作判成失败**，但也**不许静默**。
       *
       * 2026-11-29 踩过：`onEnd` 里加了个 async 的"等下一帧"，抛了个 TypeError，
       * 被这里吞掉 → 每一轮都 `img=null`、模型一直说"画面没有更新"，
       * 而日志里一条错误都没有。所以这里必须留痕。
       */
      sheet = null;
      stats.composeError = e?.message ?? String(e);
      stats.composeErrors += 1;
    }

    if (running?.token === myToken) running = null;
    if ((queue.pendingCount ?? 0) > 0) stats.pendingBug += 1;   // 不该发生，当 bug 查
    if (res?.ok) stats.done += 1; else stats.failed += 1;

    return {
      ok: res?.ok === true,
      reason: res?.ok === true ? null : (res?.reason ?? 'failed'),
      detail: res?.detail ?? null,
      elapsedMs: res?.elapsedMs ?? elapsedMs,
      sheet: sheet ? sheet : null,
      simulated: res?.simulated,
      /** `scan` 的原始结果（正文在 `scan.text`）；别的动作是 null。 */
      scan: res?.scan ?? null,
    };
  }

  return {
    busy,
    /** 让上层（session）在入口就拒的时候也能记一笔 —— 否则 rejected_by_busy 永远是 0。 */
    markBusyReject() { stats.rejected_by_busy += 1; },
    running: runningInfo,
    submit,
    say,
    stop,
    get pending() { return queue.pendingCount ?? 0; },
    stats() {
      return {
        ...stats,
        running: runningInfo(),
        pending: queue.pendingCount ?? 0,
        queue: typeof queue.stats === 'function' ? queue.stats() : null,
      };
    },
    constants: { sayTimeoutMs, retryMax: params.retryMax },
  };
}
