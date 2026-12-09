import test from 'node:test';
import assert from 'node:assert/strict';
import { selectFrames, pickEven, ROLE } from '../packages/core/select.js';

const mk = (n, extra = () => ({})) =>
  Array.from({ length: n }, (_, i) => ({ t: i, score: 10, ...extra(i) }));

test('首帧和末帧永远在，不管分数多低', () => {
  const frames = mk(50, (i) => ({ score: i === 25 ? 999 : 1 }));
  const { picks } = selectFrames(frames, { maxFrames: 9 });
  const first = picks.find((p) => p.role === ROLE.FIRST);
  const last = picks.find((p) => p.role === ROLE.LAST);
  assert.equal(first.frame.t, 0);
  assert.equal(last.frame.t, 49);
});

test('最高分那帧如果不在首尾，也应该被选进来', () => {
  const frames = mk(50, (i) => ({ score: i === 25 ? 999 : 1 }));
  const { picks } = selectFrames(frames, { maxFrames: 9 });
  assert.ok(picks.some((p) => p.frame.t === 25), '爆点必须进图');
});

test('不超预算，且按时间升序', () => {
  const { picks } = selectFrames(mk(80), { maxFrames: 9 });
  assert.ok(picks.length <= 9);
  for (let i = 1; i < picks.length; i += 1) {
    assert.ok(picks[i].frame.t > picks[i - 1].frame.t, '时间必须单调递增');
  }
});

test('事件帧优先，但有预算上限', () => {
  const frames = mk(60, (i) => ({ tags: i % 10 === 0 ? ['novel'] : [] }));
  const { picks } = selectFrames(frames, { maxFrames: 9, eventBudget: 3 });
  const events = picks.filter((p) => p.role === ROLE.EVENT);
  assert.ok(events.length <= 3);
  assert.ok(events.length >= 1);
  assert.ok(picks.some((p) => (p.tags ?? []).includes('novel')));
});

test('只有一帧：不能同时当首帧和末帧放两遍', () => {
  const { picks } = selectFrames([{ t: 0, score: 5 }], { maxFrames: 9 });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].role, ROLE.FIRST);
});

test('两帧：就是首尾', () => {
  const { picks } = selectFrames(mk(2), { maxFrames: 9 });
  assert.deepEqual(picks.map((p) => p.role), [ROLE.FIRST, ROLE.LAST]);
});

test('均匀铺：50 帧选 5 个中间帧，首尾段都要有覆盖', () => {
  const frames = mk(50);
  const pool = frames.slice(1, 49);
  const picked = pickEven(pool, 5);
  assert.equal(picked.length, 5);
  assert.ok(picked[0].t < 10, `第一段应靠前，实际 ${picked[0].t}`);
  assert.ok(picked[picked.length - 1].t > 40, `最后一段应靠后，实际 ${picked[picked.length - 1].t}`);
});

test('pickEven 不会重复挑同一帧', () => {
  const pool = mk(3);
  const picked = pickEven(pool, 5);
  assert.equal(new Set(picked.map((p) => p.t)).size, picked.length);
});

test('权重：变化大的过程帧比变化小的宽', () => {
  const frames = mk(40, (i) => ({ score: i === 20 ? 100 : 5 }));
  const { picks } = selectFrames(frames, { maxFrames: 9 });
  const mids = picks.filter((p) => p.role === ROLE.MID);
  const hi = mids.find((p) => p.frame.t === 20);
  const lo = mids.find((p) => p.frame.t !== 20);
  if (hi && lo) assert.ok(hi.weight > lo.weight);
});

test('没有分数的帧不会把整条曲线压成 0', () => {
  const frames = Array.from({ length: 10 }, (_, i) => ({ t: i, score: null }));
  const { picks } = selectFrames(frames, { maxFrames: 5 });
  assert.equal(picks.length, 5);
  assert.ok(picks.every((p) => Number.isFinite(p.weight) && p.weight > 0));
});
