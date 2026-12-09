/**
 * tsdf-raycast.test.mjs — 从地图反投影预测深度（frame-to-model 跟踪的地基）。
 *
 * ## 判据用解析几何，不依赖数据集
 *
 * 融合一张**常数深度图** ⇒ 世界里有且只有一面**垂直于视轴、距相机 Z0** 的平面。
 * 那么从同一个相机 raycast 回去，每条射线都该打在 Z0 上（误差 ≲ 1 个体素）。
 * 这个检验同时覆盖：sdf 符号约定、块跳空、零穿越二分、前向深度换算。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { Tsdf, TSDF_DEFAULTS } from '../packages/visual/tsdf.js';
import { basisOfYPR } from '../packages/visual/scene/depth.js';

const W = 64, H = 48, F = 60;
const CAM = { pos: [0, 0, 0], yaw: 0, pitch: 0, f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 };
const constDepth = (z) => new Float32Array(W * H).fill(z);

test('空地图：raycast 全 NaN（不是 0、不是 Infinity）', () => {
  const t = new Tsdf({ voxel: 0.1 });
  const r = t.raycastDepth(W, H, CAM);
  assert.equal(r.hits, 0);
  let nan = 0;
  for (const d of r.depth) if (Number.isNaN(d)) nan++;
  assert.equal(nan, W * H, '空地图应全 NaN');
});

test('融合一面 z=3.0 的墙 ⇒ raycast 回来打在 3.0（±1 体素）', () => {
  const t = new Tsdf({ voxel: 0.1 });
  const Z0 = 3.0;
  t.integrate(constDepth(Z0), W, H, CAM);

  const r = t.raycastDepth(W, H, CAM);
  assert.ok(r.hits > 0, '应该有命中');

  const errs = [];
  let n = 0;
  for (let i = 0; i < r.depth.length; i++) {
    const d = r.depth[i];
    if (!Number.isNaN(d)) { errs.push(Math.abs(d - Z0)); n++; }
  }
  errs.sort((a, b) => a - b);
  const med = errs[errs.length >> 1];
  const p90 = errs[Math.floor(errs.length * 0.9)];
  assert.ok(med < 0.1, `中位误差应 <1 体素，实测 ${(med * 100).toFixed(2)} cm`);
  assert.ok(p90 < 0.25, `P90 应 <2.5 体素，实测 ${(p90 * 100).toFixed(2)} cm`);
  // 命中率：平面占满视场 ⇒ 绝大多数射线都该命中
  assert.ok(r.hits > n * 0.0 && r.hits / r.rays > 0.9,
    `命中率应 >90%，实测 ${(100 * r.hits / r.rays).toFixed(1)}%`);
});

test('前向深度口径：斜看一面墙，返回的仍是"沿 fwd 的距离"而非欧氏距离', () => {
  // 相机 yaw=30° 看向 +z 偏 +x 的方向，把墙放在沿 fwd 3.0 m 处
  const yaw = 30;
  const b = basisOfYPR(yaw, 0, 0);
  const cam = {
    ...CAM, yaw,
    basis: [[b.right[0], b.up[0], b.fwd[0]], [b.right[1], b.up[1], b.fwd[1]], [b.right[2], b.up[2], b.fwd[2]]],
  };
  // 先用同一套相机把常数深度融进地图
  const t = new Tsdf({ voxel: 0.1 });
  t.integrate(constDepth(3.0), W, H, cam);

  const r = t.raycastDepth(W, H, cam);
  const vals = [];
  for (const d of r.depth) if (!Number.isNaN(d)) vals.push(d);
  assert.ok(vals.length > 100, `命中太少（${vals.length}）`);
  vals.sort((a, b2) => a - b2);
  const med = vals[vals.length >> 1];
  assert.ok(Math.abs(med - 3.0) < 0.15,
    `前向深度应 ≈3.0（若错用欧氏距离会在边缘显著偏大），实测 ${med.toFixed(3)}`);
});

test('stride 降采样：点数按比例减少，且不影响每条射线的值', () => {
  const t = new Tsdf({ voxel: 0.1 });
  t.integrate(constDepth(2.5), W, H, CAM);

  const full = t.raycastDepth(W, H, CAM, { stride: 1 });
  const half = t.raycastDepth(W, H, CAM, { stride: 2 });

  assert.ok(half.rays < full.rays / 3, `stride=2 的射线数应约 1/4，实测 ${half.rays} vs ${full.rays}`);
  // 同一个像素（偶数 u,v）两边应完全一致 —— 步长只改采样密度，不该改结果
  let cmp = 0;
  for (let v = 0; v < H; v += 2) {
    for (let u = 0; u < W; u += 2) {
      const a = full.depth[v * W + u], b = half.depth[v * W + u];
      const bothNaN = Number.isNaN(a) && Number.isNaN(b);
      assert.ok(bothNaN || Math.abs(a - b) < 1e-6, `(${u},${v}) 应一致：${a} vs ${b}`);
      cmp++;
    }
  }
  assert.ok(cmp > 100);
});

test('射程外的东西打不到（zMax 截断）', () => {
  const t = new Tsdf({ voxel: 0.1, zMax: 5.0 });
  t.integrate(constDepth(3.0), W, H, CAM);
  const r = t.raycastDepth(W, H, CAM, { zMax: 1.5 });
  assert.equal(r.hits, 0, 'zMax=1.5 时，3.0 m 的墙不该被命中');
});

test('看不到背面：相机转过去问同一张地图，返回 NaN', () => {
  const t = new Tsdf({ voxel: 0.1 });
  t.integrate(constDepth(3.0), W, H, CAM);   // 墙在 +z，3 m
  // 转身 180°，看向 -z
  const cam2 = { ...CAM, yaw: 180 };
  const r = t.raycastDepth(W, H, cam2);
  assert.equal(r.hits, 0, '转身后那一侧没有表面，应全 NaN');
});
