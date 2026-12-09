/**
 * actions.test.mjs — T1 的"搬家没改行为"证据。
 *
 * T1 是从 `planner.mjs::astarWalk` 里把邻域和代价搬进 `plan/actions.mjs`，
 * 判据是**逐位不变**。但"旧实现"已经被删了，没法直接对拍，所以这里用两个办法钉住：
 *
 * 1. **公式对拍**：独立重算一遍旧公式（`stepLen * pen + max(0,dh) * 1.5`），逐边比 cost；
 * 2. **冻结路径**：一张带墙的小图上的完整路径写死在这里。以后谁改邻域顺序或代价，
 *    这条会立刻红 —— 而那时候 `regress` 也可能一起变红，但它的反馈慢（90 s）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { clearanceField, astar } from '../packages/plan/planner.mjs';
import { grid8ActionSet } from '../packages/plan/plan/actions.mjs';

/** 一张带竖墙的小走行图：6×5，墙在 ix=3（iz=2 留门） */
function smallMap() {
  const nx = 6, nz = 5, cell = 0.25;
  const walk = new Uint8Array(nx * nz).fill(1);
  const floor = new Float32Array(nx * nz).fill(0);
  for (let z = 0; z < nz; z++) if (z !== 2) walk[z * nx + 3] = 0;
  return { nx, nz, cell, x0: 0, z0: 0, walk, floor };
}

const iOf = (wm, x, z) => z * wm.nx + x;

test('grid8ActionSet：代价与旧公式逐位一致', () => {
  const wm = smallMap();
  const clear = clearanceField(wm);
  const ctx = { maxStep: 0.62, maxDrop: 1.2, wClear: 0.8, clear };
  const cur = iOf(wm, 2, 1);
  const edges = grid8ActionSet.neighbors(wm, cur, ctx);
  assert.ok(edges.length > 0, '应该有邻边');

  const cx = cur % wm.nx, cz = (cur / wm.nx) | 0;
  for (const e of edges) {
    const nb = e.to;
    const dx = (nb % wm.nx) - cx, dz = ((nb / wm.nx) | 0) - cz;
    const dh = wm.floor[nb] - wm.floor[cur];
    const stepLen = (dx && dz ? Math.SQRT2 : 1) * wm.cell;
    const pen = 1 + ctx.wClear / Math.max(0.15, clear[nb]);
    const want = stepLen * pen + Math.max(0, dh) * 1.5;
    assert.equal(e.cost, want, `边 ${nb} 代价不一致`);
    assert.equal(grid8ActionSet.costS(e), e.cost);
    assert.equal(e.dh, dh);
    if (!dx && !dz) assert.fail('不该有自环');
  }
});

test('grid8ActionSet：斜走挡"已知障碍"但不挡"没数据"', () => {
  const wm = smallMap();
  const clear = clearanceField(wm);
  const ctx = { maxStep: 0.62, maxDrop: 1.2, wClear: 0.8, clear };
  // 门洞在 (3,2)，两侧 (3,1)/(3,3) 是墙 —— 从 (2,1) 斜着进门口必须被拒
  // （这就是 §5 那条"1 格宽门洞别斜着进，会蹭墙角"）
  const from = new Set(grid8ActionSet.neighbors(wm, iOf(wm, 2, 1), ctx).map((e) => e.to));
  assert.ok(!from.has(iOf(wm, 3, 2)), '斜着进门口应该被拒（会蹭墙角）');
  const straight = new Set(grid8ActionSet.neighbors(wm, iOf(wm, 2, 2), ctx).map((e) => e.to));
  assert.ok(straight.has(iOf(wm, 3, 2)), '正对着门口应该能进');

  // 把 (3,1) 改成"没数据"（walk=0 且 floor=NaN），斜走仍应允许
  const wm2 = smallMap();
  wm2.walk[iOf(wm2, 3, 1)] = 0;
  wm2.floor[iOf(wm2, 3, 1)] = NaN;
  const to2 = new Set(grid8ActionSet
    .neighbors(wm2, iOf(wm2, 2, 1), { ...ctx, clear: clearanceField(wm2) })
    .map((e) => e.to));
  assert.ok(to2.has(iOf(wm2, 3, 2)), '"没数据"的洞不该挡住斜走（否则图会被切碎）');
});

test('astar：带墙小图上的路径被冻结（改邻域/代价这里立刻红）', () => {
  const wm = smallMap();
  const r = astar(wm, iOf(wm, 0, 0), iOf(wm, 5, 4));
  assert.ok(r, '应该有路');
  const cells = r.path.map(([x, , z]) => `${Math.round(x / wm.cell)},${Math.round(z / wm.cell)}`);
  assert.deepEqual(cells, ['0,0', '1,1', '2,2', '3,2', '4,2', '5,3', '5,4']);
  assert.equal(+r.cost.toFixed(4), 5.5077);
});

test('plan/actions 是一份合法 ActionSet（id/spec/neighbors/costS 齐全）', () => {
  for (const k of ['id', 'spec', 'neighbors', 'costS']) assert.ok(k in grid8ActionSet, `缺 ${k}`);
  assert.equal(grid8ActionSet.id, 'grid8');
  assert.equal(grid8ActionSet.spec.canDig, false);
  assert.equal(grid8ActionSet.spec.canPlace, false);
  assert.equal(grid8ActionSet.spec.jumpGap, 0);
});

test('diffdrive（真机底盘）：0.3 m 的台阶过不去，grid8 过 == ActionSet 真的换了腿脚', async () => {
  const { diffDriveActionSet } = await import('../apps/robot/real/actions.mjs');
  const nx = 8, nz = 3, cell = 0.25;
  const walk = new Uint8Array(nx * nz).fill(1);
  const floor = new Float32Array(nx * nz).fill(0);
  // x ≥ 4 那一半抬高 0.3 m：grid8 的 0.62 台阶能上，diffdrive 的 0.15 上不去
  for (let z = 0; z < nz; z++) for (let x = 4; x < nx; x++) floor[z * nx + x] = 0.3;
  const wm = { nx, nz, cell, x0: 0, z0: 0, walk, floor };
  const s = 1 * nx + 0, g = 1 * nx + 7;
  const a = astar(wm, s, g, { actions: grid8ActionSet });
  const b = astar(wm, s, g, { actions: diffDriveActionSet });
  assert.ok(a, 'grid8 应该能上去（0.3 ≤ 0.62）');
  assert.equal(b, null, 'diffdrive 不该上去（0.3 > 0.15）');
});
