/**
 * pose-graph.test.mjs —— 位姿图优化的四个测例（`node --test`）。
 *
 * 设计原则：**能证伪**。每个测例都断言"如果优化器把位姿搞乱了就 FAIL"，
 * 而不是"跑完没抛异常就算过"。
 *
 * | # | 场景 | 判据 |
 * |---|---|---|
 * | 1 | 完美约束（边全部取自真值） | χ²≈0、位姿一动不动 |
 * | 2 | 单一回环 + 20° 漂移 | 误差被**分摊**到中间，不是全压在最后一帧 |
 * | 3 | 边带噪声 | χ² 下降、绝对误差下降 |
 * | 4 | 只有相邻边（无回环） | 恒等：一个节点都不许动 |
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  optimizePoseGraph, poseGraphChi2, relativePose, nodePoseOf,
} from './pose-graph.mjs';
import { basisOfYPR } from './scene/depth.js';
import { composePose, invertPose } from './vo.mjs';

const DEG = Math.PI / 180;

// ── 造数据 ───────────────────────────────────────────────────────────────

/** 相机位姿（basis 列 = [right up fwd]，和 basisOfYPR 同口径）。 */
function cam(pos, yaw = 0, pitch = 0, roll = 0) {
  const b = basisOfYPR(yaw, pitch, roll);
  return {
    pos: pos.slice(), yaw, pitch, roll,
    basis: [
      [b.right[0], b.up[0], b.fwd[0]],
      [b.right[1], b.up[1], b.fwd[1]],
      [b.right[2], b.up[2], b.fwd[2]],
    ],
  };
}

/**
 * 真值轨迹：半径 r 的水平圆，**相机朝向 = 圆的切线**。
 * `pos = r·(cos φ, 0, sin φ)`、`yaw = φ` ⇒ `fwd = (−sin φ, 0, cos φ)` 恰好是切线方向。
 * 所以这是一条"边走边朝前看"的轨迹，pitch/roll 恒为 0（纯 yaw ⇒ 角量可精确对账）。
 */
function circleTruth(N, r) {
  const out = [];
  for (let k = 0; k < N; k++) {
    const phi = (360 * k) / N;                 // 度
    const a = phi * DEG;
    out.push(cam([r * Math.cos(a), 0, r * Math.sin(a)], phi));
  }
  return out;
}

/** 相邻边：`meas = T_k⁻¹·T_{k+1}`，**全部取自 from**（真值或别的什么）。 */
function chainEdges(from, sigma) {
  const e = [];
  for (let k = 0; k + 1 < from.length; k++) {
    e.push({
      i: k, j: k + 1,
      meas: relativePose(nodePoseOf(from[k]), nodePoseOf(from[k + 1])),
      ...(sigma ? { info: sigma } : {}),
    });
  }
  return e;
}

function loopEdge(from, i, j, sigma) {
  return {
    i, j,
    meas: relativePose(nodePoseOf(from[i]), nodePoseOf(from[j])),
    ...(sigma ? { info: sigma } : {}),
  };
}

const clone = (ns) => ns.map((n) => cam(n.pos, n.yaw, n.pitch, n.roll));
const wrap = (d) => ((d + 540) % 360) - 180;
/** D = RA·RBᵀ 的转角 [度]（det=+1）。用 atan2，别用 acos：0 附近 acos 会读出假角度。 */
const angDeg = (RA, RB) => {
  const D = [0, 1, 2].map((i) => [0, 1, 2].map((j) =>
    RA[i][0] * RB[j][0] + RA[i][1] * RB[j][1] + RA[i][2] * RB[j][2]));
  const s = 0.5 * Math.hypot(D[1][2] - D[2][1], D[2][0] - D[0][2], D[0][1] - D[1][0]);
  const c = (D[0][0] + D[1][1] + D[2][2] - 1) / 2;
  return Math.atan2(s, c) / DEG;
};
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** 确定性 RNG（测例必须可复现，不能用 Math.random）。 */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── 1. 完美约束：优化后必须一动不动 ──────────────────────────────────────

test('① 完美约束：χ²≈0，位姿不变', () => {
  const N = 20;
  const truth = circleTruth(N, 3);
  const nodes = clone(truth);
  const edges = chainEdges(truth);

  const r = optimizePoseGraph(nodes, edges, { maxIter: 10 });

  let maxDp = 0, maxDr = 0, maxYaw = 0;
  for (let k = 0; k < N; k++) {
    maxDp = Math.max(maxDp, dist(nodes[k].pos, truth[k].pos));
    maxDr = Math.max(maxDr, angDeg(nodePoseOf(nodes[k]).R, nodePoseOf(truth[k]).R));
    maxYaw = Math.max(maxYaw, Math.abs(wrap(nodes[k].yaw - truth[k].yaw)));
  }
  const chi2OnNodes = poseGraphChi2(nodes, edges);

  console.log(`  ① χ² 前 ${r.chi2Before.toExponential(3)} → 后 ${r.chi2After.toExponential(3)}`
    + `  iters ${r.iters}  ${r.ms.toFixed(1)} ms`);
  console.log(`     位姿偏移 maxDp ${maxDp.toExponential(2)} m  maxDr ${maxDr.toExponential(2)}°`
    + `  |yaw| ${maxYaw.toExponential(2)}°  写回后 χ² ${chi2OnNodes.toExponential(3)}`);

  assert.equal(r.ok, true);
  assert.ok(r.chi2Before < 1e-12, `输入本身该是完美约束，实测 χ²=${r.chi2Before}`);
  assert.ok(r.chi2After < 1e-12, `χ² 没收敛到 0：${r.chi2After}`);
  // 证伪线：任何"多走一步"的优化器都会在这里被抓住
  assert.ok(maxDp < 1e-9, `位姿被挪了 ${maxDp} m`);
  assert.ok(maxDr < 1e-6, `朝向被转了 ${maxDr}°`);
  assert.ok(Math.abs(chi2OnNodes - r.chi2After) < 1e-12, '报告的 χ² 和写回后的实际状态不一致');
});

// ── 2. 单一回环：误差必须**分摊** ────────────────────────────────────────

test('② 单一回环：20° 漂移摊到中间每一帧', () => {
  const N = 20, R = 3, DRIFT_DEG = 20, DRIFT_M = [0.5, 0.15, -0.4];
  const truth = circleTruth(N, R);

  /**
   * 初值 = 真值 + **累积漂移**（模拟 VO：每步少转一点，最后差 20°）。
   * 用**二次**累积 `s²`（不是线性）：线性漂移恰好等于"按索引线性插值"，
   * 摊平一步就能解完，LM 等于没参与 —— 那样测例无法证明优化器本身在工作。
   * 二次漂移下摊平只能给近似初值，剩下的必须靠 LM。
   */
  const nodes = truth.map((t, k) => {
    const s = k / (N - 1);
    const th = DRIFT_DEG * s * s * DEG;
    const c = Math.cos(th), si = Math.sin(th);
    const Ry = [[c, 0, si], [0, 1, 0], [-si, 0, c]];      // 绕世界 y 的真旋转
    const T = nodePoseOf(t);
    const R2 = [0, 1, 2].map((i) => [0, 1, 2].map((j) =>
      Ry[i][0] * T.R[0][j] + Ry[i][1] * T.R[1][j] + Ry[i][2] * T.R[2][j]));
    const p = DRIFT_M.map((v) => v * s * s);
    const n = cam([T.t[0] + p[0], T.t[1] + p[1], T.t[2] + p[2]], t.yaw - DRIFT_DEG * s * s);
    n.basis = [R2[0].slice(), R2[1].slice(), R2[2].slice()];
    return n;
  });
  const init = clone(nodes);

  // 边全部取自**真值**：相邻步各自准确（局部无误），累积漂移只体现在初值上；
  // 再加一条 0↔19 的回环，告诉优化器"第 19 帧应该回到真值所在"。
  const edges = [...chainEdges(truth), loopEdge(truth, 0, N - 1)];

  const r = optimizePoseGraph(nodes, edges, { maxIter: 20 });

  // 逐帧：剩余误差 + 实际被修正了多少
  const rows = [];
  for (let k = 0; k < N; k++) {
    const corrRot = angDeg(nodePoseOf(init[k]).R, nodePoseOf(nodes[k]).R);
    rows.push({
      k,
      errYaw: Math.abs(wrap(nodes[k].yaw - truth[k].yaw)),
      errPos: dist(nodes[k].pos, truth[k].pos),
      corrRot,
      want: (DRIFT_DEG * k * k) / ((N - 1) * (N - 1)),   // 真值漂移是 s² ⇒ "该修多少"也按 s²
    });
  }
  const maxErrYaw = Math.max(...rows.map((x) => x.errYaw));
  const maxErrPos = Math.max(...rows.map((x) => x.errPos));
  const worstLine = Math.max(...rows.map((x) => Math.abs(x.corrRot - x.want)));
  const totalCorr = rows.reduce((s, x) => s + x.corrRot, 0);
  const maxShare = Math.max(...rows.map((x) => x.corrRot)) / totalCorr;

  console.log(`  ② χ² 前 ${r.chi2Before.toExponential(3)} → 后 ${r.chi2After.toExponential(3)}`
    + `  iters ${r.iters}  ${r.ms.toFixed(1)} ms`);
  console.log('     帧  Δyaw[°]  Δpos[m]  修正[°]  应修[°]');
  for (const x of rows) {
    console.log(`     ${String(x.k).padStart(2)}  ${x.errYaw.toFixed(3).padStart(7)}`
      + `  ${x.errPos.toFixed(4).padStart(7)}  ${x.corrRot.toFixed(3).padStart(7)}`
      + `  ${x.want.toFixed(3).padStart(7)}`);
  }
  console.log(`     残差 max|Δyaw| ${maxErrYaw.toFixed(3)}°  max|Δpos| ${maxErrPos.toFixed(4)} m；`
    + `总修正 ${totalCorr.toFixed(1)}°、最大单帧占比 ${(maxShare * 100).toFixed(1)}%；`
    + `偏离应修量最大 ${worstLine.toFixed(3)}°`);

  assert.equal(r.ok, true);
  assert.ok(r.chi2Before > 1, `回环该有明显矛盾，实测 χ²=${r.chi2Before}`);
  assert.ok(r.chi2After < r.chi2Before * 1e-2, `χ² 没降下来：${r.chi2Before} → ${r.chi2After}`);
  // 证伪线 A：优化后每一帧都要贴合真值。如果误差全压在第 19 帧，第 18 帧会差 19°。
  assert.ok(maxErrYaw < 1.5, `还有帧 yaw 差 ${maxErrYaw}°`);
  assert.ok(maxErrPos < 0.05, `还有帧位置差 ${maxErrPos} m`);
  // 证伪线 B：修正量必须沿 s² 分布（真值漂移的形状），而不是"最后一帧吃满 20°"。
  assert.ok(worstLine < 1.5, `修正量偏离真值分布 ${worstLine}°`);
  // 证伪线 C（最直接的一条）：没有单帧能吃下超过一半的总修正量。
  // 把误差全压到第 19 帧时 maxShare = 100% ⇒ 这里必然 FAIL。
  assert.ok(maxShare < 0.5, `最大单帧吃下 ${(maxShare * 100).toFixed(0)}% 的修正 ⇒ 误差没被分摊`);
});

// ── 3. 噪声鲁棒：χ² 与绝对误差都要降 ─────────────────────────────────────

test('③ 带噪声的边：χ² 与绝对误差都下降', () => {
  const N = 20, R = 3;
  const truth = circleTruth(N, R);
  const rnd = rng(20261211);
  const gauss = () => {
    const u = Math.max(1e-9, rnd()), v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const S_YAW = 0.4, S_POS = 0.01;                  // 测得的噪声水平
  const info = { pos: S_POS, rot: S_YAW * DEG };

  // 初值带漂移（VO 走了 20 帧）
  const nodes = truth.map((t, k) => cam(
    [t.pos[0] + 0.02 * gauss() + 0.01 * k,   // 0.01 m/帧 的累积平移漂移
      t.pos[1] + 0.01 * gauss(),
      t.pos[2] + 0.02 * gauss()],
    t.yaw + 0.8 * gauss() + 0.5 * k,          // 0.5°/帧 的累积朝向漂移
  ));
  const init = clone(nodes);

  // 边 = 真值 + 噪声
  const noisy = (from, i, j) => {
    const m = relativePose(nodePoseOf(from[i]), nodePoseOf(from[j]));
    return {
      i, j,
      meas: {
        pos: m.pos.map((v) => v + S_POS * gauss()),
        yaw: m.yaw + S_YAW * gauss(),
        pitch: m.pitch + S_YAW * gauss(),
        roll: m.roll + S_YAW * gauss(),
      },
      info,
    };
  };
  const edges = [];
  for (let k = 0; k + 1 < N; k++) edges.push(noisy(truth, k, k + 1));
  edges.push(noisy(truth, 0, N - 1));
  edges.push(noisy(truth, 0, 10));
  edges.push(noisy(truth, 5, 15));

  const r = optimizePoseGraph(nodes, edges, { maxIter: 20 });

  const rmsPos = (ns) => Math.sqrt(ns.reduce((s, n, k) => s + dist(n.pos, truth[k].pos) ** 2, 0) / ns.length);
  const rmsYaw = (ns) => Math.sqrt(ns.reduce((s, n, k) => s + wrap(n.yaw - truth[k].yaw) ** 2, 0) / ns.length);
  const before = { p: rmsPos(init), y: rmsYaw(init) };
  const after = { p: rmsPos(nodes), y: rmsYaw(nodes) };
  const chi2OnNodes = poseGraphChi2(nodes, edges, { sigmaPos: S_POS, sigmaRot: S_YAW * DEG });

  console.log(`  ③ χ² 前 ${r.chi2Before.toExponential(3)} → 后 ${r.chi2After.toExponential(3)}`
    + `  iters ${r.iters}  ${r.ms.toFixed(1)} ms  拒步 ${r.rejected}`);
  console.log(`     位置 RMS ${before.p.toFixed(3)} → ${after.p.toFixed(3)} m；`
    + `yaw RMS ${before.y.toFixed(2)} → ${after.y.toFixed(2)}°；写回后 χ² ${chi2OnNodes.toExponential(3)}`);

  assert.equal(r.ok, true);
  assert.ok(r.chi2After < r.chi2Before * 0.5, `χ² 没降：${r.chi2Before} → ${r.chi2After}`);
  assert.ok(after.p < before.p * 0.5, `位置 RMS 没降：${before.p} → ${after.p}`);
  assert.ok(after.y < before.y * 0.5, `yaw RMS 没降：${before.y} → ${after.y}`);
  assert.ok(Math.abs(chi2OnNodes - r.chi2After) <= 1e-6 * Math.max(1, r.chi2After));
});

// ── 4. 退化：只有相邻边 ⇒ 恒等 ───────────────────────────────────────────

test('④ 只有相邻边（无回环）：优化是恒等变换', () => {
  const N = 20;
  const truth = circleTruth(N, 3);
  // 起点故意"歪"（有 roll、有噪声），但相邻边**就是按这个歪状态算的** ⇒ 残差恒 0
  const rnd = rng(7);
  const nodes = truth.map((t, k) => cam(
    [t.pos[0] + 0.3 * rnd(), t.pos[1] + 0.2 * rnd(), t.pos[2] - 0.3 * rnd()],
    t.yaw + 3 * rnd(), 0, 2 * rnd(),
  ));
  const init = clone(nodes);
  const edges = chainEdges(nodes);

  const r = optimizePoseGraph(nodes, edges, { maxIter: 20 });

  let maxDp = 0, maxDr = 0;
  for (let k = 0; k < N; k++) {
    maxDp = Math.max(maxDp, dist(nodes[k].pos, init[k].pos));
    maxDr = Math.max(maxDr, angDeg(nodePoseOf(nodes[k]).R, nodePoseOf(init[k]).R));
  }
  console.log(`  ④ χ² 前 ${r.chi2Before.toExponential(3)} → 后 ${r.chi2After.toExponential(3)}`
    + `  iters ${r.iters}  ${r.ms.toFixed(1)} ms`);
  console.log(`     位姿漂移 maxDp ${maxDp.toExponential(2)} m  maxDr ${maxDr.toExponential(2)}°`);

  assert.equal(r.ok, true);
  assert.ok(r.chi2Before < 1e-12, `相邻边按当前位姿算出来该是 0，实测 ${r.chi2Before}`);
  assert.ok(r.chi2After < 1e-12, `χ² 被弄大了：${r.chi2After}`);
  // 证伪线：没有全局约束时"动一下试试"的优化器会在这里 FAIL
  assert.ok(maxDp < 1e-12, `无回环却把位置动了 ${maxDp} m`);
  assert.ok(maxDr < 1e-9, `无回环却把朝向转了 ${maxDr}°`);
});
