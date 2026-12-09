/**
 * ⚠️ **旧入口（陪玩那一套）—— 不许接到新的 play_now 链路上。**
 *
 * 它直接 `queue.push`，**绕过了 `actions/pool.js`**。新链路（`session.js` / `serve.js`）
 * 的铁律是"所有动作只能从 pool 进、busy 时只收 say/stop、pending 恒 0"，
 * 从这里进去就全破了（方案 §14.10 第 1 条）。
 *
 * 现在它只服务旧的 `apps/mc-now/main.mjs --actions`（待机提醒 + 确定性选择器）。
 * 新功能一律走 `apps/mc-now/server/session.js`；这一套要么迁到 pool 上，要么整体删掉。
 */
/**
 * runner.js — 把动作层接进**实时链路**：一条事件进来 → 选 → 排队 → 写日志。
 *
 * ## 为什么 `handleEvent()` 是同步返回的
 *
 * 调用方是抓帧循环（12fps）。一条事件如果让它去 `await` 一个 3 秒的动作，
 * 就是掉帧、丢帧、甚至把整条检测拖死。所以这里**只做一次目录查表和一次 push**，
 * 执行全在队列里异步跑。
 *
 * ## 为什么它永不抛
 *
 * 循环里抛一次，整个监视器就瞎了（还不知道自己瞎了）。所有异常都收进 `errors[]`，
 * 返回 `{queued:false, reason}`，让调用方该干嘛干嘛。
 *
 * ## 它不知道 `--watch` 的存在
 *
 * 参数就三个：事件、事件在文件里的行号、以及"要不要打印"。所以测试里可以直接喂
 * 造出来的事件，不用起 ffmpeg。
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { createCatalog } from './catalog.js';
import { createSafety } from './safety.js';
import { createQueue } from './queue.js';
import { createActionLog } from './log.js';
import { pickAction } from '../../../packages/core/pick.js';
import { resolveDriver } from '../drivers/index.js';
import { resolveParams } from '../../../packages/core/params.js';

/**
 * @param {object} [opts]
 * @param {string} [opts.dir]            日志目录（`actions.jsonl` 落这儿），默认 `out/actions`
 * @param {object} [opts.params]         `resolveParams().values.action`
 * @param {string[]} [opts.capabilities] driver 能力，默认 `['world','input']`
 * @param {object} [opts.catalog]        注入目录（测试用）
 * @param {object} [opts.safety]         注入安全闸
 * @param {object} [opts.driver]         注入 driver
 * @param {object} [opts.log]            注入日志
 * @param {object} [opts.queue]          注入队列
 * @param {(line:string)=>void} [opts.out] 打印通道
 */
/**
 * 给 driver 套一层钩子：动作开始/结束要能被外面看见（出图窗口靠它开合）。
 *
 * ⚠️ 用 `Object.create(driver)` **不是展开**：展开会把 `injected` 这类 getter 拍平成死值，
 * 也会丢掉原型上的方法。只覆盖 `run`，其余原样继承。
 *
 * @param {object} driver
 * @param {{onStart?:(actionId:string,args:object)=>void, onEnd?:(actionId:string,res:object,ms:number)=>void}} [hooks]
 * @returns {object} 同一个 driver 或包了一层的
 */
export function wrapDriverWithHooks(driver, hooks = {}) {
  const onStart = typeof hooks.onStart === 'function' ? hooks.onStart : null;
  const onEnd = typeof hooks.onEnd === 'function' ? hooks.onEnd : null;
  if (!onStart && !onEnd) return driver;

  const wrapped = Object.create(driver);
  wrapped.run = async (actionId, args, ctx) => {
    const t0 = Date.now();
    try { onStart?.(actionId, args); } catch { /* 钩子不许弄挂执行 */ }
    let res;
    try {
      res = await driver.run(actionId, args, ctx);
    } catch (e) {
      try { onEnd?.(actionId, { ok: false, reason: 'failed', detail: e?.message ?? String(e) }, Date.now() - t0); } catch { /* ignore */ }
      throw e;
    }
    try { onEnd?.(actionId, res, Date.now() - t0); } catch { /* ignore */ }
    return res;
  };
  return wrapped;
}

export function createActionRunner(opts = {}) {
  const params = opts.params ?? resolveParams().values.action;
  /**
   * 决策前的"补一条感知"（可选）。签名 `async (rec) => ({visible:string, ...})`，
   * 返回值会被并进 `rec` 再交给大脑。失败要返回 `{ok:false, reason}`，**不要返回空清单**。
   */
  const enrich = typeof opts.enrich === 'function' ? opts.enrich : null;
  const dir = opts.dir ?? 'out/actions';
  const out = typeof opts.out === 'function' ? opts.out : (line) => process.stdout.write(line);

  const catalog = opts.catalog ?? createCatalog({ capabilities: opts.capabilities ?? ['world', 'input'] });
  const safety = opts.safety ?? createSafety({ live: false, params });
  const driver = opts.driver ?? resolveDriver({ name: 'dryrun', live: false, actions: catalog.runnableIds(), out });
  const log = opts.log ?? createActionLog({ dir });
  /** 入队顺序的 `(动作,参数)` 账本：出结果时按顺序弹出（队列串行，所以配得上） */
  const pendingKeys = [];
  const queue = opts.queue ?? createQueue({
    driver: wrapDriverWithHooks(driver, {
      onStart: opts.onActionStart,
      onEnd: opts.onActionEnd,
    }),
    safety,
    log,
    params,
    /**
     * **记账走队列自己的回调**，别去 `p.then()` 上猜。
     *
     * 🔴 踩过两次：先是用 `enqueue` 那一刻的快照（计数永远 1），再是拿 push 返回的 promise
     * 解出来的东西（形状不稳定，`ok` 根本读不到）—— 两次都表现为**拦截永远不触发**，
     * 真机上同一个动作连跑 20 多次。队列串行执行，用"入队时压栈、出结果时弹栈"配对最稳，
     * 连参数都不用从结果里取。
     */
    onResult: (rec) => {
      const key = pendingKeys.shift();
      if (!key) return;
      if (rec?.ok === false) {
        const cur = fails.get(key);
        fails.set(key, { n: (cur?.n ?? 0) + 1, at: Date.now() });
      } else {
        fails.delete(key);
      }
    },
  });

  const state = { lastByTrack: new Map() };
  const errors = [];
  /**
   * `(动作, 参数)` → 连续失败次数。见 `enqueue()` 里的重复拦截。
   *
   * 真机：模型拿着全景给的"南 6m 有橡树"去 `goTo`，但它朝北 ⇒ 每次回 `not_visible`
   * （60~120 ms，看着便宜）。代价不在时长上，是**它把事件位吃光了** ——
   * 12 次失败排在队列里，真正有用的决策被 `brain_busy` / `chain_limit` 挤掉。
   */
  const fails = new Map();
  const REPEAT_FAIL_LIMIT = 2;
  /** 拦下来时要跟模型说的话（下一条决策看到后清空）。 */
  let blockedNote = null;

  /**
   * 参数 → 稳定字符串。**键必须排序**：`{a:1,b:2}` 和 `{b:2,a:1}` 是同一套参数，
   * 不排序就会被当成两次不同的尝试，拦截形同虚设。
   */
  function stableArgs(args) {
    if (!args || typeof args !== 'object') return '';
    try {
      const keys = Object.keys(args).sort();
      const o = {};
      for (const k of keys) o[k] = args[k];
      return JSON.stringify(o);
    } catch {
      return String(args);
    }
  }
  let handled = 0;
  let queued = 0;
  let skipped = 0;
  let closed = false;
  /** 跳过原因分布：调背压/去重是否合理，看这个比看一个总数有用。 */
  const skipReasons = new Map();
  function noteSkip(reason) {
    skipped += 1;
    skipReasons.set(reason, (skipReasons.get(reason) || 0) + 1);
  }

  /** 正在等模型回包的数量（`brainMaxInFlight` 是它的上限）。 */
  let deciding = 0;
  /** 最近一分钟的决策时刻（刹车用：AI 做完动作又出图又进 AI，会自己喂自己）。 */
  const brainTimes = [];
  /** 有多少次决策是**没看到图**的（截图丢了）——这个数字不该是 0 以外的东西。 */
  let blind = 0;
  const brain = opts.brain ?? null;
  /**
   * **策略层**（`actions/policy.mjs`）：代码先试一把，`null` 就去问模型。
   * 默认不启用（`opts.policy` 没给就永远返回 null），所以老调用方行为不变。
   */
  const policy = typeof opts.policy === 'function' ? opts.policy : null;
  const autoEnabled = opts.auto !== false;
  /** 连续接管了几次（超上限就交回模型，见 policy.mjs 的 `MAX_STREAK`） */
  let policyStreak = 0;
  /**
   * **"推了好几手还是没进展"**（例如背包一个都没多）。策略层拿到它就自己收手。
   *
   * 真机（2026-12-05，两件任务那版）：树被掏到只剩高处几格，`chopNearest` 每次都
   * "成功返回但砍下 0 格"，背包一直是 1 个 —— 策略层于是连推 **22 次**，
   * 20 次是够不着的白按。只看"动作失败"拦不住：它自报成功。
   * 所以这里看**世界有没有变化**（背包），不看动作的自述。
   */
  let lastProgress = null;
  let stall = 0;
  function progressNow() {
    if (typeof opts.getProgress !== 'function') return null;
    try {
      return opts.getProgress();
    } catch {
      return null;
    }
  }
  /** 策略层要的上下文：模型不看的那些真值，从 rec（enrich 刚补的）里取。 */
  function autoDecide() {
    if (!policy || !autoEnabled || !policyRec) return null;
    const p = progressNow();
    if (p != null) {
      if (p !== lastProgress) {
        lastProgress = p;
        stall = 0;
      } else {
        stall += 1;
      }
    }
    try {
      return policy({
        event: policyRec,
        state: policyRec.state,
        clusters: policyRec.visibleClusters,
        known: typeof opts.getKnownTargets === 'function' ? opts.getKnownTargets() : null,
        streak: policyStreak,
        stall,
        supports: readSupports(),
        /** 这个"动作+参数"是不是刚连败过（策略层据此换招，别去撞同一堵墙） */
        isBlocked: (id, args) => {
          const f = fails.get(`${id}|${stableArgs(args)}`);
          return !!(f && f.n >= REPEAT_FAIL_LIMIT && Date.now() - f.at < 120000);
        },
      });
    } catch (e) {
      errors.push(`policy: ${e?.message ?? e}`);
      return null; // 策略层自己炸了，绝不许拖垮这一轮
    }
  }
  /** 正在决策的那一条 rec（策略层要从它身上取 enrich 补的字段） */
  let policyRec = null;
  // 看图是默认行为；`--no-brain-image` 或成本敏感的场景可以关掉（退回纯文字）
  const vision = opts.vision !== false;
  const onDecision = typeof opts.onDecision === 'function' ? opts.onDecision : null;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function readSupports() {
    try {
      const l = typeof driver.list === 'function' ? driver.list() : null;
      return Array.isArray(l) ? l : null;
    } catch {
      return [];
    }
  }

  /** 这一帧的截图路径（events.jsonl 里的 `sheet`，相对日志目录）。没有/被清理了就返回 null。 */
  function imagePathFor(rec) {
    if (!vision || !rec?.sheet) return null;
    try {
      const p = join(dir, rec.sheet);
      return existsSync(p) ? p : null;
    } catch {
      return null;
    }
  }

  function enqueue(decision, seq) {
    /**
     * **一模一样的一手，连败两次就别再试**（方案 §B）。
     *
     * 只拦 `(动作, 参数)` 完全相同的：换个方向、换个目标都能过。
     * 拦下来**必须告诉模型**（否则它只会换个参数继续撞，那不叫"换做法"），
     * 所以写一条 `blockedNote`，下一条决策的提示词里会出现。
     */
    const key = `${decision.actionId}|${stableArgs(decision.args)}`;
    pendingKeys.push(key);
    const fail = fails.get(key);
    if (fail && fail.n >= REPEAT_FAIL_LIMIT && Date.now() - fail.at < 120000) {
      noteSkip('repeat_blocked');
      blockedNote = `「${decision.actionId} ${JSON.stringify(decision.args ?? {})}」已经连着失败 ${fail.n} 次，`
        + '这次被动作层拦下没执行 —— 换个动作或换个参数';
      return { queued: false, reason: 'repeat_blocked' };
    }
    const def = catalog.get(decision.actionId);
    const p = queue.push({
      actionId: decision.actionId,
      args: decision.args ?? {},
      // 目录查不到就按最严的 risk 走（fail closed）
      risk: def?.risk ?? 'destroy',
      timeoutMs: def?.timeoutMs,
      triggerEventSeq: seq ?? null,
      decidedBy: decision.by ?? null,
      fallbackReason: decision.fallbackReason ?? null,
      // 模型说它看到了什么 —— 调"它到底看懂没有"就看这一栏
      saw: decision.saw ?? null,
      // 这次决策有没有图；false = 那一帧截图丢了，模型是瞎猜的
      vision: decision.vision === true,
    });
    p.catch((e) => { errors.push(e?.message ?? String(e)); });
    queued += 1;
    return { queued: true };
  }

  /**
   * 有大脑时走这条：**同步返回**，模型在后台想。想回来之前不接新事件
   * （`brainMaxInFlight` 默认 1）—— 陪玩宁可少动一次，也别让延迟堆成雪崩。
   */
  function handleWithBrain(rec, seq) {
    const max = Math.max(1, Number(params.brainMaxInFlight) || 1);
    if (deciding >= max) {
      noteSkip('brain_busy');
      return { queued: false, reason: 'brain_busy' };
    }
    // 刹车：AI 的动作做完又出图又进 AI，会自己喂自己。一分钟超过上限就停手。
    const now = Date.now();
    while (brainTimes.length && now - brainTimes[0] > 60000) brainTimes.shift();
    const cap = Number(params.brainChainMaxPerMin) || 0;
    if (cap > 0 && brainTimes.length >= cap) {
      noteSkip('chain_limit');
      return { queued: false, reason: 'chain_limit' };
    }
    brainTimes.push(now);
    deciding += 1;
    (async () => {
      let d = null;
      policyRec = rec;
      try {
        /**
         * **决策前先补一条"眼睛现在看见什么"**（可选，`enrich` 由外面注入）。
         *
         * 为什么放在这里而不是在抓帧循环里：这是"要花钱/花时间"的感知（读 region 0.2~0.8 s），
         * 而抓帧循环一秒都不能等（12 fps）。放在决策线程里，慢也只慢这一轮。
         *
         * 🔴 **失败绝不当成"什么都没有"**：`enrich` 返回 `{ok:false}` 时这里只把
         * "读不到"如实写进 rec，不塞一个空的视野清单 —— 否则模型会以为前面是空地。
         */
        if (typeof enrich === 'function') {
          try {
            const extra = await enrich(rec);
            if (extra && typeof extra === 'object') Object.assign(rec, extra);
          } catch (e) {
            /**
             * 🔴 `enrich` 抛错**必须留痕**。2026-12-09 它因为一个 `ReferenceError`
             * （函数签名没接 `rec`，函数体里却用了 `rec.kind`）每拍静默失败，
             * 表现是"策略层永远返回 null + 模型一路选 panorama"，
             * 日志里只有 `rec.visibleError`，没人打印。
             */
            rec.visibleError = e?.message ?? String(e);
            console.warn(`  ⚠️  enrich 抛错（这一拍的视野/观测/任务都没注入）：${rec.visibleError}`);
          }
        }
        /**
         * **代码先试一把**（方案 §C）。返回 null 就原路去问模型 —— **默认路径不变**。
         *
         * 放在 `enrich` 之后：策略要用"看着什么、几个、多远"，那些都是 enrich 刚补上的。
         * 放在 `brain.decide` 之前：命中就不花这次钱。
         */
        if (blockedNote) { rec.blockedNote = blockedNote; blockedNote = null; }
        const auto = autoDecide();
        if (auto) {
          d = {
            actionId: auto.actionId,
            args: auto.args,
            by: auto.by,
            saw: auto.saw,
            note: auto.note,
          };
          policyStreak += 1;
        } else {
          policyStreak = 0;
          d = await brain.decide(rec, { supports: readSupports(), catalog, image: imagePathFor(rec) });
        }
      } catch (e) {
        errors.push(e?.message ?? String(e));
        d = { skip: true, reason: 'brain_error' };
      } finally {
        deciding -= 1;
        policyRec = null;
      }
      if (closed) return;
      if (vision && d && d.by !== 'scripted' && d.by !== 'policy' && d.vision !== true) blind += 1;
      if (d?.skip) {
        noteSkip(d.reason ?? 'brain_skip');
        try { onDecision?.({ ...d, queued: false, seq }); } catch { /* ignore */ }
        return;
      }
      enqueue(d, seq);
      try { onDecision?.({ ...d, queued: true, seq }); } catch { /* ignore */ }
    })();
    return { queued: false, reason: 'deciding' };
  }

  /**
   * 一条事件进来。**同步返回**，执行在后台。
   * @param {object} rec  `events.jsonl` 的一条
   * @param {number} [seq] 该条在文件里的行号（1 起）→ 写进 `actions.jsonl.triggerEventSeq`
   * @returns {{queued:boolean, actionId?:string, why?:string, reason?:string}}
   */
  function handleEvent(rec, seq) {
    handled += 1;
    if (closed) return { queued: false, reason: 'runner_closed' };
    if (brain) return handleWithBrain(rec, seq);
    try {
      // driver 自己说支持哪些动作 —— 不支持就别选出来白跑一趟（真 driver 会明确返回 unsupported）
      const pick = pickAction(rec, { catalog, params, state, supports: readSupports() });
      if (pick.skip) {
        noteSkip(pick.reason);
        return { queued: false, reason: pick.reason };
      }
      const def = catalog.get(pick.actionId);
      const p = queue.push({
        actionId: pick.actionId,
        args: pick.args,
        risk: pick.risk,
        timeoutMs: def?.timeoutMs,
        triggerEventSeq: seq ?? null,
      });
      p.catch((e) => { errors.push(e?.message ?? String(e)); });
      queued += 1;
      return { queued: true, actionId: pick.actionId, why: pick.why };
    } catch (e) {
      const detail = e?.message ?? String(e);
      errors.push(detail);
      return { queued: false, reason: 'runner_error', detail };
    }
  }

  /**
   * 等干净（最多 maxMs，别让关窗口卡住）。
   * 有大脑时要**先等模型回包**（`deciding`），否则演示会在模型还没说话时就收尾。
   */
  async function drain(maxMs = 3000) {
    const t0 = Date.now();
    while (deciding > 0 && Date.now() - t0 < maxMs) await sleep(20);
    let t = null;
    const timeout = new Promise((r) => { t = setTimeout(r, Math.max(0, maxMs)); });
    try {
      await Promise.race([queue.drain(), timeout]);
    } finally {
      if (t) clearTimeout(t);
    }
  }

  /** 急停：未跑的动作全部取消（写进日志，不是静默丢）。 */
  function close(reason = 'runner_close') {
    if (closed) return;
    closed = true;
    queue.close(reason);
  }

  /**
   * **停手，但别把正在跑的那一手掐断**（`task_done` 用）。
   *
   * `close()` 会把队列一起关掉 ⇒ 正在执行的动作被判 `cancelled`
   * （真机：任务已达成的下一拍，第 2 次 `chopNearest` 正在走，被取消记成一次失败）。
   * 这里只拒绝**新**事件：在飞的让它跑完，日志干净。
   */
  function halt(reason = 'halted') {
    if (closed) return;
    closed = true;
    void reason;
  }

  function stats() {
    const s = queue.stats();
    return {
      handled, queued, skipped,
      skipReasons: Object.fromEntries(skipReasons),
      errors: errors.length,
      ok: s.ok, failed: s.failed, cancelled: s.cancelled,
      pending: s.pending, running: s.running,
      deciding,
      blind,
      brain: brain?.id ?? null,
      simulated: s.simulated,
      live: safety.live,
      injected: driver.injected ?? 0,
      driver: driver.id,
      actionsLog: log.file,
    };
  }

  return {
    handleEvent, drain, close, halt, stats,
    // 只读地露出来，方便测试和"看一眼现在是什么配置"
    catalog, safety, driver, queue, log, brain,
    get closed() { return closed; },
    errors: () => errors.slice(),
  };
}
