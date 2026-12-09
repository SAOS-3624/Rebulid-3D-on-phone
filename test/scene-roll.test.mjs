/**
 * scene-roll.test.mjs — 滚转自由度（P0）。
 *
 * 验收标准（方案 v2 §2）：
 *   ① `basisOfYPR(y,p,0)` 与 `basisOf(y,p)` **逐位相同**（不是"差 1e-16"）——
 *      老路径全部走 roll=0，任何浮点漂移都会让既有 golden 基线整体偏一点点。
 *   ② 四元数 → basis → 四元数往返；
 *   ③ `yprOfBasis` 是 `basisOfYPR` 的逆（含非零 roll）；
 *   ④ 三轴始终正交归一，且 `right × fwd = up` 这条约定不能因为加了 roll 就变。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  basisOf,
  basisOfYPR,
  yprOfBasis,
  basisOfQuat,
  quatOfBasis,
  quatToMatrix,
  matrixToQuat,
} from '../packages/visual/scene/depth.js';
import { basisMatrix, basisMatrixYPR, yawPitchOf } from '../packages/visual/pose.mjs';
import { Tsdf } from '../packages/visual/tsdf.js';

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const norm = (a) => Math.hypot(a[0], a[1], a[2]);
const closeArr = (a, b, tol, msg) => {
  for (let i = 0; i < a.length; i++) {
    assert.ok(Math.abs(a[i] - b[i]) <= tol, `${msg} [${i}]: ${a[i]} vs ${b[i]}`);
  }
};

/** 位姿样本：覆盖四个象限 + 两个极点附近 + 非零 pitch。 */
const ANGLES = [
  [0, 0], [90, 0], [-90, 0], [180, 0], [-135, 0],
  [0, 30], [0, -30], [45, 15], [-60, -20], [120, 45], [200, -70],
];
const ROLLS = [0, 1, -1, 5, -5, 30, -30, 90, -90, 179];

test('① roll=0 时 basisOfYPR 与 basisOf **逐位相同**（老路径不能漂）', () => {
  for (const [y, p] of ANGLES) {
    const a = basisOf(y, p);
    const b = basisOfYPR(y, p, 0);
    // 逐位：容差 0（不是"近似相等"）
    closeArr(a.fwd, b.fwd, 0, `fwd @(${y},${p})`);
    closeArr(a.right, b.right, 0, `right @(${y},${p})`);
    closeArr(a.up, b.up, 0, `up @(${y},${p})`);
    // 连结构也要一样（多一个字段就是契约变了）
    assert.deepEqual(Object.keys(b).sort(), Object.keys(a).sort(), `字段集合变了 @(${y},${p})`);
  }
});

test('② 三轴正交归一，且 right × fwd = up（加 roll 前后都成立）', () => {
  for (const [y, p] of ANGLES) {
    for (const r of ROLLS) {
      const b = basisOfYPR(y, p, r);
      const tag = `(${y},${p},roll=${r})`;
      for (const k of ['fwd', 'right', 'up']) {
        assert.ok(Math.abs(norm(b[k]) - 1) < 1e-12, `${k} 不是单位向量 @${tag}`);
      }
      assert.ok(Math.abs(dot(b.right, b.up)) < 1e-12, `right⊥up 失败 @${tag}`);
      assert.ok(Math.abs(dot(b.right, b.fwd)) < 1e-12, `right⊥fwd 失败 @${tag}`);
      assert.ok(Math.abs(dot(b.up, b.fwd)) < 1e-12, `up⊥fwd 失败 @${tag}`);
      closeArr(cross(b.right, b.fwd), b.up, 1e-12, `right×fwd≠up @${tag}`);
    }
  }
});

test('③ roll 只会转 right/up，fwd 一动不动', () => {
  for (const [y, p] of ANGLES) {
    const base = basisOf(y, p);
    for (const r of ROLLS) {
      const b = basisOfYPR(y, p, r);
      closeArr(b.fwd, base.fwd, 1e-12, `roll 不该动 fwd @(${y},${p},${r})`);
    }
  }
});

test('④ roll=+90° 时 right 变成 up、up 变成 −right（把正向钉死）', () => {
  // 先验最容易看错的那一格：yaw=pitch=0 时 right=(−1,0,0)、up=(0,1,0)、fwd=(0,0,1)
  const b = basisOfYPR(0, 0, 90);
  closeArr(b.right, [0, 1, 0], 1e-12, 'roll=90 ⇒ right 应变成 up');
  closeArr(b.up, [1, 0, 0], 1e-12, 'roll=90 ⇒ up 应变成 −right = (1,0,0)');
  closeArr(b.fwd, [0, 0, 1], 1e-12, 'fwd 不动');
});

test('⑤ yprOfBasis 是 basisOfYPR 的逆（含非零 roll）', () => {
  for (const [y, p] of ANGLES) {
    for (const r of [...ROLLS]) {
      const got = yprOfBasis(basisOfYPR(y, p, r));
      // yaw/roll 允许 ±180 的等价表达（角度是周期量），先归一到 (−180,180]
      const wrap = (a) => {
        let v = ((a % 360) + 540) % 360 - 180;
        if (Math.abs(Math.abs(v) - 180) < 1e-9) v = 180 * Math.sign(v);
        return v;
      };
      const near = (a, b, tol) => {
        const d = wrap(a - b);
        assert.ok(Math.abs(d) <= tol, `角差 ${d}° 超 ${tol}° (${a} vs ${b})`);
      };
      near(got.pitch, p, 1e-9);
      // pitch 接近 ±90 时 yaw 不可观，跳过 yaw 比较
      if (Math.abs(Math.abs(p) - 90) > 1e-6) near(got.yaw, wrap(y), 1e-9);
      if (Math.abs(Math.abs(p) - 90) > 1e-6) near(got.roll, r, 1e-9);
    }
  }
});

test('⑥ 四元数 ↔ basis 往返', () => {
  for (const [y, p] of ANGLES) {
    for (const r of ROLLS) {
      const b0 = basisOfYPR(y, p, r);
      const q = quatOfBasis(b0);
      assert.ok(Math.abs(Math.hypot(q.w, q.x, q.y, q.z) - 1) < 1e-12, '四元数未归一');
      const b1 = basisOfQuat(q);
      closeArr(b1.right, b0.right, 1e-12, `right 往返 @(${y},${p},${r})`);
      closeArr(b1.up, b0.up, 1e-12, `up 往返 @(${y},${p},${r})`);
      closeArr(b1.fwd, b0.fwd, 1e-12, `fwd 往返 @(${y},${p},${r})`);
    }
  }
});

test('⑦ 四元数特例：单位四元数 = 朝 +z，right 朝 −x（对上 MC 惯例）', () => {
  const b = basisOfQuat({ w: 1, x: 0, y: 0, z: 0 });
  closeArr(b.fwd, [0, 0, 1], 1e-12, 'fwd 应朝 +z');
  closeArr(b.right, [-1, 0, 0], 1e-12, 'right 应朝 −x（MC: yaw 0 → +z, right=−x）');
  closeArr(b.up, [0, 1, 0], 1e-12, 'up 应朝 +y');
});

test('⑧ basisMatrixYPR 与 basisOfYPR 同源（列 = [right up fwd]）', () => {
  for (const [y, p] of ANGLES) {
    for (const r of ROLLS) {
      const b = basisOfYPR(y, p, r);
      const M = basisMatrixYPR(y, p, r);
      for (let i = 0; i < 3; i++) {
        assert.ok(Math.abs(M[i][0] - b.right[i]) < 1e-12, `M[${i}][0]≠right @(${y},${p},${r})`);
        assert.ok(Math.abs(M[i][1] - b.up[i]) < 1e-12, `M[${i}][1]≠up @(${y},${p},${r})`);
        assert.ok(Math.abs(M[i][2] - b.fwd[i]) < 1e-12, `M[${i}][2]≠fwd @(${y},${p},${r})`);
      }
    }
    // roll=0 时逐位等于老的 basisMatrix
    assert.deepEqual(basisMatrixYPR(y, p, 0), basisMatrix(y, p));
  }
});

test('⑨ 矩阵正交、det = −1（相机基是左手系的既有约定）', () => {
  for (const [y, p] of ANGLES) {
    for (const r of ROLLS) {
      const M = basisMatrixYPR(y, p, r);
      // MᵀM = I
      for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
          let s = 0;
          for (let k = 0; k < 3; k++) s += M[k][i] * M[k][j];
          assert.ok(Math.abs(s - (i === j ? 1 : 0)) < 1e-12, `MᵀM 非单位 @(${y},${p},${r})`);
        }
      }
      const det =
        M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]) -
        M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0]) +
        M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0]);
      // 相机基 [right up fwd] 在 MC 惯例下 det = −1（pgo.mjs 的注释记着这个坑）
      assert.ok(Math.abs(det + 1) < 1e-12, `det 应为 −1，实测 ${det} @(${y},${p},${r})`);
    }
  }
});

test('⑩ 🔴 带 roll 且 pitch≠0 时 yawPitchOf 会给出错的 yaw（用 yprOfBasis）', () => {
  // 锁死这个"已知缺陷"：防止以后有人以为 yawPitchOf 万能，用它处理手机 IMU 数据。
  // 🔴 两个坑叠在一起才看得出偏差，第一版两条都踩了：
  //    ① yaw=0 时 right 恒为 (−1,0,0)，roll 转不动它的 x/z，错值恰好为 0；
  //    ② pitch=0 时 fwd 水平，roll 绕 fwd 转完 right 还在水平面内，yaw 也不偏。
  //    ⇒ 必须同时 yaw≠0 且 pitch≠0。实测 (35,20,45) 下 yawPitchOf 给 16.12°（真值 35°）。
  const M = basisMatrixYPR(35, 20, 45);
  const b = { right: [M[0][0], M[1][0], M[2][0]], up: [M[0][1], M[1][1], M[2][1]], fwd: [M[0][2], M[1][2], M[2][2]] };
  const yp = yawPitchOf(M);
  const ypr = yprOfBasis(b);
  assert.ok(Math.abs(yp.yaw - 35) > 5, `yawPitchOf 应显著偏（实测 ${yp.yaw.toFixed(2)}°，真值 35°）`);
  assert.ok(Math.abs(ypr.yaw - 35) < 1e-9, 'yprOfBasis 才给对 yaw=35');
  assert.ok(Math.abs(ypr.pitch - 20) < 1e-9, 'yprOfBasis 给出 pitch=20');
  assert.ok(Math.abs(ypr.roll - 45) < 1e-9, 'yprOfBasis 给出 roll=45');
  // pitch=0 时 yawPitchOf 不偏 —— 把这个"巧合"也钉住，说明它只是碰巧不是可靠
  const M0 = basisMatrixYPR(35, 0, 45);
  assert.ok(Math.abs(yawPitchOf(M0).yaw - 35) < 1e-9, 'pitch=0 时 yawPitchOf 恰好不偏（别据此认为它通用）');
});

test('⑪ matrixToQuat 与 quatToMatrix 互为逆（含 trace < 0 的分支）', () => {
  const cases = [
    { w: 1, x: 0, y: 0, z: 0 },
    { w: 0, x: 1, y: 0, z: 0 }, // 180° 绕 x ⇒ trace = −1，走 else 分支
    { w: 0.5, x: 0.5, y: 0.5, z: 0.5 },
    { w: Math.cos(0.3), x: 0, y: Math.sin(0.3), z: 0 },
  ];
  for (const q of cases) {
    const M = quatToMatrix(q);
    const q2 = matrixToQuat(M);
    // q 与 −q 表示同一个旋转，比对矩阵而不是分量
    const M2 = quatToMatrix(q2);
    for (let i = 0; i < 3; i++) closeArr(M2[i], M[i], 1e-12, `行 ${i} 往返`);
  }
});

test('⑫ 集成：带 roll 的 cam 能真的进 TSDF 融合（融合层不用改）', () => {
  // 方案 v2 §2 声称「融合层一行都不用改」。这一条把那个"声称"变成证据。
  const W = 64, H = 48, F = 60;
  const plain = { pos: [0, 0, 0], yaw: 0, pitch: 0, f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 };
  const depth = new Float32Array(W * H).fill(3.0);

  const t1 = new Tsdf({ voxel: 0.1 });
  const r1 = t1.integrate(depth, W, H, plain);

  // 同一个位姿，但 basis 带 20° 滚转（列 = [right up fwd]）
  const b = basisOfYPR(0, 0, 20);
  const M = [[b.right[0], b.up[0], b.fwd[0]], [b.right[1], b.up[1], b.fwd[1]], [b.right[2], b.up[2], b.fwd[2]]];
  const t2 = new Tsdf({ voxel: 0.1 });
  const r2 = t2.integrate(depth, W, H, { ...plain, basis: M });

  assert.ok(r1.updates > 0, 'roll=0 时应写入体素');
  assert.ok(r2.updates > 0, '带 roll 也应写入体素（走的是 cam.basis 分支）');
  // 同一张常数深度图、同一个位置：转 20° 不改变"有一片 3m 外的平面"这件事，
  // 体素更新数应该同一个量级（不要求相等 —— 平面转了，落在格子里的位置会变）
  assert.ok(r2.updates > r1.updates * 0.5 && r2.updates < r1.updates * 2,
    `体素更新数应同量级：roll=0 有 ${r1.updates}，roll=20° 有 ${r2.updates}`);
  assert.ok(r2.rays > 0 && Math.abs(r1.rays - r2.rays) < r1.rays * 0.05,
    '光线数不该因 roll 变化（roll 只转朝向，不改视场）');
});
