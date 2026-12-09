/**
 * observe/logs.mjs — 三份日志的读写（`events.jsonl` / `actions.jsonl` / `state.jsonl`）。
 *
 * ## 为什么观测要写进同一个目录、并且带 `seq`
 *
 * 以前 `ai-state` 是**单独一个进程**：它知道它看见了什么，日志不知道日志看见了什么。
 * 事后想看"第 430 条事件发生的时候它离树多远"，只能靠两边的时间戳手工对齐。
 *
 * 现在三份日志在同一个目录、同一套 `at`（ISO，毫秒）、外加两个连接键：
 *
 * ```
 * events.jsonl   第 N 行  ←── actions.jsonl.triggerEventSeq = N
 *                     ↑
 *                state.jsonl.eventSeq = N        （采样时"最近一条事件是第几条"）
 * state.jsonl    自己也有 seq（行号），便于"第 37 拍和第 38 拍之间发生了什么"
 * ```
 *
 * ## 一句话读三份日志
 *
 * ```js
 * import { readRun } from './logs.mjs';   // 本文件；从仓库根引用见 apps/mc-now/observe/logs.mjs
 * const run = readRun('runs/chop-20261204-160000');
 * run.states   // [{seq, at, ok, pos, aim, ...}]
 * run.events   // [{seq, at, kind, action, ...}]
 * run.actions  // [{at, action, ok, detail, ...}]
 * ```
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const STATE_VERSION = 1;

/**
 * 读一个 `.jsonl`，**带行号（1 起）**。坏行跳过，但行号照算 ——
 * 行号就是 `triggerEventSeq` / `eventSeq` 的口径，不能因为一行坏了就整体错位。
 *
 * @param {string} path
 * @returns {Array<{seq:number, rec:object}>}
 */
export function readJsonl(path) {
  if (!existsSync(path)) return [];
  const out = [];
  const lines = readFileSync(path, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const s = lines[i].trim();
    if (!s) continue;
    try {
      const rec = JSON.parse(s);
      if (rec && typeof rec === 'object') out.push({ seq: i + 1, rec });
    } catch { /* 坏行：跳过，但行号照算 */ }
  }
  return out;
}

/**
 * `state.jsonl` 的写入端。
 *
 * 只做两件事：追加一行、记住"我写了第几条"。字段**原样落盘**（不做裁剪）——
 * 这一层的意义就是"事后能查"，裁掉的字段以后就是查不到的证据。
 *
 * @param {object} o
 * @param {string} o.dir 和 `events.jsonl` / `actions.jsonl` 同一个目录
 */
export function createStateLog({ dir }) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'state.jsonl');
  let seq = 0;
  const errors = [];

  /**
   * @param {object} s `snapshot()` 的返回
   * @param {object} [extra] 额外挂的东西（`why` 采样原因 / `eventSeq` / `action`）
   */
  function append(s, extra = {}) {
    seq += 1;
    const obj = {
      v: STATE_VERSION,
      seq,
      at: new Date(s?.t ?? Date.now()).toISOString(),
      ...extra,
      ...s,
    };
    try {
      appendFileSync(file, `${JSON.stringify(obj)}\n`);
    } catch (e) {
      errors.push(e?.message ?? String(e));
      seq -= 1;
      return null;
    }
    return obj;
  }

  return {
    append,
    get file() { return file; },
    get seq() { return seq; },
    get errors() { return errors.slice(); },
  };
}

/**
 * 读一整轮（`report.json` 所在目录的三份日志）。
 *
 * 文件不存在就是空数组，**不抛** —— 少了哪份日志本身就是要报出来的结论
 * （例如"没有 state.jsonl"= 这轮观测根本没接上）。
 *
 * @param {string} dir
 * @returns {{dir:string, states:object[], events:object[], actions:object[], manifest:object|null}}
 */
export function readRun(dir) {
  const states = readJsonl(join(dir, 'state.jsonl')).map((x) => x.rec);
  const events = readJsonl(join(dir, 'events.jsonl')).map((x) => ({ ...x.rec, seq: x.seq }));
  // actions.jsonl 自带字段但没有行号，补上以便和 events 对应
  const actions = readJsonl(join(dir, 'actions.jsonl')).map((x) => ({ ...x.rec, seq: x.seq }));
  let manifest = null;
  try {
    const p = join(dir, 'manifest.json');
    if (existsSync(p)) manifest = JSON.parse(readFileSync(p, 'utf8'));
  } catch { /* 没有就没有 */ }
  return { dir, states, events, actions, manifest };
}
