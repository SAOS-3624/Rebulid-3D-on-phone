/**
 * keyboard/index.js — 真键鼠 driver（P1）。**这是本项目里唯一会动你电脑的东西。**
 *
 * ## 四道闸，缺一个都不许注入
 *
 * 1. `windowTitle` 白名单：没配就一步都不走（`no_whitelist`，fail closed）。
 * 2. 动作开始前查一次前台窗口；运行中每 `focusPollMs` 再查一次，**焦点一变立刻松键 + cancel**。
 * 3. 每次注入都过 rate 闸（在 queue 那边，`injectMinGapMs` / `injectMaxPerSec`）。
 * 4. 任何退出路径（正常/取消/暂停/异常/宿主进程死）都 `releaseAll` —— 按住 W 不松手是这类工具的头号事故。
 *
 * ## 完成判定
 *
 * `key_press` 等键真的弹起来才 ok；`key_hold` 等按住的时间走完；`type_text` 等每一块都真发出去。
 * 不是"发出指令就返回成功"。
 *
 * ## 为什么文本要切块
 *
 * 一次灌 200 个字 = 200 个 SendInput 包，中途没法取消。切 `typeChunkChars` 一块，
 * 块之间可以插 cancel / 焦点检查。代价是 `typeChunkGapMs` 的等待。
 */

import { resolveParams } from '../../../../packages/core/params.js';
import { parseKey, parseCombo } from './keys.js';
import { spawnHost } from './host.js';

const BUTTON_FLAGS = {
  left: { down: 0x0002, up: 0x0004 },
  right: { down: 0x0008, up: 0x0010 },
  middle: { down: 0x0020, up: 0x0040 },
};

const DEFAULT_ACTIONS = ['key_press', 'key_hold', 'combo', 'click', 'move_mouse', 'type_text', 'stop'];

/** 白名单可以是字符串（当正则）/ 正则 / 正则数组。 */
function normalizeTitle(v) {
  if (!v) return null;
  const list = Array.isArray(v) ? v : [v];
  const out = [];
  for (const item of list) {
    if (item instanceof RegExp) out.push(item);
    else if (typeof item === 'string' && item.trim()) {
      try { out.push(new RegExp(item, 'i')); } catch { out.push(new RegExp(item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')); }
    }
  }
  return out.length ? out : null;
}

/** Windows 里换行是 CR；直接发 LF 在记事本里不一定换行。 */
function normalizeNewlines(s) {
  return String(s).replace(/\r\n/g, '\r').replace(/\n/g, '\r');
}

/**
 * @param {object} [opts]
 * @param {string|RegExp|Array} [opts.windowTitle] 白名单（**不配 = 不注入**）
 * @param {object} [opts.host]       注入 host（测试用）
 * @param {object} [opts.hostOptions] 传给 spawnHost
 * @param {object} [opts.params]     `resolveParams().values.action`
 * @param {string[]} [opts.actions]  list() 报的动作
 */
export function createDriver(opts = {}) {
  const p = opts.params ?? resolveParams().values.action;
  // **懒启动**：只 createDriver 不该拉起子进程（否则试配置/跑单测会留一堆进程）。
  // 第一次 run() 或 init() 才 spawn。
  let hostRef = opts.host ?? null;
  const getHost = () => { if (!hostRef) hostRef = spawnHost(opts.hostOptions ?? {}); return hostRef; };
  const titles = normalizeTitle(opts.windowTitle);
  const actions = Array.isArray(opts.actions) ? opts.actions.slice() : DEFAULT_ACTIONS;
  // 扫描码：游戏认（DirectInput），普通程序用虚拟键码更稳。默认扫描码，自测/记事本可关。
  const useScan = opts.scanCodes !== false;

  let gen = 0;
  let paused = false;
  let disposed = false;
  let injectCount = 0;
  let lastForeground = null;
  /** 懒初始化：队列不会帮我调 init()，第一次 run 自己把宿主拉起来（只拉一次）。 */
  let initPromise = null;

  const match = (title) => !!titles && titles.some((re) => re.test(String(title ?? '')));

  /** 可被 cancel 打断的等待。返回 false = 被打断了。 */
  function sleeper(my) {
    return (ms) => new Promise((resolve) => {
      const t0 = Date.now();
      const tick = () => {
        if (my !== gen || disposed) return resolve(false);
        const left = ms - (Date.now() - t0);
        if (left <= 0) return resolve(true);
        setTimeout(tick, Math.min(15, Math.max(1, left)));
      };
      tick();
    });
  }

  async function foreground() {
    const r = await getHost().send({ op: 'foreground' }, { timeoutMs: 2000 });
    if (r?.ok) lastForeground = { title: r.title, pid: r.pid, hwnd: r.hwnd };
    return r;
  }

  async function inject(op, timeoutMs = 5000) {
    const r = await getHost().send(op, { timeoutMs });
    if (r?.ok) injectCount += 1;
    return r;
  }

  async function releaseAll() {
    try { await getHost().send({ op: 'releaseAll' }, { timeoutMs: 2000 }); } catch { /* 尽力而为 */ }
  }

  /**
   * 立刻刹车：作废当前 run（gen+1），并**同步发一条** releaseAll。
   * 注意这里不 await —— 调用点可能在 interval 回调里，await 会拖慢下一拍。
   */
  function cancelRun(reason = 'user_cancel') {
    gen += 1;
    // 只在宿主已经起来时发松手；为了取消一个还没开始的 run 去 spawn 一个进程是反的
    if (hostRef) {
      try { hostRef.send({ op: 'releaseAll' }, { timeoutMs: 1500 }); } catch { /* ignore */ }
    }
    return reason;
  }

  /** 各动作的"真的做完"判定。 */
  async function exec(actionId, args, ctx) {
    const { aborted, sleep } = ctx;

    if (actionId === 'type_text') {
      const text = normalizeNewlines(args.text ?? '');
      if (!text) return { ok: true, detail: '空文本，什么都没发' };
      if (text.length > 200) return { ok: false, reason: 'failed', detail: '文本超过 200 字（目录上限）' };
      const size = Math.max(1, Number(p.typeChunkChars) || 16);
      for (let i = 0; i < text.length; i += size) {
        if (aborted()) return { ok: false, reason: 'cancelled', detail: '输入被取消（已发部分）' };
        const chunk = text.slice(i, i + size);
        const r = await inject({ op: 'type', text: chunk, spinMs: Number(p.typeCharSpinMs ?? 4) });
        if (!r.ok) return { ok: false, reason: 'failed', detail: r.error ?? 'type 失败' };
        if (i + size < text.length) {
          const alive = await sleep(p.typeChunkGapMs ?? 8);
          if (!alive) return { ok: false, reason: 'cancelled', detail: '输入被取消（已发部分）' };
        }
      }
      return { ok: true, detail: `输入 ${text.length} 字` };
    }

    if (actionId === 'key_press') {
      const k = parseKey(args.key);
      if (!k) return { ok: false, reason: 'failed', detail: `不认识的键：${args.key}` };
      const times = Math.max(1, Math.min(20, Number(args.times) || 1));
      for (let i = 0; i < times; i += 1) {
        if (aborted()) return { ok: false, reason: 'cancelled', detail: '按键被取消' };
        const d = await inject({ op: 'key', vk: k.vk, down: true, scan: useScan });
        await sleep(p.injectGapMs ?? 8);
        const u = await inject({ op: 'key', vk: k.vk, down: false, scan: useScan });
        if (!d.ok || !u.ok) return { ok: false, reason: 'failed', detail: d.error ?? u.error ?? '按键失败' };
        if (i + 1 < times) await sleep(p.injectGapMs ?? 8);
      }
      return { ok: true, detail: `按了 ${k.name} × ${times}` };
    }

    if (actionId === 'combo') {
      const keys = parseCombo(args.keys ?? args.combo ?? '');
      if (!keys) return { ok: false, reason: 'failed', detail: `组合键看不懂：${args.keys ?? args.combo}` };
      const downed = [];
      try {
        for (const k of keys) {
          if (aborted()) return { ok: false, reason: 'cancelled', detail: '组合键被取消' };
          const r = await inject({ op: 'key', vk: k.vk, down: true, scan: useScan });
          if (!r.ok) return { ok: false, reason: 'failed', detail: r.error ?? '按下失败' };
          downed.push(k);
          await sleep(p.injectGapMs ?? 8);
        }
        return { ok: true, detail: `按了 ${args.keys ?? args.combo}` };
      } finally {
        // 逆序松开：先放主键，再放修饰键（Ctrl 先松会让 A 变成"a"）
        for (const k of downed.reverse()) {
          try { await inject({ op: 'key', vk: k.vk, down: false, scan: useScan }); } catch { /* 松手尽力而为 */ }
        }
      }
    }

    if (actionId === 'key_hold') {
      const k = parseKey(args.key);
      if (!k) return { ok: false, reason: 'failed', detail: `不认识的键：${args.key}` };
      const ms = Math.max(30, Math.min(10000, Number(args.ms) || 500));
      const d = await inject({ op: 'key', vk: k.vk, down: true, scan: useScan });
      if (!d.ok) return { ok: false, reason: 'failed', detail: d.error ?? '按下失败' };
      try {
        const alive = await sleep(ms);
        // 被取消也要先松手，再返回
        if (!alive) return { ok: false, reason: 'cancelled', detail: `按住 ${k.name} 被取消（已松手）` };
      } finally {
        await inject({ op: 'key', vk: k.vk, down: false, scan: useScan });
      }
      return { ok: true, detail: `按住 ${k.name} ${ms}ms` };
    }

    if (actionId === 'click') {
      const btn = BUTTON_FLAGS[String(args.button ?? 'left')];
      if (!btn) return { ok: false, reason: 'failed', detail: `未知按键：${args.button}` };
      const times = Math.max(1, Math.min(10, Number(args.times) || 1));
      for (let i = 0; i < times; i += 1) {
        if (aborted()) return { ok: false, reason: 'cancelled', detail: '点击被取消' };
        const d = await inject({ op: 'mouse', dx: 0, dy: 0, data: 0, flags: btn.down });
        await sleep(p.injectGapMs ?? 8);
        const u = await inject({ op: 'mouse', dx: 0, dy: 0, data: 0, flags: btn.up });
        if (!d.ok || !u.ok) return { ok: false, reason: 'failed', detail: d.error ?? u.error ?? '点击失败' };
        if (i + 1 < times) await sleep(p.injectGapMs ?? 8);
      }
      return { ok: true, detail: `点了 ${args.button ?? 'left'} × ${times}` };
    }

    if (actionId === 'move_mouse') {
      const dx = Math.max(-2000, Math.min(2000, Math.round(Number(args.dx) || 0)));
      const dy = Math.max(-2000, Math.min(2000, Math.round(Number(args.dy) || 0)));
      const r = await inject({ op: 'mouse', dx, dy, data: 0, flags: 0x0001 });
      if (!r.ok) return { ok: false, reason: 'failed', detail: r.error ?? '移动失败' };
      return { ok: true, detail: `移动 ${dx},${dy}` };
    }

    if (actionId === 'stop') {
      await releaseAll();
      return { ok: true, detail: '已松开所有键' };
    }

    return { ok: false, reason: 'unsupported_action', detail: `keyboard 不支持 ${actionId}` };
  }

  async function ensureInit() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const ready = await getHost().waitReady(opts.readyTimeoutMs ?? 20000);
      if (!ready) {
        const err = getHost().stderrTail?.join(' | ').slice(0, 400) ?? '';
        throw new Error(`键盘宿主没起来（${getHost().exitInfo ? JSON.stringify(getHost().exitInfo) : '超时'}）${err ? `：${err}` : ''}`);
      }
      const ping = await getHost().send({ op: 'ping' }, { timeoutMs: 3000 });
      if (!ping?.ok) throw new Error(`键盘宿主 ping 失败：${ping?.error ?? '无回包'}`);
      return true;
    })();
    // 失败要让下一次 run 能重试，不能把 rejected promise 永久缓存
    initPromise.catch(() => { initPromise = null; });
    return initPromise;
  }

  return {
    id: 'keyboard',
    capabilities: ['input'],
    /** 真实注入了多少次（不是"调了几次 run"）。 */
    get injected() { return injectCount; },
    get lastForeground() { return lastForeground ? { ...lastForeground } : null; },
    get whitelist() { return titles ? titles.map(String) : null; },
    get paused() { return paused; },

    async init() { return ensureInit(); },

    list() { return actions.slice(); },

    /**
     * @param {string} actionId
     * @param {object} args
     * @param {{dryRun?:boolean}} [ctx]
     */
    async run(actionId, args = {}, ctx = {}) {
      const t0 = Date.now();
      const my = ++gen;
      const aborted = () => my !== gen || disposed;
      const sleep = sleeper(my);
      const done = (r) => ({ ...r, elapsedMs: Date.now() - t0, driver: 'keyboard' });

      if (disposed) return done({ ok: false, reason: 'failed', detail: 'driver 已销毁' });

      /**
       * 🔴 **dry-run 一个键都不按。**
       *
       * 这里原来写的是"上层已经保证不会在 dry-run 时调到这里"—— 那个保证不存在：
       * 队列在 safety `simulate` 模式下是放行的，所以 dry-run 照样会调进来。
       * 判据必须落在驱动自己身上，不然"演练"就是一句空话。
       */
      if (ctx.dryRun === true) {
        return done({
          ok: true, simulated: true, dryRun: true,
          detail: `dry-run：没有真的发 ${actionId}（一个键都没按）`,
        });
      }

      // stop 永远放行：这是刹车，不能被白名单拦住
      if (actionId === 'stop') return done(await exec(actionId, args, { aborted, sleep }));

      try {
        await ensureInit();
      } catch (e) {
        return done({ ok: false, reason: 'failed', detail: e?.message ?? String(e) });
      }

      if (!titles) {
        return done({ ok: false, reason: 'no_whitelist', detail: '没有配置窗口白名单，拒绝注入（fail closed）' });
      }
      if (paused) {
        return done({ ok: false, reason: 'cancelled', detail: '暂停中，不发任何输入' });
      }

      const fg = await foreground();
      if (!fg?.ok) return done({ ok: false, reason: 'failed', detail: fg?.error ?? '查不到前台窗口' });
      if (!match(fg.title)) {
        return done({ ok: false, reason: 'focus_lost', detail: `前台是「${fg.title}」，不在白名单（${titles.join(' | ')}）` });
      }

      // 运行中盯焦点：切走就松键 + 取消（P1 判据：≤100ms）
      let focusLost = null;
      const monitor = setInterval(() => {
        foreground().then((cur) => {
          if (cur?.ok && !match(cur.title) && !focusLost) {
            focusLost = cur.title;
            cancelRun('focus_lost');
          }
        }).catch(() => { /* 查不到就下一拍再查 */ });
      }, Math.max(20, Number(p.focusPollMs) || 50));
      if (typeof monitor.unref === 'function') monitor.unref();

      try {
        const r = await exec(actionId, args, { aborted, sleep });
        if (!r.ok && r.reason === 'cancelled' && focusLost) {
          return done({ ok: false, reason: 'focus_lost', detail: `焦点跑到了「${focusLost}」，已松键` });
        }
        return done(r);
      } catch (e) {
        return done({ ok: false, reason: 'failed', detail: e?.message ?? String(e) });
      } finally {
        clearInterval(monitor);
        // 不管成功失败，都不许留着按下的键
        await releaseAll();
      }
    },

    cancel(reason = 'user_cancel') {
      return cancelRun(reason);
    },

    pause() {
      paused = true;
      // 暂停 = 立刻松手。"暂停了但 W 还按着"不是暂停。
      try { getHost().send({ op: 'releaseAll' }, { timeoutMs: 1500 }); } catch { /* ignore */ }
    },

    resume() { paused = false; },

    async dispose() {
      disposed = true;
      gen += 1;
      // 没起过宿主就别为了"松手"再起一个
      if (!hostRef) return;
      try { await hostRef.send({ op: 'releaseAll' }, { timeoutMs: 1500 }); } catch { /* ignore */ }
      await hostRef.close();
    },
  };
}
