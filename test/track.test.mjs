import test from 'node:test';
import assert from 'node:assert/strict';
import { createTracker } from '../packages/core/gate/track.js';

const cand = (cx, cy = 20, area = 20, strength = 100) => ({ cx, cy, area, strength });

/** 一帧的步长：12fps。 */
const DT = 1000 / 12;

test('直线移动的块：一条轨迹跟到底，不会每帧新建', () => {
  const tk = createTracker({ ttlMs: 30000, gateCells: 6, mergeCells: 0 });
  let x = 10;
  let created = 0;
  for (let i = 0; i < 30; i += 1) {
    const out = tk.step([cand(x)], i * DT);
    if (out[0].isNew) created += 1;
    x += 0.6;   // 12fps 下 0.6 格/帧 ≈ 7 格/秒
  }
  assert.equal(created, 1, `只该新建一次，实际 ${created}`);
  assert.equal(tk.size, 1);
});

test('一个事件第一帧碎成三块：靠合并半径归成一条，且出参都指向幸存者', () => {
  const tk = createTracker({ ttlMs: 30000, gateCells: 6, mergeCells: 12 });
  // 三块分别在 (30,17) (31,25) (30,32) —— 竖着排，间距 8 格：关联半径够不到，合并半径够得到
  const out = tk.step([cand(30, 17), cand(31, 25), cand(30, 32)], 0);
  assert.equal(tk.size, 1, `合并后应该只剩一条，实际 ${tk.size}`);
  // 合并后出参必须都改指向幸存者，否则上层读 reported 永远读到 false → 又报一次
  const ids = new Set(out.map((o) => o.track.id));
  assert.equal(ids.size, 1, `三条出参应指向同一条轨迹，实际 ${[...ids]}`);
  assert.equal(out.filter((o) => o.isNew).length, 1, '只有幸存者那条算"新"');
});

test('合并半径 = 0 时不做归并（用于对照）', () => {
  const tk = createTracker({ ttlMs: 30000, gateCells: 6, mergeCells: 0 });
  tk.step([cand(30, 17), cand(31, 25), cand(30, 32)], 0);
  assert.equal(tk.size, 3);
});

test('短暂消失（小于 ttl）后原地回来：还是同一条，不算新东西', () => {
  const tk = createTracker({ ttlMs: 30000, gateCells: 6, mergeCells: 0 });
  tk.step([cand(20, 20)], 0);
  const id = tk.snapshot()[0].id;
  // 中间 3 秒什么都没有
  for (let t = DT; t < 3000; t += DT) tk.step([], t);
  const out = tk.step([cand(20, 20)], 3000);
  assert.equal(out[0].isNew, false, '不该判成新东西');
  assert.equal(out[0].track.id, id);
});

test('消失超过 ttl 之后回来：算新东西', () => {
  const tk = createTracker({ ttlMs: 2000, gateCells: 6, mergeCells: 0 });
  tk.step([cand(20, 20)], 0);
  const id = tk.snapshot()[0].id;
  const out = tk.step([cand(20, 20)], 5000);
  assert.equal(out[0].isNew, true);
  assert.notEqual(out[0].track.id, id);
});

test('一帧里跳得很远：速度估计被钳住，下一帧在原地附近还能接上', () => {
  const tk = createTracker({ ttlMs: 30000, gateCells: 6, mergeCells: 0 });
  tk.step([cand(10, 20)], 0);
  // 一帧跳 5 格 → 折成 cells/sec 是 60，必须被钳到 20
  tk.step([cand(15, 20)], DT);
  const v = Math.hypot(tk.snapshot()[0].vx, tk.snapshot()[0].vy);
  assert.ok(v <= 20.001, `速度应被钳到 20 格/秒以内，实际 ${v.toFixed(2)}`);
  // 再过一帧，块没动 —— 仍应接上同一条（不是靠外推，是靠"到当前位置"的距离）
  const out = tk.step([cand(15, 20)], DT * 2);
  assert.equal(out[0].isNew, false);
});

test('两个离得远的东西：始终是两条', () => {
  const tk = createTracker({ ttlMs: 30000, gateCells: 6, mergeCells: 12 });
  for (let i = 0; i < 10; i += 1) {
    tk.step([cand(10, 10), cand(50, 28)], i * DT);
  }
  assert.equal(tk.size, 2);
});

test('snapshot 能看出报过没报过', () => {
  const tk = createTracker({ ttlMs: 30000, gateCells: 6, mergeCells: 0 });
  const out = tk.step([cand(20, 20)], 0);
  out[0].track.reported = true;
  out[0].track.reportedAt = 1234;
  const s = tk.snapshot()[0];
  assert.equal(s.reported, true);
  assert.equal(s.lastAt, 0);
});
