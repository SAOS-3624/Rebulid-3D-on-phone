#!/usr/bin/env node
/**
 * probe-reloop.mjs — **回环究竟能把多大的旋转误差拉回来**（独立探针）。
 *
 * ## 只回答一个问题
 *
 * 绕一段路回到之前看过的地方时，回环（当前帧 ↔ 历史帧的光度 ICP）能否把
 * 累积的**旋转**误差拉回来？能拉回多少度？
 *
 * ## 为什么不去改 `probe-loopclosure.mjs`
 *
 * 那是"整条流水线"的对照（开环 / 单帧 ICP / 单帧+回环），变量多（TSDF、几何 ICP、
 * 门限、漂移模型），任何一个环节坏了都看不到回环本身的能力。
 * 这里**只留一个变量**：把一帧的位姿人为转歪 θ 度，让 ICP 去对历史帧，量残余误差。
 *
 * ## 回环场景怎么造（并且是真的共视，不是硬凑）
 *
 * office2 的相机绕着办公区转了一圈又看回同一片地面 —— 实测帧对共视率（真值位姿、
 * 深度一致性 0.15 m，采样步长 8）：
 *
 * | 参考帧 | 当前帧 | 时间间隔 | 基线 | 共视率 |
 * |---|---|---|---|---|
 * | 00000 | 00026 (idx 20) | 20 帧 | 1.87 m | 78% |
 * | 00000 | 00028 (idx 22) | 22 帧 | 2.04 m | 78% |
 * | 00000 | 00031 (idx 24) | 24 帧 | 2.24 m | 50% |
 * | 00000 | 00036 (idx 28) | 28 帧 | 2.60 m | 33% |
 *
 * 所以「第 0 帧 ↔ 第 k 帧（k = 20~40）」不是假设，是数据里真实存在的回看关系。
 * 我们在这个**真 baseline**（1.5~2.7 m）上注入旋转漂移，而不是把两帧硬当同一位置。
 * （对照：office0 在同样的 k 范围里共视率是 0%、饱和内点也是 0 —— 那几帧在看天花板，
 *   和起始帧的俯视地面没有共同区域，所以回环这件事只能在 office2 上量。）
 *
 * ## 漂移怎么注入
 *
 * ```
 * R_init = R_err(θ) · R_true      位置保持真值（本探针只隔离旋转）
 * ```
 * 也就是"里程计告诉我说我已经回到原地了，但姿态歪了 θ 度"。
 * 然后问 ICP：它能把 `R_out` 拉回 `R_true` 多少。
 *
 * ## 指标
 *
 * - **共视率**：真值位姿下，当前帧有多少采样点能投影进参考帧、且深度一致。
 *   这是**能不能判**的前提 —— 共视 5% 的帧对，ICP 失败不代表回环不行。
 * - **饱和内点**：把 ICP 放到**真值位姿**上跑一遍门限，能通过多少点。它和
 *   `minUsed` 的比值说明"这个深度图/参数组合本身还剩多少可用的对应"。
 * - **修正率** = (θ − 残余) / θ。负数 = ICP 把姿态带得更歪。
 * - **ICP改动** = |R_out − R_init|，用来分辨"修不动"还是"根本没动"。
 *
 * ## 用法
 *
 *   node packages/visual/tools/probe-reloop.mjs              # office2，全流程
 *   node packages/visual/tools/probe-reloop.mjs --drifts 5,10,20 --stride 2
 *   node packages/visual/tools/probe-reloop.mjs --stage main # 只跑主表
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRealScene } from '../dataset-real.mjs';
import { photometricIcp } from '../photometric-icp.mjs';
import { basisOfYPR } from '../scene/depth.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', 'space3d');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? d : process.argv[i + 1];
};
const flag = (n) => process.argv.includes(`--${n}`);
const scene = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'office2';
const DRIFTS = String(arg('drifts', '5,10,20')).split(',').map(Number).filter((x) => x > 0);
const STRIDE = Number(arg('stride', 2));
const STAGE = String(arg('stage', 'all'));   // all | main | params | extras
const D2R = Math.PI / 180, R2D = 180 / Math.PI;

const FUSE = path.join(ROOT, 'data-n2b', scene);
const GT600 = path.join(ROOT, 'data-gt600', scene);
for (const d of [FUSE, GT600]) {
  if (!fs.existsSync(path.join(d, 'meta.json'))) {
    console.error(`✗ 缺 ${d}/meta.json`);
    process.exit(1);
  }
}

const fuse = loadRealScene(FUSE, { gtStride: 8 });
const gt = loadRealScene(GT600, { gtStride: 8 });
const W = fuse.w, H = fuse.h, F = fuse.f, CX = fuse.cx, CY = fuse.cy;
if (gt.w !== W || gt.h !== H || gt.f !== F) {
  console.error(`✗ 两套深度尺寸/内参不一致：融合 ${W}×${H} f=${F}，真值 ${gt.w}×${gt.h} f=${gt.f}`);
  process.exit(1);
}

/** 有深度文件的 id 集合 —— gt600 是只转了一部分的场景，缺帧必须提前发现。 */
const idsOf = (dir) => new Set(fs.readdirSync(path.join(dir, 'depth')).map((s) => s.replace(/\.u16\.z$/, '')));
const haveFuse = idsOf(FUSE), haveGt = idsOf(GT600);

// ─── 3×3 / 位姿小工具（全部按项目约定：R 的**列** = right/up/fwd，世界点 = R·pc + t） ───

/** cam.basis → 3×3（列向量为相机轴）。 */
function matOf(cam) {
  const b = cam.basis;
  return [
    [b[0][0], b[0][1], b[0][2]],
    [b[1][0], b[1][1], b[1][2]],
    [b[2][0], b[2][1], b[2][2]],
  ];
}

function matMul3(A, B) {
  const C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    C[i][j] = A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j];
  }
  return C;
}

function matT(A) {
  return [[A[0][0], A[1][0], A[2][0]], [A[0][1], A[1][1], A[2][1]], [A[0][2], A[1][2], A[2][2]]];
}

/** Rodrigues：绕单位轴 n 转 θ（弧度）→ 3×3。 */
function rotAxis(n, th) {
  const L = Math.hypot(n[0], n[1], n[2]) || 1;
  const x = n[0] / L, y = n[1] / L, z = n[2] / L;
  const c = Math.cos(th), s = Math.sin(th), v = 1 - c;
  return [
    [c + x * x * v, x * y * v - z * s, x * z * v + y * s],
    [y * x * v + z * s, c + y * y * v, y * z * v - x * s],
    [z * x * v - y * s, z * y * v + x * s, c + z * z * v],
  ];
}

/** 两个旋转之间的测地角（度）。 */
function angDeg(Ra, Rb) {
  const M = matMul3(matT(Ra), Rb);
  const tr = M[0][0] + M[1][1] + M[2][2];
  return Math.acos(Math.max(-1, Math.min(1, (tr - 1) / 2))) * R2D;
}

/** 3×3 → {yaw,pitch,roll}（与 photometric-icp.mjs 末尾同一套分解，已数值验证往返误差 4e-16）。 */
function decomp(R) {
  const fwd = [R[0][2], R[1][2], R[2][2]];
  const right = [R[0][0], R[1][0], R[2][0]];
  const pitch = -Math.asin(Math.max(-1, Math.min(1, fwd[1]))) * R2D;
  const yaw = Math.atan2(-fwd[0], fwd[2]) * R2D;
  let r0 = [-fwd[2], 0, fwd[0]];
  let nr = Math.hypot(r0[0], r0[1], r0[2]);
  if (nr < 1e-9) { r0 = [right[0], 0, right[2]]; nr = Math.hypot(r0[0], r0[1], r0[2]) || 1; }
  r0 = r0.map((v) => v / nr);
  const cosR = r0[0] * right[0] + r0[1] * right[1] + r0[2] * right[2];
  const cr = [r0[1] * right[2] - r0[2] * right[1], r0[2] * right[0] - r0[0] * right[2], r0[0] * right[1] - r0[1] * right[0]];
  const sinR = -(cr[0] * fwd[0] + cr[1] * fwd[1] + cr[2] * fwd[2]);
  return { yaw, pitch, roll: Math.atan2(sinR, cosR) * R2D };
}

/** 位置 + 旋转矩阵 → cam（basis 用 ypr 重建，保证和其余代码同一套约定）。 */
function camFromR(pos, R) {
  const { yaw, pitch, roll } = decomp(R);
  const b = basisOfYPR(yaw, pitch, roll);
  return {
    pos: pos.slice(), yaw, pitch, roll,
    basis: [
      [b.right[0], b.up[0], b.fwd[0]],
      [b.right[1], b.up[1], b.fwd[1]],
      [b.right[2], b.up[2], b.fwd[2]],
    ],
    f: F, cx: CX, cy: CY,
  };
}

const frames = fuse.frames;

/**
 * 🔴 灰度图有一个**数据格式坑**，必须先修掉再谈 ICP：
 *
 * `data-n2b/<scene>/gray/<id>.u8.z` 解压后是 **816000 字节 = 600×340×4**（4 字节/像素），
 * 而 `data-gt600` 是 204000 = 600×340（单通道）。`dataset-real.mjs::gray()` 原样返回
 * 解压结果，`photometric-icp.mjs` 里是 `gray[y*w+x]` 的**单通道**索引 ⇒
 * 把融合深度那组灰度直接喂进去，读到的是整幅图的前 1/4 行、且横向被 4 倍挤压，
 * **光度项完全失效**（这不是深度噪声，是读错了内存）。
 *
 * 这里做一次显式转换：4 字节/像素时取 R 通道（实测 R≈G≈B，逐像素差 1~4），
 * 保住"每个像素一个灰度值"的不变量。**不改库**，只在探针里修。
 */
const grayCache = new Map();
function grayOf(src, id) {
  const key = `${src.name}:${id}`;
  let g = grayCache.get(key);
  if (g) return g;
  const raw = src.scene.gray(id);
  if (raw.length === W * H) {
    g = raw;
  } else if (raw.length === W * H * 4) {
    g = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) g[i] = raw[i * 4];
  } else {
    throw new Error(`gray(${id}) 长度 ${raw.length}，期望 ${W * H} 或 ${W * H * 4}`);
  }
  grayCache.set(key, g);
  return g;
}
const truthOf = (i) => camFromR(frames[i].pos, (() => {
  const b = basisOfYPR(frames[i].yaw, frames[i].pitch, frames[i].roll ?? 0);
  return [
    [b.right[0], b.up[0], b.fwd[0]],
    [b.right[1], b.up[1], b.fwd[1]],
    [b.right[2], b.up[2], b.fwd[2]],
  ];
})());

/** 深度源：{name, scene, has(id)} */
const SRC = {
  gt: { name: '真值', scene: gt, has: (id) => haveGt.has(id) },
  fuse: { name: '融合', scene: fuse, has: (id) => haveFuse.has(id) },
};

// ─── 诊断：共视率 + 真值位姿下的饱和内点 ───

/**
 * 当前帧的采样点按真值位姿投影进参考帧，统计：
 *   tot  有效深度采样数
 *   fov  落在参考帧图像内的比例
 *   con  深度一致（|Zr − z| ≤ tol）的比例 —— ICP 的遮挡门限
 */
function covis(refCam, refDepth, curCam, curDepth, tol, stride = 8) {
  const Rr = matOf(refCam), Rc = matOf(curCam);
  let tot = 0, fov = 0, con = 0;
  for (let y = stride; y < H - stride; y += stride) {
    for (let x = stride; x < W - stride; x += stride) {
      const Z = curDepth[y * W + x];
      if (!(Z > 0.3 && Z < 16)) continue;
      tot++;
      const pc = [(x - CX) / F * Z, (CY - y) / F * Z, Z];
      const wx = Rc[0][0] * pc[0] + Rc[0][1] * pc[1] + Rc[0][2] * pc[2] + curCam.pos[0] - refCam.pos[0];
      const wy = Rc[1][0] * pc[0] + Rc[1][1] * pc[1] + Rc[1][2] * pc[2] + curCam.pos[1] - refCam.pos[1];
      const wz = Rc[2][0] * pc[0] + Rc[2][1] * pc[1] + Rc[2][2] * pc[2] + curCam.pos[2] - refCam.pos[2];
      const pr = [
        Rr[0][0] * wx + Rr[1][0] * wy + Rr[2][0] * wz,
        Rr[0][1] * wx + Rr[1][1] * wy + Rr[2][1] * wz,
        Rr[0][2] * wx + Rr[1][2] * wy + Rr[2][2] * wz,
      ];
      if (pr[2] < 0.3) continue;
      const u = CX + F * pr[0] / pr[2], v = CY - F * pr[1] / pr[2];
      if (u < 2 || v < 2 || u > W - 3 || v > H - 3) continue;
      fov++;
      const Zr = refDepth[Math.round(v) * W + Math.round(u)];
      if (!(Zr > 0.3)) continue;
      if (Math.abs(Zr - pr[2]) <= tol) con++;
    }
  }
  if (process.argv.includes("--dbg-cov")) console.log();
  if (process.argv.includes('--dbg-cov')) {
    console.log(`    [covis] tot=${tot} fov=${(fov / tot * 100).toFixed(1)}% con=${(con / tot * 100).toFixed(1)}% `
      + `refPos=${refCam.pos.map((v) => v.toFixed(2))} curPos=${curCam.pos.map((v) => v.toFixed(2))}`
      + ` refBasis=${JSON.stringify(refCam.basis.map((r) => r.map((v) => +v.toFixed(3))))}`
      + ` curBasis=${JSON.stringify(curCam.basis.map((r) => r.map((v) => +v.toFixed(3))))}`);
  }
  return { tot, fov: tot ? fov / tot : 0, con: tot ? con / tot : 0 };
}

/**
 * 把 ICP 的门限在**真值位姿**上跑一遍，数能通过几个点 —— 这是这一组
 * （深度源 × depthTol × maxPhotErr）的**内点上限**。低于 minUsed 就说明
 * "连正确答案都过不了门限"，此时 ICP 失败与回环能力无关。
 */
function ceiling(curDepth, curGray, curCam, refDepth, refGray, refCam, tol, maxPhotErr, stride) {
  const Rr = matOf(refCam), Rc = matOf(curCam);
  let n = 0, s2 = 0;
  for (let y = stride; y < H - stride; y += stride) {
    for (let x = stride; x < W - stride; x += stride) {
      const Z = curDepth[y * W + x];
      if (!(Z > 0.3 && Z < 16)) continue;
      const ic = curGray[y * W + x];
      if (ic < 0) continue;
      const pc = [(x - CX) / F * Z, (CY - y) / F * Z, Z];
      const wx = Rc[0][0] * pc[0] + Rc[0][1] * pc[1] + Rc[0][2] * pc[2] + curCam.pos[0] - refCam.pos[0];
      const wy = Rc[1][0] * pc[0] + Rc[1][1] * pc[1] + Rc[1][2] * pc[2] + curCam.pos[1] - refCam.pos[1];
      const wz = Rc[2][0] * pc[0] + Rc[2][1] * pc[1] + Rc[2][2] * pc[2] + curCam.pos[2] - refCam.pos[2];
      const pr = [
        Rr[0][0] * wx + Rr[1][0] * wy + Rr[2][0] * wz,
        Rr[0][1] * wx + Rr[1][1] * wy + Rr[2][1] * wz,
        Rr[0][2] * wx + Rr[1][2] * wy + Rr[2][2] * wz,
      ];
      if (pr[2] < 0.3) continue;
      const u = CX + F * pr[0] / pr[2], v = CY - pr[1] / pr[2];
      if (u < 2 || v < 2 || u > W - 3 || v > H - 3) continue;
      const Zr = refDepth[Math.round(v) * W + Math.round(u)];
      if (!(Zr > 0.3)) continue;
      if (Math.abs(Zr - pr[2]) > tol) continue;
      const ir = bilinear(refGray, u, v);
      if (ir < 0) continue;
      const rc = ic - ir;
      if (Math.abs(rc) > maxPhotErr) continue;
      n++; s2 += rc * rc;
    }
  }
  return { n, rms: n ? Math.sqrt(s2 / n) : NaN };
}

function bilinear(g, u, v) {
  if (u < 1 || v < 1 || u > W - 2 || v > H - 2) return -1;
  const x0 = Math.floor(u), y0 = Math.floor(v), ax = u - x0, ay = v - y0;
  const i = y0 * W + x0;
  return (g[i] * (1 - ax) + g[i + 1] * ax) * (1 - ay) + (g[i + W] * (1 - ax) + g[i + W + 1] * ax) * ay;
}

// ─── 单次回环尝试 ───

const CONFIGS = [
  { key: '默认', depthTol: 0.15, maxPhotErr: 25, minUsed: 300 },
  { key: 'tol.30', depthTol: 0.30, maxPhotErr: 25, minUsed: 300 },
  { key: 'tol.50', depthTol: 0.50, maxPhotErr: 25, minUsed: 300 },
  { key: 'color50', depthTol: 0.15, maxPhotErr: 50, minUsed: 300 },
  { key: 'min120', depthTol: 0.15, maxPhotErr: 25, minUsed: 120 },
  { key: 'tol.50+color50', depthTol: 0.50, maxPhotErr: 50, minUsed: 300 },
  { key: 'tol.50+color50+min120', depthTol: 0.50, maxPhotErr: 50, minUsed: 120 },
  { key: 'iter40', depthTol: 0.15, maxPhotErr: 25, minUsed: 300, maxIter: 40 },
  { key: 'tol.50+color50+iter40', depthTol: 0.50, maxPhotErr: 50, minUsed: 300, maxIter: 40 },
];
const CFG = Object.fromEntries(CONFIGS.map((c) => [c.key, c]));

/**
 * @param {object} o
 * @param {number} o.r 参考帧下标（历史帧）
 * @param {number} o.k 当前帧下标（回到这里）
 * @param {string} o.type 'gt' | 'fuse'
 * @param {number} o.drift 注入的旋转（度）
 * @param {number[]} [o.axis] 旋转轴（世界系，默认绕世界 Y = 偏航）
 * @param {number[]} [o.dPos] 额外注入的位置漂移（米），默认 0
 * @param {object} o.cfg   ICP 参数
 */
function attempt({ r, k, type, drift, axis = [0, 1, 0], dPos = [0, 0, 0], cfg }) {
  const src = SRC[type];
  const fr = frames[k], rr = frames[r];
  const refCam = truthOf(r);
  const curTruth = truthOf(k);
  const curDepth = src.scene.depth(fr.id);
  const curGray = grayOf(src, fr.id);
  const refDepth = src.scene.depth(rr.id);
  const refGray = grayOf(src, rr.id);

  const Rtrue = matOf(curTruth);
  const Rinit = matMul3(rotAxis(axis, drift * D2R), Rtrue);
  const init = camFromR([curTruth.pos[0] + dPos[0], curTruth.pos[1] + dPos[1], curTruth.pos[2] + dPos[2]], Rinit);

  const t0 = Date.now();
  const res = photometricIcp({
    depth: curDepth, gray: curGray, w: W, h: H, cam: init,
    refDepth, refGray, refCam,
    f: F, cx: CX, cy: CY,
    stride: STRIDE, maxIter: cfg.maxIter ?? 12, minUsed: cfg.minUsed,
    maxPhotErr: cfg.maxPhotErr, depthTol: cfg.depthTol,
  });
  const ms = Date.now() - t0;

  const errBefore = angDeg(Rtrue, Rinit);
  const out = {
    r, k, type, drift, cfg: cfg.key, ok: !!res.ok, used: res.used ?? 0,
    rms: res.rms ?? NaN, errBefore, errAfter: NaN, posErr: NaN, corr: NaN,
    rate: NaN, why: res.why ?? '', ms,
  };
  if (res.ok && res.cam) {
    const Rout = matOf(camFromR(res.cam.pos, (() => {
      const b = basisOfYPR(res.cam.yaw, res.cam.pitch, res.cam.roll);
      return [
        [b.right[0], b.up[0], b.fwd[0]],
        [b.right[1], b.up[1], b.fwd[1]],
        [b.right[2], b.up[2], b.fwd[2]],
      ];
    })()));
    out.errAfter = angDeg(Rtrue, Rout);
    out.corr = angDeg(Rinit, Rout);
    out.posErr = Math.hypot(res.cam.pos[0] - curTruth.pos[0], res.cam.pos[1] - curTruth.pos[1], res.cam.pos[2] - curTruth.pos[2]) * 100;
    out.rate = (errBefore - out.errAfter) / errBefore;
  }
  return out;
}

// ─── 打印 ───

const f1 = (x, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : '—');
const pc = (x) => (Number.isFinite(x) ? `${(x * 100).toFixed(0)}%` : '—');
const HDR = '  k    共视  饱和   深度  漂移  内点  ICP动   残余    位置  修正率  ok';
function row(o, cel) {
  const tag = `${String(frames[o.k].id).slice(-2)}`;
  console.log(`  ${tag.padStart(3)}  ${pc(o.cov).padStart(4)}  ${String(cel).padStart(4)}   ${SRC[o.type].name}  `
    + `${String(o.drift).padStart(4)}°  ${String(o.used).padStart(5)}  ${f1(o.corr).padStart(5)}  `
    + `${f1(o.errAfter, 2).padStart(5)}°  ${f1(o.posErr).padStart(5)}cm  ${pc(o.rate).padStart(5)}  `
    + `${o.ok ? '✓' : `✗${o.why ? `(${o.why})` : ''}`}`);
}

/** 该帧对在给定深度源/参数下"连真值位姿都过不了门限"的判定。 */
function diagnose(r, k, type, cfg) {
  const src = SRC[type];
  const ck = covis(truthOf(r), src.scene.depth(frames[r].id), truthOf(k), src.scene.depth(frames[k].id), cfg.depthTol);
  const cel = ceiling(
    src.scene.depth(frames[k].id), grayOf(src, frames[k].id), truthOf(k),
    src.scene.depth(frames[r].id), grayOf(src, frames[r].id), truthOf(r),
    cfg.depthTol, cfg.maxPhotErr, STRIDE,
  );
  return { cov: ck.con, fov: ck.fov, n: cel.n, rms: cel.rms };
}

// ─── 主流程 ───

console.log(`\n=== probe-reloop · ${scene} · 回环对大角度旋转的修正能力 ===`);
console.log(`数据 ${frames.length} 帧 ${W}×${H} f=${F}  stride=${STRIDE}  漂移 ${DRIFTS.join('/')}°  阶段=${STAGE}`);
console.log(`灰度格式：真值 ${gt.gray(frames[0].id).length / (W * H)} 字节/像素，融合 `
  + `${fuse.gray(frames[0].id).length / (W * H)} 字节/像素（4 字节的已在本探针内取 R 通道转单通道）`);
console.log('注入方式：R_init = R_err(θ)·R_true，位置保持真值（隔离旋转）；参考帧=第 0 帧，当前帧=第 k 帧');

// ① 帧对可用性诊断（真值位姿下的共视率与饱和内点）
// 🔴 gt600 是**部分场景**（office0 只转了一部分帧）。缺帧的帧对直接剔除并说清楚，
//    否则跑起来只会看到 `ENOENT ... /depth/00004.u16.z`，看不出是"这个场景没转完"。
const PAIRS_ALL = [20, 22, 24, 26, 28, 30, 35, 40];
const ready = (i) => haveFuse.has(frames[i].id) && haveGt.has(frames[i].id);
const PAIRS = PAIRS_ALL.filter((k) => ready(0) && ready(k));
if (PAIRS.length < PAIRS_ALL.length) {
  const miss = PAIRS_ALL.filter((k) => !PAIRS.includes(k)).map((k) => `k=${k}(${frames[k].id})`);
  console.log(`\n⚠ 跳过 ${miss.length} 个帧对（${scene} 的 gt600 缺帧）：${miss.join(' ')}`);
  if (!PAIRS.length) {
    console.error('✗ 该场景没有任何"第 0 帧 ↔ 第 k 帧"都具备真值深度和融合深度的帧对；请用 office2。');
    process.exit(1);
  }
}
const KM = PAIRS.includes(22) ? 22 : PAIRS[PAIRS.length - 1];   // 主回环帧（共视最高的一对）
const KM0 = PAIRS[0];                                            // 最近的另一对，交叉验证用
const KADJ = ready(KM - 1) ? KM - 1 : KM - 2;                    // 相邻帧对照的参考帧
console.log('\n── ① 帧对可用性（真值位姿下；饱和内点 = 连正确答案都过不了门限的点数）──');
console.log('  k    id     基线    共视(真值/fuse)   饱和内点(真值/fuse)');
for (const k of PAIRS) {
  const d = Math.hypot(frames[k].pos[0] - frames[0].pos[0], frames[k].pos[1] - frames[0].pos[1], frames[k].pos[2] - frames[0].pos[2]);
  const a = diagnose(0, k, 'gt', CFG['默认']);
  const b = diagnose(0, k, 'fuse', CFG['默认']);
  console.log(`  ${String(k).padStart(2)}  ${frames[k].id}  ${f1(d, 2)}m   `
    + `${pc(a.cov)} / ${pc(b.cov)}        ${String(a.n).padStart(5)} / ${String(b.n).padStart(5)}`
    + `   (fuse 有效深度 ${pc(b.fov)} 在视场内)`);
}

// ── ①.5 收敛半径：从"能不能修"到"修得动多大" ──
// 修正率表只会给出"20° 修不动"；这里补上**从哪一度开始修不动**，
// 因为回环的价值取决于收敛半径而不是单点数字。
if (STAGE === 'all' || STAGE === 'basin') {
  console.log(`\n── ①.5 收敛半径扫描（${frames[0].id}→${frames[KM].id} / ${frames[KADJ].id}→${frames[KM].id}，步长 1°，maxIter 12 vs 40）──`);
  console.log('  帧对  深度  iter   ' + [0, 1, 2, 3, 4, 5, 7, 10, 15, 20].map((d) => `${d}°`).join('  '));
  for (const [r, k] of [[0, KM], [KADJ, KM]]) {
    for (const type of ['gt', 'fuse']) {
      for (const it of [12, 40]) {
        const cells = [];
        // 0° 这一列 = ICP 从**真值位姿**出发会漂多远（系统性偏置，不是修正能力）
        for (const drift of [0, 1, 2, 3, 4, 5, 7, 10, 15, 20]) {
          const o = attempt({ r, k, type, drift, cfg: { ...CFG['默认'], maxIter: it } });
          cells.push(o.ok ? `${f1(o.errAfter, 1).padStart(4)}` : '  ✗ ');
        }
        console.log(`  ${frames[r].id}→${frames[k].id}  ${SRC[type].name}  ${String(it).padStart(3)}    ${cells.join('  ')}`);
      }
    }
  }
  console.log('  （单元格 = 修后残余旋转（度），✗ = 内点不足/失败）');
}

const results = [];

// ② 主表：远距离（回环）vs 相邻帧（局部）
if (STAGE === 'all' || STAGE === 'main') {
  console.log('\n── ② 主表：远距离回环（k ↔ 0） 对照 相邻帧（k ↔ k−1），默认参数 ──');
  console.log(HDR);
  for (const k of PAIRS) {
    for (const type of ['gt', 'fuse']) {
      const dg = diagnose(0, k, type, CFG['默认']);
      for (const drift of DRIFTS) {
        const o = attempt({ r: 0, k, type, drift, cfg: CFG['默认'] });
        o.cov = dg.cov;
        results.push(o);
        row(o, dg.n);
      }
    }
  }
  console.log('  —— 相邻帧对照（同角度漂移，基线 ≈ 13°/帧 的真实运动）——');
  console.log(HDR);
  for (const k of [...new Set([KM - 2, KM - 1, KM])].filter((x) => x > 1 && ready(x))) {
    for (const type of ['gt', 'fuse']) {
      const dg = diagnose(k - 1, k, type, CFG['默认']);
      for (const drift of DRIFTS) {
        const o = attempt({ r: k - 1, k, type, drift, cfg: CFG['默认'] });
        o.cov = dg.cov;
        results.push(o);
        row(o, dg.n);
      }
    }
  }
}

// ③ 参数救援：融合深度下哪种组合能救回来
if (STAGE === 'all' || STAGE === 'params') {
  console.log(`\n── ③ 融合深度下的参数救援（主对 ${frames[0].id} → ${frames[KM].id}：共视最高）──`);
  console.log('  参数组合                    漂移  饱和  内点  ICP动   残余     位置  修正率  ok');
  for (const cfg of CONFIGS) {
    const dg = diagnose(0, KM, 'fuse', cfg);
    for (const drift of DRIFTS) {
      const o = attempt({ r: 0, k: KM, type: 'fuse', drift, cfg });
      o.cov = dg.cov;
      results.push(o);
      console.log(`  ${cfg.key.padEnd(26)}  ${String(drift).padStart(3)}°  ${String(dg.n).padStart(4)}  `
        + `${String(o.used).padStart(5)}  ${f1(o.corr).padStart(5)}  ${f1(o.errAfter, 2).padStart(5)}°  `
        + `${f1(o.posErr).padStart(5)}cm  ${pc(o.rate).padStart(5)}  ${o.ok ? '✓' : '✗'}`);
    }
  }
  // 同样两组参数在'融合深度几乎全空'的帧上试一遍，说明救不动的原因
  if (PAIRS.includes(24)) {
  console.log('\n  k=24（融合深度在视场内仅 18%）同样参数：救不动是深度本身缺数据，不是门限太紧');
  for (const key of ['tol.50+color50+min120', 'min120']) {
    for (const drift of DRIFTS) {
      const o = attempt({ r: 0, k: 24, type: 'fuse', drift, cfg: CFG[key] });
      o.cov = diagnose(0, 24, 'fuse', CFG[key]).cov;
      results.push(o);
      console.log(`  ${key.padEnd(26)}  ${String(drift).padStart(3)}°      —  ${String(o.used).padStart(5)}  `
        + `${f1(o.corr).padStart(5)}  ${f1(o.errAfter, 2).padStart(5)}°  ${f1(o.posErr).padStart(5)}cm  `
        + `${pc(o.rate).padStart(5)}  ${o.ok ? '✓' : '✗'}`);
    }
  }
  }
  // 交叉验证：最好的参数组合换到另一对上
  console.log('\n  交叉验证：tol.50+color50+min120 在 k=' + KM0 + ' 上');
  for (const drift of DRIFTS) {
    const o = attempt({ r: 0, k: KM0, type: 'fuse', drift, cfg: CFG['tol.50+color50+min120'] });
    o.cov = diagnose(0, KM0, 'fuse', CFG['tol.50+color50+min120']).cov;
    results.push(o);
    console.log(`  ${'tol.50+color50+min120'.padEnd(26)}  ${String(drift).padStart(3)}°      —  ${String(o.used).padStart(5)}  `
      + `${f1(o.corr).padStart(5)}  ${f1(o.errAfter, 2).padStart(5)}°  ${f1(o.posErr).padStart(5)}cm  `
      + `${pc(o.rate).padStart(5)}  ${o.ok ? '✓' : '✗'}`);
  }
}

// ③.5 多起点（粗搜索）：信息到底在不在
// 🔴 这一节**不动 ICP**，只是在它前面加一圈初始角搜索（回环工程里的常规做法）。
//    目的：分清"代价函数里没有正确答案"（oracle 也修不回来）与"有正确答案但收敛域太窄"
//    （oracle 能修回来，只是单点启动掉进局部极小）。
if (STAGE === 'all' || STAGE === 'search') {
  console.log('\n── ③.5 多起点搜索（绕 Y 每 2° 一个起点，共 25 个）──');
  console.log('  帧对     深度  漂移  成功  按rms选δ 按rms残余 按内点选δ 按内点残余  oracle残余  正确解?');
  const SEARCH_PAIRS = PAIRS.includes(24) ? [[24, 'gt'], [KM, 'gt'], [24, 'fuse'], [KM, 'fuse']] : [[KM, 'gt'], [KM, 'fuse']];
  for (const [k, type] of SEARCH_PAIRS) {
    for (const drift of [5, 10, 20]) {
      let byRms = null, byUsed = null, oracle = null, nOk = 0, nTry = 0;
      for (let dd = -24; dd <= 24; dd += 2) {
        const o = attempt({ r: 0, k, type, drift: drift + dd, cfg: CFG['tol.50+color50+min120'] });
        nTry++;
        if (!o.ok) continue;
        nOk++;
        // 两个选择准则都**只看图像**，不看真值
        if (!byRms || o.rms < byRms.rms) byRms = { ...o, dd };
        if (!byUsed || o.used > byUsed.used) byUsed = { ...o, dd };
        if (!oracle || o.errAfter < oracle.errAfter) oracle = { ...o, dd };
      }
      const q = (x) => (x ? `${f1(x.errAfter, 2).padStart(6)}°` : '     —  ');
      const dd = (x) => (x ? `${String(x.dd).padStart(4)}°` : '   — ');
      console.log(`  ${frames[0].id}→${frames[k].id}  ${SRC[type].name}  ${String(drift).padStart(3)}°  `
        + `${String(nOk).padStart(3)}/${nTry}  ${dd(byRms)}  ${q(byRms)}   ${dd(byUsed)}  ${q(byUsed)}   `
        + `${oracle ? `${f1(oracle.errAfter, 2).padStart(6)}°` : '     —  '}    `
        + `${oracle && oracle.errAfter < 2 ? '✓' : '✗'}`);
    }
  }
  console.log('  （oracle = 25 个起点里残余最小的，代表"代价函数里是否存在正确解"；前两列是实际可用的选择准则）');
}

// ④ 附加：旋转轴依赖 / 位置漂移串扰
if (STAGE === 'all' || STAGE === 'extras') {
  console.log(`\n── ④ 附加：漂移轴与位置串扰（${frames[0].id} → ${frames[KM].id}，3°：刚好在收敛域边缘，默认参数）──`);
  console.log('  变量                        深度  内点   ICP动   残余     位置  修正率  ok');
  const AXES = [
    ['绕世界Y(偏航)', [0, 1, 0]],
    ['绕世界X(俯仰)', [1, 0, 0]],
    ['斜轴(0.3,0.8,0.5)', [0.3, 0.8, 0.5]],
  ];
  for (const [name, ax] of AXES) {
    for (const type of ['gt', 'fuse']) {
      const o = attempt({ r: 0, k: KM, type, drift: 3, axis: ax, cfg: CFG['默认'] });
      o.cov = diagnose(0, KM, type, CFG['默认']).cov;
      results.push(o);
      console.log(`  ${name.padEnd(24)}  ${SRC[type].name}  ${String(o.used).padStart(5)}  ${f1(o.corr).padStart(5)}  `
        + `${f1(o.errAfter, 2).padStart(5)}°  ${f1(o.posErr).padStart(5)}cm  ${pc(o.rate).padStart(5)}  ${o.ok ? '✓' : '✗'}`);
    }
  }
  for (const type of ['gt', 'fuse']) {
    const o = attempt({ r: 0, k: KM, type, drift: 3, dPos: [0.2, 0, 0], cfg: CFG['默认'] });
    o.cov = diagnose(0, KM, type, CFG['默认']).cov;
    results.push(o);
    console.log(`  ${'3° + 位置漂移20cm'.padEnd(24)}  ${SRC[type].name}  ${String(o.used).padStart(5)}  ${f1(o.corr).padStart(5)}  `
      + `${f1(o.errAfter, 2).padStart(5)}°  ${f1(o.posErr).padStart(5)}cm  ${pc(o.rate).padStart(5)}  ${o.ok ? '✓' : '✗'}`);
  }
}

// ─── 汇总：漂移 × 深度 × 共视档 ───

const med = (a) => {
  const s = a.filter(Number.isFinite).sort((x, y) => x - y);
  return s.length ? s[s.length >> 1] : NaN;
};
const bucket = (o) => (o.cov >= 0.6 ? '共视≥60%' : o.cov >= 0.3 ? '共视30~60%' : '共视<30%');

console.log('\n── ⑤ 汇总：修正率中位数（按 漂移 × 深度 × 共视档，默认参数、主表口径）──');
console.log('  漂移    深度    共视档        样本  修正率中位  残余中位   全成功');
for (const drift of DRIFTS) {
  for (const type of ['gt', 'fuse']) {
    for (const b of ['共视≥60%', '共视30~60%', '共视<30%']) {
      const g = results.filter((o) => o.drift === drift && o.type === type && o.cfg === '默认'
        && (o.r !== o.k - 1) && bucket(o) === b);
      if (!g.length) continue;
      const nr = g.filter((o) => o.ok).length;
      console.log(`  ${String(drift).padStart(3)}°   ${SRC[type].name}    ${b.padEnd(10)}  ${String(g.length).padStart(4)}   `
        + `${pc(med(g.map((o) => o.rate))).padStart(7)}     ${f1(med(g.map((o) => o.errAfter)), 2).padStart(5)}°   ${nr}/${g.length}`);
    }
  }
}

console.log('\n判据：修正率 ≥80% 且残余 < 2° 记为"拉回来了"；fail 或残余 > θ 记为"没拉动"。');
console.log('      融合深度看 ③ 的哪一档参数能过 minUsed 且真的收敛。');
