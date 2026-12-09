/**
 * log.js — `actions.jsonl`：每次动作一行，**指回触发它的那条事件**。
 *
 * ## 为什么必须指回去（§4.3）
 *
 * 「看到什么 → 做了什么 → 结果如何」要能串起来。`triggerEventSeq` 是 `events.jsonl`
 * 里的**行号（从 1 起）**。没有这条链，调参只能靠"感觉"；
 * 有了它，才能回答"这个动作是不是对那次唤醒的过度反应"。
 *
 * ## 格式
 *
 * ```json
 * {"v":1,"at":"2026-11-27T23:10:02.112Z","action":"goto","args":{...},
 *  "driver":"dryrun","ok":true,"elapsedMs":8,"detail":"arrived","reason":null,
 *  "simulated":true,"attempt":1,"taskId":"t3","fallbackOf":null,"triggerEventSeq":42}
 * ```
 *
 * - `v`：格式版本，加字段要 +1（和 `events.jsonl` 同一个规矩）。
 * - `simulated`：**这一行是不是干跑**。混着看的时候这是唯一的区分依据。
 * - `attempt`：同一次任务的第几次尝试；重试会多行，`taskId` 把它们归堆。
 * - 一行一个 JSON，只增不改。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const LOG_VERSION = 1;

/**
 * @param {object} [opts]
 * @param {string} [opts.dir]   默认 `out/actions`
 * @param {string} [opts.file]  默认 `actions.jsonl`
 */
export function createActionLog(opts = {}) {
  const dir = opts.dir ?? 'out/actions';
  const name = opts.file ?? 'actions.jsonl';
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  let count = 0;
  const errors = [];

  /**
   * @param {object} rec
   * @param {string} rec.action
   * @param {object} [rec.args]
   * @param {string} [rec.driver]
   * @param {boolean} [rec.ok]
   * @param {number} [rec.elapsedMs]
   * @param {string|null} [rec.detail]
   * @param {string|null} [rec.reason]
   * @param {number|null} [rec.triggerEventSeq]
   */
  function append(rec = {}) {
    const obj = {
      v: LOG_VERSION,
      at: new Date().toISOString(),
      action: rec.action ?? 'unknown',
      args: rec.args ?? {},
      driver: rec.driver ?? 'unknown',
      ok: rec.ok === true,
      elapsedMs: Math.round(Number(rec.elapsedMs) || 0),
      detail: rec.detail ?? null,
      reason: rec.reason ?? null,
      simulated: rec.simulated !== false,
      attempt: Number(rec.attempt ?? 1),
      taskId: rec.taskId ?? null,
      fallbackOf: rec.fallbackOf ?? null,
      triggerEventSeq: rec.triggerEventSeq ?? null,
      // 谁选的这个动作：scripted / llm / 直接调用（null）
      decidedBy: rec.decidedBy ?? null,
      // 模型失败退回确定性规则时，记下为什么
      fallbackReason: rec.fallbackReason ?? null,
      // 模型说它看到了什么（调'它到底看懂没有'就看这一栏）
      saw: rec.saw ?? null,
      // false = 这一帧没图，模型只看到文字（瞎猜）
      vision: rec.vision === true,
    };
    const line = `${JSON.stringify(obj)}\n`;
    try {
      appendFileSync(path, line);
    } catch (e) {
      // 写不进去不抛给动作层，但要留下痕迹（stats 里能看到）
      errors.push(e?.message ?? String(e));
      return null;
    }
    count += 1;
    return obj;
  }

  /** 最后 n 条（坏行跳过——历史文件被手改过也不该让下游崩）。 */
  function readTail(n = 20) {
    if (!existsSync(path)) return [];
    const out = [];
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try { out.push(JSON.parse(s)); } catch { /* 坏行跳过 */ }
    }
    return out.slice(-Math.max(0, n));
  }

  return {
    append,
    readTail,
    get file() { return path; },
    get count() { return count; },
    get errors() { return errors.slice(); },
  };
}

/**
 * 读 jsonl 的最后 n 条，带**行号**（1 起）。
 * 行号就是 `triggerEventSeq` 的口径 —— 和 `createEventLog().append()` 的追加顺序一致。
 */
export function readJsonlWithSeq(path, n = 20) {
  if (!existsSync(path)) return [];
  const out = [];
  const lines = readFileSync(path, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const s = lines[i].trim();
    if (!s) continue;
    try { out.push({ seq: i + 1, rec: JSON.parse(s) }); } catch { /* 坏行跳过，但行号照算 */ }
  }
  return out.slice(-Math.max(0, n));
}
