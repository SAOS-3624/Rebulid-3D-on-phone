#!/usr/bin/env node
/**
 * apps/play-now/tools/show-prompt.mjs — **把模型每轮真正收到的东西原样打印出来**。
 *
 * 为什么要这个工具：讲"它看到了什么"很容易讲成玄学。这里不解释，只把
 * 实际发出去的那个请求打出来给你看 —— 系统提示、用户文字、图片尺寸/体积、存盘路径。
 *
 * ```bash
 * node apps/play-now/tools/show-prompt.mjs --game fps-demo
 * node apps/play-now/tools/show-prompt.mjs --game fps-demo --advance 2   # 先走两步再看
 * node apps/play-now/tools/show-prompt.mjs --game fps-range --json       # 机器可读
 * ```
 */
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import process from 'node:process';

import { buildLlmMessages } from '../llm.mjs';
import { findAction } from '../../../packages/core/game/adapter.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..', '..');

const arg = (n, d = null) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const flag = (n) => process.argv.includes(`--${n}`);

const game = String(arg('game', ''));
if (!game) {
  console.error('要一个游戏：--game <id>（先看 node apps/play-now/main.mjs --list）');
  process.exit(2);
}

const adPath = join(ROOT, 'apps', 'play-now', 'games', game, 'adapter.mjs');
if (!existsSync(adPath)) {
  console.error(`没有 ${adPath}`);
  process.exit(2);
}
const mod = await import(pathToFileURL(adPath).href);
const adapter = mod.adapter ?? mod.default;

// 可选：先用这个游戏自带的参考解走几步，这样能看到"玩到一半"的输入长什么样
/** 一路把帧收着：模型看到的是"过程"，所以这里也要按过程的顺序攒 */
const frames = [await adapter.sense()];

const advance = Number(arg('advance', 0)) || 0;
if (advance > 0) {
  const planPath = join(ROOT, 'apps', 'play-now', 'games', game, 'plan.json');
  if (!existsSync(planPath)) {
    console.error(`--advance 需要 ${planPath}（这个游戏没有参考解）`);
    process.exit(2);
  }
  const steps = JSON.parse(readFileSync(planPath, 'utf8')).slice(0, advance);
  for (const s of steps) {
    const a = findAction(adapter, s.act);
    if (!a) { console.error(`参考解里的动作不存在：${s.act}`); process.exit(2); }
    await a.run(s.args ?? {}, {});
    frames.push(await adapter.sense());
  }
}

const frame = frames.at(-1);

// 先算一遍判据（模型看到的"哪些任务已经做到"就是它算出来的）
const done = {};
for (const t of adapter.tasks) {
  try { done[t.id] = Boolean(await t.check(frame, { frame })); } catch { done[t.id] = false; }
}

// 和真正玩的时候同一套组包逻辑（默认最多 4 帧，取最近的）
const messages = buildLlmMessages({
  frames: frames.slice(-4), tasks: adapter.tasks, done, actions: adapter.actions,
  hints: adapter.hints, step: advance, maxSteps: 12,
});

const sys = messages[0].content;
const user = messages[1].content;
const imgs = user.filter((p) => p.type === 'image_url').map((p) => p.image_url.url);
const kb = (u) => Math.round(((u.split(',')[1] ?? '').length * 0.75) / 1024);

mkdirSync(join(ROOT, 'runs'), { recursive: true });
const shot = join(ROOT, 'runs', `prompt-${game}.png`);
writeFileSync(shot, Buffer.from((imgs.at(-1) ?? '').split(',')[1] ?? '', 'base64'));

/** 拼图（过程）单独存一份，方便直接看模型"看到了什么过程" */
let sheetShot = null;
if (imgs.length > 1) {
  sheetShot = join(ROOT, 'runs', `prompt-${game}-sheet.png`);
  writeFileSync(sheetShot, Buffer.from(imgs[0].split(',')[1], 'base64'));
}

if (flag('json')) {
  console.log(JSON.stringify({
    game, imageKb: imgKb, w: frame.width, h: frame.height, shot,
    system: sys, userText: user.find((p) => p.type === 'text')?.text ?? '', done,
  }, null, 1));
  process.exit(0);
}

const line = (c = '─') => console.log(c.repeat(72));
line('═');
console.log(`模型这一轮收到的全部输入 · 游戏 ${game}`);
line('═');

console.log(`\n【1】图片：${imgs.length} 张`);
if (sheetShot) {
  console.log(`     ① 过程图 ${Math.min(4, frames.length) - 1} 格（只含"之前"，不含现在）· ${kb(imgs[0])} KB`);
  console.log(`        存了一份看：${sheetShot}`);
}
console.log(`     ${sheetShot ? '②' : '①'} 现在这一帧 ${frame.width}×${frame.height} · ${kb(imgs.at(-1))} KB`);
console.log(`        存了一份看：${shot}`);

console.log(`\n【2】系统提示（${sys.length} 字）`);
line();
console.log(sys);

console.log(`\n【3】用户文字`);
line();
console.log(user.find((p) => p.type === 'text')?.text ?? '');

console.log('\n就是这样。**没有**地图、没有坐标、没有"附近有什么"的清单。');
console.log('它知道的"附近有什么"，全部是从那张图里看出来的。');
