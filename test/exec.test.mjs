/**
 * exec.test.mjs — T4 的执行器：**失败必须可见**，重试有上限，拉黑能生效。
 *
 * 用一个假 driver 跑，不需要服务器 —— 这段逻辑的价值全在"出错时怎么办"，
 * 真正的走位在真服上验（`tools/mc-steps-run.mjs`）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { runSteps, groupWalks, endpointError } from '../apps/robot/exec.mjs';

/** 假 driver：按脚本返回成功/失败，并记录被调了什么 */
function fakeDriver(script = {}) {
  const calls = [];
  return {
    calls,
    async run(action, args) {
      calls.push({ action, args });
      const key = `${action}:${JSON.stringify(args.pos ?? args.points?.[0] ?? null)}`;
      const n = calls.filter((c) => `${c.action}:${JSON.stringify(c.args.pos ?? c.args.points?.[0] ?? null)}` === key).length;
      const plan = script[key];
      if (typeof plan === 'function') return plan(n);
      if (Array.isArray(plan)) return plan[Math.min(n - 1, plan.length - 1)];
      if (plan) return plan;
      return { ok: true };
    },
  };
}

const walkStep = (from, to) => ({ kind: 'walk', from, to, costS: 0.1 });
const digStep = (from, to, at) => ({ kind: 'dig', from, to, costS: 0.5, effects: { break: [at] } });
const placeStep = (from, to, at) => ({ kind: 'place', from, to, costS: 0.75, effects: { place: [at] } });

test('连续的走合并成一次 followPath（少几次 RPC），挖/放不合并', () => {
  const steps = [
    walkStep([0, 101, 0], [1, 101, 0]),
    walkStep([1, 101, 0], [2, 101, 0]),
    digStep([2, 101, 0], [3, 102, 0], [3, 102, 0]),
    walkStep([3, 102, 0], [4, 102, 0]),
    placeStep([4, 102, 0], [5, 102, 0], [5, 101, 0]),
  ];
  const plan = groupWalks(steps);
  assert.equal(plan.length, 4);
  assert.deepEqual(plan[0].points, [[1, 101, 0], [2, 101, 0]]);
  assert.equal(plan[1].kind, 'dig');
  assert.equal(plan[3].kind, 'place');
});

test('全成功时按顺序下发，跳交给 followPath（落点我们给）', async () => {
  const d = fakeDriver();
  const steps = [walkStep([0, 101, 0], [1, 101, 0]), { kind: 'jumpGap', from: [1, 101, 0], to: [5, 101, 0], req: { gap: 3 } }];
  const r = await runSteps(d, steps);
  assert.equal(r.ok, true);
  assert.equal(r.done, 2);
  assert.deepEqual(d.calls.map((c) => c.action), ['followPath', 'followPath']);
  assert.deepEqual(d.calls[1].args.points, [[5, 101, 0]]);
});

test('挖不动 → 重试 1 次后失败，且把那条边拉黑', async () => {
  const black = new Set();
  const d = fakeDriver({ 'digAt:[3,102,0]': { ok: false, reason: 'timeout', detail: '挖不动' } });
  const steps = [digStep([2, 101, 0], [3, 102, 0], [3, 102, 0])];
  const r = await runSteps(d, steps, { blacklist: black, log: () => {} });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'timeout');
  assert.equal(r.at, 0);
  assert.equal(d.calls.length, 2, '应该试 2 次（1 次 + 重试 1 次）');
  assert.equal(black.size, 1, '失败的边要进黑名单');
  assert.ok([...black][0].startsWith('2,101,0>3,102,0'));
});

test('第一次失败第二次成功 → 整体成功（重试有效）', async () => {
  const d = fakeDriver({ 'placeAt:[5,101,0]': [{ ok: false, reason: 'occupied' }, { ok: true }] });
  const steps = [placeStep([4, 102, 0], [5, 102, 0], [5, 101, 0])];
  const r = await runSteps(d, steps, { log: () => {} });
  assert.equal(r.ok, true);
  assert.equal(r.done, 1);
});

test('黑名单里的边一上手就拒（不浪费一次尝试）', async () => {
  const black = new Set();
  const steps = [walkStep([0, 101, 0], [1, 101, 0])];
  await runSteps(fakeDriver({ 'followPath:[1,101,0]': { ok: false, reason: 'stuck' } }), steps, { blacklist: black, log: () => {} });
  const d2 = fakeDriver();
  const r2 = await runSteps(d2, steps, { blacklist: black });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'blacklisted');
  assert.equal(d2.calls.length, 0);
});

test('endpointError：和最后一步的 to 比距离', () => {
  const steps = [walkStep([0, 101, 0], [3, 101, 4])];
  assert.equal(endpointError({ x: 3, y: 101, z: 4 }, steps), 0);
  assert.equal(endpointError({ x: 3.3, y: 101, z: 4.4 }, steps), 0.5);
  assert.equal(endpointError(null, steps), null);
});
