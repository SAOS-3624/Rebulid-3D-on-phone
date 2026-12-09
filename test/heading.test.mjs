import test from 'node:test';
import assert from 'node:assert/strict';

import { bearingTo, dist2d, headingDelta, stepToward, wrap180 } from '../apps/mc-now/actions/heading.mjs';

/**
 * 这些算式一旦错，表现是"走过去的方向偏几十度" —— 看着像"模型不会走路"，
 * 其实是代码算错了。真机实测口径（2026-12-04，盔甲架探针）：
 *   yaw 0 → +z ；yaw 90 → −x
 */
test('heading：wrap180 把角度折到 (-180,180]', () => {
  assert.equal(wrap180(0), 0);
  assert.equal(wrap180(370), 10);
  assert.equal(wrap180(-350), 10);
  assert.equal(wrap180(190), -170);
  assert.equal(wrap180(-180), 180);
  assert.equal(wrap180(720), 0);
  assert.equal(wrap180(NaN), 0);
});

test('heading：MC 口径 —— yaw 0 朝 +z、90 朝 −x、-90 朝 +x、180 朝 −z', () => {
  const from = { x: 0, z: 0 };
  assert.ok(Math.abs(bearingTo(from, { x: 0, z: 5 }) - 0) < 1e-6, '+z 是 0°');
  assert.ok(Math.abs(bearingTo(from, { x: -5, z: 0 }) - 90) < 1e-6, '−x 是 90°');
  assert.ok(Math.abs(bearingTo(from, { x: 5, z: 0 }) + 90) < 1e-6, '+x 是 −90°');
  assert.equal(Math.abs(bearingTo(from, { x: 0, z: -5 })), 180, '−z 是 180°');
});

test('heading：斜向方位', () => {
  // +x+z（东南）：−45°
  assert.ok(Math.abs(bearingTo({ x: 0, z: 0 }, { x: 5, z: 5 }) + 45) < 1e-6);
  // −x+z：+45°
  assert.ok(Math.abs(bearingTo({ x: 0, z: 0 }, { x: -5, z: 5 }) - 45) < 1e-6);
});

test('heading：headingDelta 认得出"跨 0° 是近路"', () => {
  assert.equal(headingDelta(350, 10), 20, '350°→10° 是往右 20°，不是往左 340°');
  assert.equal(headingDelta(10, 350), -20);
  assert.equal(headingDelta(0, 90), 90);
  assert.equal(headingDelta(90, 0), -90);
});

test('heading：stepToward 限速，且不会越过目标', () => {
  assert.equal(stepToward(0, 90, 9), 9);
  assert.equal(stepToward(0, -90, 9), -9);
  assert.equal(stepToward(85, 90, 9), 5, '差 5° 就只转 5°');
  assert.equal(stepToward(350, 10, 9), 9);
  assert.equal(stepToward(0, 0, 9), 0);
});

test('heading：dist2d 只看水平，y 不参与', () => {
  assert.equal(dist2d({ x: 0, y: 0, z: 0 }, { x: 3, y: 100, z: 4 }), 5);
  assert.equal(dist2d({ x: 0, z: 0 }, { x: 0, z: 0 }), 0);
  assert.ok(Number.isNaN(dist2d({ x: 0, z: 0 }, { x: 'a', z: 1 })));
});
