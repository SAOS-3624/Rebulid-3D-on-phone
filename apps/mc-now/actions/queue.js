// 架构参考 mc_aiplayer (MIT, © 2026 zoyluo) https://github.com/zoyluoblue/mc_aiplayer
// 照它的是「确定性 Task 状态机 + 超时/重试/降级 + 取消是一等公民」；实现为本项目自写。
/**
 * queue.js — 宏动作的串行队列。
 *
 * ## 为什么必须串行
 *
 * 同时"走路"和"挖方块"在 MC 里就是原地抽搐。模型可以一次只想一件事，
 * 队列保证**同一时刻只有一个动作在跑**，其余排队。
 *
 * ## 六件事
 *
 * | 能力 | 规则 | 为什么 |
 * |---|---|---|
 * | 串行 | 只有 `running` 为空才取下一个 | 两个动作同时发 = 抽搐 |
 * | 超时 | 到点先 `driver.cancel()`，再等 `cancelGraceMs` | 卡住是常态（坑 4），不能让模型"等" |
 * | 重试 | **只重试"失败"，不重试"超时"** | 超时=这条路走不通，重试只是再卡一遍；换降级 |
 * | 降级 | 主动作彻底失败后按 `fallbacks` 顺序试 | 走路失败就 `come`，到不了就报"到不了" |
 * | 取消 | 排队中的**真摘掉**（不是打标记） | 坑 8：标记取消会让死任务继续跑 |
 * | 暂停/续 | 暂停时**超时计时也停**，续上接着算剩余时间 | 否则暂停 5 分钟 = 全部超时 |

 * ## `stop` 是特殊的
 *
 * 任何时刻 push 一个 `actionId === 'stop'`，它会：① 立刻 cancel 正在跑的那个；
 * ② 插到队首，比先入队的动作先执行。刹车不能排队。
 *
 * ## 没有 safety 就不许跑
 *
 * `createQueue` 不传 `safety` → 每个动作都返回 `no_safety`。安全闸是必需参数，不是可选项。
 */

import { resolveParams } from '../../../packages/core/params.js';

const STOP_ID = 'stop';
/** 目录里没写 timeoutMs 时的兜底（check-actions 会拦，这里只是不让 undefined 变成 0）。 */
const FALLBACK_TIMEOUT_MS = 30000;

/** 遇到这些原因不再重试、也不降级 —— 再试也是同一个结果。 */
const FATAL = new Set([
  'emergency_stop', 'capability_disabled', 'unknown_risk', 'unknown_action',
  'unsupported_action', 'no_safety', 'safety_error', 'queue_closed',
  // 焦点跑了 / 没配白名单：重试不会让窗口回到前台，只会白按一次键
  'focus_lost', 'no_whitelist',
]);
/** 主动作重试时要跳过原因（超时不重试）。 */
const NO_RETRY = new Set([...FATAL, 'cancelled', 'timeout']);

/** 可 hold / resume 的超时计时器。暂停时把剩余时间扣掉，续上接着算。 */
function createTimer(ms, onFire, { now, setT, clrT }) {
  let remaining = Math.max(0, Number(ms) || 0);
  let armedAt = 0;
  let handle = null;
  let fired = false;
  let held = false;

  function arm() {
    if (handle || fired) return;
    armedAt = now();
    handle = setT(() => {
      handle = null;
      fired = true;
      onFire();
    }, remaining);
  }
  function hold() {
    if (handle) { clrT(handle); handle = null; }
    if (!fired && armedAt) {
      remaining = Math.max(0, remaining - (now() - armedAt));
      armedAt = 0;
    }
    held = true;
  }
  arm();
  return {
    hold,
    resume() { if (held) { held = false; arm(); } },
    stop() { if (handle) { clrT(handle); handle = null; } },
    get fired() { return fired; },
    get remainingMs() { return remaining; },
  };
}

/**
 * @param {object} opts
 * @param {object} opts.driver             §4.1 的 driver
 * @param {object} opts.safety             createSafety()（必需）
 * @param {object} [opts.log]              createActionLog()
 * @param {object} [opts.params]           `resolveParams().values.action`
 * @param {()=>number} [opts.now]
 * @param {(rec:object)=>void} [opts.onResult]  每完成一个动作回调（打印 / 上报）
 */
export function createQueue(opts = {}) {
  const driver = opts.driver;
  if (!driver || typeof driver.run !== 'function') throw new Error('queue 需要 driver.run');
  const safety = opts.safety ?? null;
  const log = opts.log ?? null;
  const p = opts.params ?? resolveParams().values.action;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const setT = opts.setTimeout ?? setTimeout;
  const clrT = opts.clearTimeout ?? clearTimeout;
  const onResult = typeof opts.onResult === 'function' ? opts.onResult : null;

  /** @type {object[]} */
  const pending = [];
  /** @type {object|null} */
  let running = null;
  const results = [];
  const logErrors = [];
  const idleWaiters = [];

  let paused = false;
  let closed = false;
  let closeReason = null;
  let seq = 0;

  const sleep = (ms) => new Promise((res) => setT(res, Math.max(0, ms | 0)));

  function logAttempt(entry, r, actionId) {
    if (!log) return;
    try {
      log.append({
        action: actionId,
        args: entry.args ?? {},
        driver: driver.id ?? 'unknown',
        ok: r.ok === true,
        elapsedMs: r.elapsedMs ?? 0,
        detail: r.detail ?? null,
        reason: r.reason ?? null,
        simulated: r.simulated !== false,
        attempt: r.attempt ?? 1,
        fallbackOf: r.fallbackOf ?? null,
        taskId: entry.taskId,
        triggerEventSeq: entry.triggerEventSeq ?? null,
        // 谁选的这个动作：scripted（确定性规则）/ llm（模型）/ 直接调用
        decidedBy: entry.decidedBy ?? null,
        fallbackReason: entry.fallbackReason ?? null,
        saw: entry.saw ?? null,
        vision: entry.vision === true,
      });
    } catch (e) {
      // 日志写不进去不该让动作"成功变失败"，但也不许静默：攒起来给 stats 看
      logErrors.push(e?.message ?? String(e));
    }
  }

  /**
   * 跑一次（一次 = 一个 attempt）。返回 `{ok, reason?, detail?, elapsedMs, simulated}`。
   * 完成判定在 driver 里，这里只负责超时/取消/安全闸。
   */
  function attempt(entry, actionId) {
    const t0 = now();
    /**
     * **每次 attempt 一个新的 AbortController**，不是每个任务一个。
     *
     * 一个任务可能有"主动作超时 → 降级动作"两次 attempt。信号挂在任务上的话，
     * 第一次超时把它 abort 了，降级那次一进去就是 aborted —— 降级永远跑不起来。
     * 而"取消"的语义本来就是"停下**正在跑的这一次**"。
     */
    const ac = new AbortController();
    entry._ac = ac;
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let grace = null;

      const done = (res) => {
        if (settled) return;
        settled = true;
        if (timer) timer.stop();
        if (grace) clrT(grace);
        entry._timer = null;
        entry._force = null;
        if (entry._ac === ac) entry._ac = null;
        resolve({ elapsedMs: Math.max(0, now() - t0), ...res });
      };

      // ── 安全闸：没闸 / 被拒，一步都不跑 ──
      const dec = safety
        ? safety.decide({ id: actionId, risk: entry.risk, needs: entry.needs })
        : { mode: 'execute', allowed: false, reason: 'no_safety' };
      if (!dec.allowed) {
        return done({
          ok: false,
          reason: dec.reason,
          detail: dec.capability ? `能力 ${dec.capability} 没开` : (dec.detail ?? dec.reason),
          capability: dec.capability ?? null,
          simulated: dec.mode !== 'execute',
        });
      }

      // ── driver 支持列表：能力没声明的动作不许执行（§4.1 第 4 条）──
      let list = null;
      try {
        list = typeof driver.list === 'function' ? driver.list() : null;
        if (list !== null && !Array.isArray(list)) list = [];
      } catch {
        list = []; // 读不出来 = 什么都不支持
      }
      if (Array.isArray(list) && !list.includes(actionId)) {
        return done({
          ok: false, reason: 'unsupported_action',
          detail: `driver ${driver.id} 不支持 ${actionId}`,
          simulated: dec.mode !== 'execute',
        });
      }

      // ── 超时/取消的传播：AbortController + driver.cancel() 双通道 ──
      //
      // 只有 `driver.cancel()` 是不够的：mcctp 的 dig / attack / walk 原来都是
      // "睡够时间就返回"，压根不看取消标志 —— `stop` 之后 dig 还能继续打最多 90 秒，
      // 而 cancelGraceMs(500ms) 一到队列就被强制关闭，于是"动作还在动、队列已经死了"。
      // 所以每个 entry 带一个 signal，驱动每个循环 ≤80ms 查一次。
      entry._force = () => done({
        ok: false, reason: 'cancelled',
        detail: `cancel 后 ${p.cancelGraceMs}ms 内没停下`, cancelled: true,
        simulated: dec.mode !== 'execute',
      });

      (async () => {
        try {
          if (dec.mode === 'execute' && safety) {
            const th = safety.throttle();
            if (!th.ok) await sleep(th.waitMs);
            safety.noteInject();
          }
          if (entry.cancelRequested) {
            return done({
              ok: false, reason: 'cancelled',
              detail: entry.cancelReason ? `已取消（${entry.cancelReason}）` : '入队后被取消',
              cancelled: true, simulated: dec.mode !== 'execute',
            });
          }
          const timeoutMs = Math.max(1, Number(entry.timeoutMs) || FALLBACK_TIMEOUT_MS);
          timer = createTimer(timeoutMs, () => {
            // 先 abort（驱动会自己松手），再 cancel（旧驱动只认这个）
            try { ac.abort('timeout'); } catch { /* 已 abort */ }
            try { driver.cancel?.('timeout'); } catch { /* driver 自己炸了不该带崩队列 */ }
            grace = setT(() => done({
              ok: false, reason: 'timeout',
              detail: `超过 ${timeoutMs}ms 没完成`,
              simulated: dec.mode !== 'execute',
            }), p.cancelGraceMs);
          }, { now, setT, clrT });
          entry._timer = timer;
          if (paused) timer.hold();

          const res = await driver.run(actionId, entry.args ?? {}, {
            dryRun: dec.mode !== 'execute',
            actionId,
            taskId: entry.taskId,
            triggerEventSeq: entry.triggerEventSeq ?? null,
            gate: dec,
            /** §14.9：驱动每个循环 ≤80ms 查一次这个。 */
            signal: ac.signal,
          });

          if (timer.fired) {
            return done({
              ok: false, reason: 'timeout',
              detail: `超过 ${timeoutMs}ms 没完成`,
              simulated: dec.mode !== 'execute',
            });
          }
          if (!res || typeof res !== 'object') {
            return done({ ok: false, reason: 'bad_result', detail: 'driver 没返回对象', simulated: dec.mode !== 'execute' });
          }
          if (res.ok === false && (res.detail === 'cancelled' || res.reason === 'cancelled')) {
            return done({
              ok: false, reason: 'cancelled', detail: 'driver 报告 cancelled',
              cancelled: true, simulated: dec.mode !== 'execute',
            });
          }
          return done({
            ok: res.ok === true,
            reason: res.ok === true ? null : (res.reason ?? 'failed'),
            detail: res.detail ?? null,
            driverElapsedMs: res.elapsedMs ?? null,
            simulated: dec.mode !== 'execute',
          });
        } catch (e) {
          done({ ok: false, reason: 'driver_error', detail: e?.message ?? String(e), simulated: dec.mode !== 'execute' });
        }
      })();
    });
  }

  /** 一个任务：重试 → 降级 → 结束。 */
  async function runTask(entry) {
    const attempts = [];
    let last = null;
    const max = 1 + Math.max(0, Number.isFinite(entry.retries) ? entry.retries : p.retryMax);

    for (let i = 0; i < max; i += 1) {
      const r = await attempt(entry, entry.actionId);
      r.attempt = i + 1;
      logAttempt(entry, r, entry.actionId);
      attempts.push(r);
      last = r;
      if (r.ok) break;
      if (NO_RETRY.has(r.reason) || entry.cancelRequested) break;
      if (i + 1 < max) {
        await sleep(p.retryBackoffMs * (i + 1));
        if (entry.cancelRequested) break;
      }
    }

    if (last?.ok) return { ...last, actionId: entry.actionId, attempts: attempts.length };

    // ── 降级：主动作彻底失败后才走 ──
    const fbList = Array.isArray(entry.fallbacks) ? entry.fallbacks : [];
    for (const fb of fbList) {
      if (entry.cancelRequested) break;
      const fbId = typeof fb === 'string' ? fb : fb?.actionId;
      if (!fbId) continue;
      const fbEntry = {
        ...entry,
        risk: (fb && typeof fb === 'object' && fb.risk) ? fb.risk : entry.risk,
        timeoutMs: (fb && typeof fb === 'object' && fb.timeoutMs) ? fb.timeoutMs : entry.timeoutMs,
        args: (fb && typeof fb === 'object' && fb.args) ? fb.args : entry.args,
      };
      const r = await attempt(fbEntry, fbId);
      r.attempt = attempts.length + 1;
      r.fallbackOf = entry.actionId;
      logAttempt(entry, r, fbId);
      attempts.push(r);
      last = r;
      if (r.ok) return { ...r, actionId: fbId, fallbackOf: entry.actionId, attempts: attempts.length };
      if (FATAL.has(r.reason) || r.reason === 'cancelled') break;
    }

    return {
      ...(last ?? { ok: false, reason: 'failed', detail: null }),
      actionId: entry.actionId,
      attempts: attempts.length,
    };
  }

  /** 取消/拒绝也要留一行：不然"决定过但没跑"这件事在日志里彻底消失。 */
  function logCancelled(entry, detail) {
    logAttempt(entry, {
      ok: false, reason: 'cancelled', detail, attempt: 0, elapsedMs: 0,
      simulated: !safety?.live, cancelled: true,
    }, entry.actionId ?? 'unknown');
  }

  function finish(entry, result) {
    if (entry._settled) return;
    entry._settled = true;
    const rec = {
      taskId: entry.taskId,
      triggerEventSeq: entry.triggerEventSeq ?? null,
      enqueuedAt: entry.enqueuedAt,
      ...result,
    };
    results.push(rec);
    try { onResult?.(rec); } catch { /* 回调炸了不许带崩队列 */ }
    entry._resolve(rec);
  }

  function notifyIdle() {
    while (idleWaiters.length) idleWaiters.shift()();
  }

  function pump() {
    if (closed || paused || running) return;
    if (!pending.length) { notifyIdle(); return; }
    const entry = pending.shift();
    running = entry;
    runTask(entry).then(
      (res) => {
        running = null;
        finish(entry, res);
        pump();
      },
      (e) => {
        running = null;
        finish(entry, { ok: false, reason: 'queue_error', detail: e?.message ?? String(e) });
        pump();
      },
    );
  }

  function cancelRunning(reason) {
    if (!running) return false;
    running.cancelRequested = true;
    running.cancelReason = reason;
    // **先 abort**：驱动每个循环都在查这个 signal，正常情况 80ms 内就收工；
    // driver.cancel() 是给"不查 signal 的老驱动"的兜底。
    try { running._ac?.abort(reason); } catch { /* 已经 abort 过 */ }
    try { driver.cancel?.(reason); } catch { /* 同上 */ }
    // driver 不听话：宽限期到就强行完结，并关闭队列（不许在还在动的 driver 上接着发动作）
    const victim = running;
    setT(() => {
      if (victim._settled) return;
      victim._force?.();
      close('driver_cancel_timeout');
    }, p.cancelGraceMs);
    return true;
  }

  function failFast(task, reason, detail) {
    const entry = { taskId: `t${++seq}`, actionId: task?.actionId ?? null, args: task?.args ?? {}, risk: task?.risk ?? null, triggerEventSeq: task?.triggerEventSeq ?? null, enqueuedAt: now(), _settled: false };
    const rec = { taskId: entry.taskId, triggerEventSeq: entry.triggerEventSeq, actionId: entry.actionId, ok: false, reason, detail: detail ?? reason, attempts: 0, elapsedMs: 0, simulated: true };
    results.push(rec);
    logAttempt(entry, { ...rec, attempt: 0 }, entry.actionId ?? 'unknown');
    try { onResult?.(rec); } catch { /* ignore */ }
    return Promise.resolve(rec);
  }

  /**
   * 入队。返回 Promise<结果>。
   * @param {object} task
   * @param {string} task.actionId
   * @param {object} [task.args]
   * @param {'read'|'move'|'build'|'destroy'} [task.risk]  不给就按最严的 destroy（fail closed）
   * @param {number} [task.timeoutMs]  不给就用目录里的值，再没有就 30s
   * @param {number} [task.retries]
   * @param {(string|{actionId:string,risk?:string,timeoutMs?:number,args?:object})[]} [task.fallbacks]
   * @param {number} [task.triggerEventSeq]  指回 events.jsonl 的第几条（1 起）
   */
  function push(task = {}, o = {}) {
    if (closed) return failFast(task, 'queue_closed', closeReason ?? 'queue_closed');
    const actionId = task.actionId;
    if (typeof actionId !== 'string' || !actionId) return failFast(task, 'unknown_action');
    if (pending.length + (running ? 1 : 0) >= p.queueMaxDepth) {
      return failFast(task, 'queue_full', `队列满（${p.queueMaxDepth}）`);
    }

    let front = o.front === true;
    if (actionId === STOP_ID) {
      front = true;              // 刹车不排队
      cancelRunning('preempted_by_stop');
    }

    const entry = {
      taskId: `t${++seq}`,
      actionId,
      args: task.args ?? {},
      risk: task.risk ?? 'destroy',
      needs: task.needs,
      timeoutMs: task.timeoutMs ?? FALLBACK_TIMEOUT_MS,
      retries: task.retries,
      fallbacks: task.fallbacks ?? [],
      triggerEventSeq: task.triggerEventSeq ?? null,
      decidedBy: task.decidedBy ?? null,
      fallbackReason: task.fallbackReason ?? null,
      saw: task.saw ?? null,
      vision: task.vision === true,
      enqueuedAt: now(),
      cancelRequested: false,
      cancelReason: null,
      /** §14.9：**当前 attempt** 的取消信号（每次 attempt 换一个，见 attempt()）。 */
      _ac: null,
      _settled: false,
      _resolve: null,
    };
    const promise = new Promise((res) => { entry._resolve = res; });
    if (front) pending.unshift(entry); else pending.push(entry);
    pump();
    return promise;
  }

  /** 取消：排队中的真摘掉并立刻返回 cancelled；正在跑的走 cancel()。 */
  function cancel(taskId) {
    const i = pending.findIndex((e) => e.taskId === taskId);
    if (i >= 0) {
      const [entry] = pending.splice(i, 1);
      entry.cancelRequested = true;
      entry.cancelReason = 'cancelled_by_user';
      logCancelled(entry, '排队时被取消');
      finish(entry, { ok: false, reason: 'cancelled', detail: '排队时被取消', cancelled: true, actionId: entry.actionId, attempts: 0, elapsedMs: 0, simulated: !safety?.live });
      return true;
    }
    if (running?.taskId === taskId) return cancelRunning('cancelled_by_user');
    return false;
  }

  function cancelAll(reason = 'cancel_all') {
    const victims = pending.splice(0, pending.length);
    for (const entry of victims) {
      entry.cancelRequested = true;
      logCancelled(entry, reason);
      finish(entry, { ok: false, reason: 'cancelled', detail: reason, cancelled: true, actionId: entry.actionId, attempts: 0, elapsedMs: 0, simulated: !safety?.live });
    }
    cancelRunning(reason);
    return victims.length + (running ? 1 : 0);
  }

  function close(reason = 'closed') {
    if (closed) return;
    closed = true;
    closeReason = reason;
    cancelAll(reason);
    notifyIdle();
  }

  return {
    push,
    cancel,
    cancelAll,
    close,
    pause() {
      if (paused) return false;
      paused = true;
      running?._timer?.hold();
      try { driver.pause?.(); } catch { /* ignore */ }
      return true;
    },
    resume() {
      if (!paused) return false;
      paused = false;
      running?._timer?.resume();
      try { driver.resume?.(); } catch { /* ignore */ }
      pump();
      return true;
    },
    get paused() { return paused; },
    get closed() { return closed; },
    get closeReason() { return closeReason; },
    get pendingCount() { return pending.length; },
    get runningId() { return running?.actionId ?? null; },
    results: () => results.slice(),
    logErrors: () => logErrors.slice(),
    /** 等到队列空（没有在跑也没有排队）。 */
    drain() {
      if (!running && !pending.length) return Promise.resolve();
      return new Promise((res) => idleWaiters.push(res));
    },
    stats() {
      return {
        pushed: seq,
        ok: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok && r.reason !== 'cancelled').length,
        cancelled: results.filter((r) => r.reason === 'cancelled').length,
        pending: pending.length,
        running: running?.actionId ?? null,
        depth: pending.length + (running ? 1 : 0),
        simulated: results.filter((r) => r.simulated !== false).length,
        logErrors: logErrors.length,
      };
    },
  };
}
