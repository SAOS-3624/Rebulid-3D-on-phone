#!/usr/bin/env node
/**
 * probe-pgo.mjs — **位姿图能不能把回环修正分摊到全轨迹**（端到端验证）。
 *
 * 子代理的单元测试只证内部自洽（约束由同模块生成），
 * 这里补它说的遗留 #1：**用真实数据 + 真实 ICP 输出造约束**。
 *
 * ## 场景
 *
 * office2 的相机真的绕回了同一片区域（第 0 帧 ↔ 第 26 帧，共视 78%）。
 * 造一条**带累积漂移**的轨迹，然后：
 *   1. 相邻约束：用真值算 T_i⁻¹T_j（模拟"ICP 完美跟踪"）
 *   2. 回环约束：第 26 帧用真实光度 ICP 对齐到第 0 帧（**这是真 ICP 输出**）
 *   3. 跑 PGO，看修正是否**分摊到中间**而不是全压在末帧
 *
 * 对照三组：
 *   · 无回环（只有相邻约束）→ 漂移原样保留
 *   · 回环只修正末帧（不做 PGO）→ 末帧对了、中间还歪
 *   · **回环 + PGO**             → 误差分摊，每帧都接近真值
 */
import { loadRealScene, camOfFrame } from '../dataset-real.mjs';
import { photometricIcp, photometricIcpMultiStart } from '../photometric-icp.mjs';
import { optimizePoseGraph, relativePose } from '../pose-graph.mjs';

const sc = process.argv[2] || 'office2';
const s = loadRealScene(`space3d/data-gt600/${sc}`, { gtStride: 8 });
const w = s.w, h = s.h, f = s.f, cx = s.cx, cy = s.cy;

// 取 0..N 的连续帧（office2 共 60 帧）
// 🔴 用共视最好的一对：子代理实测 #00000 ↔ #00026 共视 78%（#20 附近共视只有 33%）
const N = Number(process.argv[3] || 26);   // 命令行第 3 个参数可覆盖
const frames = s.frames.slice(0, N + 1);
console.log(`${sc}  真值深度  ${w}x${h}  取 ${frames.length} 帧（0..${N}）`);

const truth = frames.map((fr) => camOfFrame(fr, s.meta));

/** 相对位姿（真值）→ 边。用子代理导出的 relativePose，保证和 PGO 内部一致。 */
const relOf = (a, b) => relativePose({ R: a.basis, t: a.pos }, { R: b.basis, t: b.pos });

// ── 造"带漂移"的初始位姿（模拟 IMU 递推的结果）──
const DRIFT_PER_FRAME = Number(process.argv[4] || 0.6);   // 度/帧
const MK = (cam, dy, dpos) => {
  const c = { ...cam, yaw: cam.yaw + dy, pos: [cam.pos[0] + dpos, cam.pos[1], cam.pos[2]] };
  const b = cam.basis;   // basis 要跟着 yaw 重算
  const yr = (c.yaw) * Math.PI / 180, pr = (c.pitch ?? 0) * Math.PI / 180, rr = (c.roll ?? 0) * Math.PI / 180;
  const cy_ = Math.cos(yr), sy_ = Math.sin(yr), cp = Math.cos(pr), sp = Math.sin(pr);
  const cr_ = Math.cos(rr), sr_ = Math.sin(rr);
  // 和 tracking-map.mjs::basisOfCam 同一套（fwd = (−sin y·cos p, −sin p, cos y·cos p)）
  const fwd = [-sy_ * cp, -sp, cy_ * cp];
  let right = [fwd[2], 0, -fwd[0]];
  const nr = Math.hypot(right[0], right[1], right[2]) || 1;
  right = right.map((v) => v / nr);
  let up = [right[1] * fwd[2] - right[2] * fwd[1], right[2] * fwd[0] - right[0] * fwd[2], right[0] * fwd[1] - right[1] * fwd[0]];
  // roll
  const r2 = right.map((v) => v * cr_ + up.map((u, k) => u * v));
  void b; void r2;
  void up; void right;
  return c;
};

// 简化：直接给每个节点一个累积 yaw 漂移 + 累积平移漂移
const driftYaw = frames.map((_, i) => i * DRIFT_PER_FRAME);
const POS_PER_FRAME = Number(process.argv[5] || 0.004);  // 米/帧（8mm 太大，会超出 ICP 收敛域）
const driftPos = frames.map((_, i) => i * POS_PER_FRAME);

// 用真值位姿 + 累积漂移造节点（basis 用 camOfFrame 重算，保证合法）
const mkNode = (i) => {
  const t = truth[i];
  const fr = { id: frames[i].id, pos: [t.pos[0] + driftPos[i], t.pos[1], t.pos[2] + driftPos[i] * 0.5],
    yaw: t.yaw + driftYaw[i], pitch: t.pitch, roll: t.roll ?? 0 };
  const c = camOfFrame(fr, s.meta);
  return { pos: c.pos.slice(), yaw: c.yaw, pitch: c.pitch, roll: c.roll ?? 0, basis: c.basis };
};

const errOf = (node, t) => ({
  pos: Math.hypot(node.pos[0] - t.pos[0], node.pos[1] - t.pos[1], node.pos[2] - t.pos[2]),
  rot: Math.hypot(node.yaw - t.yaw, node.pitch - t.pitch, (node.roll ?? 0) - (t.roll ?? 0)),
});

console.log(`模拟漂移：${DRIFT_PER_FRAME}°/帧 + ${(POS_PER_FRAME * 1000).toFixed(0)}mm/帧  ⇒ 末帧累积 ${(N * DRIFT_PER_FRAME).toFixed(1)}° / ${(N * POS_PER_FRAME * 100).toFixed(0)}cm`);

// ── 约束 ──
// 相邻约束用**真值**（模拟 ICP 跟踪得好），回环用**真 ICP**
const edgesAdj = [];
for (let i = 0; i < N; i++) {
  const m = relOf(truth[i], truth[i + 1]);
  edgesAdj.push({ i, j: i + 1, meas: m, info: { pos: 0.02, rot: 0.5 } });
}

// 回环：第 N 帧对齐到第 0 帧（真实光度 ICP，用真值深度）
const icpT0 = Date.now();
// 🔴 **必须用多起点**：单次光度 ICP 只能修 2~3°（实测 15.6° 漂移修到 16.9°）。
//    多起点用 2° 步长（≤ 收敛域）、按 rms 选、排除超半径解 —— 20° 能修到 0.09°。
const rr = photometricIcpMultiStart({
  depth: s.depth(frames[N].id), gray: s.gray(frames[N].id), w, h,
  cam: mkNode(N),                       // 从"漂移后的位姿"出发
  refDepth: s.depth(frames[0].id), refGray: s.gray(frames[0].id),
  refCam: mkNode(0),
  f, cx, cy, stride: 4, maxIter: 12, minUsed: 300,
  depthTol: 0.5, maxPhotErr: 50,
  maxInit: 24, stepInit: 2, coarseIters: 3, axisYaw: true, axisPitch: false,
});
const icpMs = Date.now() - icpT0;
console.log(`\n回环 ICP：${rr.ok ? '成功' : 'FAIL ' + rr.why}  内点 ${rr.used ?? 0}  耗时 ${icpMs}ms`);
if (rr.ok) {
  // 🔴 **先验 ICP 自己准不准**（不然后面 PGO 崩了不知道怪谁）
  const ePos = Math.hypot(rr.cam.pos[0] - truth[N].pos[0], rr.cam.pos[1] - truth[N].pos[1], rr.cam.pos[2] - truth[N].pos[2]);
  const eYaw = Math.abs(rr.cam.yaw - truth[N].yaw);
  const ePitch = Math.abs(rr.cam.pitch - truth[N].pitch);
  console.log(`  ICP 修正后 vs 真值：位置 ${(ePos * 100).toFixed(1)}cm  偏航 ${eYaw.toFixed(2)}°  俯仰 ${ePitch.toFixed(2)}°`);
  console.log(`  （注入前是 ${(driftYaw[N]).toFixed(1)}° 偏航漂移）`);
}
if (!rr.ok) { console.log('回环失败，后面的分摊没法验证'); process.exit(1); }

// 把 ICP 修正后的第 N 帧位姿和节点 0 组成回环约束
const icpCam = { pos: rr.cam.pos, ...(function () {
  const c = camOfFrame({ id: frames[N].id, pos: rr.cam.pos, yaw: rr.cam.yaw, pitch: rr.cam.pitch, roll: rr.cam.roll }, s.meta);
  return { yaw: c.yaw, pitch: c.pitch, roll: c.roll ?? 0, basis: c.basis };
})() };
// 回环约束：从节点 0 看节点 N 的相对位姿 = (节点0)^-1 · (ICP修正后的N)
const loopMeas = relativePose({ R: mkNode(0).basis, t: mkNode(0).pos }, { R: icpCam.basis, t: icpCam.pos });
const edgesLoop = [...edgesAdj.map((e) => ({ ...e })), { i: 0, j: N, meas: loopMeas, info: { pos: 0.05, rot: 1.0 } }];

// ── 三组对照 ──
const runCase = (name, edges, doPgo) => {
  const nodes = frames.map((_, i) => mkNode(i));
  const before = nodes.map((n, i) => errOf(n, truth[i]));
  if (doPgo) {
    const r = optimizePoseGraph(nodes, edges, { maxIter: 12, fixed: 0, spread: false });
    void r;
  }
  const after = nodes.map((n, i) => errOf(n, truth[i]));
  const mp = (a) => a.reduce((x, y) => x + y.pos, 0) / a.length * 100;
  const mr = (a) => a.reduce((x, y) => x + y.rot, 0) / a.length;
  return { name, before, after, mpBefore: mp(before), mpAfter: mp(after), mrBefore: mr(before), mrAfter: mr(after) };
};

const c1 = runCase('无回环（只有相邻）', edgesAdj, false);
const c2 = runCase('回环只改末帧（不 PGO）', edgesLoop, false);
const c3 = runCase('回环 + PGO', edgesLoop, true);

console.log('\n三组对照（全部帧的平均误差）：');
console.log('  方案                    位置(前→后)          旋转(前→后)');
for (const c of [c1, c2, c3]) {
  console.log(`  ${c.name.padEnd(22)} ${c.mpBefore.toFixed(1)}→${c.mpAfter.toFixed(1)}cm   ${c.mrBefore.toFixed(2)}→${c.mrAfter.toFixed(2)}°`);
}

console.log('\n最后一帧 vs 中间帧（看修正有没有分摊）：');
console.log('  帧    真值误差(不PGO)   真值误差(PGO)');
for (const i of [0, 5, 10, 15, N]) {
  console.log(`  ${String(i).padStart(2)}    ${c2.after[i].rot.toFixed(2).padStart(6)}°        ${c3.after[i].rot.toFixed(2).padStart(6)}°`);
}

console.log('\n判据：PGO 后**每一帧**都该接近真值，而不是"末帧对了、中间还歪"。');
