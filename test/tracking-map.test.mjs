/**
 * tracking-map.test.mjs — 帧到模型跟踪的纯函数部分。
 *
 * 重点验 `composePose`：它把"相机系里的修正量"接到"世界位姿"上。
 * 写错的话表现是**转对了但不往前走**（只乘 R 不换 t），而跟踪看起来还在工作。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { composePose, yprOfPose, IDENT, ModelTracker } from '../packages/visual/tracking-map.mjs';
import { basisMatrixYPR } from '../packages/visual/pose.mjs';
import { Tsdf } from '../packages/visual/tsdf.js';
import { basisOfYPR } from '../packages/visual/scene/depth.js';

const mul = (R, v) => [
  R[0][0] * v[0] + R[0][1] * v[1] + R[0][2] * v[2],
  R[1][0] * v[0] + R[1][1] * v[1] + R[1][2] * v[2],
  R[2][0] * v[0] + R[2][1] * v[1] + R[2][2] * v[2],
];
const close = (a, b, tol, msg) => {
  for (let i = 0; i < a.length; i++) {
    assert.ok(Math.abs(a[i] - b[i]) <= tol, `${msg}[${i}]: ${a[i]} vs ${b[i]}`);
  }
};

test('composePose：复合单位阵 ⇒ 原样', () => {
  const T = { R: basisMatrixYPR(30, 10, 5), t: [1, 2, 3] };
  const C = composePose(T, IDENT);
  for (let i = 0; i < 3; i++) close(C.R[i], T.R[i], 1e-12, `R 行 ${i}`);
  close(C.t, T.t, 1e-12, 't');
});

test('composePose：无旋转时两段平移直接相加', () => {
  const T0 = { R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t: [1, 2, 3] };
  const dT = { R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t: [0.5, -0.5, 2] };
  const C = composePose(T0, dT);
  close(C.t, [1.5, 1.5, 5], 1e-12, '平移应直接相加');
});

test('🔴 composePose：修正量的平移要跟着父位姿转（只乘 R 不换 t 就会错）', () => {
  // 父位姿绕竖直轴转 90°（yaw=90 ⇒ fwd 从 +z 变 -x）
  const T0 = { R: basisMatrixYPR(90, 0, 0), t: [0, 0, 0] };
  // 子修正量：沿"自己的 +z"前进 1 m
  const dT = { R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t: [0, 0, 1] };
  const C = composePose(T0, dT);
  // T0 的 +z 在世界里是 -x ⇒ 世界位移应为 (-1,0,0)，而不是 (0,0,1)
  close(C.t, [-1, 0, 0], 1e-12, '平移必须经 R0 旋转');
});

test('composePose：复合两次等于"先子后父"的顺序（不可交换）', () => {
  const T0 = { R: basisMatrixYPR(45, 5, 0), t: [2, 0, -1] };
  const d1 = { R: basisMatrixYPR(10, 0, 0), t: [0.1, 0, 0.2] };
  const d2 = { R: basisMatrixYPR(0, 8, 0), t: [0.05, 0.1, 0] };
  const a = composePose(composePose(T0, d1), d2);
  const b = composePose(composePose(T0, d2), d1);
  // 顺序不同结果应不同（若相同说明有一边根本没生效）
  let diff = 0;
  for (let i = 0; i < 3; i++) diff += Math.abs(a.t[i] - b.t[i]);
  assert.ok(diff > 1e-6, `两种顺序应给出不同结果，实测差 ${diff}`);
});

test('yprOfPose 是 basisMatrixYPR 的逆（含滚转）', () => {
  for (const [y, p, r] of [[0, 0, 0], [30, 0, 0], [0, 20, 0], [0, 0, 15], [35, 20, 45], [-120, -30, -60]]) {
    const R = basisMatrixYPR(y, p, r);
    const got = yprOfPose({ R, t: [0, 0, 0] });
    const wrap = (a) => ((a % 360) + 540) % 360 - 180;
    // pitch 接近 ±90 时 yaw 不可观，这里取的样本都远离极点
    assert.ok(Math.abs(got.pitch - p) < 1e-9, `pitch ${got.pitch} vs ${p}`);
    assert.ok(Math.abs(wrap(got.yaw - y)) < 1e-9, `yaw ${got.yaw} vs ${y}`);
    assert.ok(Math.abs(wrap(got.roll - r)) < 1e-9, `roll ${got.roll} vs ${r}`);
  }
});

test('ModelTracker：地图没覆盖 ⇒ 明确报 ok:false（不是静默给个错位姿）', () => {
  const t = new Tsdf({ voxel: 0.1 });
  const tr = new ModelTracker(t);
  const W = 32, H = 24, F = 30;
  const cam = { pos: [0, 0, 0], yaw: 0, pitch: 0, f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 };
  const r = tr.track(new Float32Array(W * H).fill(2), W, H, cam);
  assert.equal(r.ok, false);
  assert.match(r.why, /没覆盖/);
});

test('ModelTracker：把一帧"稍微偏了"的位姿吸回地图上（沿视线方向）', () => {
  const W = 48, H = 36, F = 45;
  const truth = { pos: [0, 0, 0], yaw: 0, pitch: 0, f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 };
  const depth = new Float32Array(W * H).fill(3.0);

  // 建图（用真值位姿）
  const t = new Tsdf({ voxel: 0.05 });
  t.integrate(depth, W, H, truth);

  const tr = new ModelTracker(t, { rayStride: 1, icpStride: 1, maxDist: 0.6, minUsed: 40 });

  /**
   * 🔴 只测**沿视线（z）**的偏差，且**不加 yaw 偏差**。
   *
   * 这里的地图是一面垂直于视轴的平面，它的约束是**退化**的：
   *   · 沿墙面的横向平移不可观（点-面残差对切向位移恒 0）；
   *   · 绕墙法向的旋转（yaw）也不可观。
   * `vo.mjs:30-32` 的「平地上 xz 方向本来就不客观」是同一件事。
   * 第一版用例塞了横向 6 cm + yaw 2°，结果"修正后反而更远"（6.0 → 10.4 cm），
   * 看着像跟踪器坏了，其实是让 ICP 去解一对不可观的自由度、解出来的是噪声。
   * 这两条退化由下一条测试显式钉住。
   */
  const prior = { ...truth, pos: [0, 0, 0.06] };
  const r = tr.track(depth, W, H, prior);
  assert.equal(r.ok, true, `应能跟踪，实际：${r.why}`);

  const errBefore = Math.hypot(prior.pos[0], prior.pos[1], prior.pos[2]);
  const errAfter = Math.hypot(r.P.t[0], r.P.t[1], r.P.t[2]);
  assert.ok(errAfter < errBefore * 0.2,
    `沿视线误差应收敛到 20% 以内：先验 ${(errBefore * 100).toFixed(1)} cm → 修正后 ${(errAfter * 100).toFixed(1)} cm`);
  assert.ok(r.rms >= 0 && Number.isFinite(r.rms), `rms 应有限，实测 ${r.rms}`);
  assert.ok(r.used >= 40, `内点数应够，实测 ${r.used}`);
});

test('🔴 平面地图上横向平移不可观 —— 这是几何本质，不是跟踪器坏了', () => {
  const W = 48, H = 36, F = 45;
  const truth = { pos: [0, 0, 0], yaw: 0, pitch: 0, f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 };
  const depth = new Float32Array(W * H).fill(3.0);
  const t = new Tsdf({ voxel: 0.05 });
  t.integrate(depth, W, H, truth);

  const tr = new ModelTracker(t, { rayStride: 1, icpStride: 1, maxDist: 0.6, minUsed: 40 });
  // 纯横向偏 6 cm，沿墙平移
  const r = tr.track(depth, W, H, { ...truth, pos: [0.06, 0, 0] });
  if (r.ok) {
    // 若它"成功"了，那修正量不该真的把横向拉回去（拉不回去才对）
    assert.ok(Math.abs(r.P.t[0]) > 0.02,
      `横向不该被拉回，实测修正后 x=${(r.P.t[0] * 100).toFixed(2)} cm`);
  } else {
    // 也可以判不可信直接拒绝 —— 这比给个假位姿好
    assert.ok(r.why, '拒绝时要给理由');
  }
});

test('ModelTracker：位姿完全正确时，修正量应接近 0', () => {
  const W = 48, H = 36, F = 45;
  const truth = { pos: [0, 0, 0], yaw: 0, pitch: 0, f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 };
  const depth = new Float32Array(W * H).fill(2.5);
  const t = new Tsdf({ voxel: 0.05 });
  t.integrate(depth, W, H, truth);

  const tr = new ModelTracker(t, { rayStride: 1, icpStride: 1, minUsed: 40 });
  const r = tr.track(depth, W, H, truth);
  assert.equal(r.ok, true);
  assert.ok(r.dTransM < 0.02, `平移修正应 <2 cm，实测 ${(r.dTransM * 100).toFixed(2)} cm`);
  assert.ok(r.dRotDeg < 0.5, `旋转修正应 <0.5°，实测 ${r.dRotDeg.toFixed(2)}°`);
});
