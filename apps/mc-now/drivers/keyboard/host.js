/**
 * host.js — 跟 `host.ps1` 说话的客户端（一行一个 JSON）。
 *
 * 三件事：**发请求按 id 配对**、**收被动事件（ready / 断开）**、**死掉时把所有等待者叫醒**。
 *
 * 为什么不用 `execFile`/`spawnSync` 每次起一个进程：一次 600ms，游戏里没法用；
 * 而且 `spawnSync` 会卡住事件循环（本项目踩过，卡 0.7 秒）。这里只 `spawn` 一次，之后走管道。
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const HOST_SCRIPT = fileURLToPath(new URL('./host.ps1', import.meta.url));

/**
 * @param {object} [opts]
 * @param {string} [opts.psPath]      默认 `powershell.exe`
 * @param {string} [opts.scriptPath]  默认同目录的 host.ps1
 * @param {Function} [opts.spawnFn]   测试注入
 * @param {object} [opts.env]
 * @param {number} [opts.requestTimeoutMs]
 */
export function spawnHost(opts = {}) {
  const psPath = opts.psPath ?? (process.platform === 'win32' ? 'powershell.exe' : 'pwsh');
  const scriptPath = opts.scriptPath ?? HOST_SCRIPT;
  const spawnFn = opts.spawnFn ?? spawn;
  const defaultTimeout = opts.requestTimeoutMs ?? 10000;

  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath];
  const child = spawnFn(psPath, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: opts.env ?? process.env,
  });

  let buf = '';
  let seq = 0;
  let ready = false;
  let exited = false;
  let exitInfo = null;
  let badLines = 0;
  const pending = new Map();
  const listeners = new Set();
  const stderrTail = [];
  const readyWaiters = new Set();

  function emit(msg) {
    for (const fn of listeners) {
      try { fn(msg); } catch { /* 订阅者炸了不许带崩管道 */ }
    }
  }

  function flushReady() {
    ready = true;
    for (const fn of readyWaiters) fn();
    readyWaiters.clear();
  }

  child.stdout?.setEncoding?.('utf8');
  child.stdout?.on('data', (chunk) => {
    buf += chunk;
    for (;;) {
      const i = buf.indexOf('\n');
      if (i < 0) break;
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        badLines += 1;              // 坏行跳过，不让一行脏数据打断整个会话
        continue;
      }
      if (msg.event) {
        if (msg.event === 'ready') flushReady();
        emit(msg);
        continue;
      }
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        clearTimeout(p.timer);
        p.resolve(msg);
      }
    }
  });

  child.stderr?.setEncoding?.('utf8');
  child.stderr?.on('data', (d) => {
    stderrTail.push(String(d).trim());
    while (stderrTail.length > 20) stderrTail.shift();
  });

  child.on('error', (e) => {
    exited = true;
    exitInfo = { error: e?.message ?? String(e) };
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.resolve({ id, ok: false, error: exitInfo.error });
    }
    pending.clear();
    // 起不来也要把等 ready 的人叫醒，否则 init() 会挂到超时
    for (const fn of readyWaiters) fn();
    readyWaiters.clear();
  });

  child.on('exit', (code, signal) => {
    exited = true;
    exitInfo = { code, signal };
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.resolve({ id, ok: false, error: `host 已退出（code=${code}）` });
    }
    pending.clear();
    for (const fn of readyWaiters) fn();
    readyWaiters.clear();
  });

  /** 等 `{event:'ready'}`；超时返回 false（不抛，调用方决定）。 */
  function waitReady(timeoutMs = 15000) {
    if (ready) return Promise.resolve(true);
    if (exited) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { readyWaiters.delete(onReady); resolve(false); }, timeoutMs);
      function onReady() { clearTimeout(timer); resolve(ready); }
      readyWaiters.add(onReady);
    });
  }

  /**
   * 发一条请求，等它的回包。
   * @param {object} op  至少要有 `op`
   * @param {{timeoutMs?:number}} [o]
   * @returns {Promise<{ok:boolean, id?:number, error?:string}>}
   */
  function send(op, o = {}) {
    if (exited) return Promise.resolve({ ok: false, error: exitInfo?.error ?? 'host 已退出' });
    if (!child.stdin || child.stdin.destroyed) return Promise.resolve({ ok: false, error: 'stdin 已关闭' });

    const id = ++seq;
    const timeoutMs = o.timeoutMs ?? defaultTimeout;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) resolve({ id, ok: false, error: `host 超时（${timeoutMs}ms 没回）` });
      }, timeoutMs);
      pending.set(id, { resolve, timer });
      try {
        child.stdin.write(`${JSON.stringify({ id, ...op })}\n`);
      } catch (e) {
        pending.delete(id);
        clearTimeout(timer);
        resolve({ id, ok: false, error: e?.message ?? String(e) });
      }
    });
  }

  /** 被动事件订阅（`ready` / 连接状态之类）。返回取消订阅函数。 */
  function on(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  /** 优雅关：先发 exit，1 秒不走就 kill。**关之前会松键**（host 侧 finally 也有一道）。 */
  async function close() {
    if (exited) return;
    try { await send({ op: 'exit' }, { timeoutMs: 1000 }); } catch { /* ignore */ }
    if (exited) return;
    await new Promise((r) => setTimeout(r, 200));
    if (!exited) { try { child.kill(); } catch { /* ignore */ } }
  }

  return {
    child,
    send,
    on,
    waitReady,
    close,
    get ready() { return ready; },
    get exited() { return exited; },
    get exitInfo() { return exitInfo; },
    get badLines() { return badLines; },
    get stderrTail() { return stderrTail.slice(); },
    get alive() { return !exited; },
  };
}
