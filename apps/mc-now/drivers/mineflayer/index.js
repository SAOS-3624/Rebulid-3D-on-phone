/**
 * drivers/mineflayer/index.js — mineflayer sidecar 的主包侧适配器。
 *
 * ## 为什么这里一行 mineflayer 都没有
 *
 * 主包零运行时依赖。mineflayer 和它那一串 prismarine 包只存在于
 * `drivers/mineflayer/node_modules`，由独立子进程加载。本文件只做三件事：
 * spawn、按行读写 JSON、把回包翻译成 §4.1 的 driver 结果。所以这里只允许
 * `node:child_process` / `node:url` 这类内置模块。
 *
 * ## 为什么重连逻辑在父进程而不是子进程
 *
 * 子进程断线后可能连 mineflayer 的 socket 都半死不活；让父进程统一决定
 * “等 1s/2s/4s 再让子进程重连”更容易测试，也能保证重连超限后 `run` 立刻
 * 返回 disconnected，而不是卡在一个永远不 resolve 的请求上。
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** 默认子进程入口：相对本文件算绝对路径，不依赖 cwd。 */
const DEFAULT_CHILD_PATH = fileURLToPath(
  // 🔴 sidecar 在**兄弟目录** `apps/mc-now/drivers/mineflayer-sidecar/`（那里是 node_modules 的家）。
  // 2026-12-04 归位：原来在仓库根的 `drivers/mineflayer/`，和 MC 应用分家了 ——
  // 它是 MC 的驱动子进程，不该在根上当一个独立方阵。
  new URL('../mineflayer-sidecar/child.mjs', import.meta.url),
);

/**
 * driver 支持的动作。`list()` 与这里**同一份真相**（§4.1 硬要求 4）。
 *
 * 前九个是**给 AI 的动作语言**（单位只有 "度" 和 "米"），后五个是 P2 那批
 * 场景化的动作（要世界模型才能定"完成"）。
 */
const SUPPORTED_ACTIONS = Object.freeze([
  'turn', 'look', 'walk', 'strafe', 'jump', 'dig', 'attack', 'use', 'wait',
  'follow', 'come', 'say', 'goto', 'stop',
  // T4 执行器原语（逐点/逐块，失败可见）。名字必须和 `drivers/mineflayer/child.mjs`
  // 的 `executeAction` 对齐 —— 少一个，规划器下发的动作就会在**主进程**被拒，
  // 报"不支持 followPath"，而 child 里其实已经实现了。
  'followPath', 'digAt', 'placeAt',
  // 姿势读写：`skills.syncPose()` / `aimAt()` 靠它（砍树要对准）。
  // 协议级 bot 本来就知道自己朝哪，所以这两个零成本 —— mcctp 那边是"自己记账"。
  'pose', 'face',
]);

/** 与 actions/minecraft.json 的 timeoutMs 对齐；ctx.timeoutMs 可覆盖。 */
const DEFAULT_TIMEOUTS = Object.freeze({
  turn: 4000,
  look: 4000,
  // walk 上限 20 米 / 后退 3.4 m/s / 子层 3 倍余量 ≈ 19 秒，留到 30
  walk: 30000,
  strafe: 30000,
  jump: 12000,
  dig: 60000,
  attack: 20000,
  use: 6000,
  wait: 35000,
  follow: 120000,
  come: 60000,
  say: 5000,
  goto: 60000,
  stop: 3000,
  // T4：一条 followPath 可能带十几个点，给足；挖/放单块不用长
  pose: 2000,
  face: 2000,
  followPath: 60000,
  digAt: 20000,
  placeAt: 12000,
});

/** 重连退避：1s / 2s / 4s。测试允许注入更短的序列。 */
const DEFAULT_BACKOFF_MS = Object.freeze([1000, 2000, 4000]);

/**
 * 断线原因分两类：**能重连的**和**重连只会更糟的**。
 *
 * 最典型的是 `You logged in from another location`：同名玩家在别处登录，
 * 你再连一次就把**人家**挤下线，来回互踢；而 `Invalid session` 是 online-mode
 * 与离线登录的死结，重试三次只是把同一句话打印三遍。这类只报一次就放弃。
 */
const FATAL_REASONS = Object.freeze([
  [/logged in from another location|duplicate_login/i, '同名玩家在别处登录（重连会把人挤下线）'],
  [/invalid[ _]session|failed to verify username/i, '会话无效（服务器 online-mode=true，而 bot 是离线登录）'],
  [/not[ _]whitelisted|whitelist/i, '不在白名单'],
  [/banned/i, '被封禁'],
  [/outdated[ _](client|server)|incompatible|unsupported protocol/i, '协议版本对不上（用 --mc-version 指定）'],
]);

/**
 * @param {string} reason 服务端/底层给的断线原因原文
 * @returns {{fatal:boolean, hint:string|null}}
 */
export function classifyDisconnect(reason) {
  const text = String(reason ?? '');
  for (const [re, hint] of FATAL_REASONS) {
    if (re.test(text)) return { fatal: true, hint };
  }
  return { fatal: false, hint: null };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

function withTimeout(promise, ms, message) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const e = new Error(message);
        e.code = 'ETIMEDOUT';
        reject(e);
      }, ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * @param {object} [opts]
 * @param {string} [opts.childPath]       sidecar 路径（默认 drivers/mineflayer/child.mjs）
 * @param {string} [opts.nodePath]        node 可执行文件（默认 process.execPath）
 * @param {Function} [opts.spawnFn]       测试注入：签名同 child_process.spawn
 * @param {string[]} [opts.childArgs]     追加在 childPath 之前的 node 参数
 * @param {string} [opts.host]
 * @param {number} [opts.port]
 * @param {string} [opts.username]
 * @param {'offline'|'microsoft'} [opts.auth]
 * @param {string|false} [opts.version]   传给 mineflayer 的版本；false = 自动探测
 * @param {number} [opts.reconnectMax]    重连上限，默认 3
 * @param {number[]} [opts.backoffMs]     注入用的退避序列，默认 [1000,2000,4000]
 * @param {number} [opts.timeoutGraceMs]  run 超时的额外宽限，默认 2000
 * @param {number} [opts.connectTimeoutMs]
 * @param {number} [opts.readyTimeoutMs]
 * @param {number} [opts.stableMs]        重连成功后多久把退避计数清零
 * @param {() => number} [opts.now]
 * @param {(line:string)=>void} [opts.onStderr]
 * @param {(evt:object)=>void} [opts.onLog]
 */
export function createDriver(opts = {}) {
  const childPath = opts.childPath ?? DEFAULT_CHILD_PATH;
  const nodePath = opts.nodePath ?? process.execPath;
  const spawnFn = typeof opts.spawnFn === 'function' ? opts.spawnFn : spawn;
  const childArgs = Array.isArray(opts.childArgs) ? opts.childArgs.slice() : [];

  const conn = {
    host: opts.host ?? '127.0.0.1',
    port: Number(opts.port) || 25565,
    username: opts.username ?? 'dsh',
    auth: opts.auth ?? 'offline',
    version: opts.version ?? false,
  };

  const reconnectMax = Number.isFinite(opts.reconnectMax) ? Math.max(0, opts.reconnectMax) : 3;
  const backoffMs = Array.isArray(opts.backoffMs) && opts.backoffMs.length
    ? opts.backoffMs.slice()
    : DEFAULT_BACKOFF_MS.slice();
  const timeoutGraceMs = Number.isFinite(opts.timeoutGraceMs) ? Math.max(0, opts.timeoutGraceMs) : 2000;
  // ⚠️ 这个值必须比子进程等 spawn 的时间（默认 30s）**长**。
  // 之前是 10s：连一个正在生成区块的单机世界会 15 秒才 spawn，父进程先超时，
  // 报出来的是「sidecar 响应超时：connect」—— 看着像 sidecar 挂了，其实是客户端慢。
  const connectTimeoutMs = Number.isFinite(opts.connectTimeoutMs) ? opts.connectTimeoutMs : 45000;
  const readyTimeoutMs = Number.isFinite(opts.readyTimeoutMs) ? opts.readyTimeoutMs : 10000;
  const controlTimeoutMs = Number.isFinite(opts.controlTimeoutMs) ? opts.controlTimeoutMs : 5000;
  const stableMs = Number.isFinite(opts.stableMs) ? opts.stableMs : 5000;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const onStderr = typeof opts.onStderr === 'function' ? opts.onStderr : null;
  const onLog = typeof opts.onLog === 'function' ? opts.onLog : null;

  let child = null;
  let disposed = false;
  let connected = false;
  let connectionFailed = false;
  let reconnecting = false;
  let reconnectAttempts = 0;
  let stableTimer = null;

  let nextId = 1;
  const pending = new Map();
  const badLines = [];
  const stderrTail = [];
  const logEvents = [];
  let outBuffer = '';
  let errBuffer = '';

  let readyResolve = null;
  let readyReject = null;
  let readyPromise = null;
  let readySettled = false;

  // ------------------------------------------------------------ 底层 io

  function send(msg) {
    try {
      child?.stdin?.write(`${JSON.stringify(msg)}\n`);
    } catch {
      // 管道已经断了：重连/退出逻辑会从 exit 事件补上。
    }
  }

  /** 发一条不需要等回包的控制消息（cancel/pause/resume）。 */
  function fire(op) {
    send({ id: nextId++, op });
  }

  function request(op, payload = {}, timeoutMs = controlTimeoutMs, kind = 'control') {
    if (!child || child.stdin?.destroyed) {
      return Promise.reject(Object.assign(new Error('sidecar 子进程不在'), { code: 'ENOENT' }));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        const e = new Error(`sidecar 响应超时：${op}（${timeoutMs}ms）`);
        e.code = 'ETIMEDOUT';
        reject(e);
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, kind, op });
      send({ id, op, ...payload });
    });
  }

  function stderrSuffix() {
    if (!stderrTail.length) return '';
    return ` · stderr: ${stderrTail.slice(-3).join(' | ')}`;
  }

  function failResult(result) {
    if (!result || result.ok) return result;
    if (stderrTail.length) {
      result.stderr = stderrTail.slice();
      if (!result.detail) result.detail = `stderr: ${stderrTail.slice(-3).join(' | ')}`;
      else result.detail += stderrSuffix();
    }
    return result;
  }

  function rejectRuns(reason, detail) {
    for (const [id, p] of [...pending]) {
      if (p.kind !== 'run') continue;
      pending.delete(id);
      clearTimeout(p.timer);
      const e = new Error(detail);
      e.code = reason === 'disconnected' ? 'EDISCONNECTED' : 'ERUNFAILED';
      e.reason = reason;
      p.reject(e);
    }
  }

  function rejectAllPending(error) {
    for (const [id, p] of [...pending]) {
      pending.delete(id);
      clearTimeout(p.timer);
      p.reject(error);
    }
  }

  // ------------------------------------------------------------ 行解析

  function onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      // 坏行只记录不抛：sidecar 的日志/第三方库可能往 stdout 漏东西，
      // 一行坏 JSON 不能把整个 driver 弄崩。
      badLines.push(line);
      if (badLines.length > 20) badLines.shift();
      return;
    }
    if (!msg || typeof msg !== 'object') {
      badLines.push(line);
      if (badLines.length > 20) badLines.shift();
      return;
    }
    if (typeof msg.event === 'string') {
      onEvent(msg);
      return;
    }
    if (msg.id == null) return;
    const p = pending.get(msg.id);
    if (!p) return; // 超时后才到的回包：丢弃，避免重复 settle
    pending.delete(msg.id);
    clearTimeout(p.timer);
    p.resolve(msg);
  }

  function onStdout(chunk) {
    outBuffer += chunk.toString('utf8');
    let idx;
    while ((idx = outBuffer.indexOf('\n')) >= 0) {
      const line = outBuffer.slice(0, idx).replace(/\r$/, '');
      outBuffer = outBuffer.slice(idx + 1);
      if (line.trim()) onLine(line);
    }
  }

  function onStderrChunk(chunk) {
    errBuffer += chunk.toString('utf8');
    let idx;
    while ((idx = errBuffer.indexOf('\n')) >= 0) {
      const line = errBuffer.slice(0, idx).replace(/\r$/, '');
      errBuffer = errBuffer.slice(idx + 1);
      if (!line.trim()) continue;
      stderrTail.push(line);
      if (stderrTail.length > 20) stderrTail.shift();
      if (onStderr) {
        try { onStderr(line); } catch { /* 回调自己炸了不能影响 pipe */ }
      }
    }
  }

  function onEvent(evt) {
    if (evt.event === 'ready') {
      if (!readySettled) {
        readySettled = true;
        readyResolve?.();
      }
      return;
    }
    if (evt.event === 'disconnect') {
      handleDisconnect(String(evt.reason ?? '未知原因'));
      return;
    }
    if (evt.event === 'status') {
      if (typeof evt.connected === 'boolean') connected = evt.connected;
      return;
    }
    if (evt.event === 'log') {
      logEvents.push(evt);
      if (logEvents.length > 50) logEvents.shift();
      if (onLog) {
        try { onLog(evt); } catch { /* 同上 */ }
      }
    }
  }

  // ------------------------------------------------------------ 生命周期

  function attach(childProc) {
    childProc.stdout.on('data', onStdout);
    childProc.stderr.on('data', onStderrChunk);

    childProc.on('error', (err) => {
      connected = false;
      if (!readySettled) {
        readySettled = true;
        readyReject?.(err);
      }
      rejectAllPending(Object.assign(new Error(`sidecar 进程错误：${err.message}`), { code: 'EPROC' }));
    });

    childProc.on('exit', (code, signal) => {
      connected = false;
      if (!readySettled) {
        readySettled = true;
        readyReject?.(new Error(`sidecar 在 ready 之前退出（code=${code}, signal=${signal}）`));
      }
      if (disposed) return;
      // 子进程都退出了，重连没有意义；后续 run 统一返回 disconnected。
      connectionFailed = true;
      rejectRuns('disconnected', `sidecar 退出（code=${code}, signal=${signal}）`);
      rejectAllPending(Object.assign(
        new Error(`sidecar 退出（code=${code}, signal=${signal}）`),
        { code: 'EEXIT' },
      ));
    });
  }

  function spawnChild() {
    readyPromise = new Promise((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    let proc;
    try {
      proc = spawnFn(nodePath, [...childArgs, childPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      readySettled = true;
      throw e;
    }
    child = proc;
    attach(proc);
  }

  async function connectNow({ initial = false } = {}) {
    const res = await request('connect', {
      host: conn.host,
      port: conn.port,
      username: conn.username,
      auth: conn.auth,
      version: conn.version,
      spawnTimeoutMs: Number.isFinite(opts.spawnTimeoutMs) ? opts.spawnTimeoutMs : 30000,
    }, connectTimeoutMs);
    if (!res.ok) {
      const e = new Error(res.error || 'connect 失败');
      e.code = 'ECONNECT';
      throw e;
    }
    connected = true;
    connectionFailed = false;
    if (initial) reconnectAttempts = 0;
    return res;
  }

  function scheduleStableReset() {
    clearTimeout(stableTimer);
    stableTimer = setTimeout(() => {
      reconnectAttempts = 0;
      stableTimer = null;
    }, stableMs);
    // 不阻塞进程退出：这只是一个“连接稳定了就清零”的计时器。
    if (stableTimer.unref) stableTimer.unref();
  }

  async function reconnectLoop() {
    let lastError = null;
    while (reconnectAttempts < reconnectMax) {
      const i = reconnectAttempts++;
      const delay = backoffMs[Math.min(i, backoffMs.length - 1)] ?? 1000 * 2 ** i;
      await sleep(delay);
      if (disposed) return;
      try {
        await connectNow({ initial: false });
        scheduleStableReset();
        return;
      } catch (e) {
        lastError = e;
        logEvents.push({ event: 'log', level: 'warn', msg: `第 ${i + 1} 次重连失败：${e.message}` });
        const c = classifyDisconnect(e.message);
        if (c.fatal) {
          connectionFailed = true;
          logEvents.push({
            event: 'log', level: 'error', msg: `不再重连：${c.hint}（${e.message}）`,
          });
          return;
        }
      }
    }
    connectionFailed = true;
    logEvents.push({
      event: 'log',
      level: 'error',
      msg: `重连 ${reconnectMax} 次都失败，后续 run 返回 disconnected：${lastError?.message ?? ''}`,
    });
    if (onLog) {
      try {
        onLog({ event: 'log', level: 'error', msg: `重连 ${reconnectMax} 次都失败` });
      } catch { /* ignore */ }
    }
  }

  function handleDisconnect(reason) {
    connected = false;
    if (disposed) return;
    rejectRuns('disconnected', `断线：${reason}`);
    if (reconnecting || connectionFailed) return;
    const c = classifyDisconnect(reason);
    if (c.fatal) {
      connectionFailed = true;
      const evt = { event: 'log', level: 'error', msg: `不重连：${c.hint} —— ${reason}` };
      logEvents.push(evt);
      if (onLog) { try { onLog(evt); } catch { /* 调用方自己的日志炸了不关我们事 */ } }
      return;
    }
    reconnecting = true;
    reconnectLoop()
      .catch(() => { /* 内部已兜底，这里只防止未处理 rejection */ })
      .finally(() => { reconnecting = false; });
  }

  async function ensureConnected() {
    if (connected) return true;
    if (disposed || connectionFailed) return false;
    if (reconnecting) {
      // 重连正在进行：等它结束，避免上层马上重试又撞上“还没连上”。
      const deadline = Date.now() + connectTimeoutMs * (reconnectMax + 1) + backoffMs.reduce((a, b) => a + b, 0);
      while (reconnecting && !disposed && Date.now() < deadline) await sleep(20);
    }
    return connected;
  }

  async function waitExit(ms) {
    if (!child || child.exitCode !== null) return true;
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child?.removeListener('exit', onExit);
        resolve(v);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(false), ms);
      child.once('exit', onExit);
    });
  }

  function resolveTimeout(actionId, args, ctx) {
    const c = ctx ?? {};
    const fromCtx = Number(c.timeoutMs);
    const fromArgs = Number(args?.timeoutMs);
    if (Number.isFinite(fromCtx) && fromCtx > 0) return fromCtx;
    if (Number.isFinite(fromArgs) && fromArgs > 0) return fromArgs;
    return DEFAULT_TIMEOUTS[actionId] ?? 60000;
  }

  // ------------------------------------------------------------ 对外接口

  const driver = {
    id: 'mineflayer',
    capabilities: ['world', 'input'],

    get connected() { return connected; },
    get connectionFailed() { return connectionFailed; },
    get child() { return child; },
    get badLines() { return badLines.slice(); },
    get stderrTail() { return stderrTail.slice(); },
    get logs() { return logEvents.slice(); },

    /**
     * spawn → 等 ready → hello → connect。任何一步失败都抛错，让上层降级 dryrun。
     */
    async init(_ctx = {}) {
      if (disposed) throw new Error('driver 已 dispose');
      if (child) return; // 幂等：重复 init 不重复 spawn
      spawnChild();

      try {
        await withTimeout(readyPromise, readyTimeoutMs, `sidecar ${readyTimeoutMs}ms 内没有 ready${stderrSuffix()}`);
      } catch (e) {
        throw new Error(`sidecar 启动失败：${e.message}${stderrSuffix()}`);
      }

      let hello;
      try {
        hello = await request('hello', { version: 1 }, controlTimeoutMs);
      } catch (e) {
        throw new Error(`sidecar hello 失败：${e.message}${stderrSuffix()}`);
      }
      if (!hello.ok) {
        throw new Error(`sidecar hello 失败：${hello.error || '未知错误'}${stderrSuffix()}`);
      }

      try {
        await connectNow({ initial: true });
      } catch (e) {
        throw new Error(`连接服务器失败（${conn.host}:${conn.port}）：${e.message}${stderrSuffix()}`);
      }
    },

    list() {
      return SUPPORTED_ACTIONS.slice();
    },

    /**
     * 世界快照（**不是** §4.1 那 6 个成员，是给 goal 层和验收用的）。
     * 走协议里的 `status`：位置 / 血 / 饿 / 背包 / 附近玩家。
     */
    async status() {
      if (disposed) return { ok: false, error: 'driver 已 dispose' };
      const ok = await ensureConnected();
      if (!ok) return { ok: false, error: '还没连上服务器' };
      try {
        const r = await request('status', {}, controlTimeoutMs);
        return r;
      } catch (e) {
        return { ok: false, error: e?.message ?? String(e) };
      }
    },

    /**
     * 发 run 并等它真的完成。超时先发 cancel，再回 timeout —— 顺序不能反，
     * 否则 timeout 回包之后子进程还在按 W 往前跑。
     */
    async run(actionId, args = {}, ctx = {}) {
      const t0 = now();
      if (disposed) {
        return { ok: false, reason: 'disposed', detail: 'driver 已 dispose', elapsedMs: 0 };
      }
      if (!SUPPORTED_ACTIONS.includes(actionId)) {
        return {
          ok: false,
          reason: 'unsupported',
          detail: `mineflayer 驱动不支持 ${actionId}（支持：${SUPPORTED_ACTIONS.join('/')}）`,
          elapsedMs: 0,
        };
      }

      const ok = await ensureConnected();
      if (!ok) {
        return failResult({
          ok: false,
          reason: 'disconnected',
          detail: connectionFailed
            ? `重连 ${reconnectMax} 次都失败，sidecar 已放弃`
            : '还没连上服务器',
          elapsedMs: now() - t0,
        });
      }

      const timeoutMs = resolveTimeout(actionId, args, ctx);
      const waitMs = timeoutMs + timeoutGraceMs;
      try {
        const res = await request('run', { action: actionId, args, timeoutMs }, waitMs, 'run');
        /**
         * 🔴 **动作自己的字段要透传**（`yaw` / `pitch` / `pitch` 等）。
         *
         * 原来这里只挑 `detail` 出来，于是 `pose` 回的 yaw/pitch 全被丢掉，
         * 上层 `syncPose()` 拿到 `{ok:true, yaw:undefined}` —— 校验一过就"以为校准好了"，
         * 实际上一个数都没拿到（2026-12-04 真机验 `face` 时踩到）。
         */
        const { id: _id, ...resRest } = res;   // id 是协议号，不让它漏进动作结果
        const out = resRest.ok
          ? { ...resRest, ok: true, elapsedMs: now() - t0 }
          : { ...resRest, ok: false, reason: resRest.reason || 'failed', elapsedMs: now() - t0 };
        if (!res.ok && res.reason === 'timeout') {
          // 子进程自己判了超时（它已经停过寻路），父进程再补一条 cancel 兜底：
          // 保证“先 cancel 再回 timeout”的顺序对上层始终成立。
          fire('cancel');
        }
        return res.ok ? out : failResult(out);
      } catch (e) {
        if (e.code === 'ETIMEDOUT') {
          fire('cancel');
          return failResult({
            ok: false,
            reason: 'timeout',
            detail: `动作 ${actionId} 超过 ${timeoutMs}ms（+${timeoutGraceMs}ms 宽限），已发 cancel`,
            elapsedMs: now() - t0,
          });
        }
        if (e.code === 'EDISCONNECTED') {
          return failResult({
            ok: false,
            reason: 'disconnected',
            detail: e.message,
            elapsedMs: now() - t0,
          });
        }
        return failResult({
          ok: false,
          reason: 'failed',
          detail: e.message,
          elapsedMs: now() - t0,
        });
      }
    },

    cancel() {
      fire('cancel');
    },

    pause() {
      fire('pause');
    },

    resume() {
      fire('resume');
    },

    /**
     * 先礼后兵：发 dispose 等 1s；子进程不走就 kill。挂着的 run 一律标 disconnected，
     * 避免上层队列永久卡住。
     */
    async dispose() {
      if (disposed) return;
      disposed = true;
      connected = false;
      clearTimeout(stableTimer);
      if (!child) return;

      try {
        await request('dispose', {}, 1000);
      } catch {
        // dispose op 自己都没在 1s 内回：不等第二个 1s，直接 kill。
        if (child.exitCode === null) {
          try { child.kill(); } catch { /* ignore */ }
        }
      }
      const exited = await waitExit(1000);
      if (!exited && child.exitCode === null) {
        try { child.kill(); } catch { /* ignore */ }
        await waitExit(500);
      }
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
      rejectAllPending(Object.assign(new Error('driver 已 dispose'), { code: 'EDISPOSED' }));
    },
  };

  return driver;
}
