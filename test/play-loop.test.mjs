/**
 * play-loop.test.mjs — 钉住"会玩"这个循环，特别是**判据的累积语义**。
 *
 * ## 为什么要单独一条
 *
 * 第一版循环要求"所有任务在同一帧为真"，结果 `fps-demo` 永远过不了：
 * 开关在起点那面墙、通道在中段、LEVEL CLEAR 在终点 —— 三件事不可能同框。
 * 顺序关卡的"过没过"本来就是**累积**的，这条测试就是防它退回去。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { playLoop, scriptPolicy, randomPolicy } from '../apps/play-now/loop.mjs';
import { createAdapter as demoAdapter } from '../apps/play-now/games/fps-demo/adapter.mjs';
import { createAdapter as rangeAdapter } from '../apps/play-now/games/fps-range/adapter.mjs';

const plan = (p) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), 'utf8'));

test('循环：fps-demo 用脚本 4 步打通（累积判定）', async () => {
  const a = demoAdapter();
  const r = await playLoop(a, { policy: scriptPolicy(plan('apps/play-now/games/fps-demo/plan.json')) });
  assert.equal(r.ok, true, r.why);
  assert.equal(r.steps, 4);
  // 四个任务最后都记成"达成"
  for (const t of a.tasks) assert.equal(r.last[t.id], true, `${t.id} 没记成达成`);
});

test('循环：fps-demo 走到终点时，开关已经不在画面里，但账本上仍然算过', async () => {
  const a = demoAdapter();
  const r = await playLoop(a, { policy: scriptPolicy(plan('apps/play-now/games/fps-demo/plan.json')) });
  assert.equal(r.ok, true);

  // 终点那一帧，直接问判据：开关是**看不见**的
  const f = await a.sense();
  const nowSwitch = await a.tasks.find((t) => t.id === 'switch-on').check(f, {});
  assert.equal(nowSwitch, false, '终点的画面里本来就没有绿色灯块');
  // 但账本上是达成的 —— 这就是累积语义
  assert.equal(r.last['switch-on'], true, '中途达成过，就该记着');
});

test('循环：fps-range 用脚本 6 步打通', async () => {
  const a = rangeAdapter();
  const r = await playLoop(a, { policy: scriptPolicy(plan('apps/play-now/games/fps-range/plan.json')) });
  assert.equal(r.ok, true, r.why);
  assert.equal(r.steps, 6);
  assert.equal(r.last['hits-3'], true);
});

test('循环：步数用完会停，不会转圈（随机策略 + 3 步上限）', async () => {
  const a = demoAdapter();
  const r = await playLoop(a, {
    policy: randomPolicy(a.actions, 7),
    maxSteps: 3,
  });
  assert.equal(r.ok, false);
  assert.equal(r.steps, 3);
  assert.match(r.why, /用完 3 步/);
});

test('循环：没有动作的策略会老实地停，不报成功', async () => {
  const a = demoAdapter();
  const r = await playLoop(a, { policy: scriptPolicy([]) });
  assert.equal(r.ok, false);
  assert.match(r.why, /给不出下一步/);
});
