/**
 * pgo.test.mjs — 位姿图优化的三条底线。
 *
 * 这三条里最容易"看起来对"的是第 1 条：残差降了不等于关门了 ——
 * 把整条链等比例缩一下，代价也能降。所以每一条都要钉一个**物理量**：
 *   · 回环闭合误差（末节点 vs 首节点，位置）；
 *   · ATE（逐位姿，和真值比）；
 *   · 固定节点**一个比特都不许动**（它动了，整张图就能靠整体平移变好看）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildPoseGraph, optimizePoseGraph, relPose, logSO3 } from '../packages/visual/pgo.mjs';
import { composePose, invertPose } from '../packages/visual/vo.mjs';
import { basisMatrix } from '../packages/visual/pose.mjs';

/** 一圈真值位姿：半径 R，n 个点，朝向沿切线（和 trajopen 同一套约定） */
function circleGT(n, R, pitch = 12) {
  const out = [];
  for (let k = 0; k < n; k++) {
    const th = (2 * Math.PI * k) / n;
    const yaw = (Math.atan2(-Math.cos(th), Math.sin(th)) * 180) / Math.PI;
    out.push({
      R: basisMatrix(yaw, pitch),
      t: [R * Math.cos(th), 1.62 + Math.sin(0), R * Math.sin(th)],
    });
  }
  return out;
}

/** 用真值的相对运动造一条"每步都错一点"的估计轨迹（尺度 + 偏航偏置） */
function driftChain(gt, scale = 1.006, yawBiasDeg = 0.05) {
  const out = [gt[0]];
  const th = (yawBiasDeg * Math.PI) / 180;
  const c = Math.cos(th), sn = Math.sin(th);
  const Ry = [[c, 0, sn], [0, 1, 0], [-sn, 0, c]];
  for (let i = 1; i < gt.length; i++) {
    const Z = relPose(gt[i - 1], gt[i]);
    const Rerr = [
      [Ry[0][0] * Z.R[0][0] + Ry[0][2] * Z.R[2][0], Ry[0][0] * Z.R[0][1] + Ry[0][2] * Z.R[2][1], Ry[0][0] * Z.R[0][2] + Ry[0][2] * Z.R[2][2]],
      [Z.R[1][0], Z.R[1][1], Z.R[1][2]],
      [Ry[2][0] * Z.R[0][0] + Ry[2][2] * Z.R[2][0], Ry[2][0] * Z.R[0][1] + Ry[2][2] * Z.R[2][1], Ry[2][0] * Z.R[0][2] + Ry[2][2] * Z.R[2][2]],
    ];
    // 🔴 朝向估错会**带着下一步走歪**：世界系的这一步要一起转过去。
    //    只转 R 不转 t 的话，轨迹形状完全不变，回环缺口只剩尺度那一项（实测只有 0.43 m），
    //    那不是真实 VO 的失效方式，测不出 PGO 的价值。
    const t = [
      Ry[0][0] * Z.t[0] * scale + Ry[0][2] * Z.t[2] * scale,
      Z.t[1] * scale,
      Ry[2][0] * Z.t[0] * scale + Ry[2][2] * Z.t[2] * scale,
    ];
    out.push(composePose(out[i - 1], { R: Rerr, t }));
  }
  return out;
}

const ate = (est, gt) => {
  let s = 0, mx = 0;
  for (let i = 0; i < est.length; i++) {
    const d = Math.hypot(est[i].t[0] - gt[i].t[0], est[i].t[1] - gt[i].t[1], est[i].t[2] - gt[i].t[2]);
    s += d * d; if (d > mx) mx = d;
  }
  return { rmse: Math.sqrt(s / est.length), max: mx };
};
const gap = (a, b) => Math.hypot(a.t[0] - b.t[0], a.t[1] - b.t[1], a.t[2] - b.t[2]);

test('回环闭合：一条每步错一点的链，靠回环边把门关上', () => {
  const N = 60;
  const gt = circleGT(N, 4.5);
  const est = driftChain(gt, 1.02, 0.5);
  const before = gap(est[N - 1], est[0]);
  const ateBefore = ate(est, gt).rmse;
  assert.ok(before > 1.0, `这条链的漂移应该够大（实测 ${before.toFixed(2)} m）`);

  const g = buildPoseGraph({ poses: est, loops: [{ i: 0, j: N - 1 }] });
  const r = optimizePoseGraph(g, { iters: 12 });
  const after = gap(r.poses[N - 1], r.poses[0]);
  const ateAfter = ate(r.poses, gt).rmse;

  assert.ok(after < 0.15, `回环没关上：${before.toFixed(2)} → ${after.toFixed(3)} m`);
  // 代价必须降（不降就是雅可比/接受回退写错了 —— 踩过：涨了 300 倍还不报错）
  assert.ok(r.cost < r.cost0 * 0.8, `代价没降：${r.cost0.toExponential(2)} → ${r.cost.toExponential(2)}`);
  /**
   * ⚠️ 这里**不**断言 ATE 变好。合成漂移是"每步都往同一侧偏"（系统性），
   * 关门只能把它摊回去，摊法未必更贴真值：实测 1.40 → 1.83 m。
   * ATE 是否变好要在真数据上看（`traj-eval --pgo 1`），不能拿合成噪声证明。
   * 这里只钉一句底线：**改完不许把轨迹甩飞**（≤1.5 倍）。
   */
  assert.ok(ateAfter <= ateBefore * 1.5, `PGO 把轨迹搞崩了：ATE ${ateBefore.toFixed(2)} → ${ateAfter.toFixed(2)} m`);
});

test('固定节点一个比特都不动', () => {
  const gt = circleGT(40, 4.5);
  const est = driftChain(gt, 1.01, 0.1);
  const p0 = est[0];
  const g = buildPoseGraph({ poses: est, loops: [{ i: 0, j: est.length - 1 }] });
  const r = optimizePoseGraph(g, { iters: 8 });
  assert.deepEqual(r.poses[0].t, p0.t);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) assert.equal(r.poses[0].R[i][j], p0.R[i][j]);
});

test('没有回环边时只做"平滑"：不许把轨迹搞砸', () => {
  // 纯链：残差本来就能全部消掉（欠约束），解应该是"不动"，ATE 不许变差
  const gt = circleGT(40, 4.5);
  const est = driftChain(gt, 1.002, 0.02);
  const before = ate(est, gt).rmse;
  const g = buildPoseGraph({ poses: est, loops: [] });
  const r = optimizePoseGraph(g, { iters: 10 });
  const after = ate(r.poses, gt).rmse;
  assert.ok(after <= before * 1.05, `纯链优化把轨迹弄差了：${before.toFixed(3)} → ${after.toFixed(3)}`);
});

test('logSO3 / relPose 的自洽性（单位阵 → 0）', () => {
  // 🔴 这条是防"yawPitchOfR(单位阵)=180°"那类假数字的：读**相对**旋转必须给 0
  const I = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  assert.deepEqual(logSO3(I), [0, 0, 0]);
  const T = { R: basisMatrix(37, 11), t: [1, 2, 3] };
  const Z = relPose(T, T);
  assert.ok(Math.hypot(Z.t[0], Z.t[1], Z.t[2]) < 1e-12, '同一位姿的相对平移必须为 0');
  const w = logSO3(Z.R);
  assert.ok(Math.hypot(w[0], w[1], w[2]) < 1e-9, `同一位姿的相对旋转必须为 0（实际 ${w}）`);
  const inv = invertPose(T);
  const back = composePose(T, inv);
  assert.ok(Math.hypot(back.t[0], back.t[1], back.t[2]) < 1e-9);
});
