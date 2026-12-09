/**
 * vo.mjs — 双目**视觉里程计**（depth-based，点-面 ICP）。
 *
 * ## 为什么需要它（这是「尺子」的另一半）
 *
 * 交接 §7 第 1 条：`漂移` 和 `回环闭合误差` 全是空白。这两个词都**只对"估出来的位姿"**
 * 有定义 —— 用 `/tp` 给的精确位姿去谈漂移是没有意义的（它永远是 0）。
 * 所以要有一台**真的会漂的位姿源**，才能量"地图在漂移下还站不站得住"。
 *
 * 这里实现的是最小可用的那一版：**帧到帧**、有双目度量深度、点-面 ICP、6 自由度。
 * 不做的（写清楚，别假装做了）：
 *   · 没有回环检测/位姿图优化（那正是尺子要**量**的东西，先量再修）；
 *   · 没有 IMU 预积分；
 *   · 没有关键帧/局部地图（帧到帧的漂移率会比帧到图高一些）。
 *
 * ## 三个约定
 *
 * 1. **相机坐标 = [right, up, fwd]**，和 `mc/pose.mjs::basisMatrix` 一致。
 * 2. **位姿 `{R,t}` 把相机坐标映到世界**：`X_w = R·X_c + t`。
 * 3. **增量在"世界系绕质心"上参数化**：`X' = R_inc·(X − c) + c + δt`。
 *    绕质心是为了让旋转块的量纲和位移块可比（不然远端点的雅可比巨大，H 条件数很差）。
 *
 * ## 参数为什么是这些
 *
 * | 参数 | 值 | 理由 |
 * |---|---|---|
 * | `cell` | 0.15 m | 对应点搜索的体素边长。太小 → 邻域查不到；太大 → 对应点被拉平 |
 * | `stride` | 2 px | 640×360 → 5.8 万点里取 1/4（1.4 万），够 ICP 且 <10 ms |
 * | `maxDist` | 0.8→0.35 m | 按迭代收紧。首帧先验来自匀速模型，误差 ~0.1 m |
 * | `huber` | 0.05 m | 残差超过它线性化，抗树叶/边缘的错值 |
 *
 * 阻尼（Levenberg）不是"防止发散"的装饰：**平地上 xz 方向本来就不客观**
 * （地面只有一个法向，沿平面的位移没有约束）。没有阻尼时 H 接近奇异，
 * 求解会把噪声放大成几十米的平移；有阻尼时退化的方向**自动退回匀速先验**。
 * 这是本文件里最重要的一行设计。
 */

import { basisMatrix } from './pose.mjs';

// ── 小工具 ───────────────────────────────────────────────────────────────

/**
 * 位姿 → `{R,t}`（R 的列 = [right up fwd]）。
 *
 * 🔴 **必须优先 `cam.basis`**：整流后的帧带滚转，用 `basisMatrix(yaw,pitch)` 会把它吃掉，
 * 表现为「融合是对的、VO 一跑就歪」（同一帧被两个模块理解成不同朝向）。
 * 这个坑和 `tsdf.js:265` 早就绕过的那个是同一个，只是这里漏了。
 */
export function poseOf(cam) {
  const t = [cam.pos[0], cam.pos[1], cam.pos[2]];
  if (cam.basis) {
    const M = cam.basis;
    return { R: [[M[0][0], M[0][1], M[0][2]], [M[1][0], M[1][1], M[1][2]], [M[2][0], M[2][1], M[2][2]]], t };
  }
  return { R: basisMatrix(cam.yaw, cam.pitch), t };
}

/** 应用到点：`X_w = R·X_c + t`（就地写进 out）。 */
export function applyPose(P, x, y, z, out = [0, 0, 0]) {
  const { R, t } = P;
  out[0] = R[0][0] * x + R[0][1] * y + R[0][2] * z + t[0];
  out[1] = R[1][0] * x + R[1][1] * y + R[1][2] * z + t[1];
  out[2] = R[2][0] * x + R[2][1] * y + R[2][2] * z + t[2];
  return out;
}

/** 位姿复合：`A ∘ B`（先 B 后 A）。 */
export function composePose(A, B) {
  const R = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    R[i][j] = A.R[i][0] * B.R[0][j] + A.R[i][1] * B.R[1][j] + A.R[i][2] * B.R[2][j];
  }
  const t = [0, 0, 0];
  for (let i = 0; i < 3; i++) t[i] = A.R[i][0] * B.t[0] + A.R[i][1] * B.t[1] + A.R[i][2] * B.t[2] + A.t[i];
  return { R, t };
}

/** 位姿的逆。 */
export function invertPose(P) {
  const R = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) R[i][j] = P.R[j][i];
  const t = [0, 0, 0];
  for (let i = 0; i < 3; i++) t[i] = -(R[i][0] * P.t[0] + R[i][1] * P.t[1] + R[i][2] * P.t[2]);
  return { R, t };
}

/**
 * **正交归一化**（Gram–Schmidt，保持原来的手性）。
 *
 * ## 为什么必须有这一步（这是本文件最隐蔽的一个坑）
 *
 * 位姿是**链式累乘**的：`R_i = R_{i-1}·ΔR`。任何一点非正交误差 δ 都会在下一步
 * 的 `R_{i-1}ᵀR_i`（算相对运动）里被放大成 2δ —— 因为 `RᵀR = I + 2δ`。
 * 于是 δ 每步翻倍：1e-16 → 40 步后 **0.17**，然后 `composePose` 把平移也放大，
 * 一步能跳 88 m，整条轨迹十步内到 1e19。
 *
 * 实测（`trajopen`）：不归一化时第 26 步开始 orth 误差每步 ×2.4，
 * 第 40 步朝向估计从 7° 跳到 25°，之后全废。归一化之后 100 步的 orth 误差
 * 稳定在 1e-15 量级，ATE 从"发散"变成**厘米级**。
 */
export function orthonormalize(R) {
  const n = (v) => { const L = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / L, v[1] / L, v[2] / L]; };
  let c0 = n([R[0][0], R[1][0], R[2][0]]);
  let c1 = [R[0][1], R[1][1], R[2][1]];
  const d01 = c1[0] * c0[0] + c1[1] * c0[1] + c1[2] * c0[2];
  c1 = n([c1[0] - d01 * c0[0], c1[1] - d01 * c0[1], c1[2] - d01 * c0[2]]);
  let c2 = [R[0][2], R[1][2], R[2][2]];
  const d02 = c2[0] * c0[0] + c2[1] * c0[1] + c2[2] * c0[2];
  const d12 = c2[0] * c1[0] + c2[1] * c1[1] + c2[2] * c1[2];
  c2 = n([c2[0] - d02 * c0[0] - d12 * c1[0], c2[1] - d02 * c0[1] - d12 * c1[1], c2[2] - d02 * c0[2] - d12 * c1[2]]);
  return [[c0[0], c1[0], c2[0]], [c0[1], c1[1], c2[1]], [c0[2], c1[2], c2[2]]];
}

/** Rodrigues：旋转向量 → 旋转矩阵。 */
export function expSO3(w) {
  const th = Math.hypot(w[0], w[1], w[2]);
  if (th < 1e-12) {
    return [[1, -w[2], w[1]], [w[2], 1, -w[0]], [-w[1], w[0], 1]];
  }
  const k = [w[0] / th, w[1] / th, w[2] / th];
  const c = Math.cos(th), s = Math.sin(th), C = 1 - c;
  const [x, y, z] = k;
  return [
    [c + x * x * C, x * y * C - z * s, x * z * C + y * s],
    [y * x * C + z * s, c + y * y * C, y * z * C - x * s],
    [z * x * C - y * s, z * y * C + x * s, c + z * z * C],
  ];
}

/**
 * **相对**旋转（相机系）里的 yaw 角（度）。
 *
 * 🔴 不能拿 `yawPitchOfR` 去读相对旋转：那个函数假设矩阵是**相机基**
 * （列 = [right up fwd]，行列式 −1）。两台相机之间的相对旋转是**真旋转**（行列式 +1），
 * 单位阵走那条公式会算出 **180°** —— 实测就因为这个假数字，把"ICP 收敛到 179°"
 * 这个结论看了半小时，其实它一直好着。
 *
 * 推导：yaw 从 ψ 变到 ψ+Δ 时，`R(ψ)ᵀR(ψ+Δ) = Ry(Δ) = [[cosΔ,0,sinΔ],…]`，
 * 所以 Δ = atan2(R[0][2], R[0][0])。
 */
export function yawOfRel(R) {
  return Math.atan2(R[0][2], R[0][0]) * 180 / Math.PI;
}

/** 旋转矩阵 → yaw/pitch（和 `mc/pose.mjs::yawPitchOf` 同口径）。 */
export function yawPitchOfR(R) {
  // 列：right = R[:,0]、fwd = R[:,2]
  const fwd = [R[0][2], R[1][2], R[2][2]];
  const right = [R[0][0], R[1][0], R[2][0]];
  return {
    yaw: Math.atan2(-right[2], -right[0]) * 180 / Math.PI,
    pitch: -Math.asin(Math.max(-1, Math.min(1, fwd[1]))) * 180 / Math.PI,
  };
}

// ── 点云 ─────────────────────────────────────────────────────────────────

/**
 * 深度图 → 带法向的点云（**相机坐标**，未变换）。
 *
 * 法向用相邻像素的三维差叉乘，符号统一朝相机侧（`n·P < 0`）——
 * 点-面残差的符号必须一致，否则一半点会把 ICP 往反方向推。
 *
 * @param {Float32Array} depth 前向深度 Z（米），NaN = 无效
 * @param {{w:number,h:number,f:number,cx:number,cy:number}} cam
 * @param {Uint8Array|null} mask 1 = 跳过
 * @param {number} stride 采样步长（像素）
 */
export function cloudFromDepth(depth, w, h, cam, mask, stride = 2) {
  const { f, cx, cy } = cam;
  const W = (u, v) => ((u - cx) / f) * depth[v * w + u];
  const Hh = (u, v) => ((cy - v) / f) * depth[v * w + u];
  const nx = Math.ceil(w / stride), ny = Math.ceil(h / stride);
  const pts = new Float32Array(nx * ny * 3);
  const nrm = new Float32Array(nx * ny * 3);
  let n = 0;
  for (let v = 1; v < h - 1; v += stride) {
    for (let u = 1; u < w - 1; u += stride) {
      const i = v * w + u;
      const z = depth[i];
      if (!(z === z) || z < 0.25 || z > 30) continue;
      if (mask && mask[i]) continue;
      // 邻域要有 4 个有效像素，否则法向是编出来的
      const zl = depth[i - 1], zr = depth[i + 1], zu = depth[i - w], zd = depth[i + w];
      if (!(zl === zl && zr === zr && zu === zu && zd === zd)) continue;
      const x = W(u, v), y = Hh(u, v);
      // 有限差分（用相邻像素的三维差，深度不连续处直接丢）
      const ax = W(u + 1, v) - W(u - 1, v), ay = Hh(u + 1, v) - Hh(u - 1, v);
      const bx = W(u, v + 1) - W(u, v - 1), by = Hh(u, v + 1) - Hh(u, v - 1);
      // du = (ax, ay, dz_u)，dv = (bx, by, dz_v)；dz/z 的比例可以由差推出来
      const duz = (zr - zl), dvz = (zd - zu);
      let nX = ay * dvz - duz * by;
      let nY = duz * bx - ax * dvz;
      let nZ = ax * by - ay * bx;
      const L = Math.hypot(nX, nY, nZ);
      if (!(L > 1e-9)) continue;
      nX /= L; nY /= L; nZ /= L;
      // 朝向相机（轴上 z 是正的朝前）→ 让法向和视线反向
      if (nX * x + nY * y + nZ * z > 0) { nX = -nX; nY = -nY; nZ = -nZ; }
      const o = n * 3;
      pts[o] = x; pts[o + 1] = y; pts[o + 2] = z;
      nrm[o] = nX; nrm[o + 1] = nY; nrm[o + 2] = nZ;
      n++;
    }
  }
  return { pts, nrm, n, stride, w, h };
}

/**
 * 格子坐标 → 32 位整数 key（Teschner 那套空间哈希）。
 *
 * 🔴 不要用 `((ix+4096)*8192 + ...)` 这种"拼位"的写法：世界坐标是**负的**
 * （trajopen 在 x≈-706），加偏移后照样可能为负，拼出来的 key 会跨轴串味。
 * 这里用三个大质数乘再异或，撞了也只是多查几个点，不会串到别的格子上去。
 */
const cellKey = (ix, iy, iz) => (Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791)) | 0;

/** 体素哈希：cell → 点下标列表。key 用整数（字符串 key 在这个量级上会慢一个数量级）。 */
export function hashCloud(cloud, P, cell = 0.15) {
  const inv = 1 / cell;
  const map = new Map();
  const { pts, n } = cloud;
  for (let i = 0; i < n; i++) {
    const o = i * 3;
    const x = pts[o], y = pts[o + 1], z = pts[o + 2];
    const wx = P.R[0][0] * x + P.R[0][1] * y + P.R[0][2] * z + P.t[0];
    const wy = P.R[1][0] * x + P.R[1][1] * y + P.R[1][2] * z + P.t[1];
    const wz = P.R[2][0] * x + P.R[2][1] * y + P.R[2][2] * z + P.t[2];
    const ix = Math.floor(wx * inv), iy = Math.floor(wy * inv), iz = Math.floor(wz * inv);
    const key = cellKey(ix, iy, iz);
    let a = map.get(key);
    if (!a) { a = []; map.set(key, a); }
    if (a.length < 6) a.push(i);       // 一个格子里留几个就够（多了只是在做重复事）
  }
  return { map, cell, inv };
}

/** 在世界点附近找最近邻（27 邻域）。返回点下标或 -1。 */
export function nearestIn(hash, cloud, P, wx, wy, wz) {
  const ix = Math.floor(wx * hash.inv), iy = Math.floor(wy * hash.inv), iz = Math.floor(wz * hash.inv);
  let best = -1, bestD = Infinity;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        const key = cellKey(ix + dx, iy + dy, iz + dz);
        const a = hash.map.get(key);
        if (!a) continue;
        for (const i of a) {
          const o = i * 3;
          const x = cloud.pts[o], y = cloud.pts[o + 1], z = cloud.pts[o + 2];
          const ex = P.R[0][0] * x + P.R[0][1] * y + P.R[0][2] * z + P.t[0] - wx;
          const ey = P.R[1][0] * x + P.R[1][1] * y + P.R[1][2] * z + P.t[1] - wy;
          const ez = P.R[2][0] * x + P.R[2][1] * y + P.R[2][2] * z + P.t[2] - wz;
          const d = ex * ex + ey * ey + ez * ez;
          if (d < bestD) { bestD = d; best = i; }
        }
      }
    }
  }
  return { i: best, d2: bestD };
}

// ── 6×6 线性求解 ─────────────────────────────────────────────────────────

/** 高斯消元（带部分主元）。A 会被改。 */
export function solve6(A, b) {
  const n = 6;
  for (let c = 0; c < n; c++) {
    let piv = c, mx = Math.abs(A[c][c]);
    for (let r = c + 1; r < n; r++) { const v = Math.abs(A[r][c]); if (v > mx) { mx = v; piv = r; } }
    if (mx < 1e-18) return null;
    if (piv !== c) { const t = A[c]; A[c] = A[piv]; A[piv] = t; const tb = b[c]; b[c] = b[piv]; b[piv] = tb; }
    const d = A[c][c];
    for (let r = c + 1; r < n; r++) {
      const f = A[r][c] / d;
      if (!f) continue;
      for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const x = new Float64Array(n);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < n; k++) s -= A[r][k] * x[k];
    x[r] = s / A[r][r];
  }
  return x;
}

/**
 * **粗搜索**：在小范围里扫"yaw × 前向 × 侧向"，给 ICP 找一个对的下沉盆地。
 *
 * ## 为什么必须有这一步（实测）
 *
 * 只用 ICP、初值给"不动"时，`trajopen` 第 1→2 帧会收敛到 rms 0.054、位移 0.007 m 的
 * **假极小**（真值是 0.565 m / 7.2°）。而把真值位姿代进去，点-面 rms 是 **0.0093**
 * （内点 6984 个 vs 5597 个）—— 信息量是够的，是**最近邻在平面上的对应关系把梯度抹平了**。
 *
 * 扫一遍就知道哪个盆地是真的。候选只覆盖"地面机器人"的常见运动
 * （±12° 偏航、前后 ±0.6 m、左右 ±0.6 m），这不是通用 SLAM，够用就行。
 *
 * @param {object} A 基准点云 + `P_A`
 * @param {object} B 当前点云
 * @param {object} P0 初值（通常是上一帧的匀速预测）
 */
export function coarseAlign(A, P_A, B, P0, opts = {}) {
  const cell = opts.cell ?? 0.15;
  const hash = A.hash ?? hashCloud(A, P_A, cell);
  const maxPoints = opts.coarsePoints ?? 400;
  const step = Math.max(1, Math.ceil(B.n / maxPoints));
  const idx = [];
  for (let i = 0; i < B.n; i += step) idx.push(i);

  // 🔴 平移候选走**水平**前向/侧向，不走相机 fwd —— 相机是低头 12° 的，
  //    沿 fwd 平移会带一个 0.117 m 的竖直分量，机器人走路不是这么走的。
  const fwd = [P0.R[0][2], P0.R[1][2], P0.R[2][2]];
  const rgt = [P0.R[0][0], P0.R[1][0], P0.R[2][0]];
  const hL = Math.hypot(fwd[0], fwd[2]) || 1;
  const fwdH = [fwd[0] / hL, 0, fwd[2] / hL];
  const hR = Math.hypot(rgt[0], rgt[2]) || 1;
  const rgtH = [rgt[0] / hR, 0, rgt[2] / hR];

  /**
   * 两档：**窄**（有先验，默认）和**宽**（上一步失败了，需要重新捕获）。
   *
   * 宽档是给"跟丢之后"用的：`trajopen` 第 40 帧正对一片**高草**（半透明薄结构、
   * 每个像素都在跳），一步就把朝向估偏 18°，之后 0.45 m 的邻域里再也找不到对应点。
   * 窄档救不回来，必须允许一次大范围的重捕获。
   */
  const wide = !!opts.wide;
  const yaws = opts.coarseYaw ?? (wide
    ? [-60, -48, -36, -24, -12, 0, 12, 24, 36, 48, 60]
    : [-12, -6, 0, 6, 12]);
  const fwds = opts.coarseFwd ?? (wide ? [-1.0, -0.5, 0, 0.5, 1.0] : [-0.3, 0, 0.3, 0.6]);
  const lats = opts.coarseLat ?? (wide ? [-0.6, 0, 0.6] : [-0.3, 0, 0.3]);

  /** 截断 Chamfer（没对上的点按 0.4 m 罚），地面点的权重压到 0.2 —— 同一个平面上转多少度代价都一样。 */
  const scoreOf = (R, t) => {
    let sum = 0, miss = 0, n = 0;
    for (const i of idx) {
      const o = i * 3;
      const bx = B.pts[o], by = B.pts[o + 1], bz = B.pts[o + 2];
      const wx = R[0][0] * bx + R[0][1] * by + R[0][2] * bz + t[0];
      const wy = R[1][0] * bx + R[1][1] * by + R[1][2] * bz + t[1];
      const wz = R[2][0] * bx + R[2][1] * by + R[2][2] * bz + t[2];
      const nb = nearestIn(hash, A, P_A, wx, wy, wz);
      n++;
      if (nb.i < 0 || nb.d2 > 0.81) { miss++; continue; }
      const q = nb.i * 3;
      const nx0 = A.nrm[q], ny0 = A.nrm[q + 1], nz0 = A.nrm[q + 2];
      const nX = P_A.R[0][0] * nx0 + P_A.R[0][1] * ny0 + P_A.R[0][2] * nz0;
      const nY = P_A.R[1][0] * nx0 + P_A.R[1][1] * ny0 + P_A.R[1][2] * nz0;
      const nZ = P_A.R[2][0] * nx0 + P_A.R[2][1] * ny0 + P_A.R[2][2] * nz0;
      const ox = A.pts[q], oy = A.pts[q + 1], oz = A.pts[q + 2];
      const ax = P_A.R[0][0] * ox + P_A.R[0][1] * oy + P_A.R[0][2] * oz + P_A.t[0];
      const ay = P_A.R[1][0] * ox + P_A.R[1][1] * oy + P_A.R[1][2] * oz + P_A.t[1];
      const az = P_A.R[2][0] * ox + P_A.R[2][1] * oy + P_A.R[2][2] * oz + P_A.t[2];
      const r = Math.abs(nX * (wx - ax) + nY * (wy - ay) + nZ * (wz - az));
      const wgt = Math.abs(nY) > 0.8 ? 0.2 : 1;
      sum += wgt * Math.min(r, 0.4);
    }
    return sum / n + 0.4 * (miss / n);
  };

  let best = null;
  for (const dy of yaws) {
    const th = (dy * Math.PI) / 180;
    const c = Math.cos(th), sn = Math.sin(th);
    const Ry = [[c, 0, sn], [0, 1, 0], [-sn, 0, c]];
    const R = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
      R[i][j] = Ry[i][0] * P0.R[0][j] + Ry[i][1] * P0.R[1][j] + Ry[i][2] * P0.R[2][j];
    }
    for (const f of fwds) {
      for (const l of lats) {
        const t = [
          P0.t[0] + fwdH[0] * f + rgtH[0] * l,
          P0.t[1],
          P0.t[2] + fwdH[2] * f + rgtH[2] * l,
        ];
        const sc = scoreOf(R, t);
        if (!best || sc < best.score) best = { score: sc, P: { R, t }, dy, f, l };
      }
    }
  }
  return best;
}

/**
 * 点-面 ICP：把 `T_B` 修到"B 的点落在 A 的面上"。
 *
 * @param {object} A  基准点云（相机坐标）+ 它的位姿 `P_A`
 * @param {object} B  当前点云（相机坐标）+ 初始位姿 `P_B`（会被更新后返回新的）
 */
export function icpPointToPlane(A, P_A, B, P_B, opts = {}) {
  const cell = opts.cell ?? 0.15;
  const maxIter = opts.maxIter ?? 10;
  const huber = opts.huber ?? 0.05;
  const maxDist0 = opts.maxDist ?? 2.0;
  const hash = A.hash ?? hashCloud(A, P_A, cell);

  /**
   * 参与查询的点**抽稀到 maxPoints**。
   * 不做这一步的话单帧要 14k×27 格×6 点 ≈ 230 万次距离，100 帧就是几分钟。
   * 抽到 3500 个点时残差统计仍然稳（每个点都是独立样本），时间降到 1/4。
   * 抽稀用固定步长（不是随机），保证同一批帧重复跑结果完全一致。
   */
  const maxPoints = opts.maxPoints ?? 3500;
  const step = Math.max(1, Math.ceil(B.n / maxPoints));
  const idxList = [];
  for (let i = 0; i < B.n; i += step) idxList.push(i);

  let P = { R: P_B.R.map((r) => r.slice()), t: P_B.t.slice() };
  let rms = NaN, used = 0;
  for (let it = 0; it < maxIter; it++) {
    // 粗到细：0.565 m 步长 + 7°/步的转弯，20 m 处的点会挪 2 m 上下 ——
    // 第一轮必须给到 2 m 的邻域半径，否则一开始就一个对应点都找不到（实测 58/100 帧因此失败）
    const maxDist = maxDist0 * Math.pow((opts.minDist ?? 0.12) / maxDist0, it / Math.max(1, maxIter - 1));
    const maxD2 = maxDist * maxDist;

    // 质心（绕它参数化旋转）
    let cx = 0, cy = 0, cz = 0, cnt = 0;
    const wpts = [];
    for (const i of idxList) {
      const o = i * 3;
      const x = B.pts[o], y = B.pts[o + 1], z = B.pts[o + 2];
      const wx = P.R[0][0] * x + P.R[0][1] * y + P.R[0][2] * z + P.t[0];
      const wy = P.R[1][0] * x + P.R[1][1] * y + P.R[1][2] * z + P.t[1];
      const wz = P.R[2][0] * x + P.R[2][1] * y + P.R[2][2] * z + P.t[2];
      wpts.push(wx, wy, wz);
      cx += wx; cy += wy; cz += wz; cnt++;
    }
    if (!cnt) return { P, rms: NaN, used: 0 };
    cx /= cnt; cy /= cnt; cz /= cnt;

    const H = [[0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]];
    const g = new Float64Array(6);
    const J = new Float64Array(6);
    let nUsed = 0, sumSq = 0, sumAbs = 0;

    for (let k = 0, nq = idxList.length; k < nq; k++) {
      const o3 = k * 3;
      const wx = wpts[o3], wy = wpts[o3 + 1], wz = wpts[o3 + 2];
      const nb = nearestIn(hash, A, P_A, wx, wy, wz);
      if (nb.i < 0 || nb.d2 > maxD2) continue;
      const q = nb.i * 3;
      // A 的法向旋到世界
      const nx0 = A.nrm[q], ny0 = A.nrm[q + 1], nz0 = A.nrm[q + 2];
      const nX = P_A.R[0][0] * nx0 + P_A.R[0][1] * ny0 + P_A.R[0][2] * nz0;
      const nY = P_A.R[1][0] * nx0 + P_A.R[1][1] * ny0 + P_A.R[1][2] * nz0;
      const nZ = P_A.R[2][0] * nx0 + P_A.R[2][1] * ny0 + P_A.R[2][2] * nz0;
      // 最近点的世界坐标（用 A 的位姿重算，避免再存一份）
      const ox = A.pts[q], oy = A.pts[q + 1], oz = A.pts[q + 2];
      const ax = P_A.R[0][0] * ox + P_A.R[0][1] * oy + P_A.R[0][2] * oz + P_A.t[0];
      const ay = P_A.R[1][0] * ox + P_A.R[1][1] * oy + P_A.R[1][2] * oz + P_A.t[1];
      const az = P_A.R[2][0] * ox + P_A.R[2][1] * oy + P_A.R[2][2] * oz + P_A.t[2];

      const r = nX * (wx - ax) + nY * (wy - ay) + nZ * (wz - az);
      const ar = Math.abs(r);
      /**
       * 权重 = Huber × **地面折扣**。
       *
       * 法向朝上的点（`|nY|>0.8`）只提供 1 个自由度（竖直），沿平面完全自由；
       * 它们数量又多（低头 12° 时占一半以上），不减权就会把"沿地面平移/绕竖直轴转"
       * 这两个自由度压成噪声。实测不减权时单步位移误差 32%、朝向误差 2°，
       * 40 步之后整条轨迹就飞出 88 m。
       */
      const wGnd = Math.abs(nY) > 0.8 ? (opts.groundWeight ?? 0.35) : 1;
      const w = (ar <= huber ? 1 : huber / ar) * wGnd;

      const dx = wx - cx, dy = wy - cy, dz = wz - cz;
      J[0] = dy * nZ - dz * nY;
      J[1] = dz * nX - dx * nZ;
      J[2] = dx * nY - dy * nX;
      J[3] = nX; J[4] = nY; J[5] = nZ;
      for (let a = 0; a < 6; a++) {
        g[a] += w * J[a] * r;
        for (let b = a; b < 6; b++) H[a][b] += w * J[a] * J[b];
      }

      /**
       * **点-点项**（小权重）。
       *
       * ⚠️ **默认关（0）**。开过 0.3 试：在连续平面上最近邻的残差恒为 0
       * （平面上任何一点的 0.5 m 内都有别的点），于是梯度为零、解直接退回"不动"
       * （实测 dt 0.007 / dyaw −0.01）。切向的约束只能靠 `coarseAlign` 的粗搜索给，
       * 不能靠点-点项硬凑。留着这个旋钮是给"结构化场景"（台阶/墙多）用的。
       */
      const wp = (opts.wPoint ?? 0) * w;   // 默认**关**：平面上它把解拉回"不动"（见下）
      if (wp > 0) {
        const ex = wx - ax, ey = wy - ay, ez = wz - az;
        // J = [ -[d]× , I ]：δ(ω×d)/δω = -[d]×
        // -[d]× = [[0, dz, -dy], [-dz, 0, dx], [dy, -dx, 0]]
        const Jp = [
          [0, dz, -dy, 1, 0, 0],
          [-dz, 0, dx, 0, 1, 0],
          [dy, -dx, 0, 0, 0, 1],
        ];
        const e = [ex, ey, ez];
        for (let a = 0; a < 6; a++) {
          let ga = 0;
          for (let k2 = 0; k2 < 3; k2++) ga += Jp[k2][a] * e[k2];
          g[a] += wp * ga;
          for (let b = a; b < 6; b++) {
            let hab = 0;
            for (let k2 = 0; k2 < 3; k2++) hab += Jp[k2][a] * Jp[k2][b];
            H[a][b] += wp * hab;
          }
        }
      }
      nUsed++; sumSq += r * r; sumAbs += ar;
    }
    if (nUsed < 60) return { P, rms: NaN, used: nUsed };
    for (let a = 0; a < 6; a++) for (let b = 0; b < a; b++) H[a][b] = H[b][a];

    // Levenberg 阻尼：退化方向退回匀速先验（见文件头）
    let tr = 0;
    for (let a = 0; a < 6; a++) tr += H[a][a];
    const lam = opts.lambda ?? (1e-4 * tr / 6 + 1e-9);
    for (let a = 0; a < 6; a++) H[a][a] += lam;

    const neg = new Float64Array(6);
    for (let a = 0; a < 6; a++) neg[a] = -g[a];
    const dxv = solve6(H, neg);
    if (!dxv) return { P, rms: NaN, used: nUsed };

    /**
     * 🔴 **步长夹紧是必须的，不是保守**。
     *
     * 这条轨迹的主要结构是一大片**水平地面**。点-面残差对"绕竖直轴转 180°"
     * 完全不敏感（平面映到平面），而远处那点树和台阶在代价里权重很小 ——
     * 实测不夹紧时 ICP 会一路走到 **dyaw≈179°**（残差还很小，0.054 m！），
     * 于是 100 步里有 60 步被判失败。
     * 夹到 ±10°/迭代、±0.6 m/迭代之后，180° 那个解从第一步就够不着。
     */
    const wMax = opts.maxRotStep ?? 0.175;   // rad/迭代
    const tMax = opts.maxTransStep ?? 0.6;   // m/迭代
    const wn = Math.hypot(dxv[0], dxv[1], dxv[2]);
    if (wn > wMax) { const k = wMax / wn; dxv[0] *= k; dxv[1] *= k; dxv[2] *= k; }
    const tn = Math.hypot(dxv[3], dxv[4], dxv[5]);
    if (tn > tMax) { const k = tMax / tn; dxv[3] *= k; dxv[4] *= k; dxv[5] *= k; }

    const Rinc = expSO3([dxv[0], dxv[1], dxv[2]]);
    const tInc = [dxv[3], dxv[4], dxv[5]];
    const R2 = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
      R2[i][j] = Rinc[i][0] * P.R[0][j] + Rinc[i][1] * P.R[1][j] + Rinc[i][2] * P.R[2][j];
    }
    const t2 = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      t2[i] = Rinc[i][0] * (P.t[0] - cx) + Rinc[i][1] * (P.t[1] - cy) + Rinc[i][2] * (P.t[2] - cz)
        + [cx, cy, cz][i] + tInc[i];
    }
    P = { R: R2, t: t2 };
    rms = Math.sqrt(sumSq / nUsed);
    used = nUsed;

    const step = Math.hypot(dxv[0], dxv[1], dxv[2]) + Math.hypot(dxv[3], dxv[4], dxv[5]);
    if (step < 1e-5) break;
  }
  return { P: { R: orthonormalize(P.R), t: P.t }, rms, used };
}

/**
 * 跑一条序列的 VO。
 *
 * @param {Array<{depth:Float32Array,w:number,h:number,cam:object,mask:Uint8Array|null}>} obs
 * @param {{stride?:number, truth?:Array<object>, cell?:number}} opts
 *   `truth` = GT 位姿（用来给第一帧定位，**只用于锚定起点**，之后不再用）
 * @returns {{poses:Array<object>, steps:Array<object>, fail:number[]}}
 */
export function runVO(obs, opts = {}) {
  const stride = opts.stride ?? 2;
  const cell = opts.cell ?? 0.15;
  const poses = [];
  const steps = [];
  const fail = [];

  // 第一帧：锚在真值上（"机器人出发时知道自己在哪"，这是 SLAM 的常规设定）
  const p0 = poseOf(obs[0].cam);
  poses.push(p0);

  let prevRel = null;                 // 上一帧的相对运动（匀速先验）
  let goodRel = null;                 // 上一次**ICP 真的收敛**的相对运动
  let prevCloud = cloudFromDepth(obs[0].depth, obs[0].w, obs[0].h, obs[0].cam, obs[0].mask, stride);
  let prevHash = hashCloud(prevCloud, p0, cell);

  for (let i = 1; i < obs.length; i++) {
    const o = obs[i];
    const cloud = cloudFromDepth(o.depth, o.w, o.h, o.cam, o.mask, stride);
    // 先验：匀速（圆环上每步转 7.2°，匀速模型几乎完美）
    let guess = prevRel ?? goodRel ?? { R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t: [0, 0, 0] };
    let P = composePose(poses[i - 1], guess);

    let rms = NaN, used = 0, coarse = null;
    if (cloud.n >= 400) {
      // 没有可用的先验（第一帧 / 上一步失败过）→ 先粗搜索，别让 ICP 掉进"不动"那个假极小
      if (!goodRel) {
        coarse = coarseAlign(prevCloud, poses[i - 1], cloud, P, { cell });
        if (coarse) P = coarse.P;
      }
      /**
       * 🔴 **邻域半径要跟着先验走**：有先验（上一步收敛过）时只给 0.45 m，
       * 没有先验才给 2 m。永远给 2 m 会让"已经偏了 15°"的位姿把远处的错误对应点
       * 也拉进来 —— 实测第 40 步朝向一口气从 7° 跳到 26°，残差反而更低（0.009）。
       */
      const r = icpPointToPlane(prevCloud, poses[i - 1], cloud, P, { cell, maxDist: goodRel ? 0.45 : 2.0 });
      P = r.P;
      rms = r.rms; used = r.used;
        // 残差不合理 → 先窄档、再**宽档**重捕获（宽档只在跟丢时才会走到）
      const bad = () => !(used >= 60) || !Number.isFinite(rms) || rms > 0.06;
      if (bad() && !coarse) {
        const c2 = coarseAlign(prevCloud, poses[i - 1], cloud, P, { cell });
        if (c2) {
          const r2 = icpPointToPlane(prevCloud, poses[i - 1], cloud, c2.P, { cell, maxDist: 0.6 });
          if (Number.isFinite(r2.rms) && r2.rms < (Number.isFinite(rms) ? rms : 1e9)) {
            P = r2.P; rms = r2.rms; used = r2.used; coarse = c2;
          }
        }
      }
      if (bad()) {
        const c3 = coarseAlign(prevCloud, poses[i - 1], cloud, P, { cell, wide: true, coarsePoints: 300 });
        if (c3) {
          const r3 = icpPointToPlane(prevCloud, poses[i - 1], cloud, c3.P, { cell, maxDist: 0.6 });
          if (Number.isFinite(r3.rms) && r3.rms < (Number.isFinite(rms) ? rms : 1e9)) {
            P = r3.P; rms = r3.rms; used = r3.used; coarse = c3;
          }
        }
      }
      /**
       * 🔴 **单步体检**。ICP 在"已经跑偏"的位姿上没有自愈能力：一旦这一步错了 1 m，
       * 下一步的邻域里就没有正确的对应点，误差会**乘着**朝向误差放大（实测一步能跳 88 m，
       * 之后每步 ×44，10 步就到 1e19）。
       * 所以不合物理的步直接判废、退回匀速先验 —— 宁可少一步，也不能让整条轨迹飞掉。
       */
      const relStep = composePose(invertPose(poses[i - 1]), P);
      const dStep = Math.hypot(relStep.t[0], relStep.t[1], relStep.t[2]);
      const yStep = Math.abs(yawOfRel(relStep.R));
      const sane = Number.isFinite(dStep) && Number.isFinite(yStep) && dStep < 2.0 && yStep < 30;
      if (!(used >= 60) || !Number.isFinite(rms) || rms > 0.06 || !sane) {
        fail.push(i);
        P = composePose(poses[i - 1], goodRel ?? guess);
      } else {
        goodRel = relStep;
      }
    } else {
      fail.push(i);
    }

    P = { R: orthonormalize(P.R), t: P.t };
    poses.push(P);
    const rel = composePose(invertPose(poses[i - 1]), P);
    prevRel = rel;
    const dt = Math.hypot(rel.t[0], rel.t[1], rel.t[2]);
    const dyaw = yawOfRel(rel.R);
    steps.push({ i, dt: +dt.toFixed(4), dyaw: +dyaw.toFixed(3), rms: Number.isFinite(rms) ? +rms.toFixed(4) : null, used, coarse: !!coarse });
    prevCloud = cloud;
    prevHash = null;      // 下一轮用 A=本帧时重建
    prevCloud.hash = hashCloud(prevCloud, P, cell);   // 提前建好，省一次
  }
  void prevHash;
  return { poses, steps, fail };
}
