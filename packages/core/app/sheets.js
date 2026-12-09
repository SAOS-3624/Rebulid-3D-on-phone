/**
 * app/sheets.js — "一张图落到磁盘 + 写一行事件 + 交给动作层"这一整段。
 *
 * ## 为什么从 `apps/mc-now/main.mjs` 里搬出来
 *
 * 这段原来是 55 行的一个闭包，藏在一个 500 行的 `main()` 中间，用了 7 个外部变量
 * （`seq` / `sheets` / `eventLog` / `runner` / `notifier` / `a.quiet` / `outDir`）。
 * 改一个日志字段要往上翻两百行确认 `runner` 是不是已经赋值了 —— 这就是那股"屎山味"。
 *
 * 现在它是**一个对象**，依赖全部从构造参数进来，`runner` 用 `getRunner()` 拿
 * （因为它比这里晚创建，直接传值会永远是 null —— 这个坑原代码是靠闭包侥幸躲过的）。
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * @param {object} o
 * @param {string} o.outDir            图写哪儿
 * @param {object} o.eventLog          `createEventLog()` 的返回值
 * @param {() => object|null} o.getRunner 动作层（可能还没创建）
 * @param {object} [o.notifier]        提示音
 * @param {boolean} [o.quiet]
 * @param {number} [o.keepFrames]      目录里最多留多少张（0=不清理）
 * @param {(line:string)=>void} [o.log]
 * @param {(info:object)=>void} [o.onSheet] 每写一张回调一次（给外部记账/manifest）
 */
export function createSheetWriter(o) {
  const {
    outDir, eventLog, getRunner, notifier = null, quiet = false, keepFrames = 0,
  } = o;
  const log = typeof o.log === 'function' ? o.log : (line) => process.stdout.write(`${line}\n`);
  const onSheet = typeof o.onSheet === 'function' ? o.onSheet : null;

  let seq = 0;
  let lastAt = 0;
  const sheets = [];

  /**
   * 三种图都走这里：
   * - `idle`：待机时画面冒出东西（3 格，响一声）
   * - `action`：一个动作做完了（带动作名和结果）—— **这张必须给 AI**，
   *   否则它不知道自己刚做完的事成没成
   * - `action_failed`：动作被打断/失败
   */
  function write(sheet, prefix, ev = null, meta = null) {
    if (!sheet) return null;
    seq += 1;
    lastAt = Date.now();
    const name = `${String(seq).padStart(3, '0')}-${prefix}-${sheet.label.replace(/[^\w.-]+/g, '_')}.png`;
    writeFileSync(join(outDir, name), sheet.png);

    const rec = {
      file: name,
      label: sheet.label,
      outcome: sheet.outcome,
      t0: +sheet.t0.toFixed(2),
      t1: +sheet.t1.toFixed(2),
      sourceFrames: sheet.frames,
      cells: sheet.cells,
      bytes: sheet.png.length,
      picks: sheet.picks,
    };
    sheets.push(rec);

    const kind = sheet.outcome === 'event'
      ? 'idle'
      : (sheet.outcome === 'aborted'
        ? 'action_failed'
        : (prefix === 'mid' ? 'action_mid' : 'action'));

    const row = eventLog.append({
      kind,
      sec: sheet.t1 ?? 0,
      sheet: name,
      cells: ev?.cells ?? sheet.cells ?? null,
      strength: ev?.strength ?? null,
      trackId: ev?.trackId ?? null,
      bbox: ev ? { x: +ev.x.toFixed(4), y: +ev.y.toFixed(4), w: +ev.w.toFixed(4), h: +ev.h.toFixed(4) } : null,
      hsv: ev?.hsv ? ev.hsv.map((v) => Math.round(v)) : null,
      // 动作窗口才有：这是哪个动作、成没成、用了多久
      action: meta?.actionId ?? null,
      result: meta ? { ok: meta.ok !== false, reason: meta.reason ?? null, ms: meta.ms ?? null } : null,
    });

    // 动作层：**同步返回**，执行在后台队列里 —— 抓帧循环一秒都不能等它。
    // eventLog.seq 是这条在 events.jsonl 里的行号，actions.jsonl 靠它指回来。
    const runner = getRunner?.() ?? null;
    let picked = null;
    if (runner) {
      try {
        picked = runner.handleEvent(row, eventLog.seq);
      } catch (e) {
        picked = { reason: 'runner_error', detail: e?.message ?? String(e) };
      }
    }
    if (picked?.queued && !quiet) {
      log(`  🎮 ${picked.actionId} ← seq=${eventLog.seq} · ${picked.why}（dry-run）`);
    } else if (picked?.reason === 'runner_error' && !quiet) {
      log(`  ⚠️  动作层出错（已跳过）：${picked.detail}`);
    }

    // 每条都滚：一次 readdir 最多几百个名字，一小时 14 次，贵不到哪去；
    // 反过来"每 20 条滚一次"会让小规模运行永远不清理（实测 --keep-frames 2 根本不触发）
    eventLog.prune(keepFrames);

    // 提示音只在待机叫：动作完成的图是给 AI 的，不该一直叮
    if (kind === 'idle') notifier?.event?.();
    if (!quiet) {
      const mark = kind === 'idle' ? '🔔 ' : '▸ ';
      log(`  ${mark}${name}  ${sheet.width}×${sheet.height}  ${sheet.cells} 格  `
        + `${(sheet.png.length / 1024).toFixed(0)}KB  ${sheet.picks.map((p) => p.role[0]).join('')}`);
    }

    if (onSheet) {
      try { onSheet({ rec, kind, picked }); } catch { /* 记账回调不许带崩出图 */ }
    }
    return { rec, kind, picked };
  }

  return {
    write,
    get seq() { return seq; },
    /** 最后一张图是什么时候写的（毫秒）。空闲唤醒靠它判"多久没叫醒 AI 了"。 */
    get lastAt() { return lastAt; },
    get sheets() { return sheets; },
  };
}
