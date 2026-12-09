/**
 * steps.test.mjs — T2 的验收：`Step` 只是航点的**上一层**，不许改数。
 *
 * 最容易犯的错是"顺手把点重采样一下"或者"成本取整"—— 那会让
 * `mc-live-run` 这类旧下游的航点悄悄发生变化，而数字看起来只是"优化了一点"。
 * 所以这里逐位对拍。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { toWaypoints, Navigator } from '../packages/plan/planner.mjs';
import { toSteps, stepsToWaypoints, stepHistogram, stepTotals } from '../packages/plan/plan/steps.mjs';
import { blockWorld, pathToSteps } from '../apps/mc-now/world/mcpath.mjs';

const PATH = [
  [0, 0, 0],
  [0.25, 0, 0.25],
  [0.5, 0, 0.5],
  [0.75, 0.1, 0.5],
  [1.0, 0.2, 0.5],
  [1.25, 0.2, 0.25],
];

test('stepsToWaypoints(toSteps(path)) 与 toWaypoints(path) 逐位一致', () => {
  const want = toWaypoints(PATH);
  const got = stepsToWaypoints(toSteps(PATH));
  assert.deepEqual(got, want);
});

test('toSteps：只有高度差超过死区才算台阶/掉落（浮点抖动不算）', () => {
  const steps = toSteps([
    [0, 0, 0],
    [0.25, 0.005, 0],   // 抖动 → walk
    [0.5, 0.2, 0],      // +0.195 → stepUp
    [0.75, 0.1, 0],     // -0.1 → drop
  ]);
  assert.deepEqual(steps.map((s) => s.kind), ['walk', 'stepUp', 'drop']);
  assert.equal(steps[0].costS, +(0.25 / 0.6).toFixed(4));   // grid8 的 spec.speed = 0.6 m/s
  assert.ok(steps[1].req.stepUp > 0.19);
  assert.ok(steps[2].req.drop > 0.09);
});

test('toSteps：每步的 from/to 首尾相接，长度 = 点数 - 1', () => {
  const steps = toSteps(PATH);
  assert.equal(steps.length, PATH.length - 1);
  assert.deepEqual(steps[0].from, PATH[0]);
  for (let i = 1; i < steps.length; i++) assert.deepEqual(steps[i].from, steps[i - 1].to);
  assert.deepEqual(steps[steps.length - 1].to, PATH[PATH.length - 1]);
});

test('pathToSteps：脚位序列 → 期望的 kind 序列', () => {
  // 平走 → 上 1 格 → 平走 → 掉 2 格 → 3 格沟（跨 3 格空）→ 2 格以上爬升（推不出，标 unknown）
  const feet = [
    [0, 101, 0],
    [1, 101, 0],
    [2, 102, 0],          // stepUp
    [3, 102, 0],          // walk
    [4, 100, 0],          // drop 2
    [8, 100, 0],          // jumpGap（跨 3 格空）
    [9, 102, 0],          // dh=2 → unknown
  ];
  const W = blockWorld([]);   // 这里不需要世界，只测反推
  const steps = pathToSteps(W, feet);
  assert.deepEqual(steps.map((s) => s.kind), ['walk', 'stepUp', 'walk', 'drop', 'jumpGap', 'unknown']);
  assert.equal(steps[4].gap, 3);
  assert.equal(steps[4].req.sprint, true);
  assert.equal(stepHistogram(steps).walk, 2);
  assert.equal(stepTotals(steps).jump, 1);
});

test('Navigator.replan 同时给出 steps 与 points（同一份路）', () => {
  const nx = 8, nz = 8, cell = 0.25;
  const walk = new Uint8Array(nx * nz).fill(1);
  const floor = new Float32Array(nx * nz).fill(0);
  const wm = { nx, nz, cell, x0: 0, z0: 0, walk, floor };
  const nav = new Navigator(wm, { replanMinMs: 0 });
  const r = nav.replan({ pos: [0.1, 0, 0.1], yaw: 0 }, [1.5, 1.5], { force: true });
  assert.ok(r, '应该有路');
  assert.ok(Array.isArray(r.steps) && r.steps.length > 0, 'steps 不能为空');
  assert.deepEqual(stepsToWaypoints(r.steps), { points: r.points, length: r.length, steps: r.points.length });
});
