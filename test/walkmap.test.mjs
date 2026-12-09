/**
 * walkmap 的单元测试：地面高度、净空、A*。
 * 场景用"从上往下看"的常数深度图造 —— 相机在 y=2 朝下，深度 2 → 地面 y=0。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Tsdf } from '../packages/visual/tsdf.js';
import { buildWalkmap, astar, cellOf } from '../packages/plan/walkmap.js';

const W = 160, H = 120, F = 120;
/** 相机在 (0, 2, 0)，pitch=90 朝下看 */
const DOWN = { pos: [0, 2, 0], yaw: 0, pitch: 90, f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 };

function floorDepth(z, w = W, h = H) { return new Float32Array(w * h).fill(z); }
/** 左半边是 1 m 高的台子（深度 1），右半边地面（深度 2） */
function platformDepth(w = W, h = H) {
  const d = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) d[y * w + x] = x < w / 2 ? 1.0 : 2.0;
  }
  return d;
}

test('俯视常数深度 → 地面高度 = 相机高度 − 深度', () => {
  const t = new Tsdf({ voxel: 0.1 });
  t.integrate(floorDepth(2.0), W, H, DOWN);
  const wm = buildWalkmap(t);
  const ys = [];
  for (let i = 0; i < wm.floor.length; i++) if (wm.walk[i]) ys.push(wm.floor[i]);
  assert.ok(ys.length > 100, `可走格太少 ${ys.length}`);
  ys.sort((a, b) => a - b);
  assert.ok(Math.abs(ys[ys.length >> 1]) < 0.03, `地面高度 ${ys[ys.length >> 1]}`);
});

test('没有天花板 → 处处可走', () => {
  const t = new Tsdf({ voxel: 0.1 });
  t.integrate(floorDepth(2.0), W, H, DOWN);
  const wm = buildWalkmap(t);
  const c = cellOf(wm, 0, 0);
  assert.equal(wm.walk[c], 1);
  assert.ok(Number.isNaN(wm.ceil[c]), '天花板应该是 NaN');
});

test('台阶：两级高差 1 m > maxStepUp → 不判可走（跨不过去）', () => {
  const t = new Tsdf({ voxel: 0.1 });
  t.integrate(platformDepth(), W, H, DOWN);
  const wm = buildWalkmap(t);
  // 左右两半的地面高度应该差 1 m
  const lefts = [], rights = [];
  for (let z = 0; z < wm.nz; z++) {
    for (let x = 0; x < wm.nx; x++) {
      const i = z * wm.nx + x;
      if (wm.walk[i]) (x < wm.nx / 2 ? lefts : rights).push(wm.floor[i]);
    }
  }
  assert.ok(lefts.length > 50 && rights.length > 50);
  const ml = lefts.sort((a, b) => a - b)[lefts.length >> 1];
  const mr = rights.sort((a, b) => a - b)[rights.length >> 1];
  // 朝向不写死（pitch=90 时屏幕 x 对应世界 -x），只要求两侧差 1 m 且各是一个整数高度
  assert.ok(Math.abs(Math.abs(ml - mr) - 1.0) < 0.06, `两侧高度 ${ml} / ${mr}`);
  const lo = Math.min(ml, mr);
  assert.ok(Math.abs(lo) < 0.06, `低的一侧应贴地，实际 ${lo}`);
  assert.ok(Math.abs(ml - 0) < 0.06 || Math.abs(mr - 0) < 0.06, '总有一侧在地面');
  assert.ok(Math.abs(ml - 1) < 0.06 || Math.abs(mr - 1) < 0.06, '总有一侧在台面');
  // 台阶立面那几格没有可靠地面（NaN），所以不该有可走格横跨立面 —— 由下面的 A* 断言兜底
});

test('A* 同侧能找到路，跨台阶找不到', () => {
  const t = new Tsdf({ voxel: 0.1 });
  t.integrate(platformDepth(), W, H, DOWN);
  const wm = buildWalkmap(t);
  const midZ = wm.z0 + (wm.nz >> 1) * wm.cell;
  const near = wm.x0 + 4 * wm.cell, far = wm.x0 + (wm.nx - 5) * wm.cell;
  const l0 = wm.x0 + 4 * wm.cell, l1 = wm.x0 + Math.floor(wm.nx * 0.3) * wm.cell;
  assert.ok(astar(wm, [l0, midZ], [l1, midZ]), '同一侧应该有路');
  assert.equal(astar(wm, [near, midZ], [far, midZ]), null, '1 m 台阶不该跨得过去');
});

test('空 TSDF 直接抛错，不返回半成品', () => {
  assert.throws(() => buildWalkmap(new Tsdf({ voxel: 0.1 })));
});

// ── 增量走行图（T3）：必须和全量**逐位一致** ────────────────────────────
//
// 这一条是"增量"这个说法的全部意义。允许"差 0.5% 以内"的说法会在
// "地图自己在两版之间抖动"时变成噪声源，所以这里钉的是 **0**。
import { WalkmapBuilder } from '../packages/plan/walkmap.js';

function sameMap(a, b) {
  assert.equal(a.nx, b.nx, '栅格宽不同');
  assert.equal(a.nz, b.nz, '栅格高不同');
  assert.equal(a.x0, b.x0); assert.equal(a.z0, b.z0);
  let walkDiff = 0, floorDiff = 0;
  for (let i = 0; i < a.walk.length; i++) {
    if (a.walk[i] !== b.walk[i]) walkDiff++;
    const fa = a.floor[i], fb = b.floor[i];
    const na = fa === fa, nb = fb === fb;
    if (na !== nb) floorDiff++;
    else if (na && Math.abs(fa - fb) > 1e-6) floorDiff++;
  }
  assert.equal(walkDiff, 0, `可走格差 ${walkDiff} 个`);
  assert.equal(floorDiff, 0, `地面高度差 ${floorDiff} 个`);
}

test('增量 == 全量：连喂几帧之后逐格相同', () => {
  const t = new Tsdf({ voxel: 0.1 });
  t.integrate(floorDepth(2.0), W, H, DOWN);
  const b = new WalkmapBuilder(t, {});
  const inc1 = b.update();
  sameMap(inc1, buildWalkmap(t));

  // 相机往 +z 挪一点、带点倾角再喂一帧（新块 + 老块一起变）
  const cam2 = { ...DOWN, pos: [0.3, 2, 1.2], pitch: 80 };
  t.integrate(floorDepth(2.0), W, H, cam2);
  const inc2 = b.update();
  sameMap(inc2, buildWalkmap(t));
  assert.ok(inc2.stats.walkable > 0);
});

test('增量能看到"新出现的东西"（不是缓存里的老图）', () => {
  const t = new Tsdf({ voxel: 0.1 });
  t.integrate(floorDepth(2.0), W, H, DOWN);
  const b = new WalkmapBuilder(t, {});
  const before = b.update();
  const n0 = before.stats.walkable;

  // 相机横向挪 1.2 m 再喂一帧：地图会长出新的一片（新块 + 老块一起变）
  const cam2 = { ...DOWN, pos: [1.2, 2, 0], pitch: 80 };
  t.integrate(platformDepth(), W, H, cam2);
  const after = b.update();
  sameMap(after, buildWalkmap(t));
  assert.notEqual(after.stats.walkable, n0, '新观测应该改变可走格数');
  assert.ok(after.nx >= before.nx, '地图只许长不许缩');
});
