/**
 * vo.test.mjs — 视觉里程计的几个"错了会静默"的地方。
 *
 * 这份实现的坑都是**数值**坑：不测就看不出错（轨迹会"跑得挺像"然后突然发散）。
 *   · `orthonormalize`：不做的话非正交误差每步翻倍，40 步后 0.17；
 *   · `yawOfRel`：拿 `yawPitchOfR` 读**相对**旋转会得到 180°（单位阵）；
 *   · ICP 的收敛：地面+墙这种最简单的结构化场景必须能解出已知的 (R,t)。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  orthonormalize, expSO3, composePose, invertPose, yawOfRel, yawPitchOfR,
  poseOf, icpPointToPlane,
} from '../packages/visual/vo.mjs';

const orth = (R) => {
  let m = 0;
  for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) {
    let s = 0; for (let c = 0; c < 3; c++) s += R[c][a] * R[c][b];
    m = Math.max(m, Math.abs(s - (a === b ? 1 : 0)));
  }
  return m;
};

test('expSO3 是正交阵（含极小角与接近 π 的角）', () => {
  for (const s of [1e-15, 1e-9, 1e-3, 0.3, 1.0, 3.0]) {
    for (const dir of [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 2, 3]]) {
      const L = Math.hypot(...dir);
      const R = expSO3(dir.map((v) => (v / L) * s));
      assert.ok(orth(R) < 1e-14, `|w|=${s} 方向 ${dir} 正交误差 ${orth(R)}`);
    }
  }
});

test('orthonormalize 把脏矩阵拉回正交，且不翻手性', () => {
  const P = poseOf({ pos: [0, 0, 0], yaw: 33, pitch: 12 });
  // 人为加 1% 的尺度错 + 一点点串轴
  const bad = P.R.map((row) => row.map((v) => v * 1.01));
  bad[0][1] += 0.02;
  assert.ok(orth(bad) > 1e-2, '构造出来的矩阵本来就不正交');
  const fixed = orthonormalize(bad);
  assert.ok(orth(fixed) < 1e-14, `归一化后仍有 ${orth(fixed)}`);
  const det = (M) => M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1])
    - M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0])
    + M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0]);
  assert.ok(Math.sign(det(fixed)) === Math.sign(det(P.R)), '手性被翻了');
});

test('yawOfRel：单位阵 = 0°，yawPitchOfR 在单位阵上是 180°（这就是那个坑）', () => {
  const I = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  assert.ok(Math.abs(yawOfRel(I)) < 1e-12, '单位阵的相对 yaw 必须是 0');
  assert.ok(Math.abs(Math.abs(yawPitchOfR(I).yaw) - 180) < 1e-9, 'yawPitchOfR 只对相机基有效');
});

test('相对 yaw ≈ MC yaw 增量 × cos(pitch)（低头时是投影，不是恒等）', () => {
  /**
   * 🔴 这条不是"差不多就行"：低头 p 度时，世界 yaw 转 Δ 在**相机系绕自身 y 轴**上
   * 看到的是 `Δ·cos p`。pitch=12° 时是 0.978 —— 实测 `trajopen` 每一步报 7.05°
   * 而真值是 7.20°，比值 0.979，一度被我当成"VO 有 0.15°/步的系统偏差"，
   * 其实那就是 cos(12°)。
   */
  // pitch = 0：必须**精确**等于 yaw 增量
  for (const dy of [0, 5, -7.5, 30, 90, 179]) {
    const a = poseOf({ pos: [3, 70, -5], yaw: 20, pitch: 0 });
    const b = poseOf({ pos: [3, 70, -5], yaw: 20 + dy, pitch: 0 });
    const rel = composePose(invertPose(a), b);
    const d = ((yawOfRel(rel.R) - dy + 540) % 360) - 180;
    assert.ok(Math.abs(d) < 1e-9, `pitch=0 dy=${dy}: 算成 ${yawOfRel(rel.R)}`);
  }
  // pitch ≠ 0：**小角**下是 Δ·cos(pitch)（低头 12° ⇒ 系数 0.978）。
  // 大角时这个一阶关系不成立（dy=90 时算出 90 而不是 88），所以只在小角上验。
  for (const pitch of [12, 30]) {
    for (const dy of [3, 5, -7.5]) {
      const a = poseOf({ pos: [3, 70, -5], yaw: 20, pitch });
      const b = poseOf({ pos: [3, 70, -5], yaw: 20 + dy, pitch });
      const rel = composePose(invertPose(a), b);
      const want = dy * Math.cos((pitch * Math.PI) / 180);
      assert.ok(Math.abs(yawOfRel(rel.R) - want) < 0.2, `pitch=${pitch} dy=${dy}: 算成 ${yawOfRel(rel.R)}，应 ${want}`);
    }
  }
  // 大角只要求有界（不能因为投影口径就翻号或爆掉）
  for (const dy of [90, 179]) {
    const a = poseOf({ pos: [3, 70, -5], yaw: 20, pitch: 12 });
    const b = poseOf({ pos: [3, 70, -5], yaw: 20 + dy, pitch: 12 });
    const rel = composePose(invertPose(a), b);
    assert.ok(Math.abs(yawOfRel(rel.R)) <= dy + 1, `dy=${dy} 算成 ${yawOfRel(rel.R)}`);
  }
});

test('composePose / invertPose 往返', () => {
  const A = poseOf({ pos: [10, 70, -3], yaw: 40, pitch: 12 });
  const B = poseOf({ pos: [-2, 71, 8], yaw: -70, pitch: -5 });
  const back = composePose(invertPose(A), composePose(A, B));
  for (let i = 0; i < 3; i++) assert.ok(Math.abs(back.t[i] - B.t[i]) < 1e-9);
  assert.ok(orth(composePose(invertPose(A), A).R) < 1e-14);
});

/**
 * 造一个结构化点云：地面 + **四面围起来的墙**。
 *
 * 🔴 不能只有"地面 + 一面沿 z 的墙"：那样 z 方向完全没有不变量，ICP 会老老实实返回
 * "没动"（残差还很低）—— 那不是 ICP 的锅，是测试场景欠约束。**前墙（法向 z）**
 * 是位移 z 的唯一硬约束，四面墙一起才让 6 自由度都可观测。
 */
function makeCloud() {
  const pts = [], nrm = [];
  const push = (p, n) => { pts.push(...p); nrm.push(...n); };
  for (let x = -4; x <= 4; x += 0.2) for (let z = 0.5; z <= 6; z += 0.2) push([x, 0, z], [0, 1, 0]);
  for (let z = 0.5; z <= 6; z += 0.2) for (let y = 0.1; y <= 2.2; y += 0.2) { push([3.0, y, z], [-1, 0, 0]); push([-3.0, y, z], [1, 0, 0]); }
  for (let x = -3; x <= 3; x += 0.2) for (let y = 0.1; y <= 2.2; y += 0.2) push([x, y, 6.0], [0, 0, -1]);
  return { pts: Float32Array.from(pts), nrm: Float32Array.from(nrm), n: pts.length / 3 };
}

test('ICP 在"平地"上确实是退化的（这条是事实，不是 bug）', () => {
  // 只有一片水平地面：点-面残差对"沿地面平移 / 绕竖直轴转"完全无感
  const pts = [], nrm = [];
  for (let x = -4; x <= 4; x += 0.2) for (let z = 0.5; z <= 6; z += 0.2) { pts.push(x, 0, z); nrm.push(0, 1, 0); }
  const A = { pts: Float32Array.from(pts), nrm: Float32Array.from(nrm), n: pts.length / 3 };
  const th = 0.12;
  const R = [[Math.cos(th), 0, Math.sin(th)], [0, 1, 0], [-Math.sin(th), 0, Math.cos(th)]];
  const t = [0, 0, 0.5];
  const Bp = new Float32Array(A.pts.length);
  for (let i = 0; i < A.n; i++) {
    const o = i * 3;
    const x = A.pts[o], y = A.pts[o + 1], z = A.pts[o + 2];
    Bp[o] = R[0][0] * x + R[0][2] * z - (R[0][0] * t[0] + R[0][2] * t[2]);
    Bp[o + 1] = y;
    Bp[o + 2] = R[2][0] * x + R[2][2] * z - (R[2][0] * t[0] + R[2][2] * t[2]);
  }
  const P_A = { R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t: [0, 0, 0] };
  const r = icpPointToPlane(A, P_A, { pts: Bp, nrm: A.nrm, n: A.n }, P_A, { maxIter: 10, maxDist: 2.0, maxPoints: 6000 });
  assert.ok(Number.isFinite(r.rms) && r.rms < 0.01, '残差很小');
  assert.ok(Math.hypot(r.P.t[0], r.P.t[2]) < 0.05, `平地上本来就不该动，实际动了 ${Math.hypot(r.P.t[0], r.P.t[2]).toFixed(3)} m`);
  assert.ok(Math.abs(yawOfRel(r.P.R)) < 2, '朝向也不该动 —— 平面无约束');
});

test('ICP 从"匀速先验"出发能解出已知的 (R,t)', () => {
  const A = makeCloud();
  const P_A = { R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t: [0, 0, 0] };
  // 真值运动：绕 y 轴 6°，沿 z 走 0.5 m
  const th = (6 * Math.PI) / 180;
  const R = [[Math.cos(th), 0, Math.sin(th)], [0, 1, 0], [-Math.sin(th), 0, Math.cos(th)]];
  const t = [0, 0, 0.5];
  /**
   * 🔴 同一个物理点在两台相机里的坐标关系：`x_A = R·x_B + t`（位姿就是"相机→世界"），
   * 所以 **B 的点 = Rᵀ(x_A − t)**。
   *
   * 这一条写反过一次：先算 `R·x + t` 再乘 Rᵀ，两下正好抵消 —— B 的点云和 A 一模一样，
   * 于是 ICP 老老实实返回"没动"，看起来像 ICP 崩了，其实是测试自己把真值抹平了。
   */
  const Rt = [[R[0][0], R[1][0], R[2][0]], [R[0][1], R[1][1], R[2][1]], [R[0][2], R[1][2], R[2][2]]];
  const Bc = new Float32Array(A.pts.length);
  for (let i = 0; i < A.n; i++) {
    const o = i * 3;
    const dx = A.pts[o] - t[0], dy2 = A.pts[o + 1] - t[1], dz = A.pts[o + 2] - t[2];
    Bc[o] = Rt[0][0] * dx + Rt[0][1] * dy2 + Rt[0][2] * dz;
    Bc[o + 1] = Rt[1][0] * dx + Rt[1][1] * dy2 + Rt[1][2] * dz;
    Bc[o + 2] = Rt[2][0] * dx + Rt[2][1] * dy2 + Rt[2][2] * dz;
  }
  const Bc2 = { pts: Bc, nrm: A.nrm, n: A.n };

  // 初始值 = 真值的 70%（这就是"匀速先验"的误差量级），再让 ICP 收敛
  const th0 = th * 0.7;
  const R0 = [[Math.cos(th0), 0, Math.sin(th0)], [0, 1, 0], [-Math.sin(th0), 0, Math.cos(th0)]];
  const r = icpPointToPlane(A, P_A, Bc2, { R: R0, t: [0, 0, 0.35] }, { maxIter: 14, maxDist: 0.45, maxPoints: 6000 });
  assert.ok(Number.isFinite(r.rms), 'ICP 应该有解');
  assert.ok(r.rms < 0.02, `残差 ${r.rms} 太大`);
  assert.ok(Math.abs(r.P.t[2] - 0.5) < 0.06, `前向位移 ${r.P.t[2]}（真值 0.5）`);
  assert.ok(Math.abs(yawOfRel(r.P.R) - 6) < 0.8, `yaw ${yawOfRel(r.P.R)}（真值 6）`);
});
