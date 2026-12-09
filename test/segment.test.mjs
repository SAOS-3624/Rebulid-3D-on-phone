import test from 'node:test';
import assert from 'node:assert/strict';
import { createSegmenter } from '../packages/core/segment.js';

const T0 = 1_000_000;

test('开窗 → 收窗：拿到 flush 和 label', () => {
  const s = createSegmenter({ minActionSec: 3, minFrames: 3 });
  s.begin('mine', T0);
  for (let i = 0; i < 40; i += 1) s.note(T0 + i * 83);
  const v = s.end(T0 + 40 * 83);
  assert.equal(v.action, 'flush');
  assert.equal(v.label, 'mine');
  assert.equal(v.outcome, 'ok');
  assert.equal(v.frames, 40);
});

test('短动作 carry：不出图，帧留给下一窗', () => {
  const s = createSegmenter({ minActionSec: 3, minFrames: 3 });
  s.begin('step', T0);
  s.note(T0 + 80);
  s.note(T0 + 160);
  const v = s.end(T0 + 200);
  assert.equal(v.action, 'carry');
  assert.equal(v.reason, 'too-short');
});

test('短但帧数够 → 仍然出图（帧数门槛是"或"不是"且"）', () => {
  const s = createSegmenter({ minActionSec: 3, minFrames: 3 });
  s.begin('burst', T0);
  for (let i = 0; i < 5; i += 1) s.note(T0 + i * 20);
  const v = s.end(T0 + 100);
  assert.equal(v.action, 'flush');
});

test('abort 也出图，但结论是 aborted', () => {
  const s = createSegmenter();
  s.begin('fight', T0);
  for (let i = 0; i < 10; i += 1) s.note(T0 + i * 100);
  const v = s.abort(T0 + 1000, 'interrupted');
  assert.equal(v.action, 'flush');
  assert.equal(v.outcome, 'aborted');
  assert.equal(v.reason, 'interrupted');
});

test('长动作中途开箱：窗不关，段号递增', () => {
  const s = createSegmenter({ midFlushSec: 45 });
  s.begin('iron', T0);
  let mid = 0;
  for (let i = 0; i <= 45 * 12; i += 1) {
    const r = s.note(T0 + i * (1000 / 12));
    if (r.midFlush) {
      const label = s.split(T0 + i * (1000 / 12));
      assert.equal(label, `iron#${mid}`);
      mid += 1;
    }
  }
  assert.ok(mid >= 1, '45 秒里至少切一次');
  const v = s.end(T0 + 46 * 1000);
  assert.equal(v.action, 'flush');
  assert.equal(v.label, `iron#${mid}`);
  assert.equal(v.parts, mid + 1);
});

test('没开窗就 end / abort，不应该炸，也不应该出图', () => {
  const s = createSegmenter();
  assert.equal(s.end(T0).action, 'none');
  assert.equal(s.abort(T0).action, 'none');
});

test('上一个动作没 end 就来了新动作：按 carry 处理', () => {
  const s = createSegmenter();
  s.begin('a', T0);
  s.note(T0 + 100);
  s.note(T0 + 200);
  const r = s.begin('b', T0 + 300);
  assert.equal(r.carried, 2);
  const v = s.end(T0 + 5000);
  assert.equal(v.label, 'b');
});
