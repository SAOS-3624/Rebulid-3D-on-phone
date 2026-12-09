/**
 * events-log.js — 唤醒事件的结构化记录（`events.jsonl`）。
 *
 * ## 为什么要有这个
 *
 * 唤醒之后如果只存一张 PNG、响一声，下游什么都不知道 —— 图在哪、什么时候、多大的块、
 * 是不是同一件事的第二次。这个文件就是**检测器和下游之间唯一的接口**。
 * 谁接（DSH 宿主、本地模型、自己写的小脚本）都读它，检测代码一行都不用改。
 *
 * ## 格式
 *
 * 一行一个 JSON，追加写（`.jsonl`）。**只增不改**，出问题能回溯。
 *
 * ```json
 * {"v":1,"at":"2026-11-27T20:30:12.345+08:00","sec":123.4,"sheet":"012-watch-watch.png",
 *  "cells":20,"strength":167.2,"trackId":2,"bbox":{"x":0.88,"y":0.47,"w":0.08,"h":0.25},
 *  "hsv":[47,107,98],"size":[800,450],"source":"screen"}
 * ```
 *
 * - `v`：格式版本。加字段要 +1，读的一方按版本分支。
 * - `sec`：**视频/监视时间轴上的秒**（不是墙钟），和评测脚本的口径一致。
 * - `sheet`：相对 `--out` 目录的文件名。**图可能被滚动清理掉**，读之前先判断存在。
 * - `bbox`：归一化坐标（0–1），乘 `size` 就是像素。
 *
 * ## 为什么图要滚动清理
 *
 * 一张 9 格图约 570KB，16 次/小时 → **约 220MB/天**。挂一晚上就一个 G。
 * 所以按**数量**保留最近 N 张（默认 500 ≈ 285MB），更早的删掉。
 * `events.jsonl` 不删 —— 历史记录比图便宜得多，而且能看出"那天的东西有没有变多"。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

/** 只认这个项目自己写的图，别误删用户放在同一个目录里的东西。 */
const SHEET_RE = /^\d{3,}-(watch|mid|end)-.*\.png$/;

/**
 * 文件里已经有几行。**`triggerEventSeq` 的口径就是行号（1 起）**，
 * 所以重启之后必须接着数，不能从 0 开始 —— 否则 `actions.jsonl` 指回的是别人。
 */
function countLines(file) {
  try {
    if (!existsSync(file)) return 0;
    let n = 0;
    for (const line of readFileSync(file, 'utf8').split('\n')) if (line.trim()) n += 1;
    return n;
  } catch {
    return 0;
  }
}

/**
 * @param {object} o
 * @param {string} o.dir      输出目录（`--out`）
 * @param {string} o.source   `screen` 或视频文件名
 * @param {[number,number]} o.size 处理分辨率
 */
export function createEventLog({ dir, source, size }) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'events.jsonl');
  let count = 0;
  /** 文件里的总行号：启动时从已有文件接着数，和 `triggerEventSeq` 一一对应。 */
  let seq = countLines(file);
  let bytes = 0;

  /**
   * @param {object} rec
   * @param {number} rec.sec       时间轴秒
   * @param {string} rec.sheet     图文件名（同目录）
   * @param {object} rec.bbox      归一化
   */
  function append(rec) {
    const obj = {
      v: 1,
      at: new Date().toISOString(),
      // idle = 待机冒出东西；action = 宏做完了；action_mid = 跑太久中途看一眼；
      // action_failed = 被打断。模型靠这个区分"为什么叫它"
      kind: rec.kind ?? 'idle',
      sec: +Number(rec.sec).toFixed(2),
      sheet: rec.sheet,
      cells: rec.cells ?? null,
      strength: rec.strength == null ? null : +Number(rec.strength).toFixed(1),
      trackId: rec.trackId ?? null,
      bbox: rec.bbox ?? null,
      hsv: rec.hsv ?? null,
      // 动作事件才有
      action: rec.action ?? null,
      result: rec.result ?? null,
      size: size ?? null,
      source: source ?? null,
    };
    const line = `${JSON.stringify(obj)}\n`;
    appendFileSync(file, line);
    count += 1;
    seq += 1;
    bytes += Buffer.byteLength(line);
    return obj;
  }

  /**
   * 按数量滚动删图。**只删本项目的图**，`events.jsonl` 不动。
   * @param {number} keep 保留最近多少张（0 或负数 = 不清理）
   * @returns {number} 删了几张
   */
  function prune(keep) {
    if (!(keep > 0)) return 0;
    let names;
    try {
      names = readdirSync(dir).filter((n) => SHEET_RE.test(n));
    } catch {
      return 0;
    }
    if (names.length <= keep) return 0;
    // 前缀是补零的序号，字典序 = 时间序
    names.sort();
    const drop = names.slice(0, names.length - keep);
    let n = 0;
    for (const name of drop) {
      try {
        unlinkSync(join(dir, name));
        n += 1;
      } catch { /* 被占用就算了，下次再说 */ }
    }
    return n;
  }

  /** 目录里现在有多少张图、占多少字节（给心跳用）。 */
  function usage() {
    let files = 0;
    let total = 0;
    try {
      for (const name of readdirSync(dir)) {
        if (!SHEET_RE.test(name)) continue;
        try {
          total += statSync(join(dir, name)).size;
          files += 1;
        } catch { /* 刚被删 */ }
      }
    } catch { /* 目录还没建 */ }
    return { files, mb: +(total / 1048576).toFixed(1) };
  }

  return {
    append, prune, usage,
    get file() { return file; },
    get count() { return count; },
    /** 最后写的那条在文件里的行号（1 起）。`actions.jsonl.triggerEventSeq` 用这个。 */
    get seq() { return seq; },
    get bytes() { return bytes; },
  };
}
