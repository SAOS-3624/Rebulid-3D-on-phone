#!/usr/bin/env node
/**
 * games/fps-demo/selftest.mjs — **证明这套判据真的会翻**。
 *
 * 一个只会"永远返回 true"的判据也能让冒烟测试通过。所以这里做的事是：
 * 用**脚本动作**（和 AI 用的是同一套 action）把游戏打通，并在四个时刻存档 + 断言：
 *
 * | 时刻 | 期望 switch-on | door-open | level-clear |
 * |---|---|---|---|
 * | 刚开局（面朝西，正对开关） | ✗ | ✗ | ✗ |
 * | 按了 F（开关变绿） | **✓** | ✗（还没转身，看不见门后） | ✗ |
 * | 转身走过第一道门 | ✓ | **✓** | ✗ |
 * | 站上黄地砖 | ✓ | ✓ | **✓** |
 *
 * 第 2 行是关键：如果 `door-open` 在"开关按下"那一刻就变真，说明它读的是状态不是画面。
 *
 * 用法：node games/fps-demo/selftest.mjs [--out runs/fps-demo]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

import { adapter } from './adapter.mjs';
import { findAction } from '../../../../packages/core/game/adapter.mjs';
import { encodePng } from '../../../../packages/core/frames/png.js';

const outDir = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1]
  : 'runs/fps-demo';
mkdirSync(outDir, { recursive: true });

const run = async (id, args) => {
  const a = findAction(adapter, id);
  if (!a) throw new Error(`没有动作 ${id}`);
  return a.run(args ?? {}, {});
};

let shot = 0;
async function snap(tag) {
  const f = await adapter.sense();
  const marks = {};
  for (const t of adapter.tasks) marks[t.id] = Boolean(await t.check(f, {}));
  const name = `${String(shot++).padStart(2, '0')}-${tag}.png`;
  writeFileSync(join(outDir, name), encodePng(f.buf, f.width, f.height));
  return { marks, name };
}

const expect = (w, tag, t, want) => {
  const got = w.marks[t];
  const ok = got === want;
  console.log(`  ${ok ? '✓' : '✗'} ${tag.padEnd(14)} ${t.padEnd(12)} = ${got}${ok ? '' : `  ← 期望 ${want}`}`);
  return ok;
};

console.log('fps-demo 自检（用脚本动作真的玩一遍）\n');
let pass = true;

// ① 刚开局（面朝西，开关在 3 格外 —— 太远，按不了）
const a = await snap('start');
pass &= expect(a, '开局', 'switch-on', false);
pass &= expect(a, '开局', 'door-open', false);
pass &= expect(a, '开局', 'level-clear', false);
pass &= expect(a, '开局', 'not-black', true);

// ② 先走到开关跟前，再按 F
await run('forward', { sec: 0.55 });
await run('interact', {});
const b = await snap('switch-on');
pass &= expect(b, '按了F', 'switch-on', true);
pass &= expect(b, '按了F', 'door-open', false);   // 还面朝西，看不见门后

// ③ 转身（180°）：开关转到身后了（绿像素必须消失），门后的蓝地砖露出来
await run('turn-right', { sec: Math.PI / 2.4 });
const c = await snap('turned');
pass &= expect(c, '转身后', 'switch-on', false);   // 开关在背后，看不见才对
pass &= expect(c, '转身后', 'door-open', true);

// ④ 一路走到黄地砖（约 11 米）
await run('forward', { sec: 11.5 });
const e = await snap('goal');
pass &= expect(e, '到终点', 'level-clear', true);

console.log(`\n图片：${outDir}/${shot} 张`);
console.log(pass ? '✅ 判据全部按预期翻转' : '❌ 有判据没翻 —— 说明它是假的');
process.exit(pass ? 0 : 1);
