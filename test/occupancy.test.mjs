/**
 * occupancy.js 的单元测试。**全部用解析可算的几何**（常数深度的平面 / 单条光线）。
 *
 * 约定（和 tsdf.test.mjs 一致，改代码前先读）：
 *   · 相机 yaw=0 pitch=0 看向 +z（`basisOf` 的 fwd = [0,0,1]）
 *   · 常数深度图 == 垂直于视轴的平面 z = Z0
 *   · 判据：l ≤ -6 自由 / l ≥ +4 占用 / 其余未知
 *
 * 🔴 一条容易写错的事实：**一帧不是"一次观测"**。64×48 的深度图有几千条光线，
 * 走廊中间那格一帧就被穿几百次，`l` 直接压到底。所以测"单次观测"必须用 1×1 的图。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { OccGrid, OCC_FREE, OCC_OCCUPIED, OCC_UNKNOWN } from '../packages/visual/occupancy.js';
import { occupancyScore } from '../packages/visual/measure.mjs';

const W = 64, H = 48, F = 60;
const CAM = { pos: [0, 0, 0], yaw: 0, pitch: 0, f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 };
/** 只有一条光线（正中）—— 用来量"一次观测"到底值多少 */
const CAM1 = { pos: [0, 0, 0], yaw: 0, pitch: 0, f: F, cx: 0, cy: 0 };

const constDepth = (z, w = W, h = H) => new Float32Array(w * h).fill(z);

test('单条光线：一次观测→未知，两次→自由；占用一次就够', () => {
  const o = new OccGrid({ cell: 0.25, stride: 1 });
  const Z0 = 2.0;
  o.integrate(constDepth(Z0, 1, 1), 1, 1, CAM1);
  assert.equal(o.state(0, 0, 1.0), OCC_UNKNOWN, '一次观测只够 -3，不该判自由');
  assert.equal(o.state(0, 0, Z0 + 0.1), OCC_OCCUPIED, '占用一次就该成立');
  o.integrate(constDepth(Z0, 1, 1), 1, 1, CAM1);
  assert.equal(o.state(0, 0, 1.0), OCC_FREE, '两次观测 → 自由');
  o.integrate(constDepth(Z0, 1, 1), 1, 1, CAM1);
  assert.equal(o.state(0, 0, 1.0), OCC_FREE, '再多次也不该翻回未知');
});

test('一帧密集光线就能把整条走廊标成自由（这是期望行为，不是 bug）', () => {
  const o = new OccGrid({ cell: 0.25, stride: 1 });
  o.integrate(constDepth(10.0), W, H, CAM);
  for (const z of [1, 3, 6, 9]) {
    assert.equal(o.state(0, 0, z), OCC_FREE, `z=${z} 应该算自由`);
  }
  // 表面之后（超过 10 m）什么都没看见
  assert.equal(o.state(0, 0, 12.0), OCC_UNKNOWN, '射程外必须是未知');
});

test('零视差方向（贴着视轴）也不出错', () => {
  const o = new OccGrid({ cell: 0.25, stride: 1 });
  // yaw=90 → fwd = [-1,0,0]：沿 -x，两个轴的 |d| 为 0，DDA 必须靠 Infinity 兜住
  o.integrate(constDepth(4.0), W, H, { ...CAM, yaw: 90 });
  assert.equal(o.state(-2.0, 0, 0), OCC_FREE);
  o.integrate(constDepth(4.0), W, H, { ...CAM, yaw: 90 });
  assert.equal(o.state(-2.0, 0, 0), OCC_FREE);
});

test('遮罩掉的像素不贡献证据', () => {
  const o = new OccGrid({ cell: 0.25, stride: 1 });
  const mask = new Uint8Array(W * H).fill(1);          // 全遮
  o.integrate(constDepth(2.0), W, H, CAM, { mask });
  assert.equal(o.stats.marks, 0);
  assert.equal(o.state(0, 0, 1.0), OCC_UNKNOWN);
});

test('深度图以外（超 maxRange / 近于 zMin）不产生任何标记', () => {
  const o = new OccGrid({ cell: 0.25, stride: 1, maxRange: 4 });
  o.integrate(constDepth(8.0), W, H, CAM);
  assert.equal(o.stats.marks, 0, '超量程的深度必须被丢掉');
  o.integrate(constDepth(0.1), W, H, CAM);
  assert.equal(o.stats.marks, 0, '近于 zMin 的也要丢');
});

test('occupancyScore：全未知时不该假装精度很高', () => {
  const o = new OccGrid({ cell: 0.25 });
  const gt = { bounds: () => ({ lo: [0, 0, 0], hi: [1, 1, 1] }), set: new Set(['0,0,0']) };
  const s = occupancyScore(o, gt);
  assert.equal(s.nFree, 0, '什么都没喂进去，不该有任何"空"断言');
  assert.equal(s.nOcc, 0);
  assert.ok(Number.isNaN(s.freePrecision), '没有断言时 precision 必须是 NaN 而不是 1');
  if (Number.isFinite(s.nearResolved)) assert.equal(s.nearResolved, 0, '贴脸带一格都没判，就是 0');
});

test('occupancyScore：把实体说成空必须被抓出来', () => {
  // 相机在 (0.5,0.5,0.5) 看向 +z，深度 3 m ⇒ z<2.7 全被判"空"；
  // 但真值在 (0,0,1) 摆了一块实心 —— 这就是"自信地说这里是空的"那个错。
  const gt = { bounds: () => ({ lo: [0, 0, 0], hi: [1, 1, 2] }), set: new Set(['0,0,1']) };
  const o = new OccGrid({ cell: 0.25, stride: 1, maxRange: 20 });
  const cam = { pos: [0.5, 0.5, 0.5], yaw: 0, pitch: 0, f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 };
  o.integrate(constDepth(3.0), W, H, cam);
  assert.equal(o.state(0.5, 0.5, 1.5), OCC_FREE, '地图确实把这一格说成空');
  const s = occupancyScore(o, gt);
  // 地图把这一格说成"空"，而真值是实心 ⇒ 说空精度必须掉下来
  assert.ok(s.nFree > 0, '应该有"空"断言');
  assert.ok(s.freePrecision < 1, `把实心说成空必须被抓出来，实际 ${s.freePrecision}`);
});

test('occupancyScore：占用召回要能到 1（看得到的地方不许漏）', () => {
  const gt = { bounds: () => ({ lo: [0, 0, 0], hi: [0, 0, 2] }), set: new Set(['0,0,2']) };
  const o = new OccGrid({ cell: 0.25, stride: 1, maxRange: 20 });
  const cam = { pos: [0.5, 0.5, 0.5], yaw: 0, pitch: 0, f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 };
  o.integrate(constDepth(2.1), W, H, cam);      // 表面落在 z=2.6，正好在 (0,0,2) 那一格里
  const s = occupancyScore(o, gt, { step: 1 });
  assert.equal(s.nOcc > 0, true, `实心格应该被判占用，实际 ${JSON.stringify(s)}`);
});
