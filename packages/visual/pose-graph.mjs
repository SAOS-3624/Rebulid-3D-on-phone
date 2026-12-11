/**
 * pose-graph.mjs —— **位姿图优化**（Pose Graph Optimization）。
 *
 * ## 它补的那个缺口
 *
 * 回环检测（`tracking-map.mjs` 的帧到模型 + 非相邻帧互纠）现在只作用于**当前帧**：
 * 「第 26 帧应该和第 0 帧重合」这条信息修好了第 26 帧，**中间的 25 帧一动不动**。
 * 于是第 25 帧和第 26 帧之间凭空多了一个 20° 的折角 —— 门关了，路歪了。
 *
 * 位姿图要做的就一件事：把这条约束**分摊**到中间每一帧。
 *
 * ```
 *      0 ──1 ──2 ──3 ── ... ──25 ──26
 *      └────────── 回环约束（0↔26 应重合）──────────┘
 *                     ↓ PGO
 *      0 ─1─2─3─ ... ─25─26        ← 每个相邻步只多错一点点，均匀
 * ```
 *
 * ## 位姿表示：沿用项目那一套，不另起一套
 *
 * `{ pos:[x,y,z], yaw, pitch, roll, basis }`，`basis` 3×3 **列 = [right up fwd]、行 = 世界轴**。
 * 🔴 `det(basis) = −1`（左手系，`basisOf` 的 `right = (−cos yaw, 0, −sin yaw)` 决定的，
 * 不是笔误）。它和 `poseOf` / `composePose` / `yprOfPose` / `basisOfYPR` 完全同口径 ——
 * 这些函数**全部复用**，本文件一行都不重定义朝向约定。
 *
 * ## 三个量，三种手性（这是本文件唯一真正难的地方）
 *
 * | 量 | 行列式 | 例子 |
 * |---|---|---|
 * | 相机位姿 `T` | **−1** | `poseOf(cam)` |
 * | 相对位姿 `T_i⁻¹T_j` | **+1**（`(−1)·(−1)`） | 边上的 `meas` |
 * | 增量 `exp(δω)` | **+1** | GN 的步长 |
 *
 * 所以：
 * 1. `T_ij = T_i⁻¹ ∘ T_j` 的旋转是**真旋转**，不能拿 `yprOfPose` 直接读（它对 det=−1 才有意义，
 *    喂 det=+1 会读出 180° 的假数字 —— `vo.mjs::yawOfRel` 的注释就记着这个坑）。
 * 2. 相对位姿的 ypr 用**同一个线性映射**读/写：
 *    `Y(ypr) = B₀ᵀ·B(ypr)`、`ypr(Y) = yprPose(B₀·Y)`，其中 `B₀ = B(0,0,0) = diag(−1,1,1)`。
 *    它在 `ypr = 0` 处**恰好是单位阵**（不是 diag(−1,1,1)，也不是 180°），
 *    纯 yaw 时 `Y = Ry(yaw)`，纯 pitch 时 `Y = Rx(pitch)`，往返误差实测 4e-14°（随机 200 组）。
 * 3. 复合/求逆一律走 `composePose` / `invertPose`，手性由它们负责。
 *
 * ## 残差（6 维：前 3 平移 / 后 3 旋转）
 *
 * ```
 *   Y = T_i⁻¹ ∘ T_j          （当前的相对位姿）
 *   Δ = meas⁻¹ ∘ Y           （测量与当前之差，落在 i 的相机系）
 *   r = [ Δ.t , log(Δ.R) ]   ∈ R⁶
 * ```
 *
 * `r_pos = Δ.t` 就是「从 i 看，j 实际比测量偏了多少米」；`r_rot` 是测地角向量。
 *
 * ## 🔴 雅可比为什么是**数值**的（别改回解析）
 *
 * 标准 SE(3) 解析雅可比建立在一条共轭恒等式上：
 * `Rᵀ·[ω]×·R = [Rᵀω]×` —— 它**只在 det R = +1 时成立**。
 * 本项目的 `R` 是 det = −1 的相机基，于是它等于 `det(R)·[Rᵀω]×`，
 * **整个旋转块（以及平移块的旋转列）符号是反的**。
 * `pgo.mjs` 已经为这条踩过一次（解析雅可比让代价涨 300 倍而序列"跑完了、没报错"），
 * 所以这里同样对**增量**做前向差分（`eps = 1e-6 rad / 1e-6 m`）。
 * 一条边一次迭代 12 次残差求值：30 节点 / 40 边的图一次迭代不到 2 ms，可以忽略。
 *
 * ## 求解
 *
 * 高斯-牛顿 + LM：`(H + λ·diag(H)) Δx = −b`，稠密 Cholesky（30 节点 = 180 维，够）。
 * 用了 Marquardt 缩放 `λ·diag(H)` 而不是纯 `λI`：旋转的权重是 1/σ_r²（σ_r≈0.02 rad），
 * 平移是 1/σ_p²（σ_p≈0.05 m），两者差 3 个数量级 —— 纯 λI 会把阻尼全压在平移块上，
 * 旋转方向等于没阻尼。
 *
 * 固定节点 0（整体平移/旋转不可观，不固定 H 奇异）。
 *
 * ## 回环误差先**线性摊平**，再让 LM 去修（原因见 `spreadLoopError`）
 *
 * @see packages/visual/pgo.mjs —— 同族实现（{R,t} 接口、VO 轨迹专用）
 */

import { expSO3, orthonormalize, poseOf, composePose, invertPose } from './vo.mjs';
import { yprOfPose } from './tracking-map.mjs';
import { basisOfYPR } from './scene/depth.js';
import { logSO3 } from './pgo.mjs';

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

/** 默认先验：对齐过的 ICP 单步大致就这个量级（σ_p = 5 cm / σ_r = 1°）。 */
const DEFAULT_SIGMA_POS = 0.05;
const DEFAULT_SIGMA_ROT = 1 * D2R;

// ── 3×3 小工具（不引依赖） ────────────────────────────────────────────────

const mul3 = (A, B) => [
  [A[0][0] * B[0][0] + A[0][1] * B[1][0] + A[0][2] * B[2][0], A[0][0] * B[0][1] + A[0][1] * B[1][1] + A[0][2] * B[2][1], A[0][0] * B[0][2] + A[0][1] * B[1][2] + A[0][2] * B[2][2]],
  [A[1][0] * B[0][0] + A[1][1] * B[1][0] + A[1][2] * B[2][0], A[1][0] * B[0][1] + A[1][1] * B[1][1] + A[1][2] * B[2][1], A[1][0] * B[0][2] + A[1][1] * B[1][2] + A[1][2] * B[2][2]],
  [A[2][0] * B[0][0] + A[2][1] * B[1][0] + A[2][2] * B[2][0], A[2][0] * B[0][1] + A[2][1] * B[1][1] + A[2][2] * B[2][1], A[2][0] * B[0][2] + A[2][1] * B[1][2] + A[2][2] * B[2][2]],
];
const tr3 = (A) => [[A[0][0], A[1][0], A[2][0]], [A[0][1], A[1][1], A[2][1]], [A[0][2], A[1][2], A[2][2]]];
const mv3 = (A, v) => [
  A[0][0] * v[0] + A[0][1] * v[1] + A[0][2] * v[2],
  A[1][0] * v[0] + A[1][1] * v[1] + A[1][2] * v[2],
  A[2][0] * v[0] + A[2][1] * v[1] + A[2][2] * v[2],
];
const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

/**
 * det=+1 正交阵的转角 [rad]。
 * 🔴 不用 `acos((tr−1)/2)`：在 0 附近它是 `sqrt(eps)` 量级的放大器 ——
 * 位姿一动不动时也会读出 1e-6° 的假转角（实测），把"恒等"测例判成 FAIL。
 * 用 `atan2(|skew|/2, (tr−1)/2)`：θ→0 与 θ→π 两端都精确。
 */
const rotAngle = (D) => {
  const s = 0.5 * Math.hypot(D[1][2] - D[2][1], D[2][0] - D[0][2], D[0][1] - D[1][0]);
  const c = (D[0][0] + D[1][1] + D[2][2] - 1) / 2;
  return Math.atan2(s, c);
};

/** `basisOf {right,up,fwd}` → 列排布 3×3（行 = 世界轴）。 */
function basisToMat(b) {
  return [
    [b.right[0], b.up[0], b.fwd[0]],
    [b.right[1], b.up[1], b.fwd[1]],
    [b.right[2], b.up[2], b.fwd[2]],
  ];
}

/** 零朝向的相机基（列 = [right up fwd]）：`right = (−1,0,0)`、`up = (0,1,0)`、`fwd = (0,0,1)`。det = −1。 */
const B0 = basisToMat(basisOfYPR(0, 0, 0));

// ── 位姿 <-> {R,t} ──────────────────────────────────────────────────────

/**
 * 节点 → `{R,t}`。优先 `basis`（和 `poseOf` 一致：整流帧带滚转，yaw/pitch 表达不了），
 * 没有 `basis` 才用 `basisOfYPR(yaw,pitch,roll)`（`poseOf` 的 `basisMatrix(yaw,pitch)`
 * 会把 roll 吃掉，这里不能退到那条路）。
 */
export function nodePoseOf(n) {
  if (n.basis) return poseOf(n);
  return {
    R: basisToMat(basisOfYPR(n.yaw ?? 0, n.pitch ?? 0, n.roll ?? 0)),
    t: [n.pos[0], n.pos[1], n.pos[2]],
  };
}

/** `{R,t}` → 写回节点（**就地**改 pos/yaw/pitch/roll/basis）。 */
export function writeNodePose(n, T) {
  const ypr = yprOfPose({ R: T.R });
  n.pos = [T.t[0], T.t[1], T.t[2]];
  n.yaw = ypr.yaw;
  n.pitch = ypr.pitch;
  n.roll = ypr.roll;
  n.basis = [T.R[0].slice(), T.R[1].slice(), T.R[2].slice()];
  return n;
}

// ── 相对位姿的 ypr（**delta 语义**，见文件头第 2 条） ─────────────────────

/**
 * `{yaw,pitch,roll}`（度）→ 相对旋转的 3×3（**真旋转**，ypr = 0 时是单位阵）。
 * `Y = B₀ᵀ·B(ypr)`。
 */
export function relRotOfYpr(m = {}) {
  const b = basisOfYPR(m.yaw ?? 0, m.pitch ?? 0, m.roll ?? 0);
  return mul3(tr3(B0), basisToMat(b));
}

/** `relRotOfYpr` 的逆：真旋转 → `{yaw,pitch,roll}`（度）。往返误差 ~1e-14°。 */
export function yprOfRelRot(R) {
  const p = yprOfPose({ R: mul3(B0, R) });
  return { yaw: p.yaw, pitch: p.pitch, roll: p.roll };
}

/**
 * 从 i 看 j 的相对位姿 `T_i⁻¹ ∘ T_j` → `{pos,yaw,pitch,roll}`。
 * 这是 `meas` 的生成端：真值轨迹算边、ICP 结果转边，都走它。
 */
export function relativePose(Pi, Pj) {
  const Y = composePose(invertPose(Pi), Pj);
  const ypr = yprOfRelRot(Y.R);
  return { pos: [Y.t[0], Y.t[1], Y.t[2]], yaw: ypr.yaw, pitch: ypr.pitch, roll: ypr.roll };
}

/** 边的 `meas` → `{R,t}`（也接受直接给 `basis` 的形式）。 */
export function relTofMeas(meas = {}) {
  const p = meas.pos ?? [0, 0, 0];
  const R = meas.basis ? mul3(tr3(B0), meas.basis) : relRotOfYpr(meas);
  return { R, t: [p[0], p[1], p[2]] };
}

// ── 残差 / 代价 ─────────────────────────────────────────────────────────

/** 当前相对位姿 `T_i⁻¹T_j`（真旋转，不 orthonormalize：残差要的是精确值）。 */
function relT(Ti, Tj) {
  const Rt = tr3(Ti.R);
  return { R: mul3(Rt, Tj.R), t: mv3(Rt, sub3(Tj.t, Ti.t)) };
}

/** 一条边的 6 维残差：`[Δ.t, log(Δ.R)]`，`Δ = meas⁻¹·(T_i⁻¹T_j)`。 */
function residual6(Ti, Tj, m) {
  const Y = relT(Ti, Tj);
  const mt = tr3(m.R);
  const dt = mv3(mt, sub3(Y.t, m.t));
  const w = logSO3(mul3(mt, Y.R));
  return [dt[0], dt[1], dt[2], w[0], w[1], w[2]];
}

/**
 * 世界系左乘的 retraction：`R ← exp(δω)·R`、`t ← t + δt`。
 * 与 `pgo.mjs` 一致（一阶等价、无奇异点，不需要 SE(3) 的 V(ω)）。
 * `exp` 的行列式是 +1，乘上 det=−1 的相机基仍是 det=−1，手性合法。
 */
function retract(T, d) {
  return {
    R: orthonormalize(mul3(expSO3([d[0], d[1], d[2]]), T.R)),
    t: [T.t[0] + d[3], T.t[1] + d[4], T.t[2] + d[5]],
  };
}

/** 数值雅可比：`J[p][a] = ∂r_a/∂δ_p`（前向差分），返回两个 36 长平铺数组。 */
function jacNumeric(Ti, Tj, m, eps) {
  const r0 = residual6(Ti, Tj, m);
  const Ji = new Float64Array(36);
  const Jj = new Float64Array(36);
  const d = [0, 0, 0, 0, 0, 0];
  for (let p = 0; p < 6; p++) {
    d[p] = eps;
    const ri = residual6(retract(Ti, d), Tj, m);
    const rj = residual6(Ti, retract(Tj, d), m);
    d[p] = 0;
    for (let a = 0; a < 6; a++) {
      Ji[p * 6 + a] = (ri[a] - r0[a]) / eps;
      Jj[p * 6 + a] = (rj[a] - r0[a]) / eps;
    }
  }
  return [Ji, Jj];
}

/** 边的权重：`info: {pos: σ_p, rot: σ_r}`，σ 可以是标量（各向同性）或长度 3 的数组。 */
function weightsOf(info, sigmaPos, sigmaRot) {
  const sp = info?.pos ?? sigmaPos;
  const sr = info?.rot ?? sigmaRot;
  const ap = Array.isArray(sp) ? sp : [sp, sp, sp];
  const ar = Array.isArray(sr) ? sr : [sr, sr, sr];
  const w = new Float64Array(6);
  for (let k = 0; k < 3; k++) w[k] = 1 / Math.max(1e-12, ap[k] * ap[k]);
  for (let k = 0; k < 3; k++) w[3 + k] = 1 / Math.max(1e-12, ar[k] * ar[k]);
  return w;
}

/** 把用户的 `edges` 规范成内部结构（`meas` 转矩阵、`info` 转权重）。 */
function buildEdges(edges, N, sigmaPos, sigmaRot) {
  const E = [];
  let skipped = 0;
  for (const e of edges ?? []) {
    const i = Number(e?.i) | 0;
    const j = Number(e?.j) | 0;
    if (!(i >= 0 && j >= 0 && i < N && j < N) || i === j) { skipped++; continue; }
    E.push({
      i, j,
      m: relTofMeas(e.meas ?? {}),
      w: weightsOf(e.info, sigmaPos, sigmaRot),
      kind: e.kind ?? (Math.abs(i - j) > 1 ? 'loop' : 'chain'),
    });
  }
  return { E, skipped };
}

/** 加权平方和（χ²）。`poseGraphChi2` 是它的公开入口。 */
function costOf(Ts, E) {
  let c = 0;
  for (const e of E) {
    const r = residual6(Ts[e.i], Ts[e.j], e.m);
    for (let a = 0; a < 6; a++) c += e.w[a] * r[a] * r[a];
  }
  return c;
}

/**
 * 直接在 `nodes`（相机位姿）上算 χ² —— 用来验证 `optimizePoseGraph` 写回去的状态
 * 和它自己报的 `chi2After` 一致（这一条能抓住"报告漂亮、实际没写回"的错）。
 */
export function poseGraphChi2(nodes, edges, opts = {}) {
  const N = nodes.length;
  const { E } = buildEdges(edges, N,
    opts.sigmaPos ?? DEFAULT_SIGMA_POS, opts.sigmaRot ?? DEFAULT_SIGMA_ROT);
  return costOf(nodes.map(nodePoseOf), E);
}

// ── 稠密 Cholesky ───────────────────────────────────────────────────────

/**
 * 解对称正定系统 `A x = b`（行主序 `n×n`，**原地**被分解成下三角）。
 * 与 `pgo.mjs::cholSolve` 同一条实现（那边踩过 LDLᵀ 少乘 D 的坑，这里不重犯）。
 */
function cholSolve(A, b, n) {
  for (let j = 0; j < n; j++) {
    let d = A[j * n + j];
    for (let k = 0; k < j; k++) d -= A[j * n + k] * A[j * n + k];
    if (!(d > 1e-12)) d = 1e-12;
    d = Math.sqrt(d);
    A[j * n + j] = d;
    for (let i = j + 1; i < n; i++) {
      let s = A[i * n + j];
      for (let k = 0; k < j; k++) s -= A[i * n + k] * A[j * n + k];
      A[i * n + j] = s / d;
    }
  }
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = b[i];
    for (let k = 0; k < i; k++) s -= A[i * n + k] * y[k];
    y[i] = s / A[i * n + i];
  }
  for (let i = n - 1; i >= 0; i--) {
    let s = y[i];
    for (let k = i + 1; k < n; k++) s -= A[k * n + i] * y[k];
    y[i] = s / A[i * n + i];
  }
  return y;
}

// ── 回环误差摊平（初值预处理） ────────────────────────────────────────────

/**
 * 把「回环两端应当重合」这件事按**索引线性插值**摊到中间节点上。
 *
 * ## 为什么必须先做这一步
 *
 * `pgo.mjs` 的实测：20~30° 的关门误差直接从原始初值上 LM，会落进
 * **"门关了但路歪了"** 的局部极小 —— 端点确实重合、代价也降了，但误差全挤在中间，
 * 某一帧的 yaw 偏了 57°。而真实误差是一条**均匀斜坡**（每步少转 0.3° 累积成 30°）。
 * 均匀分摊才是这个非线性问题的最优解，但它离初值太远，一阶步够不到。
 *
 * 所以先用**只有回环边本身**的信息（不含任何真值）给一个好初值：
 * `目标 = T_i ∘ meas`，误差 `(d, dω) = (t_target − t_j, log(R_target·R_jᵀ))`，
 * 第 k 帧乘 `(k−i)/(j−i)` 摊过去。这不是"替代优化"，只是起点。
 *
 * @returns {number} 摊了几条边
 */
function spreadLoopError(Ts, E) {
  const loops = E
    .filter((e) => e.kind === 'loop' && e.j > e.i + 1)
    .sort((a, b) => a.j - b.j);
  let n = 0;
  let from = -1;
  for (const L of loops) {
    const a = Math.max(from, L.i);
    const b = L.j;
    if (!(b > a + 1)) continue;
    const target = composePose(Ts[L.i], L.m);
    const d = sub3(target.t, Ts[b].t);
    const dw = logSO3(mul3(target.R, tr3(Ts[b].R)));   // exp(dw)·R_b = R_target
    for (let k = a + 1; k <= b; k++) {
      const s = (k - a) / (b - a);
      Ts[k] = {
        R: orthonormalize(mul3(expSO3([dw[0] * s, dw[1] * s, dw[2] * s]), Ts[k].R)),
        t: [Ts[k].t[0] + d[0] * s, Ts[k].t[1] + d[1] * s, Ts[k].t[2] + d[2] * s],
      };
    }
    from = b;
    n++;
  }
  return n;
}

// ── 主入口 ───────────────────────────────────────────────────────────────

/**
 * 位姿图优化：**就地**修正 `nodes`，让所有边的残差加权平方和最小。
 *
 * @param {object[]} nodes  关键帧位姿 `[{pos:[x,y,z], yaw, pitch, roll, basis}]`（**会被就地修改**）
 * @param {object[]} edges  约束 `[{ i, j, meas:{pos,yaw,pitch,roll}, info:{pos,rot} }]`
 *   · `i`,`j`：nodes 的索引
 *   · `meas`：**从 i 看 j** 的相对位姿 `T_i⁻¹·T_j`（`yaw/pitch/roll` 是 delta 角，度）
 *   · `info`：`{pos: σ_p[m], rot: σ_r[rad]}`（标量 = 各向同性；也可给长度 3 数组）
 * @param {object} [opts]
 * @param {number} [opts.maxIter=10]     最大迭代数（每次迭代 = 一次 GN 解）
 * @param {number} [opts.lambda=1e-6]    初始 LM 阻尼（相对 diag(H)）
 * @param {number} [opts.fixed=0]        固定（gauge）节点索引
 * @param {boolean}[opts.spread=true]    是否先摊平回环误差（见 `spreadLoopError`）
 * @param {number} [opts.maxRotStep=0.35] 单节点单次最大转角（rad）
 * @param {number} [opts.maxTransStep=0.6]单节点单次最大位移（m）
 * @param {number} [opts.sigmaPos] / [opts.sigmaRot] 边没给 `info` 时的默认 σ
 * @param {boolean}[opts.verbose=false]  每轮打一行
 * @returns {{ok:boolean, iters:number, chi2Before:number, chi2After:number,
 *            maxDp:number, maxDr:number, ms:number, rejected:number,
 *            edges:number, skipped:number, spread:number, chi2Spread:number}}
 *   `maxDp` = 各节点位置相对**输入**的最大变化 [m]；`maxDr` = 最大转角 [度]。
 */
export function optimizePoseGraph(nodes, edges, opts = {}) {
  const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const t0 = clock();
  const N = Array.isArray(nodes) ? nodes.length : 0;
  const out = {
    ok: false, iters: 0, chi2Before: 0, chi2After: 0, maxDp: 0, maxDr: 0,
    ms: 0, rejected: 0, edges: 0, skipped: 0, spread: 0, chi2Spread: 0,
  };
  if (N === 0) { out.ok = true; out.ms = clock() - t0; return out; }

  const sigmaPos = opts.sigmaPos ?? DEFAULT_SIGMA_POS;
  const sigmaRot = opts.sigmaRot ?? DEFAULT_SIGMA_ROT;
  const { E, skipped } = buildEdges(edges, N, sigmaPos, sigmaRot);
  out.skipped = skipped;
  out.edges = E.length;

  const Ts = nodes.map(nodePoseOf);
  const T0 = Ts.map((T) => ({ R: T.R, t: T.t.slice() }));   // R 从不就地改 ⇒ 存引用够
  out.chi2Before = costOf(Ts, E);

  if (!E.length || N < 2) {
    out.chi2After = out.chi2Before;
    out.ok = true;
    out.ms = clock() - t0;
    return out;
  }

  if (opts.spread !== false) out.spread = spreadLoopError(Ts, E);
  out.chi2Spread = costOf(Ts, E);

  const fixed = Number.isInteger(opts.fixed) && opts.fixed >= 0 && opts.fixed < N ? opts.fixed : 0;
  const maxIter = opts.maxIter ?? 10;
  const maxRot = opts.maxRotStep ?? 0.35;
  const maxTrans = opts.maxTransStep ?? 0.6;
  const dim = 6 * N;
  const cols = new Set();        // 参与优化的节点列（fixed 的块不攒，省一半）
  for (let n = 0; n < N; n++) if (n !== fixed) cols.add(n);

  let lam = opts.lambda ?? 1e-6;
  let rejected = 0;

  const applyDelta = (dx, k) => {
    for (const n of cols) {
      Ts[n] = retract(Ts[n], [
        dx[6 * n] * k, dx[6 * n + 1] * k, dx[6 * n + 2] * k,
        dx[6 * n + 3] * k, dx[6 * n + 4] * k, dx[6 * n + 5] * k,
      ]);
    }
  };
  const snap = () => Ts.map((T) => ({ R: T.R, t: T.t.slice() }));
  const restore = (s) => { for (let n = 0; n < N; n++) Ts[n] = { R: s[n].R, t: s[n].t.slice() }; };

  for (let it = 0; it < maxIter; it++) {
    const H = new Float64Array(dim * dim);
    const b = new Float64Array(dim);
    let cost = 0;

    for (const e of E) {
      const r = residual6(Ts[e.i], Ts[e.j], e.m);
      const [Ji, Jj] = jacNumeric(Ts[e.i], Ts[e.j], e.m, 1e-6);
      const bi = 6 * e.i, bj = 6 * e.j;
      for (let a = 0; a < 6; a++) {
        const w = e.w[a];
        if (w === 0) continue;
        cost += w * r[a] * r[a];
        const wr = w * r[a];
        for (let p = 0; p < 6; p++) {
          b[bi + p] += Ji[p * 6 + a] * wr;
          b[bj + p] += Jj[p * 6 + a] * wr;
        }
        for (let p = 0; p < 6; p++) {
          const jip = Ji[p * 6 + a];
          const jjp = Jj[p * 6 + a];
          const rowI = (bi + p) * dim;
          const rowJ = (bj + p) * dim;
          for (let q = 0; q < 6; q++) {
            H[rowI + bi + q] += w * jip * Ji[q * 6 + a];
            H[rowI + bj + q] += w * jip * Jj[q * 6 + a];
            H[rowJ + bi + q] += w * jjp * Ji[q * 6 + a];
            H[rowJ + bj + q] += w * jjp * Jj[q * 6 + a];
          }
        }
      }
    }

    // Marquardt 阻尼（按各分量自身对角缩放；量纲不同不能纯 λI）
    for (const n of cols) {
      for (let p = 0; p < 6; p++) {
        const idx = (6 * n + p) * dim + 6 * n + p;
        H[idx] += lam * (H[idx] + 1e-6);
      }
    }
    // 固定节点：整行整列清零、对角置 1、右端置 0（不是"跳过"，跳过仍会通过 l≠k 耦合漂移）
    for (let p = 0; p < 6; p++) {
      const idx = 6 * fixed + p;
      for (let q = 0; q < dim; q++) { H[idx * dim + q] = 0; H[q * dim + idx] = 0; }
      H[idx * dim + idx] = 1;
      b[idx] = 0;
    }

    const neg = new Float64Array(dim);
    for (let p = 0; p < dim; p++) neg[p] = -b[p];
    const dx = cholSolve(H, neg, dim);

    // 步长夹紧：图里有"整圈绕竖直轴转"这种二阶很软的方向，
    // 一阶解能给出 300°+ 的步长（二次模型早就不成立），必须夹。
    let clamped = 0;
    let step = 0;
    for (const n of cols) {
      const wn = Math.hypot(dx[6 * n], dx[6 * n + 1], dx[6 * n + 2]);
      if (wn > maxRot) { const s = maxRot / wn; for (let c = 0; c < 3; c++) dx[6 * n + c] *= s; clamped++; }
      const tn = Math.hypot(dx[6 * n + 3], dx[6 * n + 4], dx[6 * n + 5]);
      if (tn > maxTrans) { const s = maxTrans / tn; for (let c = 3; c < 6; c++) dx[6 * n + c] *= s; clamped++; }
      step = Math.max(step, wn, tn);
    }
    if (step < 1e-12) break;                       // 已经是驻点（含"输入本身完美"的情形）

    // 接受/回退：沿方向回溯减半；全失败则加阻尼重解（不算一次迭代）
    const s = snap();
    let accepted = false;
    let c = cost;
    let kUsed = 1;
    for (let ls = 0; ls < 8; ls++) {
      kUsed = Math.pow(0.5, ls);
      applyDelta(dx, kUsed);
      c = costOf(Ts, E);
      if (c < cost * (1 - 1e-12)) { accepted = true; break; }
      restore(s);
    }
    if (!accepted) {
      restore(s);
      rejected++;
      lam *= 10;
      if (opts.verbose) console.log(`  [PGO] ${it + 1}: 退（λ→${lam.toExponential(1)}）`);
      if (lam > 1e6 || rejected > 8) break;
      it--;
      continue;
    }
    out.iters++;
    if (opts.verbose) {
      console.log(`  [PGO] ${it + 1}: χ² ${c.toExponential(3)}`
        + `（${cost.toExponential(3)}）步 ×${kUsed} 夹紧 ${clamped}`);
    }
    lam = Math.max(1e-9, lam * (kUsed < 1 ? 4 : 0.4));
    if (Math.abs(cost - c) < 1e-10 * Math.max(cost, 1e-30)) break;   // 收敛
  }

  // 写回（始终写：即使早退也跟着当前 Ts 走，保证报告与状态一致）
  for (let n = 0; n < N; n++) writeNodePose(nodes[n], Ts[n]);

  out.chi2After = costOf(Ts, E);
  for (let n = 0; n < N; n++) {
    const d = Math.hypot(Ts[n].t[0] - T0[n].t[0], Ts[n].t[1] - T0[n].t[1], Ts[n].t[2] - T0[n].t[2]);
    if (d > out.maxDp) out.maxDp = d;
    const D = mul3(Ts[n].R, tr3(T0[n].R));       // det = (−1)(−1) = +1
    const ang = rotAngle(D) * R2D;
    if (ang > out.maxDr) out.maxDr = ang;
  }
  out.ok = Number.isFinite(out.chi2After);
  out.ms = clock() - t0;
  return out;
}

export default optimizePoseGraph;
