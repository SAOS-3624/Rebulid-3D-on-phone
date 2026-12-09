#!/usr/bin/env node
/**
 * traj-eval.mjs — **尺子**：在一条连续轨迹上量"漂移 / 回环闭合 / 两趟互差"。
 *
 * ## 它回答的三个问题（交接 §7 第 1 条要的就是这三个数）
 *
 * | 指标 | 定义 | 为什么要单列 |
 * |---|---|---|
 * | `ATE` | 估计轨迹 vs 真值轨迹的**逐位姿位置误差** | 有对齐后的（Sim 相似变换）和**未对齐**的两个版本；未对齐那个才是"出发点知道自己在哪"的机器人的真实漂移 |
 * | `loop` | 走完一圈回到**同一个位姿**（末帧精确复现首帧）时的偏差 | 只有闭环数据集才有这个数；它和 ATE 不是一回事（ATE 是逐点平均，回环是累积误差的总账） |
 * | `twoPass` | 同一条轨迹的第 1 圈和第 2 圈各自建一张图，然后**互相查对方表面**的距离 | 这是"同一块地方两次重建的互差"，产品上最直观：地图自相矛盾多少 |
 *
 * ## 三条口径（写死在这，免得下次又吵）
 *
 * 1. **VO 的第一帧锚在真值上**，之后只用 VO 自己的估计。这是 SLAM 的常规设定
 *    （出发时知道自己在哪）。否则任何轨迹都能靠"整体平移一下"变得很好看。
 * 2. **`--depth gt` 是上界**：真值深度下 VO 的误差只剩匹配本身。
 *    报产品能力只能看 `--depth sgm`（交接 §3 那条"拿 gt 汇报就是骗自己"）。
 * 3. **两趟互差同时报"真值位姿"和"VO 位姿"两个版本**。前者是噪声地板
 *    （没有漂移时这张图能自洽到什么程度），后者才是带漂移的真实值。
 *
 * ## 用法
 *
 * ```bash
 * "$N" packages/visual/tools/traj-eval.mjs --scene trajopen --depth gt     # 上界
 * "$N" packages/visual/tools/traj-eval.mjs --scene trajopen --depth sgm --consensus 1
 * ```
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadScene } from '../dataset.mjs';
import { makeFront } from '../steps/front.mjs';
import { parseOpts } from './args.mjs';
import { Tsdf } from '../tsdf.js';
import { fitSimilarity2D, basisMatrix } from '../pose.mjs';
import {
  runVO, yawPitchOfR, applyPose, cloudFromDepth, hashCloud,
  coarseAlign, icpPointToPlane, poseOf,
} from '../vo.mjs';
import { buildPoseGraph, optimizePoseGraph, relPose } from '../pgo.mjs';
import { encodePNG } from '../png.mjs';
import { pct } from '../measure.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, 'out');

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

const SCENE = arg('scene', 'trajopen');
const DIR = path.join(ROOT, 'data', SCENE);
const opts = parseOpts(process.argv);
const DEPTH = opts.depth;
const TAG = `traj-${DEPTH}-${opts.res}`;
const OUTDIR = path.join(OUT, `${SCENE}-${TAG}`);
fs.mkdirSync(OUTDIR, { recursive: true });

// 表格用：数字右对齐但**截断**（padEnd 不截断时，1e9 这种数会把整行挤散 —— 这个坑踩过）
const pad = (v, n) => {
  let s2 = typeof v === 'number' ? (Math.abs(v) >= 1000 ? v.toExponential(2) : String(+v.toFixed(3))) : String(v);
  if (s2.length > n) s2 = s2.slice(0, n);
  return s2.padEnd(n);
};
const r4 = (v) => (Number.isFinite(v) ? +v.toFixed(4) : null);
const r3 = (v) => (Number.isFinite(v) ? +v.toFixed(3) : null);
const degDiff = (a, b) => ((a - b + 540) % 360) - 180;

// ── 1. 数据集 ────────────────────────────────────────────────────────────
const scene = loadScene(DIR);
const traj = scene.meta.traj;
if (!traj) { console.error(`${SCENE} 不是轨迹数据集（meta 里没有 traj）`); process.exit(2); }
let frames = scene.frames.filter((f) => (f.side ?? 'a') === 'a').sort((a, b) => a.view - b.view);
const MAXPOSE = Number(arg('poses', 0));
if (MAXPOSE > 0) frames = frames.slice(0, MAXPOSE);   // 快速试跑用，别拿来报数字
console.log(`场景 ${SCENE}：${frames.length} 个轨迹位姿（${traj.laps} 圈 × ${traj.perLap} + 回环帧），`
  + `圈长 ${traj.loopLengthM} m，间距 ${traj.spacingM} m`);
if (frames.length < 20) { console.error('位姿太少，不像一条轨迹'); process.exit(3); }

// ── 2. 深度观测（每个位姿一张，和管线同一套前端） ─────────────────────────
const frontOpts = {
  ...opts,
  depth: DEPTH,
  // 轨迹数据集的默认配置：双基线共识 + 补洞（和交接 §3 的"最好配置"一致）
  consensus: opts.consensus || DEPTH === 'sgm',
  fill: opts.fill || DEPTH === 'sgm',
};
const tAll = Date.now();
const front = makeFront(scene, scene, frontOpts);
const byView = new Map();
for await (const o of front.observations()) {
  const fid = o.refId;
  const fr = scene.frame(fid);
  if (!fr) continue;
  if (!byView.has(fr.view)) byView.set(fr.view, o);
}
front.close();
const obs = [];
const missing = [];
for (const f of frames) {
  const o = byView.get(f.view);
  if (o) obs.push(o); else missing.push(f.id);
}
console.log(`  前端 ${((Date.now() - tAll) / 1000).toFixed(1)} s`);
console.log(`深度观测 ${obs.length}/${frames.length}${missing.length ? `（缺 ${missing.slice(0, 5).join(',')}）` : ''}`
  + `  ${DEPTH === 'sgm' ? `前端 ${front.acc.sgmMs ? (front.acc.sgmMs / Math.max(1, byView.size)).toFixed(1) + ' ms/帧' : ''}` : ''}`);
if (obs.length < 20) { console.error('有效观测太少'); process.exit(4); }

// 观测里带的是**真值位姿**，这里换成"每个位姿一张"的紧凑表
const camOf = obs.map((o) => o.cam);
const gt = frames.filter((f) => byView.has(f.view)).map((f) => ({
  id: f.id, pos: f.pos, yaw: f.yaw, pitch: f.pitch, view: f.view,
}));

// ── 3. VO ───────────────────────────────────────────────────────────────
const tVo = Date.now();
console.log('  …VO 开始');
const vo = runVO(obs.map((o, i) => ({
  depth: o.depth, w: o.w, h: o.h, cam: camOf[i], mask: o.mask,
})), { stride: Number(arg('stride', 2)), cell: Number(arg('cell', 0.15)) });
const voMs = Date.now() - tVo;
console.log(`VO：${vo.poses.length - 1} 步，${vo.fail.length} 步回退到匀速先验，${(voMs / 1000).toFixed(2)} s`);

// VO 位姿 → (pos,yaw,pitch)，和真值同口径
const est = vo.poses.map((P, i) => {
  const yp = yawPitchOfR(P.R);
  return { pos: P.t, yaw: yp.yaw, pitch: yp.pitch, id: gt[i].id };
});

// ── 3b. 位姿图优化（`--pgo 1`） ──────────────────────────────────────────
/**
 * ## 回环边从哪来（这条决定 PGO 有没有用）
 *
 * **回环检测由数据集给出**：`traj` 说这是 `laps × perLap` 的环形轨迹，且每个
 * `k·perLap` 帧回到第 0 帧的**同一个位姿**（实测 `trajopen` 的 50 帧、100 帧与
 * 0 帧的 pos/yaw 逐位相同）。相对位姿本身是 ICP 真算的：以"我们回到了起点"
 * （`T_0`）为初值把该帧点云对到首帧上，残差小才算。
 *
 * 🔴 **只给最后那一圈的回环是不够的**（实测）：只有 `(0,100)` 时，整条链可以靠
 * "整体绕竖直轴转 30°"这种**二阶很软**的方向把门关上 —— 门是关了（6.53 → 0.11 m），
 * 但 ATE 几乎不动、yaw 误差反而翻倍。每圈都钉一个回环，中间那一圈才被约束住。
 *
 * 真实系统里这一对是"地点识别 + 相对位姿估计"，这里只替代前者。
 */
const USE_PGO = arg('pgo', '0') !== '0';
let pgoOut = null, estPgo = null;
if (USE_PGO) {
  const stride = Number(arg('stride', 2));
  const cell = Number(arg('cell', 0.15));
  const perLapP = traj.perLap ?? 0;

  /** 候选回环：每个整圈结束的那一帧（都应当与第 0 帧同位姿） */
  const cand = [];
  if (perLapP > 0) for (let k = 1; k * perLapP < est.length; k++) cand.push(k * perLapP);
  if (traj.loopPose && !cand.includes(traj.loopPose) && traj.loopPose < est.length) cand.push(traj.loopPose);

  const PA = vo.poses[0];
  const A = cloudFromDepth(obs[0].depth, obs[0].w, obs[0].h, obs[0].cam, obs[0].mask, stride);
  A.hash = hashCloud(A, PA, cell);
  const loops = [];
  let icpMs = 0;
  for (const j of cand) {
    if (!obs[j]) continue;
    const t0 = Date.now();
    const b = obs[j];
    const B = cloudFromDepth(b.depth, b.w, b.h, b.cam, b.mask, stride);
    const coarse = coarseAlign(A, PA, B, PA, { cell });
    const r = icpPointToPlane(A, PA, B, coarse?.P ?? PA, { cell, maxDist: 0.6 });
    icpMs += Date.now() - t0;
    const ok = Number.isFinite(r.rms) && r.used >= 60;
    const Z = ok ? relPose(PA, r.P) : { R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t: [0, 0, 0] };
    loops.push({ i: 0, j, Z, rms: ok ? r.rms : 0.02, used: ok ? r.used : null });
    console.log(`  回环 ${j}↔0：${ok ? `ICP 残差 ${r.rms.toFixed(4)} m / 内点 ${r.used}` : 'ICP 失败 → 用单位阵'}`
      + ` / 位移 ${Math.hypot(Z.t[0], Z.t[1], Z.t[2]).toFixed(3)} m`);
  }
  /**
   * **重访边**（`--pgo-revisit 1`，默认关）：这条数据集是"同一条路走两圈"，
   * 真实 SLAM 会通过**地点识别 + 扫描匹配**把第 i 帧和第 i+perLap 帧连起来
   * （它们看的是同一个地方）。这里用"上一圈的位姿"当初始猜测做 ICP，量出来的
   * 相对位姿才是边的内容。默认**关**，因为这是比数据集声明更多的信息；
   * 打开它只用来看"剩下的 ATE 是缺回环、还是 VO 本身错了"。
   */
  let revisitMs = 0;
  if (arg('pgo-revisit', '0') !== '0' && perLapP > 0) {
    const t0 = Date.now();
    let nOk = 0;
    for (let i = 0; i + perLapP < est.length; i += 2) {
      const ia = obs[i], ib = obs[i + perLapP];
      if (!ia || !ib) continue;
      const PAi = vo.poses[i];
      const A2 = cloudFromDepth(ia.depth, ia.w, ia.h, ia.cam, ia.mask, stride);
      const B2 = cloudFromDepth(ib.depth, ib.w, ib.h, ib.cam, ib.mask, stride);
      A2.hash = hashCloud(A2, PAi, cell);
      const r = icpPointToPlane(A2, PAi, B2, PAi, { cell, maxDist: 0.6 });
      if (!(Number.isFinite(r.rms) && r.used >= 60)) continue;
      loops.push({ i, j: i + perLapP, Z: relPose(PAi, r.P), rms: r.rms, used: r.used, revisit: true });
      nOk++;
    }
    revisitMs = Date.now() - t0;
    console.log(`  重访边：${nOk} 条（ICP ${revisitMs} ms）`);
  }

  const tP = Date.now();
  const graph = buildPoseGraph({
    poses: vo.poses, steps: vo.steps, loops,
    sigmaRotDeg: Number(arg('pgo-sr', 0.05)), sigmaTrans: Number(arg('pgo-st', 0.01)),
  });
  const res = optimizePoseGraph(graph, { iters: Number(arg('pgo-iters', 30)), verbose: arg('pgo-verbose', '0') !== '0' });
  const ms = Date.now() - tP;
  estPgo = res.poses.map((P) => {
    const yp = yawPitchOfR(P.R);
    return { pos: P.t, yaw: yp.yaw, pitch: yp.pitch };
  });
  pgoOut = {
    ms, icpMs, iters: res.iters, rejected: res.rejected,
    cost0: +res.cost0.toFixed(2), cost: +res.cost.toFixed(2),
    loopBeforeM: +res.loopBefore.toFixed(4), loopAfterM: +res.loopAfter.toFixed(4),
    loops: loops.map((L) => ({ j: L.j, rms: +L.rms.toFixed(4), used: L.used, distM: +Math.hypot(L.Z.t[0], L.Z.t[1], L.Z.t[2]).toFixed(4) })),
    edges: graph.edges.length,
    poses: res.poses,
  };
  console.log(`  PGO：${graph.edges.length} 条边（${loops.length} 个回环）· ${res.iters} 轮 · 代价 ${res.cost0.toExponential(2)} → ${res.cost.toExponential(2)}`
    + ` · 回环 ${res.loopBefore.toFixed(3)} → ${res.loopAfter.toFixed(3)} m（图 ${ms} ms / 回环 ICP ${icpMs} ms）`);
}

// ── 4. 轨迹误差 ─────────────────────────────────────────────────────────
function trajErrors(estT, gtT) {
  const n = Math.min(estT.length, gtT.length);
  const pe = [], ye = [];
  for (let i = 0; i < n; i++) {
    pe.push(Math.hypot(estT[i].pos[0] - gtT[i].pos[0], estT[i].pos[1] - gtT[i].pos[1], estT[i].pos[2] - gtT[i].pos[2]));
    ye.push(Math.abs(degDiff(estT[i].yaw, gtT[i].yaw)));
  }
  const rmse = Math.sqrt(pe.reduce((a, b) => a + b * b, 0) / n);
  return {
    n,
    rmse: r4(rmse),
    med: r4(pe.slice().sort((a, b) => a - b)[n >> 1]),
    max: r4(Math.max(...pe)),
    final: r4(pe[n - 1]),
    yawRmse: r4(Math.sqrt(ye.reduce((a, b) => a + b * b, 0) / n)),
    yawMax: r4(Math.max(...ye)),
  };
}

const raw = trajErrors(est, gt);
// 对齐版：2D 相似变换（yaw + 尺度 + 平移），和 `mc/pose.mjs::fitSimilarity2D` 同口径
const fit = fitSimilarity2D(est.map((p) => p.pos), gt.map((p) => p.pos));
const estAligned = est.map((p) => {
  const q = fit.apply(p.pos);
  return { pos: q, yaw: p.yaw + fit.yawDeg, pitch: p.pitch };
});
const aligned = trajErrors(estAligned, gt);
// 回环：末帧精确复现首帧。
// 🔴 `--poses N` 截断时末帧**不是**回环帧，这个指标要标成"没量到"而不是拿别的帧冒充。
const loopIdx = traj.loopPose ?? est.length - 1;
const loopValid = loopIdx === est.length - 1 && loopIdx > 0 && frames.length > loopIdx;
const loopPos = loopValid ? Math.hypot(
  est[loopIdx].pos[0] - est[0].pos[0],
  est[loopIdx].pos[1] - est[0].pos[1],
  est[loopIdx].pos[2] - est[0].pos[2]) : null;
const loopYaw = loopValid ? Math.abs(degDiff(est[loopIdx].yaw, est[0].yaw)) : null;

// PGO 之后的同一批指标（`--pgo 1` 才有）
let pgoErr = null, pgoAligned = null, pgoLoopPos = null, pgoLoopYaw = null;
if (estPgo) {
  pgoErr = trajErrors(estPgo, gt);
  const f2 = fitSimilarity2D(estPgo.map((p) => p.pos), gt.map((p) => p.pos));
  pgoAligned = trajErrors(estPgo.map((p) => {
    const q = f2.apply(p.pos);
    return { pos: q, yaw: p.yaw + f2.yawDeg, pitch: p.pitch };
  }), gt);
  if (loopValid) {
    pgoLoopPos = Math.hypot(
      estPgo[loopIdx].pos[0] - estPgo[0].pos[0],
      estPgo[loopIdx].pos[1] - estPgo[0].pos[1],
      estPgo[loopIdx].pos[2] - estPgo[0].pos[2]);
    pgoLoopYaw = Math.abs(degDiff(estPgo[loopIdx].yaw, estPgo[0].yaw));
  }
}

// 路径长度（真值）→ 漂移率
let pathLen = 0;
for (let i = 1; i < gt.length; i++) {
  pathLen += Math.hypot(gt[i].pos[0] - gt[i - 1].pos[0], gt[i].pos[2] - gt[i - 1].pos[2]);
}

// ── 5. 两趟互差 ─────────────────────────────────────────────────────────
/**
 * 用一组位姿把若干观测融成一张 TSDF。`poseOf(i)` 给第 i 个观测的 {pos,yaw,pitch,basis}。
 */
function buildPass(idxList, poseOf) {
  const tsdf = new Tsdf({ trunc: 0.30, carve: true, zMax: opts.zmax, maxBlocks: 6000 });
  for (const i of idxList) {
    const o = obs[i];
    if (!o) continue;
    tsdf.integrate(o.depth, o.w, o.h, poseOf(i), {
      mask: o.mask, oblique: true, obliqueMin: opts.obliqueMin,
      stride: opts.stride, zMax: opts.zmax,
    });
  }
  return tsdf;
}

/** 从这些观测的表面撒点（世界坐标）。 */
function surfacePoints(idxList, poseOf, step = 7) {
  const out = [];
  for (const i of idxList) {
    const o = obs[i];
    if (!o) continue;
    const cam = poseOf(i);
    const { depth, w, h, mask } = o;
    const f = o.cam.f, cx = o.cam.cx, cy = o.cam.cy;
    for (let v = 1; v < h - 1; v += step) {
      for (let u = 1; u < w - 1; u += step) {
        const k = v * w + u;
        const z = depth[k];
        if (!(z === z) || z < 0.4 || z > 12) continue;
        if (mask && mask[k]) continue;
        const xc = ((u - cx) / f) * z, yc = ((cy - v) / f) * z;
        out.push(applyPose({ R: cam.basis ?? basisMatrix(cam.yaw, cam.pitch), t: cam.pos }, xc, yc, z));
      }
    }
  }
  return out;
}

/** A 的表面点 → 查 B 的距离场。返回 {med,p90,cov}（cov = 有数据的比例）。 */
function crossDiff(pts, tsdfB) {
  const d = [];
  let none = 0;
  for (const p of pts) {
    const s = tsdfB.sdfWorld(p[0], p[1], p[2]);
    if (!Number.isFinite(s)) { none++; continue; }
    d.push(Math.abs(s));
  }
  if (!d.length) return { med: null, p90: null, cov: 0, n: 0 };
  d.sort((a, b) => a - b);
  return {
    med: r4(d[d.length >> 1]), p90: r4(pct(d, 0.9)),
    cov: r4(1 - none / pts.length), n: d.length,
  };
}

// 圈分界：traj.laps 圈，每圈 traj.perLap 个位姿
const perLap = traj.perLap ?? Math.floor((frames.length - 1) / Math.max(1, traj.laps));
const lapA = [], lapB = [];
for (let i = 0; i < obs.length; i++) {
  const v = gt[i].view;
  if (v < perLap) lapA.push(i);
  else if (v < perLap * 2) lapB.push(i);
}

// 🔴 融合要知道内参，所以位姿对象必须把 f/cx/cy 一起带上（漏了它会静默按 0 算）
const poseFromEst = (i) => {
  const P = vo.poses[i];
  const yp = yawPitchOfR(P.R);
  const c = obs[i].cam;
  return { pos: P.t, yaw: yp.yaw, pitch: yp.pitch, basis: P.R, f: c.f, cx: c.cx, cy: c.cy };
};
const poseFromGt = (i) => {
  const c = obs[i].cam;
  return { pos: gt[i].pos, yaw: gt[i].yaw, pitch: gt[i].pitch, f: c.f, cx: c.cx, cy: c.cy };
};
const poseFromPgo = (i) => {
  const P = pgoOut.poses[i];
  const yp = yawPitchOfR(P.R);
  const c = obs[i].cam;
  return { pos: P.t, yaw: yp.yaw, pitch: yp.pitch, basis: P.R, f: c.f, cx: c.cx, cy: c.cy };
};

// 先把轨迹指标打出来 —— 两趟互差是最慢的一段，不该挡着前面的数看
console.log('');
console.log(pad('', 16) + pad('rmse', 10) + pad('中位', 10) + pad('最大', 10) + pad('末位姿', 10) + pad('yaw rmse', 10));
console.log(pad('ATE 未对齐', 16) + pad(raw.rmse, 10) + pad(raw.med, 10) + pad(raw.max, 10) + pad(raw.final, 10) + pad(raw.yawRmse, 10));
console.log(pad('ATE 对齐后', 16) + pad(aligned.rmse, 10) + pad(aligned.med, 10) + pad(aligned.max, 10) + pad(aligned.final, 10) + pad(aligned.yawRmse, 10));
console.log(`回环闭合 ${loopValid ? `${r4(loopPos)} m / ${r4(loopYaw)}°` : '未量（--poses 截断了末帧）'}   漂移 ${(pathLen > 0 ? 100 * raw.final / pathLen : 0).toFixed(2)} %/m`);
if (pgoErr) {
  console.log('');
  console.log('位姿图优化前后（同一个尺子，只有位姿换了）');
  console.log(pad('', 16) + pad('rmse', 10) + pad('中位', 10) + pad('最大', 10) + pad('末位姿', 10) + pad('yaw rmse', 10));
  console.log(pad('PGO 未对齐', 16) + pad(pgoErr.rmse, 10) + pad(pgoErr.med, 10) + pad(pgoErr.max, 10) + pad(pgoErr.final, 10) + pad(pgoErr.yawRmse, 10));
  console.log(pad('PGO 对齐后', 16) + pad(pgoAligned.rmse, 10) + pad(pgoAligned.med, 10) + pad(pgoAligned.max, 10) + pad(pgoAligned.final, 10) + pad(pgoAligned.yawRmse, 10));
  console.log(`PGO 回环闭合 ${pgoLoopPos === null ? '未量' : `${r4(pgoLoopPos)} m / ${r4(pgoLoopYaw)}°`}`);
}

let twoPass = null;
if (lapA.length > 8 && lapB.length > 8) {
  console.log('  …两趟互差开始');
  const t0 = Date.now();
  // (a) 真值位姿 → 噪声地板
  const gA = buildPass(lapA, poseFromGt), gB = buildPass(lapB, poseFromGt);
  const gPtsA = surfacePoints(lapA, poseFromGt), gPtsB = surfacePoints(lapB, poseFromGt);
  const gtAB = crossDiff(gPtsA, gB), gtBA = crossDiff(gPtsB, gA);
  // (b) VO 位姿 → 带漂移的真实值
  const eA = buildPass(lapA, poseFromEst), eB = buildPass(lapB, poseFromEst);
  const ePtsA = surfacePoints(lapA, poseFromEst), ePtsB = surfacePoints(lapB, poseFromEst);
  const voAB = crossDiff(ePtsA, eB), voBA = crossDiff(ePtsB, eA);
  // (c) PGO 位姿 → "修了漂移之后，图还自相矛盾多少"
  let pgoPass = null;
  if (estPgo) {
    const pA = buildPass(lapA, poseFromPgo), pB = buildPass(lapB, poseFromPgo);
    const pPtsA = surfacePoints(lapA, poseFromPgo), pPtsB = surfacePoints(lapB, poseFromPgo);
    pgoPass = { ab: crossDiff(pPtsA, pB), ba: crossDiff(pPtsB, pA), pts: [pPtsA.length, pPtsB.length] };
  }
  twoPass = {
    ms: +((Date.now() - t0) / 1000).toFixed(2),
    gt: { ab: gtAB, ba: gtBA, pts: [gPtsA.length, gPtsB.length] },
    vo: { ab: voAB, ba: voBA, pts: [ePtsA.length, ePtsB.length] },
    pgo: pgoPass,
  };
}

// ── 6. 汇总 ─────────────────────────────────────────────────────────────
const stats = {
  scene: SCENE, depth: DEPTH, res: opts.res, consensus: !!frontOpts.consensus, fill: !!frontOpts.fill,
  traj: {
    poses: frames.length, laps: traj.laps, perLap, spacingM: traj.spacingM,
    loopLengthM: traj.loopLengthM, pathLenM: +pathLen.toFixed(2),
  },
  vo: {
    steps: vo.poses.length - 1, fallback: vo.fail.length, ms: +voMs.toFixed(0),
    msPerFrame: +(voMs / Math.max(1, vo.poses.length)).toFixed(1),
    stepRmsMed: vo.steps.length ? r4(vo.steps.map((s) => s.rms ?? 0).sort((a, b) => a - b)[vo.steps.length >> 1]) : null,
    usedMed: vo.steps.length ? Math.round(vo.steps.map((s) => s.used).sort((a, b) => a - b)[vo.steps.length >> 1]) : null,
  },
  ate: { raw, aligned, alignFit: { scale: r4(fit.scale), yawDeg: r4(fit.yawDeg), rms: r4(fit.rms) } },
  drift: {
    /** 每米走了多少误差（未对齐，末帧 / 路径长） */
    pctPerM: pathLen > 0 ? r4(100 * raw.final / pathLen) : null,
    loopPosM: r4(loopPos), loopYawDeg: r4(loopYaw),
  },
  twoPass,
  pgo: pgoOut ? {
    ms: pgoOut.ms, iters: pgoOut.iters, rejected: pgoOut.rejected, edges: pgoOut.edges,
    cost0: pgoOut.cost0, cost: pgoOut.cost,
    loopEdge: pgoOut.loopEdge,
    loopBeforeM: pgoOut.loopBeforeM, loopAfterM: pgoOut.loopAfterM,
    ate: pgoErr, aligned: pgoAligned,
    loopPosM: r4(pgoLoopPos), loopYawDeg: r4(pgoLoopYaw),
  } : null,
  timing: { vo: +voMs.toFixed(0) },
};
fs.writeFileSync(path.join(OUTDIR, 'traj.json'), JSON.stringify(stats, null, 1));

// 逐位姿轨迹（给画图和复核用）
fs.writeFileSync(path.join(OUTDIR, 'traj-path.json'), JSON.stringify({
  gt: gt.map((g) => ({ id: g.id, pos: g.pos, yaw: r3(g.yaw) })),
  est: est.map((e) => ({ id: e.id, pos: e.pos.map(r4), yaw: r3(e.yaw) })),
  aligned: estAligned.map((e) => e.pos.map(r4)),
  pgo: estPgo ? estPgo.map((e) => ({ pos: e.pos.map(r4), yaw: r3(e.yaw) })) : null,
}, null, 0));

// ── 7. 图 ───────────────────────────────────────────────────────────────
console.log('  …出图');
{
  const W = 900, H = 900, M = 60;
  const all = [...gt.map((g) => g.pos), ...est.map((e) => e.pos), ...(estPgo ? estPgo.map((e) => e.pos) : [])];
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const p of all) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); z0 = Math.min(z0, p[2]); z1 = Math.max(z1, p[2]); }
  const pad = 1.0;
  x0 -= pad; x1 += pad; z0 -= pad; z1 += pad;
  const sc = Math.min((W - 2 * M) / Math.max(1e-6, x1 - x0), (H - 2 * M) / Math.max(1e-6, z1 - z0));
  const px = (x) => M + (x - x0) * sc;
  const py = (z) => H - M - (z - z0) * sc;
  const img = new Uint8Array(W * H * 3).fill(0);
  for (let i = 0; i < W * H; i++) { img[i * 3] = 16; img[i * 3 + 1] = 20; img[i * 3 + 2] = 24; }
  const set = (x, y, r, g, b, s = 1) => {
    for (let dy = -s; dy <= s; dy++) for (let dx = -s; dx <= s; dx++) {
      const xx = Math.round(x) + dx, yy = Math.round(y) + dy;
      if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
      const o = (yy * W + xx) * 3;
      img[o] = r; img[o + 1] = g; img[o + 2] = b;
    }
  };
  const line = (a, b, col, s = 1) => {
    const n = Math.ceil(Math.hypot(px(b[0]) - px(a[0]), py(b[2]) - py(a[2])) * 2) + 1;
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      set(px(a[0] + (b[0] - a[0]) * t), py(a[2] + (b[2] - a[2]) * t), col[0], col[1], col[2], s);
    }
  };
  // 米格
  for (let gx = Math.ceil(x0); gx <= x1; gx++) line([gx, 0, z0], [gx, 0, z1], [30, 36, 42], 0);
  for (let gz = Math.ceil(z0); gz <= z1; gz++) line([x0, 0, gz], [x1, 0, gz], [30, 36, 42], 0);
  for (let i = 1; i < gt.length; i++) line(gt[i - 1].pos, gt[i].pos, [70, 200, 130], 1);
  for (let i = 1; i < est.length; i++) line(est[i - 1].pos, est[i].pos, [255, 92, 92], 1);
  if (estPgo) for (let i = 1; i < estPgo.length; i++) line(estPgo[i - 1].pos, estPgo[i].pos, [105, 170, 255], 1);
  // 回环缺口：末帧 vs 首帧
  if (loopValid) line(est[loopIdx].pos, est[0].pos, [255, 220, 90], 1);
  set(px(gt[0].pos[0]), py(gt[0].pos[2]), 255, 255, 255, 3);
  fs.writeFileSync(path.join(OUTDIR, 'traj.png'), encodePNG(img, W, H, 'rgb'));

  // SVG（带图例和数字，比 PNG 好读）
  const poly = (arr) => arr.map((p) => `${px(p.pos[0]).toFixed(1)},${py(p.pos[2]).toFixed(1)}`).join(' ');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<rect width="100%" height="100%" fill="#101418"/>
<polyline fill="none" stroke="#46c882" stroke-width="2.5" points="${poly(gt)}"/>
<polyline fill="none" stroke="#ff5c5c" stroke-width="2.5" points="${poly(est)}"/>${estPgo ? `
<polyline fill="none" stroke="#69aaff" stroke-width="2.5" points="${estPgo.map((p) => `${px(p.pos[0]).toFixed(1)},${py(p.pos[2]).toFixed(1)}`).join(' ')}"/>` : ''}
${loopValid ? `<line x1="${px(est[loopIdx].pos[0])}" y1="${py(est[loopIdx].pos[2])}" x2="${px(est[0].pos[0])}" y2="${py(est[0].pos[2])}" stroke="#ffdc5c" stroke-width="2" stroke-dasharray="5 4"/>` : ''}
<circle cx="${px(gt[0].pos[0])}" cy="${py(gt[0].pos[2])}" r="5" fill="#ffffff"/>
<g font-family="ui-monospace,Consolas,monospace" font-size="17" fill="#e8eef4">
  <text x="${M}" y="34">${SCENE} · ${DEPTH} · ${opts.res}</text>
  <text x="${M}" y="58" fill="#8fd8b0">■ 真值轨迹</text>
  <text x="${M + 130}" y="58" fill="#ff8a8a">■ VO 轨迹</text>
  <text x="${M + 250}" y="58" fill="#ffdc5c">■ 回环缺口 ${loopValid ? r4(loopPos).toFixed(2) + ' m' : '未量'}</text>${estPgo ? `
  <text x="${M + 470}" y="58" fill="#69aaff">■ PGO ${pgoLoopPos === null ? '' : r4(pgoLoopPos).toFixed(2) + ' m'}</text>` : ''}
  <text x="${M}" y="${H - 20}">ATE(未对齐) rmse ${raw.rmse.toFixed(2)} m · 末位姿 ${raw.final.toFixed(2)} m · 漂移 ${(stats.drift.pctPerM ?? 0).toFixed(2)} %/m</text>
</g>
</svg>`;
  fs.writeFileSync(path.join(OUTDIR, 'traj.svg'), svg);
}

// ── 8. 打印 ─────────────────────────────────────────────────────────────
console.log('');
console.log(`══ 尺子 · ${SCENE} · 深度 ${DEPTH} · ${opts.res} ══`);
console.log(`轨迹 ${frames.length} 位姿 / 圈长 ${traj.loopLengthM} m / 路径 ${pathLen.toFixed(1)} m`);
console.log(`VO   ${vo.poses.length - 1} 步（回退 ${vo.fail.length}）· ${(voMs / 1000).toFixed(2)} s · 内点中位 ${stats.vo.usedMed ?? '-'} · 残差中位 ${stats.vo.stepRmsMed ?? '-'} m`);
console.log('');
console.log(pad('', 16) + pad('rmse', 10) + pad('中位', 10) + pad('最大', 10) + pad('末位姿', 10) + pad('yaw rmse', 10));
console.log(pad('ATE 未对齐', 16) + pad(raw.rmse, 10) + pad(raw.med, 10) + pad(raw.max, 10) + pad(raw.final, 10) + pad(raw.yawRmse, 10));
console.log(pad('ATE 对齐后', 16) + pad(aligned.rmse, 10) + pad(aligned.med, 10) + pad(aligned.max, 10) + pad(aligned.final, 10) + pad(aligned.yawRmse, 10));
console.log('');
console.log(`回环闭合：${loopValid ? `${r4(loopPos)} m / ${r4(loopYaw)}°（第 ${loopIdx} 帧复现第 0 帧）` : '未量'}`);
console.log(`漂移率：${(stats.drift.pctPerM ?? 0).toFixed(2)} %/m（末位姿误差 / 路径长）`);
if (twoPass) {
  console.log('');
  console.log('两趟互差（第1圈 vs 第2圈，互相查对方表面）');
  console.log(pad('', 12) + pad('A→B 中位', 12) + pad('A→B p90', 12) + pad('B→A 中位', 12) + pad('B→A p90', 12) + '有数据率');
  console.log(pad('真值位姿', 12) + pad(twoPass.gt.ab.med, 12) + pad(twoPass.gt.ab.p90, 12) + pad(twoPass.gt.ba.med, 12) + pad(twoPass.gt.ba.p90, 12) + twoPass.gt.ab.cov);
  console.log(pad('VO 位姿', 12) + pad(twoPass.vo.ab.med, 12) + pad(twoPass.vo.ab.p90, 12) + pad(twoPass.vo.ba.med, 12) + pad(twoPass.vo.ba.p90, 12) + twoPass.vo.ab.cov);
  if (twoPass.pgo) console.log(pad('VO+PGO', 12) + pad(twoPass.pgo.ab.med, 12) + pad(twoPass.pgo.ab.p90, 12) + pad(twoPass.pgo.ba.med, 12) + pad(twoPass.pgo.ba.p90, 12) + twoPass.pgo.ab.cov);
}
console.log('');
console.log(`→ ${path.relative(ROOT, OUTDIR)}/{traj.json, traj-path.json, traj.png, traj.svg}`);
