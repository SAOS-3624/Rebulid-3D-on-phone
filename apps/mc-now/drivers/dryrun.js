/**
 * dryrun.js — 只打印、不执行的 driver。**P0 的默认，也是唯一实现的 driver。**
 *
 * ## 这个文件里一个注入都没有
 *
 * 没有 `child_process`、没有 PowerShell、没有 SendInput、没有 socket。
 * 它只会往 stdout 写一行字。所以"dry-run 零注入"不是靠一个 `if (dryRun)` 分支保证的，
 * 而是**这条代码路径上不存在能动手的代码**。`injected` 永远是 0。
 *
 * ## 为什么要模拟延迟 / 卡住 / 失败
 *
 * 队列的超时、降级、取消、暂停只有"动作真的会慢会卡"才测得出来。
 * `latencyMs` / `hangOn` / `failOn` 就是给测试用的故障注入，不在生产路径上。
 *
 * ## 它是后面三个 driver 的模板
 *
 * `pause()` 必须真的把等待挂住、`resume()` 接着算剩余时间（不是重做），
 * `cancel()` 必须让 `run()` 尽快返回 `{ok:false, detail:'cancelled'}` —— 这三条是 §4.1 的硬要求。
 */

/** 可 hold / resume / cancel 的等待。`Infinity` = 只能被 cancel 叫醒（模拟卡死）。 */
function createWaiter(ms) {
  const infinite = !Number.isFinite(ms);
  let remaining = infinite ? 0 : Math.max(0, ms);
  let armedAt = 0;
  let timer = null;
  let done = false;
  let held = false;
  let resolveFn;
  const promise = new Promise((res) => { resolveFn = res; });

  function settle() {
    if (done) return;
    done = true;
    if (timer) { clearTimeout(timer); timer = null; }
    resolveFn();
  }
  function arm() {
    if (done || timer || infinite) return;
    armedAt = Date.now();
    timer = setTimeout(() => { timer = null; settle(); }, remaining);
  }
  if (!infinite) arm();

  return {
    promise,
    get done() { return done; },
    hold() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!infinite && armedAt) {
        remaining = Math.max(0, remaining - (Date.now() - armedAt));
        armedAt = 0;
      }
      held = true;
    },
    resume() { if (held) { held = false; arm(); } },
    settle,
  };
}

/**
 * @param {object} [opts]
 * @param {string[]|null} [opts.actions]  支持的 action id；`null` = 不限制（交给目录决定）
 * @param {string[]} [opts.capabilities]  默认 ['world','input']：这样 minecraft 的动作目录才看得见
 * @param {number|((id:string,args:object)=>number)} [opts.latencyMs]  模拟耗时
 * @param {string[]} [opts.hangOn]        这些动作会一直挂到被 cancel（测超时）
 * @param {string[]} [opts.failOn]        这些动作返回失败（测重试）
 * @param {(line:string)=>void} [opts.out] 输出；默认 stdout
 * @param {(e:{actionId:string,args:object})=>void} [opts.onRun] 每次 run 的回调（测试记录用）
 */
export function createDriver(opts = {}) {
  const actions = Array.isArray(opts.actions) ? opts.actions.slice() : null;
  const capabilities = Array.isArray(opts.capabilities) ? opts.capabilities.slice() : ['world', 'input'];
  const latency = opts.latencyMs ?? 0;
  const hangOn = new Set(opts.hangOn ?? []);
  const failOn = new Set(opts.failOn ?? []);
  const out = typeof opts.out === 'function' ? opts.out : (line) => process.stdout.write(line);
  const onRun = typeof opts.onRun === 'function' ? opts.onRun : null;

  const runs = [];
  const active = new Set();
  let generation = 0;
  let paused = false;
  let disposed = false;

  const msFor = (id, args) => {
    if (hangOn.has(id)) return Infinity;
    const v = typeof latency === 'function' ? latency(id, args) : latency;
    return Math.max(0, Number(v) || 0);
  };

  return {
    id: 'dryrun',
    capabilities,
    /** dryrun 永远没有真实注入：这个数不是"统计"，是事实。 */
    get injected() { return 0; },
    get runs() { return runs.slice(); },
    get paused() { return paused; },

    async init() {},

    /** `null` = 不限制（目录决定）；数组 = 只认这些 id。 */
    list() { return actions; },

    async run(actionId, args = {}) {
      if (disposed) return { ok: false, detail: 'disposed' };
      const gen = generation;
      const t0 = Date.now();
      runs.push({ actionId, args, at: t0 });
      if (onRun) onRun({ actionId, args });

      const ms = msFor(actionId, args);
      const tail = Number.isFinite(ms) && ms > 0 ? ` · 模拟 ${ms}ms` : (Number.isFinite(ms) ? '' : ' · 模拟卡死');
      out(`[dryrun] ${actionId} ${JSON.stringify(args)}${tail}\n`);

      if (ms > 0) {
        const w = createWaiter(ms);
        active.add(w);
        if (paused) w.hold();
        await w.promise;
        active.delete(w);
      }

      if (gen !== generation || disposed) return { ok: false, detail: 'cancelled' };
      if (failOn.has(actionId)) {
        out(`[dryrun] ${actionId} → 故障注入（failOn）\n`);
        return { ok: false, detail: 'dryrun 故障注入', reason: 'failed', elapsedMs: Date.now() - t0 };
      }
      out(`[dryrun] ${actionId} → ok\n`);
      return { ok: true, detail: 'dryrun（没有执行任何真实操作）', elapsedMs: Date.now() - t0 };
    },

    cancel() {
      generation += 1;
      for (const w of [...active]) w.settle();
      active.clear();
    },
    pause() {
      paused = true;
      for (const w of active) w.hold();
    },
    resume() {
      paused = false;
      for (const w of active) w.resume();
    },
    dispose() {
      disposed = true;
      generation += 1;
      for (const w of [...active]) w.settle();
      active.clear();
    },
  };
}
