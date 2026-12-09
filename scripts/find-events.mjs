#!/usr/bin/env node
/**
 * find-events.mjs — 从「做一件事 → 站住 3 秒」这种录法里**自动切出事件时刻**。
 *
 * 为什么需要：事件素材必须每段只发生一件事、且事发前后镜头不动（见 `docs/BASELINE.md` §4.1）。
 * 让用户边玩边记秒数既不准也不人道。既然录法里已经带了「3 秒静止」这个天然分隔符，
 * 就不用记 —— 用**明度差**把动作段和静止段分开就行。
 *
 * 注意：这里用的信号（逐帧平均 |ΔV|）和像素门的判决（H色相+饱和度+连通域+确认+冷却）
 * 完全无关，所以它**可以**当标注来源，不构成"用门自己给自己打分"。
 *
 * 用法：
 *   node scripts/find-events.mjs --file ../footage/events.mp4
 *   node scripts/find-events.mjs --file ../footage/events.mp4 --write   # 直接写进 eval/corpus.json
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createScorer } from '../packages/core/rules/score.js';
import { decodeAndFeed } from './eval-wake.mjs';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const W = 64;
const H = 36;
const N = W * H;

function parseArgs(argv) {
  const a = {
    file: null, minSec: 0.8, maxSec: 8, minQuiet: 3, limit: 20,
    quiet: 2.0, active: 6.0, write: false, corpus: resolve(ROOT, 'eval/corpus.json'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--file') a.file = argv[++i];
    else if (k === '--min-sec') a.minSec = Number(argv[++i]);
    else if (k === '--max-sec') a.maxSec = Number(argv[++i]);
    else if (k === '--min-quiet') a.minQuiet = Number(argv[++i]);
    else if (k === '--limit') a.limit = Number(argv[++i]);
    else if (k === '--quiet-level') a.quiet = Number(argv[++i]);
    else if (k === '--active-level') a.active = Number(argv[++i]);
    else if (k === '--write') a.write = true;
    else if (k === '--corpus') a.corpus = argv[++i];
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new Error(`不认识的参数：${k}`);
  }
  return a;
}

/** 逐帧算平均明度差 → 1 秒平滑 → 切成「动作段 / 静止段」。 */
async function runs(file) {
  const scorer = createScorer({ width: 800, height: 450, barWindow: 24 });
  let prev = null;
  const per = [];
  await decodeAndFeed({ file, fps: 12, width: 800, height: 450, onFrame: (buf) => {
    const r = scorer(buf);
    const v = r.hsv;
    let sum = 0;
    if (prev) for (let i = 0; i < N; i += 1) sum += Math.abs(v[i * 3 + 2] - prev[i * 3 + 2]);
    per.push(prev ? sum / N : 0);
    prev = Float32Array.from(v);
  } });
  return per.map((_, i) => {
    const a = Math.max(0, i - 6);
    const b = Math.min(per.length - 1, i + 6);
    let s = 0;
    for (let k = a; k <= b; k += 1) s += per[k];
    return s / (b - a + 1);
  });
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help || !a.file) {
    console.log(`用法：node scripts/find-events.mjs --file <录屏.mp4> [--write]

它会找出「动作段」，并只保留：
  动作持续 ${a.minSec}–${a.maxSec} 秒、动作之后静止 ≥ ${a.minQuiet} 秒 的那些。

--write  把结果直接写进 eval/corpus.json 的 events 段（一次一件事一条）
`);
    process.exit(a.help ? 0 : 1);
  }

  const file = resolve(a.file);
  const smooth = await runs(file);

  const out = [];
  let state = smooth[0] > a.active ? 'act' : 'quiet';
  let start = 0;
  for (let i = 1; i < smooth.length; i += 1) {
    const next = smooth[i] > a.active ? 'act' : (smooth[i] < a.quiet ? 'quiet' : state);
    if (next !== state) { out.push({ state, from: start / 12, to: i / 12 }); state = next; start = i; }
  }
  out.push({ state, from: start / 12, to: smooth.length / 12 });

  const picked = [];
  for (let i = 0; i < out.length; i += 1) {
    const r = out[i];
    if (r.state !== 'act') continue;
    const dur = r.to - r.from;
    const nextQuiet = out[i + 1] && out[i + 1].state === 'quiet' ? out[i + 1].to - out[i + 1].from : 0;
    if (dur < a.minSec || dur > a.maxSec || nextQuiet < a.minQuiet) continue;
    picked.push({ atSec: +r.from.toFixed(1), durSec: +dur.toFixed(1), quietAfter: +nextQuiet.toFixed(1) });
    if (picked.length >= a.limit) break;
  }

  console.log(`${file}`);
  console.log(`动作段共 ${out.filter((r) => r.state === 'act').length} 个，符合条件 ${picked.length} 个：\n`);
  console.log('  #   事件时刻   动作时长   之后静止');
  picked.forEach((p, i) => {
    console.log(`  ${String(i + 1).padStart(2)}  ${String(p.atSec).padStart(7)}s  ${String(p.durSec).padStart(6)}s  ${String(p.quietAfter).padStart(7)}s`);
  });

  if (!picked.length) {
    console.log('\n一个都没挑出来。多半是录的时候没在动作之间停住 —— 见 docs/BASELINE.md §4.1。');
    return;
  }

  const entry = {
    file: file.replace(/\\/g, '/'),
    events: picked.map((p) => ({ atSec: p.atSec })),
  };
  console.log('\n粘进 eval/corpus.json 的 events 段：');
  console.log(JSON.stringify([entry], null, 2));

  if (a.write) {
    const corpus = JSON.parse(readFileSync(a.corpus, 'utf8'));
    const base = corpus.events.find((e) => e.file === entry.file) ?? null;
    if (base) Object.assign(base, entry);
    else corpus.events.push(entry);
    writeFileSync(a.corpus, `${JSON.stringify(corpus, null, 2)}\n`);
    console.log(`\n已写入 ${a.corpus}`);
  }
}

main().catch((e) => {
  console.error(e?.stack || String(e));
  process.exit(1);
});
