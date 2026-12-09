/**
 * act-wake.test.mjs — "等有事发生"的判定。
 *
 * 唤醒如果判错，代价是两个方向的：太敏感 → AI 一直被无意义的抖动叫醒，烧钱；
 * 太钝 → 它在那儿干等，怪走到脸上也不动。所以每条判据都要钉住，
 * **尤其"没变化时必须返回 null"**。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { diffState } from '../apps/mc-now/act.mjs';

/** 一份典型的状态。测试里只改关心的那一项。 */
const base = () => ({
  ok: true,
  position: { x: -653.8, y: 64, z: 148 },
  health: 20,
  food: 20,
  yaw: 90,
  cursor: { name: 'grass_block' },
  nearby: [{ name: 'bat', distance: 11.9, bearing: -20 }],
});

test('什么都没变 → null（这条最重要，误报会一直吵醒 AI）', () => {
  assert.equal(diffState(base(), base()), null);
});

test('掉血优先于其他变化（先说最要命的）', () => {
  const b = base();
  b.health = 15;
  b.position = { x: -650, y: 64, z: 148 }; // 同时还在动
  assert.match(diffState(base(), b), /血量 20 → 15/);
});

test('饥饿值变化', () => {
  const b = base();
  b.food = 18;
  assert.match(diffState(base(), b), /饥饿 20 → 18/);
});

test('移动 0.5 米以上才算', () => {
  const near = base();
  near.position = { x: -653.8, y: 64, z: 148.3 }; // 0.3 米：不算
  assert.equal(diffState(base(), near), null);

  const far = base();
  far.position = { x: -651.8, y: 64, z: 148 }; // 2 米：算
  assert.match(diffState(base(), far), /移动了 2\.0 米/);
});

test('附近多了一个东西', () => {
  const b = base();
  b.nearby = [...b.nearby, { name: 'zombie', distance: 5, bearing: 30 }];
  assert.match(diffState(base(), b), /附近出现了 zombie/);
});

test('附近少了一个东西', () => {
  const b = base();
  b.nearby = [];
  assert.match(diffState(base(), b), /附近的 bat 不见了/);
});

test('准星指向变了（挖穿了 / 视线挪了）', () => {
  const b = base();
  b.cursor = { name: 'stone' };
  assert.match(diffState(base(), b), /准星从「grass_block」变成「stone」/);
});

test('准星从空气变成方块也算', () => {
  const a = base();
  a.cursor = null;
  assert.match(diffState(a, base()), /准星从「空气」变成「grass_block」/);
});

test('缺字段不许崩（刚 spawn / 断线时状态是半截的）', () => {
  assert.equal(diffState(null, base()), null);
  assert.equal(diffState(base(), null), null);
  assert.equal(diffState({}, {}), null);
  assert.equal(diffState(base(), { ok: true }), null);
});
