#!/usr/bin/env node
/**
 * tail-events.mjs — 读 `events.jsonl`，把唤醒记录打成一张表。
 *
 * 这个脚本存在的意义：**它同时是"下游怎么接"的示例**。
 * 检测器只保证写这个文件，谁来读都行 —— DSH 宿主、本地模型、还是你自己写的小脚本。
 *
 * 用法：
 *   node scripts/tail-events.mjs --dir out/watch             看最近 20 条
 *   node scripts/tail-events.mjs --dir out/watch --last 50
 *   node scripts/tail-events.mjs --dir out/watch --follow    盯着看（新的立刻打出来）
 */

import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

function parseArgs(argv) {
  const a = { dir: 'out/watch', last: 20, follow: false };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--dir') a.dir = argv[++i];
    else if (k === '--last') a.last = Number(argv[++i]);
    else if (k === '--follow') a.follow = true;
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new Error(`不认识的参数：${k}`);
  }
  return a;
}

const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);

function fmt(rec) {
  const t = new Date(rec.at);
  const hh = `${padL(t.getHours(), 2)}:${padL(t.getMinutes(), 2)}:${padL(t.getSeconds(), 2)}`;
  const b = rec.bbox ?? {};
  const box = b.x == null ? '—' : `${b.x.toFixed(2)},${b.y.toFixed(2)} ${b.w.toFixed(2)}×${b.h.toFixed(2)}`;
  return `${hh}  ${padL(rec.sec?.toFixed(1) ?? '—', 8)}s  ${padL(rec.cells ?? '—', 3)} 格  `
    + `${padL(rec.strength ?? '—', 6)}  ${pad(box, 22)}  ${pad(rec.sheet ?? '—', 26)}`;
}

function readAll(file) {
  if (!existsSync(file)) return { rows: [], text: '' };
  const text = readFileSync(file, 'utf8');
  const rows = [];
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { rows.push(JSON.parse(s)); } catch { /* 半行（正在写）就跳过 */ }
  }
  return { rows, text };
}

function header() {
  console.log(`${pad('墙钟', 8)}  ${padL('时间轴', 9)}  ${padL('面积', 5)}  ${padL('强度', 6)}  ${pad('位置 / 尺寸（归一化）', 22)}  图`);
}

function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help) {
    console.log('用法：node scripts/tail-events.mjs --dir out/watch [--last 20] [--follow]');
    return;
  }
  const file = join(resolve(a.dir), 'events.jsonl');
  if (!existsSync(file)) {
    console.log(`没有 ${file}\n先跑一次待机监视（双击 待机监视.cmd 或 node apps/mc-now/main.mjs --screen --watch）。`);
    return;
  }

  const { rows, text } = readAll(file);
  const tail = rows.slice(Math.max(0, rows.length - a.last));
  console.log(`共 ${rows.length} 条，显示最近 ${tail.length} 条：\n`);
  header();
  for (const r of tail) console.log(fmt(r));

  if (!a.follow) return;

  // 只追新增的字节。用"上次读到的长度"当游标，比记住行数简单且不会漏半行
  let offset = Buffer.byteLength(text);
  console.log('\n（盯着看，Ctrl+C 退出）');
  setInterval(() => {
    const now = readAll(file);
    const buf = Buffer.from(now.text);
    if (buf.length <= offset) return;
    const fresh = buf.subarray(offset).toString('utf8');
    offset = buf.length;
    for (const line of fresh.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try { console.log(fmt(JSON.parse(s))); } catch { /* 半行，下轮再读 */ }
    }
  }, 1000);
}

main();
