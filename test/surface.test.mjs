/** Surface Nets 的单元测试：平面、法向、面积、顶点不重复。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Tsdf } from '../packages/visual/tsdf.js';
import { surfaceNets, meshArea } from '../packages/visual/surface.js';

const W = 160, H = 120, F = 120;
const CAM = { pos: [0, 0, 0], yaw: 0, pitch: 0, f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 };
const plane = (z) => new Float32Array(W * H).fill(z);

test('垂直平面：顶点都落在 z=Z0 附近，法向沿 ±z', () => {
  const t = new Tsdf({ voxel: 0.1 });
  t.integrate(plane(2.5), W, H, CAM);
  const m = surfaceNets(t);
  assert.ok(m.nv > 500, `顶点太少 ${m.nv}`);
  assert.ok(m.nq > 500, `面太少 ${m.nq}`);
  const zs = [];
  let nzOk = 0;
  for (let i = 0; i < m.nv; i++) {
    zs.push(m.pos[i * 3 + 2]);
    if (Math.abs(m.nrm[i * 3 + 2]) > 0.9) nzOk++;
  }
  zs.sort((a, b) => a - b);
  const med = zs[zs.length >> 1];
  const p90 = zs[Math.floor(zs.length * 0.9)];
  assert.ok(Math.abs(med - 2.5) < 0.01, `中位 z ${med}`);
  assert.ok(Math.abs(p90 - 2.5) < 0.02, `P90 z ${p90}`);
  assert.ok(nzOk / m.nv > 0.98, `法向不对 ${nzOk}/${m.nv}`);
});

test('面积接近视场覆盖的面积', () => {
  const t = new Tsdf({ voxel: 0.1 });
  t.integrate(plane(2.0), W, H, CAM);
  const m = surfaceNets(t);
  // 视场在 z=2 处的宽高：2·(W/2)/F·Z 与 2·(H/2)/F·Z
  const wWorld = (W / F) * 2.0, hWorld = (H / F) * 2.0;
  const expect = wWorld * hWorld;
  const a = meshArea(m);
  assert.ok(a > expect * 0.75 && a < expect * 1.05, `面积 ${a.toFixed(2)} vs 期望 ${expect.toFixed(2)}`);
});

test('四边形索引都在范围内，且每个顶点至少被一个面用到（或明确是孤点）', () => {
  const t = new Tsdf({ voxel: 0.1 });
  t.integrate(plane(2.0), W, H, CAM);
  const m = surfaceNets(t);
  const used = new Uint8Array(m.nv);
  for (let i = 0; i < m.quads.length; i++) {
    const v = m.quads[i];
    assert.ok(v >= 0 && v < m.nv, `索引越界 ${v}`);
    used[v] = 1;
  }
  let orphan = 0;
  for (let i = 0; i < m.nv; i++) if (!used[i]) orphan++;
  assert.ok(orphan / m.nv < 0.05, `孤点太多 ${orphan}/${m.nv}`);
});

test('空 TSDF 不炸', () => {
  const t = new Tsdf({ voxel: 0.1 });
  const m = surfaceNets(t);
  assert.equal(m.nv, 0);
  assert.equal(m.nq, 0);
});

test('权重门槛：minWeight 抬高到离谱会清空，正常门槛留全', () => {
  const t = new Tsdf({ voxel: 0.1 });
  t.integrate(plane(2.0), W, H, CAM, { wInc: 4 });
  const a = surfaceNets(t, { minWeight: 1 });
  const b = surfaceNets(t, { minWeight: 1000 });
  assert.ok(a.nv > 0);
  assert.equal(b.nv, 0, '门槛高到 1000，一个不该剩');
  assert.equal(b.nq, 0);
});
