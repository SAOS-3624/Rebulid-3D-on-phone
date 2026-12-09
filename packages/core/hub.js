/**
 * hub.js — **阻塞等待的状态机**：单槽 + 早退 + 推送。
 *
 * 这一层只回答一个问题："这一次工具调用该怎么返回？" 它不抓帧、不动手、不出图。
 *
 * ## 两条路（方案 §3.4）
 *
 * | | 谁触发 | 返回 | 之后 |
 * |---|---|---|---|
 * | 正常 | 动作自己结束 | `action_done` + 图，**本次调用返回** | 不推送 |
 * | 早退 | `user_text` / `action_mid` | 立刻返回 + 图 + `running` | 动作继续；**完成时推一条** |
 *
 * 推送**只在早退之后**发生。正常路径也推的话，AI 会收到两份"动作完成"，
 * 第二份没有对应的动作，它会去解释一个不存在的事件。
 *
 * ## 单槽（为什么不是队列）
 *
 * 一个会话同时只有一个 waiter、最多一个待取事件。排队会让"现在屏幕是什么"变成
 * "十几秒前屏幕是什么" —— 模型最需要的是新鲜度，不是完整性。
 *
 * | 场景 | 处理 |
 * |---|---|
 * | 有 waiter | 立刻 resolve |
 * | 没 waiter，`user_text` | 存一个（latest-wins） |
 * | 没 waiter，`action_done`（早退后） | 存一个，等推送/下次调用取 |
 * | 没 waiter，`frame_changed` / `action_mid` | 丢掉并计数（`dropped`） |
 *
 * ## `stop` 必须能连"待推送"一起取消
 *
 * 否则停完动作，几十秒后还会收到一条旧动作的 `action_done` —— AI 会以为
 * 它刚做完一件它其实已经放弃的事。`cancelPending()` / `cancelWait()` 都把
 * `cancelEpoch` 往前推一格，在飞的推送看到 epoch 变了就不发了。
 */

export const HUB_DEFAULTS = Object.freeze({
  /** 待机阻塞上限（毫秒）——也是 7 秒兜底唤醒的宽度。 */
  idleWakeMs: 7000,
  /** 多久没调工具就该推醒（插件模式用；本地模式只报数）。 */
  watchdogSec: 15,
  /** 连续几次 wait 之后强制要求做事。 */
  maxConsecutiveWait: 2,
  /** 单次调用阻塞硬上限（秒）。超过它就是 bug（宿主可能掐工具）。 */
  maxBlockSec: 45,
  /** 拿到 owner 之后多久不调用就自动释放（会话死了不许永久锁死）。 */
  ownerTtlMs: 5 * 60 * 1000,
});

export function createHub(opts = {}) {
  const o = { ...HUB_DEFAULTS, ...opts };
  const now = typeof o.now === 'function' ? o.now : () => Date.now();

  /** @type {{kind:'idle'|'action', resolve:Function, timer:any}|null} */
  let waiter = null;
  /** 玩家消息（latest-wins）。 */
  let pendingUser = null;
  /** 早退之后动作完成的那一条，等下一次调用取。 */
  let pendingActionDone = null;
  /**
   * 取消代号。`cancelPending` / `cancelWait` 都会 +1；
   * 在飞的推送记着自己的代号，对不上就不发。
   */
  let cancelEpoch = 0;
  let consecutiveWait = 0;
  let lastToolCallAt = now();
  let lastWaitReason = null;

  const stats = {
    emits: 0,
    waits: 0,
    earlyExits: 0,
    dropped: 0,
    pushes: 0,
    cancelled: 0,
    mustAct: 0,
    limited: 0,
    userText: 0,
  };

  // ── owner ─────────────────────────────────────────────
  let ownerId = null;
  let ownerAt = 0;

  function ownerFresh() {
    if (!ownerId) return false;
    if (now() - ownerAt <= o.ownerTtlMs) return true;
    ownerId = null;                 // 5 分钟没动静 = 会话死了，自动释放
    return false;
  }

  function setOwner(id) {
    if (!id) return false;
    if (ownerFresh() && ownerId !== id) return false;
    ownerId = id;
    ownerAt = now();
    return true;
  }

  function touchOwner(id) {
    if (!id) return;
    if (!ownerFresh() || ownerId === id) { ownerId = id; ownerAt = now(); }
  }

  // ── 单槽 ──────────────────────────────────────────────

  function clearWaiter() {
    if (!waiter) return null;
    const w = waiter;
    waiter = null;
    if (w.timer) clearTimeout(w.timer);
    return w;
  }

  /** 有 waiter 就直接给它（`kind` 给定时只接受那一类）。 */
  function settle(evt, kind = null) {
    if (!waiter) return false;
    if (kind && waiter.kind !== kind) return false;
    const w = clearWaiter();
    w.resolve({ evt });
    return true;
  }

  /**
   * 广播一个事件。
   * `evt.reason` 必须是 §4.1 里的那 13 个之一（不自造同义词）。
   */
  function emit(evt) {
    stats.emits += 1;
    const reason = evt?.reason;
    if (!reason) return;

    if (reason === 'user_text') {
      stats.userText += 1;
      pendingUser = { ...evt };
      // 有人在等（待机或动作中都行）→ 立刻放掉；顺带把 pendingUser 交出去
      if (waiter) {
        const e = pendingUser;
        pendingUser = null;
        settle(e);
      }
      return;
    }

    if (reason === 'action_done' || reason === 'action_failed') {
      // 动作 waiter 还在 → 正常路径，由这次调用自己返回（不推）
      if (settle(evt, 'action')) return;
      // 早退之后的推送 / 没人接：存起来，等推送或下次调用
      pendingActionDone = { ...evt };
      stats.pushes += 1;
      if (settle(evt, 'idle')) pendingActionDone = null;
      return;
    }

    // `action_mid` 是**动作还在跑**时才有的早退：先给动作的 waiter
    if (reason === 'action_mid') {
      if (settle(evt, 'action')) return;
      if (settle(evt, 'idle')) return;
      stats.dropped += 1;
      return;
    }

    // frame_changed / timeout / must_act：只属于待机
    if (settle(evt, 'idle')) return;
    // 动作在跑时来了画面事件 —— 不该发生（busy 时不跑 novelty），丢掉并计数
    stats.dropped += 1;
  }

  function takeUser() {
    const v = pendingUser;
    pendingUser = null;
    return v;
  }

  function takeActionDone() {
    const v = pendingActionDone;
    pendingActionDone = null;
    return v;
  }

  // ── 阻塞 ──────────────────────────────────────────────

  /**
   * 待机阻塞。**先看单槽**（方案 §14.3）：
   * 有 `pendingActionDone` 就先给它；再有 `pendingUser` 先给玩家的话。
   *
   * @param {number} [budgetMs]
   * @returns {Promise<{evt:object}>}
   */
  function waitIdle(budgetMs) {
    stats.waits += 1;
    const done = takeActionDone();
    if (done) return Promise.resolve({ evt: done });
    const user = takeUser();
    if (user) return Promise.resolve({ evt: user });

    const cap = Math.max(0, Math.min(
      Number.isFinite(budgetMs) ? budgetMs : o.idleWakeMs,
      o.maxBlockSec * 1000,
    ));
    return new Promise((resolve) => {
      clearWaiter();
      const timer = setTimeout(() => {
        // 兜底：账单到了还没事件。`sheet` 由调用方补（它知道 window）。
        stats.cancelled += 0;
        const w = clearWaiter();
        if (w) w.resolve({ evt: { reason: 'timeout', sheet: null, budgetExpired: true } });
      }, cap);
      waiter = {
        kind: 'idle',
        timer,
        resolve: (x) => {
          clearTimeout(timer);
          lastWaitReason = x?.evt?.reason ?? null;
          resolve(x);
        },
      };
    });
  }

  /**
   * 动作阻塞：`Promise.race(动作完成, 早退)`。
   *
   * 早退 = `user_text` / `action_mid` / 预算到。早退之后把 `actionPromise`
   * 挂到"待推送"：它 resolve 时（且没被 cancelPending 取消）emit 一条 `action_done`。
   *
   * @param {object} o2
   * @param {Promise} o2.actionPromise  pool.submit 的 promise（resolve 时 `sheet` 已经出好）
   * @param {number} [o2.budgetMs]
   * @returns {Promise<{evt:object, earlyExit:boolean}>}
   */
  function waitAction({ actionPromise, budgetMs } = {}) {
    stats.waits += 1;
    const epoch = cancelEpoch;
    const cap = Math.max(0, Math.min(
      Number.isFinite(budgetMs) ? budgetMs : o.maxBlockSec * 1000,
      o.maxBlockSec * 1000,
    ));

    return new Promise((resolve) => {
      let settled = false;
      let timer = null;

      const finish = (evt, early) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (waiter && waiter.kind === 'action') clearWaiter();
        if (early) {
          stats.earlyExits += 1;
          // 推送只在早退之后发生。正常路径下这一次调用自己已经带着结果返回了。
          Promise.resolve(actionPromise).then((r) => {
            if (epoch !== cancelEpoch) { stats.cancelled += 1; return; }
            emit({ reason: r?.ok ? 'action_done' : 'action_failed', action: r ?? null, pushed: true });
          }, () => { /* submit 自己会兜错，这里不重复报 */ });
        }
        resolve({ evt, earlyExit: early });
      };

      timer = setTimeout(() => finish({ reason: 'action_mid', budgetExpired: true }, true), cap);
      waiter = {
        kind: 'action',
        timer,
        resolve: (x) => finish(x.evt, true),
      };

      Promise.resolve(actionPromise).then(
        (r) => finish({ reason: r?.ok ? 'action_done' : 'action_failed', action: r ?? null }, false),
        (e) => finish({ reason: 'action_failed', action: null, error: e?.message ?? String(e) }, false),
      );
    });
  }

  /** `stop`：取消"动作完成后再推"。已存的 pendingActionDone 也清掉。 */
  function cancelPending() {
    cancelEpoch += 1;
    pendingActionDone = null;
  }

  /** `stop`：把正在阻塞的 wait 也放掉（reason = `stopped`）。 */
  function cancelWait(reason = 'stopped') {
    cancelEpoch += 1;
    settle({ reason, sheet: null, text: '停下了' });
  }

  // ── 连续 wait 的闸 ─────────────────────────────────────

  /**
   * 这一次 wait 该怎么处理。
   *
   * 连续 2 次 wait 都没有动作 → 第 3 次返回 `must_act`（附"现在"图、不阻塞）；
   * 第 4 次 → `wait_limited`。任何非 wait 的调用都会清零。
   *
   * @returns {'block'|'must_act'|'limited'}
   */
  function guardWait() {
    if (consecutiveWait >= o.maxConsecutiveWait + 1) {
      stats.limited += 1;
      return 'limited';
    }
    if (consecutiveWait >= o.maxConsecutiveWait) {
      consecutiveWait += 1;
      stats.mustAct += 1;
      return 'must_act';
    }
    consecutiveWait += 1;
    return 'block';
  }

  /** 任何真正的动作 / say / stop 调一次：清掉连续 wait 计数。 */
  function noteActed() {
    consecutiveWait = 0;
    lastToolCallAt = now();
  }

  function state() {
    ownerFresh();
    return {
      owner: ownerId,
      ownerIdleMs: ownerId ? now() - ownerAt : null,
      waiting: waiter ? waiter.kind : null,
      pendingUser: pendingUser ? { text: pendingUser.text ?? null, at: pendingUser.at ?? null } : null,
      pendingActionDone: pendingActionDone ? { reason: pendingActionDone.reason ?? null } : null,
      consecutiveWait,
      sinceToolCallMs: now() - lastToolCallAt,
      watchdogOverdue: now() - lastToolCallAt > o.watchdogSec * 1000,
      lastWaitReason,
      cancelEpoch,
      ...stats,
    };
  }

  return {
    emit,
    waitIdle,
    waitAction,
    takeUser,
    takeActionDone,
    cancelPending,
    cancelWait,
    guardWait,
    noteActed,
    noteToolCall() { lastToolCallAt = now(); },
    get lastToolCallAt() { return lastToolCallAt; },
    get pendingUser() { return pendingUser; },
    get pendingActionDone() { return pendingActionDone; },
    get consecutiveWait() { return consecutiveWait; },
    setOwner,
    touchOwner,
    owner() { return ownerFresh() ? ownerId : null; },
    state,
    constants: o,
  };
}
