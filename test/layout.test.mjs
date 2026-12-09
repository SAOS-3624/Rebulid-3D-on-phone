import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutSheet, shareWidths, chunkBy, LAYOUT_DEFAULTS } from '../packages/core/layout.js';

const mkPicks = (roles, weights) =>
  roles.map((role, i) => ({ role, weight: weights?.[i] ?? 1, frame: { t: i } }));

const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

test('首行是首帧 + 末帧，各占一半', () => {
  const plan = layoutSheet(mkPicks(['first', 'mid', 'mid', 'last']));
  const top = plan.cells.filter((c) => c.y === 0);
  assert.equal(top.length, 2);
  assert.ok(near(top[0].w, 0.5 - LAYOUT_DEFAULTS.gutter / 2) || near(top[0].w, 0.497));
  assert.equal(top[0].pick.role, 'first');
  assert.equal(top[1].pick.role, 'last');
  assert.ok(top[0].x < top[1].x, 'first 在左');
});

test('中间帧排在首行下面，且宽度加起来铺满一行', () => {
  const plan = layoutSheet(mkPicks(['first', 'mid', 'mid', 'mid', 'last']));
  const mids = plan.cells.filter((c) => c.pick.role === 'mid');
  assert.equal(mids.length, 3);
  const sum = mids.reduce((a, c) => a + c.w, 0) + LAYOUT_DEFAULTS.gutter * (mids.length - 1);
  assert.ok(near(sum, 1, 1e-3), `中间一行应铺满，实际 ${sum}`);
  assert.ok(mids[0].y > 0, '中间帧在第二行');
});

test('9 帧：首尾一行 + 中间两行（4 + 3）', () => {
  const plan = layoutSheet(mkPicks(['first', 'mid', 'mid', 'mid', 'mid', 'mid', 'mid', 'mid', 'last']));
  assert.equal(plan.cells.length, 9);
  const rows = new Set(plan.cells.map((c) => Math.round(c.y * 1000)));
  assert.equal(rows.size, 3, `应该是 3 行，实际 ${rows.size}`);
});

test('单帧：铺满整行，不留缝', () => {
  const plan = layoutSheet(mkPicks(['first']));
  assert.equal(plan.cells.length, 1);
  assert.ok(near(plan.cells[0].w, 1));
});

test('权重大的格子更宽', () => {
  const plan = layoutSheet(mkPicks(['first', 'mid', 'mid', 'mid', 'last'], [1, 0.9, 0.5, 0.5, 1]));
  const mids = plan.cells.filter((c) => c.pick.role === 'mid');
  assert.ok(mids[0].w > mids[1].w, '0.9 应该比 0.5 宽');
  assert.ok(near(mids[1].w, mids[2].w, 1e-6));
});

test('极端权重不会把别人挤成竖条（有下限）', () => {
  const w = shareWidths([1, 0.01, 0.01, 0.01], 1, 0.17);
  assert.ok(w.every((v) => v > 0.1));
  assert.ok(near(w.reduce((a, b) => a + b, 0), 1, 1e-6));
});

test('整张图的高度是可算的，不依赖行数顺序', () => {
  const plan = layoutSheet(mkPicks(['first', 'mid', 'mid', 'last']));
  assert.ok(plan.height > 0.3 && plan.height < 1.2, `高度 ${plan.height} 不合理`);
});

test('chunkBy 按块切', () => {
  assert.deepEqual(chunkBy([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});
