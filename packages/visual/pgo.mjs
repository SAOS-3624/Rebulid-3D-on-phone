/**
 * pgo.mjs — **位姿图优化**（Pose Graph Optimization）：把"回环闭合误差"真的压下去。
 *
 * ## 为什么必须有它（尺子量出来的那条账）
 *
 * `traj-eval` 量的是：帧到帧 VO 每步只错 0.02%（位移 0.565 m 错 0.1 mm、
 * 朝向 7.05° vs 7.04°），**单步几乎完美**；但走完 56 m 就漂了 6.5 m。
 * 这不是"某一步算错了"，是误差**累积**的必然结果 —— 没有任何逐帧方法能修它，
 * 只能靠"回到同一个地方"这件事带来的**全局约束**。位姿图就是那条约束的标准解法。
 *
 * ## 三个约定（和 `vo.mjs` 一致）
 *
 * 1. 位姿 `{R,t}` 把相机坐标映到世界：`X_w = R·X_c + t`。
 * 2. 节点 = 位姿；边 = **相对位姿测量** `Z_ij ≈ T_i⁻¹ T_j`。
 * 3. 第一帧**固定**（出发时知道自己在哪；不固定的话整张图可以整体平移，没有意义）。
 *
 * ## 增量参数化
 *
 * 每次迭代在**世界系左乘**上做增量（decoupled retraction）：
 * ```
 *   R ← exp(δω)·R ,  t ← t + δt
 * ```
 * 这不是严格的 SE(3) 指数（严格版 translation 要乘 V(ω)），但它是**合法的 retraction**：
 * 一阶等价、没有奇异点、也不需要 V 的逆。GN 用到二阶项的时候已经在收敛了。
 *
 * ## 残差（6 维，前 3 旋转 / 后 3 平移）
 *
 * ```
 *   A = T_i⁻¹ T_j ,  Δ = Z⁻¹ A
 *   r = [ log(Δ.R) , Δ.t ]        ∈ R⁶
 * ```
 *
 * ## 🔴 雅可比为什么是**数值**的（这一条踩过，别改回解析）
 *
 * 标准 SE(3) 解析雅可比全部建立在一条共轭恒等式上：
 * `Rᵀ·[ω]×·R = [Rᵀω]×` —— 它只在 `det R = +1` 时成立。
 * 而本项目的相机基是 `[right up fwd]`，**行列式 −1**（见 `mc/pose.mjs`）。
 * 于是 `Rᵀ·[ω]×·R = det(R)·[Rᵀω]×`：**整个旋转块的符号是反的**。
 *
 * 实测（2026-12-03）：按教科书写了解析雅可比，GN 迭代 12 次**代价反而涨 300 倍**
 * 而序列"跑完了、没报错"（`gap 0.43 → 0.70`）。数值对齐才发现
 * 旋转块差一个符号、平移块的旋转列也差一个符号 —— 全都是那个 det。
 *
 * 所以这里对**增量**做数值微分（前向差分，`eps` = 1e-6 rad / 1e-6 m）。
 * 一条边 12 次残差求值，101 个节点的图一次迭代 <2 ms，代价可以忽略；
 * 换来的是"雅可比与残差永远一致"，不会再有这种跨文件的手性坑。
 *
 * ## 信息矩阵怎么给（这是唯一"没法从数据里推"的地方）
 *
 * 每条边的可信度用 **ICP 内点数 + 残差** 折算：
 * ```
 *   trust = clamp(used / usedMed, 0.2, 5)
 *   σ_t = (σ_t0 + rms) / √trust        [米]
 *   σ_r = (σ_r0 + rms) / √trust        [弧度]
 * ```
 * `σ_t0 = 2 cm` / `σ_r0 = 0.2°` 是"单步 VO 大致该有多准"的先验量级，不是拟合出来的。
 * 内点多的步更可信（少一个数量级的内点肯定是弱纹理/掠射），残差大的步更不可信。
 */

import { expSO3, orthonormalize } from './vo.mjs';

// ── 小线性代数（只做 3×3 / 6×6，不引依赖） ───────────────────────────────

const zeros3 = () => [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
function mul3(A, B) {
  const C = zeros3();
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    C[i][j] = A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j];
  }
  return C;
}
const tr3 = (A) => [[A[0][0], A[1][0], A[2][0]], [A[0][1], A[1][1], A[2][1]], [A[0][2], A[1][2], A[2][2]]];
const mv3 = (A, v) => [
  A[0][0] * v[0] + A[0][1] * v[1] + A[0][2] * v[2],
  A[1][0] * v[0] + A[1][1] * v[1] + A[1][2] * v[2],
  A[2][0] * v[0] + A[2][1] * v[1] + A[2][2] * v[2],
];
const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
/** 反对称矩阵 [v]× */

/** SO(3) 对数 → 旋转向量。θ 小时用一阶展开（避免 0/0）。 */
export function logSO3(R) {
  const tr = R[0][0] + R[1][1] + R[2][2];
  let c = (tr - 1) / 2;
  c = Math.max(-1, Math.min(1, c));
  const th = Math.acos(c);
  const v = [R[2][1] - R[1][2], R[0][2] - R[2][0], R[1][0] - R[0][1]];
  if (th < 1e-8) return [v[0] / 2, v[1] / 2, v[2] / 2];
  const k = th / (2 * Math.sin(th));
  return [v[0] * k, v[1] * k, v[2] * k];
}

/** 位姿复合：`A ∘ B`（先 B 后 A）。 */
const comp = (A, B) => ({
  R: mul3(A.R, B.R),
  t: [0, 1, 2].map((i) => A.R[i][0] * B.t[0] + A.R[i][1] * B.t[1] + A.R[i][2] * B.t[2] + A.t[i]),
});

/** 位姿的逆。 */
const inv = (P) => {
  const R = tr3(P.R);
  const t = [0, 1, 2].map((i) => -(R[i][0] * P.t[0] + R[i][1] * P.t[1] + R[i][2] * P.t[2]));
  return { R, t };
};

/** 两个位姿之间的相对变换 `T_i⁻¹ T_j`。 */
export function relPose(Ti, Tj) {
  return comp(inv(Ti), Tj);
}

// ── 位姿图 ───────────────────────────────────────────────────────────────

/**
 * 建图：把一串 VO 位姿变成"节点 + 相邻边 +（可选）回环边"。
 *
 * @param {object} o
 * @param {Array<{R:number[][],t:number[]}>} o.poses VO 位姿（第一帧锚在真值上）
 * @param {Array<object>} [o.steps] `vo.steps`（取 `rms` / `used` 给信息矩阵）
 * @param {Array<{i:number,j:number,Z?:object,omega?:number[]}>} [o.loops]
 *   回环边。不给 `Z` 就用**单位阵**（"这两帧是同一个位姿"—— 数据集精确复现时才成立）
 * @param {number[]} [o.omegaChain] 相邻边的信息（6 个），默认按 steps 算
 * @returns {{nodes:Array<object>, edges:Array<object>}}
 */
export function buildPoseGraph(o) {
  const poses = o.poses ?? [];
  const steps = o.steps ?? [];
  const nodes = poses.map((p) => ({ R: p.R.map((r) => r.slice()), t: p.t.slice() }));
  const edges = [];

  const usedArr = steps.map((s) => s.used ?? 0).filter((v) => v > 0);
  const usedMed = usedArr.length ? usedArr.slice().sort((a, b) => a - b)[usedArr.length >> 1] : 2000;
  const st0 = o.sigmaTrans ?? 0.02;                 // 米
  const sr0 = (o.sigmaRotDeg ?? 0.05) * Math.PI / 180;
  /**
   * ICP 残差 → 角度不确定度的**臂长**（米）。
   * 🔴 这里踩过一次单位坑：原来写 `sR = sr0 + rms`，把"米"直接加到"弧度"上 ——
   *    SGM 的 rms 0.033 就变成 1.9°/步，等于把朝向彻底放开，PGO 之后 yaw 误差反而更大。
   *    物理上残差是"点的偏移"，折算成角度要除以典型工作距离：σ_r ≈ rms / L。
   */
  const arm = o.rotArmM ?? 5;

  // 相邻边
  for (let i = 0; i + 1 < nodes.length; i++) {
    const s = steps[i] ?? null;
    const rms = Number.isFinite(s?.rms) ? s.rms : 0.02;
    const used = s?.used ?? usedMed;
    const trust = Math.max(0.2, Math.min(5, used / Math.max(1, usedMed)));
    const sT = (st0 + rms) / Math.sqrt(trust);
    const sR = (sr0 + rms / arm) / Math.sqrt(trust);
    edges.push({
      i, j: i + 1, kind: 'chain',
      Z: relPose(nodes[i], nodes[i + 1]),
      omega: o.omegaChain ?? [1 / (sR * sR), 1 / (sR * sR), 1 / (sR * sR),
        1 / (sT * sT), 1 / (sT * sT), 1 / (sT * sT)],
      used, rms,
    });
  }
  // 回环边
  for (const L of o.loops ?? []) {
    if (!(L.i >= 0 && L.j >= 0 && L.i < nodes.length && L.j < nodes.length)) continue;
    if (Math.abs(L.i - L.j) <= 1) continue;             // 相邻就当普通边，别重复
    const Z = L.Z ?? { R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t: [0, 0, 0] };
    const rms = L.rms ?? 0.02;
    const sT = st0 + rms;
    const sR = sr0 + rms / arm;
    edges.push({
      i: L.i, j: L.j, kind: 'loop', Z,
      omega: L.omega ?? [1 / (sR * sR), 1 / (sR * sR), 1 / (sR * sR),
        1 / (sT * sT), 1 / (sT * sT), 1 / (sT * sT)],
      used: L.used ?? null, rms,
    });
  }
  return { nodes, edges, usedMed };
}

/** 一条边的**残差**（见文件头的公式）。 */
export function edgeResidual(Ti, Tj, Z) {
  const RiT = tr3(Ti.R);
  const RA = mul3(RiT, Tj.R);
  const tA = mv3(RiT, sub3(Tj.t, Ti.t));
  const ZT = tr3(Z.R);
  const Rd = mul3(ZT, RA);
  const td = mv3(ZT, sub3(tA, Z.t));
  const w = logSO3(Rd);
  return [w[0], w[1], w[2], td[0], td[1], td[2]];
}

/** 增量 retraction：世界系左乘（见文件头）。 */
function retract(T, d) {
  const R = mul3(expSO3([d[0], d[1], d[2]]), T.R);
  return { R, t: [T.t[0] + d[3], T.t[1] + d[4], T.t[2] + d[5]] };
}

/**
 * 数值雅可比：`J[k][a] = ∂r_k/∂δ_a`（前向差分）。
 * 为什么不用解析式，见文件头那个 det = −1 的坑。
 *
 * @returns {[number[][], number[][]]} `[Ji, Jj]`（各 6×6）
 */
function edgeJacobian(Ti, Tj, Z, eps = 1e-6) {
  const r0 = edgeResidual(Ti, Tj, Z);
  const Ji = [[], [], [], [], [], []];
  const Jj = [[], [], [], [], [], []];
  const d = [0, 0, 0, 0, 0, 0];
  for (let a = 0; a < 6; a++) {
    d[a] = eps;
    const ri = edgeResidual(retract(Ti, d), Tj, Z);
    const rj = edgeResidual(Ti, retract(Tj, d), Z);
    d[a] = 0;
    for (let k = 0; k < 6; k++) {
      Ji[k][a] = (ri[k] - r0[k]) / eps;
      Jj[k][a] = (rj[k] - r0[k]) / eps;
    }
  }
  return [Ji, Jj];
}

/**
 * 稠密 **Cholesky** 解对称正定系统 `A x = b`（原地分解成下三角，行主序）。
 *
 * 🔴 这里踩过一次：先写的 LDLᵀ 少乘了 `D[k]`（`d -= L[j][k]²·D[k]` 写成了 `L[j][k]²`），
 *    分解出来的不是 A 的分解，**代价反而涨了 300 倍而序列看起来"跑完了"**。
 *    换成 Cholesky（没有 D 这一层，少一个能写错的地方），并且加阻尼保证正定。
 */
function cholSolve(A, b, n) {
  for (let j = 0; j < n; j++) {
    let d = A[j * n + j];
    for (let k = 0; k < j; k++) d -= A[j * n + k] * A[j * n + k];
    if (!(d > 1e-12)) d = 1e-12;                    // 退化方向兜底
    d = Math.sqrt(d);
    A[j * n + j] = d;
    for (let i = j + 1; i < n; i++) {
      let s = A[i * n + j];
      for (let k = 0; k < j; k++) s -= A[i * n + k] * A[j * n + k];
      A[i * n + j] = s / d;
    }
  }
  // 前代 L y = b
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = b[i];
    for (let k = 0; k < i; k++) s -= A[i * n + k] * y[k];
    y[i] = s / A[i * n + i];
  }
  // 回代 Lᵀ x = y
  for (let i = n - 1; i >= 0; i--) {
    let s = y[i];
    for (let k = i + 1; k < n; k++) s -= A[k * n + i] * y[k];
    y[i] = s / A[i * n + i];
  }
  return y;
}

/**
 * **关门误差均摊**（优化前的初始化，一次就够）。
 *
 * ## 为什么必须要这一步（实测，不加就是"门关了但路歪了"）
 *
 * `trajopen` 的 VO 漂移是 30°/56 m：每步少转 0.3°，累积成 -30° 和 6.5 m。
 * 直接上 LM，它会找一个**局部极小** —— 端点确实回到原点了（0.23 m / 0.2°），
 * 代价也降了，但**误差被挤到中途**：第 25 帧的 yaw 从 177° 变成 123°（错了 57°），
 * 位置误差从 0.83 m 涨到 3.1 m。真实值是一条**均匀**的斜坡，均匀分摊才是最优，
 * 但那是非线性问题的另一个盆地，从原始初值出发够不到。
 *
 * 所以先把"回环两端应当重合"这件事**按弧长线性插值**摊到中间节点上，
 * 再让 LM 去修残差。这一步只用回环边本身的信息（不含任何真值），
 * 也不是"替代优化"——它给的是一个好初值。
 *
 * @param {{nodes:Array<object>, edges:Array<object>}} graph
 * @returns {number} 摊了几段
 */
export function spreadClosureError(graph) {
  const loops = graph.edges.filter((e) => e.kind === 'loop').sort((a, b) => a.j - b.j);
  if (!loops.length) return 0;
  const { nodes } = graph;
  let n = 0, from = loops[0].i;
  for (const L of loops) {
    const a = from, b = L.j;
    if (!(b > a + 1)) { from = b; continue; }
    const target = comp(nodes[L.i], L.Z);
    const Pb = nodes[b];
    const d = sub3(target.t, Pb.t);
    const drot = logSO3(mul3(target.R, tr3(Pb.R)));       // exp(drot)·R_b = R_target
    for (let k = a; k <= b; k++) {
      const t = (k - a) / (b - a);
      if (t === 0) continue;
      const P = nodes[k];
      nodes[k] = {
        R: orthonormalize(mul3(expSO3([drot[0] * t, drot[1] * t, drot[2] * t]), P.R)),
        t: [P.t[0] + d[0] * t, P.t[1] + d[1] * t, P.t[2] + d[2] * t],
      };
    }
    from = b;
    n++;
  }
  return n;
}

/** 全图代价（只用信息矩阵加权的平方和，单位混着 rad/m，只用来判收敛）。 */
export function graphCost(graph) {
  let c = 0;
  for (const e of graph.edges) {
    const r = edgeResidual(graph.nodes[e.i], graph.nodes[e.j], e.Z);
    for (let k = 0; k < 6; k++) c += e.omega[k] * r[k] * r[k];
  }
  return c;
}

/**
 * Levenberg–Marquardt（固定节点 0）。
 *
 * ## 三个必须有、少一个就会发散的东西（都是实测撞出来的）
 *
 * 1. **数值雅可比**（见文件头 det = −1 那一段）。
 * 2. **步长夹紧**：同 `vo.mjs::icpPointToPlane` 那条教训。图里存在"整圈一起绕竖直轴
 *    转"这种**二阶很软**的方向（`vᵀHv/|v|²` 只有 61，而普通方向 3620），
 *    一阶步能给出 **5.8 rad（337°）** 的旋转 —— 二次模型早就不成立了。
 * 3. **接受/回退（LM）**：步长不合物理就把步子减半重试，代价不降就退回、加阻尼。
 *    只调 λ 而不拒绝坏步，"代价涨 300 倍、序列照样跑完"就是这么来的。
 *
 * @param {{nodes:Array<object>, edges:Array<object>}} graph  `buildPoseGraph` 的结果（**就地改 nodes**）
 * @param {object} [o]
 * @param {number} [o.iters=10]
 * @param {number} [o.lambda=1e-6]        初始阻尼（× 节点块均值对角）
 * @param {number} [o.maxRotStep=0.35]    单次迭代单节点最大转角（rad ≈ 20°）
 * @param {number} [o.maxTransStep=0.6]   单次迭代单节点最大位移（m）
 * @param {number} [o.fixed=0]            固定节点
 * @param {number} [o.verbose=0]          1 = 每轮一行
 * @returns {{poses:Array<object>, iters:number, cost0:number, cost:number, hist:number[],
 *            loopBefore:number, loopAfter:number, rejected:number}}
 */
export function optimizePoseGraph(graph, o = {}) {
  const iters = o.iters ?? 10;
  const fixed = o.fixed ?? 0;
  const maxRot = o.maxRotStep ?? 0.35;
  const maxTrans = o.maxTransStep ?? 0.6;
  const { nodes, edges } = graph;
  const N = nodes.length;
  if (N < 2) return { poses: nodes, iters: 0, cost0: 0, cost: 0, hist: [], loopBefore: 0, loopAfter: 0, rejected: 0 };

  const loopErr = () => {
    let worst = 0;
    for (const e of edges) {
      if (e.kind !== 'loop') continue;
      const r = edgeResidual(nodes[e.i], nodes[e.j], e.Z);
      worst = Math.max(worst, Math.hypot(r[3], r[4], r[5]));
    }
    return worst;
  };
  const loopBefore = loopErr();
  // 先摊一遍关门误差（见 spreadClosureError 的注释：不摊就会落进"门关了路歪了"的盆地）
  const spread = o.spread === false ? 0 : spreadClosureError(graph);
  const cost0 = graphCost(graph);
  const hist = [cost0];

  const dim = 6 * N;
  let lam = o.lambda ?? 1e-6;
  let rejected = 0;
  let done = 0;

  /** 快照/回滚（只备份 R 的引用和 t 的拷贝：R 是新建矩阵，不会被就地改） */
  const snap = () => nodes.map((T) => ({ R: T.R, t: T.t.slice() }));
  const restore = (s) => { for (let n = 0; n < N; n++) { nodes[n].R = s[n].R; nodes[n].t = s[n].t; } };
  const apply = (dx, k) => {
    for (let n = 0; n < N; n++) {
      if (n === fixed) continue;
      const dw = [dx[6 * n] * k, dx[6 * n + 1] * k, dx[6 * n + 2] * k];
      const dt = [dx[6 * n + 3] * k, dx[6 * n + 4] * k, dx[6 * n + 5] * k];
      nodes[n] = {
        R: orthonormalize(mul3(expSO3(dw), nodes[n].R)),
        t: [nodes[n].t[0] + dt[0], nodes[n].t[1] + dt[1], nodes[n].t[2] + dt[2]],
      };
    }
  };

  for (let it = 0; it < iters; it++) {
    const H = new Float64Array(dim * dim);
    const b = new Float64Array(dim);
    let cost = 0;

    for (const e of edges) {
      const r = edgeResidual(nodes[e.i], nodes[e.j], e.Z);
      const [Ji, Jj] = edgeJacobian(nodes[e.i], nodes[e.j], e.Z);
      const bi = 6 * e.i, bj = 6 * e.j;
      for (let a = 0; a < 6; a++) {
        const w = e.omega[a];
        if (w === 0) continue;
        const ra = r[a];
        cost += w * ra * ra;
        const wa = w * ra;
        for (let k = 0; k < 6; k++) {
          b[bi + k] += Ji[k][a] * wa;
          b[bj + k] += Jj[k][a] * wa;
        }
        // 四个块：ii / ij / ji / jj（每块 6×6）
        for (let k = 0; k < 6; k++) {
          const jik = Ji[k][a], jjk = Jj[k][a];
          for (let l = 0; l < 6; l++) {
            H[(bi + k) * dim + bi + l] += w * jik * Ji[l][a];
            H[(bi + k) * dim + bj + l] += w * jik * Jj[l][a];
            H[(bj + k) * dim + bi + l] += w * jjk * Ji[l][a];
            H[(bj + k) * dim + bj + l] += w * jjk * Jj[l][a];
          }
        }
      }
    }

    // 阻尼（Marquardt：按各分量自身的对角缩放，旋转/平移量纲不至于互相压）
    for (let n = 0; n < N; n++) {
      for (let k = 0; k < 6; k++) {
        const idx = (6 * n + k) * dim + 6 * n + k;
        H[idx] += lam * (H[idx] + 1e-6);
      }
    }
    // 固定节点
    if (fixed >= 0) {
      for (let k = 0; k < 6; k++) {
        const idx = 6 * fixed + k;
        for (let l = 0; l < dim; l++) { H[idx * dim + l] = 0; H[l * dim + idx] = 0; }
        H[idx * dim + idx] = 1;
        b[idx] = 0;
      }
    }

    const neg = new Float64Array(dim);
    for (let k = 0; k < dim; k++) neg[k] = -b[k];
    const dx = cholSolve(H, neg, dim);
    if (!dx) break;

    // 步长夹紧（每个节点分别夹，防止一个软方向把整张图甩出去）
    let clamped = 0;
    for (let n = 0; n < N; n++) {
      if (n === fixed) continue;
      const wn = Math.hypot(dx[6 * n], dx[6 * n + 1], dx[6 * n + 2]);
      if (wn > maxRot) { const k = maxRot / wn; for (let c = 0; c < 3; c++) dx[6 * n + c] *= k; clamped++; }
      const tn = Math.hypot(dx[6 * n + 3], dx[6 * n + 4], dx[6 * n + 5]);
      if (tn > maxTrans) { const k = maxTrans / tn; for (let c = 3; c < 6; c++) dx[6 * n + c] *= k; clamped++; }
    }

    // 接受/回退：先沿方向回溯（步长减半），全失败就把阻尼 ×10 重新解一次
    const s = snap();
    let accepted = false;
    let c = cost;
    let kUsed = 0;
    for (let ls = 0; ls < 8; ls++) {
      const k = Math.pow(0.5, ls);
      apply(dx, k);
      c = graphCost(graph);
      if (c < cost * (1 - 1e-9)) { accepted = true; kUsed = k; break; }
      restore(s);
    }
    if (!accepted) {
      restore(s);
      rejected++;
      lam *= 10;
      if (o.verbose) console.log(`    PGO ${it + 1}: 退（λ→${lam.toExponential(1)}）`);
      if (lam > 1e4 || rejected > 6) break;
      it--;                       // 不算一次成功迭代
      continue;
    }
    done++;
    hist.push(c);
    if (o.verbose) {
      console.log(`    PGO ${it + 1}: cost ${c.toExponential(3)}（${cost.toExponential(3)}）步 ×${kUsed}`
        + ` 夹紧 ${clamped} 回环 ${loopErr().toFixed(3)} m`);
    }
    lam = Math.max(1e-9, lam * (kUsed < 1 ? 4 : 0.4));
    if (Math.abs(cost - c) < 1e-9 * cost) break;
  }

  return {
    poses: nodes, iters: done, cost0, cost: hist[hist.length - 1], hist,
    loopBefore, loopAfter: loopErr(), rejected, spread,
  };
}
