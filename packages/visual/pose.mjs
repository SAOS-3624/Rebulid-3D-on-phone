/**
 * mc/pose.mjs — 把"精确 /tp 位姿"弄脏成一个**像 VIO/SLAM 出来**的位姿。
 *
 * ## 为什么必须单独一层
 *
 * MC 里位姿是 RCON 给的精确值，误差 0。现实里位姿来自 VIO/SLAM：
 * 漂移会沿轨迹累积，几米之外就有 1° 级的角度误差。上游交接写了两遍
 * "位姿必须弄脏"，一直没做 —— 于是之前所有数字都建立在"位姿完美"这个前提上，
 * **这恰好是现实里最不可能成立的那一条**。
 *
 * 脏化不能写进数据集：数据集要保持"真值"，脏化是**运行时可选的扰动**，
 * 这样才能同一批帧在不同噪声档下反复评。所以这里只做纯函数：
 * 输入真位姿，输出脏位姿，同一 seed 完全可复现。
 *
 * ## 误差模型（三段，对应真实系统的三个失效来源）
 *
 * | 段 | 参数 | 物理含义 |
 * |---|---|---|
 * | 常值偏置 | `yawBias` / `pitchBias` | 标定残差 / 初始对准误差（整段轨迹同一个错） |
 * | 累积漂移 | `yawPerM` / `scalePct` | 陀螺零偏（每米累积角度）、尺度不可观（速度尺度错） |
 * | 随机游走 | `yawStep` / `posStepPct` | 每帧估计噪声沿轨迹积分；`step` 是这一帧走了多远 |
 * | 独立抖动 | `jitterDeg` / `jitterM` | 估计器噪声底，**帧与帧不相关**（最伤双目） |
 *
 * 🔴 **随机游走必须是"按抓帧时间顺序"的**，不是按视角下标。一个视角的 a/b/c
 * 是同一秒内拍的，真实 SLAM 在这三帧上的误差高度相关 —— 独立同分布会把
 * 双目基线误差放大成完全不真实的量级。这里的顺序就是 `meta.frames` 的写入顺序。
 *
 * 🔴 **没有 roll**。`basisOf(yaw,pitch)` 这套相机模型本身没有滚转自由度，
 * 所以这里也不能给。真实手持相机会有 1~5° 的 roll —— 这条缺口记在文档里，
 * 别假装量过了。
 */

/** 正态分布（Box–Muller），用外部给的可复现随机源。 */
function gauss(rnd) {
  let u = 0, v = 0;
  while (u === 0) u = rnd();
  while (v === 0) v = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** 确定性随机数（和 `mcroom.mjs::mulberry32` 同一个实现，避免两套口径）。 */
export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 噪声档：全部默认 0 = 不动。 */
export const POSE_SPEC_DEFAULTS = Object.freeze({
  yawBias: 0,        // deg，整段轨迹同一个朝向偏差
  pitchBias: 0,      // deg
  yawPerM: 0,        // deg/m，陀螺零偏（每走一米累积多少度）
  scalePct: 0,       // %，平移尺度误差（1% = 每走 1 m 误差 1 cm）
  yawStep: 0,        // deg/帧，yaw 随机游走步长（1σ）
  pitchStep: 0,      // deg/帧
  posStepPct: 0,     // %，位置随机游走步长 = 该帧位移 × 这个百分比
  posStepM: 0,       // m，同上但用绝对值（帧几乎没动时用它）
  jitterDeg: 0,      // deg，独立抖动（帧间不相关）
  jitterM: 0,        // m
  /**
   * 🔴 **空间相关**的漂移场（这一项最像真的 VIO 失效）。
   *
   * 上面那些"逐帧随机游走"在本数据集上有一个失真：这条轨迹是**传送**的
   * （35 个视角在房间里跳来跳去，总路程 145 m），真实机器人是连续走的。
   * 逐帧独立噪声在传送轨迹上变成"相邻视角毫不相关"，而真实漂移是
   * **空间上连续**的：同一个地方拍的两张，误差几乎一样；走远了才慢慢偏开。
   *
   * 所以再加一个低频谱场：`err(p) = A·sin(k·p + φ)` 的三轴求和。
   * `fieldWave` 是"漂一个来回的空间波长"（米）。波长越长越像"整张地图被拉歪"，
   * 越短越像"局部抖动"。
   */
  fieldDeg: 0,       // deg，角度漂移场振幅
  fieldM: 0,         // m，位置漂移场振幅
  fieldWave: 12,     // m，空间波长
  seed: 20261201,
});

/** `"yawBias=1,posStepPct=5"` → 对象。命令行用。`none` / `clean` / 空 = 不动。 */
export function parsePoseSpec(str) {
  const o = { ...POSE_SPEC_DEFAULTS };
  const s = String(str ?? '').trim();
  if (!s || s === 'none' || s === 'clean' || s === '0') return o;
  for (const kv of s.split(',')) {
    const [k, v] = kv.split('=').map((t) => t.trim());
    if (!k) continue;
    if (!(k in o)) throw new Error(`未知的位姿噪声参数：${k}（可用：${Object.keys(o).join(' ')}）`);
    o[k] = Number(v);
    if (!Number.isFinite(o[k])) throw new Error(`参数 ${k} 不是数：${v}`);
  }
  return o;
}

/** 档位是否有任何扰动（全 0 = 精确位姿，可以用来确认"脏化确实是 no-op"）。 */
export function isClean(spec) {
  // `seed` / `fieldWave` 是"旋钮的形状"，不是幅度 —— 它们有值不代表位姿被动过
  return !Object.entries(POSE_SPEC_DEFAULTS)
    .some(([k]) => k !== 'seed' && k !== 'fieldWave' && spec[k]);
}

/**
 * 按抓帧顺序脏化一串帧。
 *
 * @param {Array<{id:string,pos:number[],yaw:number,pitch:number}>} frames 时间顺序
 * @param {object} [spec] 见 `POSE_SPEC_DEFAULTS`
 * @returns {Map<string,{pos:number[],yaw:number,pitch:number}>}
 */
export function driftPoses(frames, spec = {}) {
  const s = { ...POSE_SPEC_DEFAULTS, ...spec };
  const rnd = mulberry32(s.seed >>> 0);

  // 轨迹原点取第一帧：尺度误差和漂移都相对它算 —— 等价于"SLAM 把第一帧当原点"。
  const p0 = frames.length ? frames[0].pos : [0, 0, 0];
  let travelled = 0;
  let yawErr = 0, pitchErr = 0;
  const pErr = [0, 0, 0];
  const out = new Map();

  // 空间相关漂移场：每轴 3 个平面波，方向/相位/频率确定性随机
  const k0 = (2 * Math.PI) / Math.max(1, s.fieldWave);
  const waves = [];
  const useField = s.fieldDeg || s.fieldM;
  if (useField) {
    for (let axis = 0; axis < 3; axis++) {
      for (let j = 0; j < 3; j++) {
        const th = rnd() * Math.PI * 2, ph = rnd() * Math.PI * 2;
        // 频率在 [0.7, 1.6] 之间散开，避免三波同相
        const kk = k0 * (0.7 + 0.9 * rnd());
        waves.push({
          axis, j,
          k: [kk * Math.cos(th), kk * Math.sin(th) * 0.35, kk * Math.sin(th)],
          ph,
        });
      }
    }
  }
  /** 归一化（三个波和的最大幅度 ≈ 3，除一下让振幅就是参数值） */
  const field = (p, axis) => {
    let v = 0;
    for (const w of waves) {
      if (w.axis !== axis) continue;
      v += Math.sin(w.k[0] * p[0] + w.k[1] * p[1] + w.k[2] * p[2] + w.ph);
    }
    return v / 3;
  };

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (i > 0) {
      const q = frames[i - 1].pos;
      const step = Math.hypot(f.pos[0] - q[0], f.pos[1] - q[1], f.pos[2] - q[2]);
      travelled += step;
      const sp = s.posStepPct / 100 * step + s.posStepM;
      for (let k = 0; k < 3; k++) pErr[k] += gauss(rnd) * sp;
      yawErr += gauss(rnd) * s.yawStep;
      pitchErr += gauss(rnd) * s.pitchStep;
    }
    // 尺度误差：把"相对原点的位移"整体放大/缩小（速度尺度错就是这么表现的）
    const sc = 1 + s.scalePct / 100;
    const pos = [
      p0[0] + (f.pos[0] - p0[0]) * sc + pErr[0] + gauss(rnd) * s.jitterM,
      p0[1] + (f.pos[1] - p0[1]) * sc + pErr[1] + gauss(rnd) * s.jitterM,
      p0[2] + (f.pos[2] - p0[2]) * sc + pErr[2] + gauss(rnd) * s.jitterM,
    ];
    if (useField) {
      for (let k = 0; k < 3; k++) pos[k] += s.fieldM * field(f.pos, k);
    }
    out.set(f.id, {
      pos,
      yaw: f.yaw + s.yawBias + s.yawPerM * travelled + yawErr + gauss(rnd) * s.jitterDeg
        + (useField ? s.fieldDeg * field(f.pos, 0) : 0),
      pitch: f.pitch + s.pitchBias + pitchErr + gauss(rnd) * s.jitterDeg
        + (useField ? s.fieldDeg * field(f.pos, 1) : 0),
    });
  }
  return out;
}

/** 轨迹统计，用来把参数表翻译成人话（"这档总共漂了多少 / 最大错多少"）。 */
export function driftStats(frames, posed) {
  let maxYaw = 0, maxPos = 0, sumYaw = 0, sumPos = 0, travelled = 0;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (i > 0) {
      const q = frames[i - 1].pos;
      travelled += Math.hypot(f.pos[0] - q[0], f.pos[1] - q[1], f.pos[2] - q[2]);
    }
    const e = posed.get(f.id);
    if (!e) continue;
    let dy = e.yaw - f.yaw;
    dy = ((dy + 540) % 360) - 180;
    const dp = Math.hypot(e.pos[0] - f.pos[0], e.pos[1] - f.pos[1], e.pos[2] - f.pos[2]);
    maxYaw = Math.max(maxYaw, Math.abs(dy));
    maxPos = Math.max(maxPos, dp);
    sumYaw += Math.abs(dy); sumPos += dp;
  }
  const n = frames.length || 1;
  return {
    maxYawDeg: +maxYaw.toFixed(3), maxPosM: +maxPos.toFixed(4),
    meanYawDeg: +(sumYaw / n).toFixed(3), meanPosM: +(sumPos / n).toFixed(4),
    travelledM: +travelled.toFixed(2),
  };
}

// ───────────────────────────────────────────────────────────────────────────
// 刚体/相似变换拟合（Umeyama 1991）
// ───────────────────────────────────────────────────────────────────────────

/** 3×3 行列式。 */
function det3(m) {
  return m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
    - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
    + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
}

/**
 * Umeyama：求相似变换 `y ≈ s·R·x + t`，最小化 Σ|y − (sRx+t)|²。
 *
 * 这里只需要 3×3 的 SVD，用 Jacobi 双对角化太啰嗦 —— 直接用
 * **特征分解 AᵀA** 求右奇异向量，再用 Householder 补左奇异向量。
 * 3×3 的手写 SVD 容易写错，所以下面走一条更笨但不会错的路：
 * 用 [x y z] 的协方差矩阵特征分解 + 符号判定（det 为负时翻最弱那个方向）。
 *
 * @param {number[][]} X n 个 [x,y,z]（源，脏的）
 * @param {number[][]} Y n 个 [x,y,z]（目标，真的）
 * @returns {{R:number[][], t:number[], s:number, rms:number}}
 */
export function umeyama(X, Y) {
  const n = Math.min(X.length, Y.length);
  if (n < 3) throw new Error('Umeyama 至少要 3 个点');
  const mx = [0, 0, 0], my = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { mx[k] += X[i][k]; my[k] += Y[i][k]; }
  for (let k = 0; k < 3; k++) { mx[k] /= n; my[k] /= n; }

  // 协方差 H = Σ (y_i − ȳ)(x_i − x̄)ᵀ
  const H = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  let varX = 0;
  for (let i = 0; i < n; i++) {
    const x = [X[i][0] - mx[0], X[i][1] - mx[1], X[i][2] - mx[2]];
    const y = [Y[i][0] - my[0], Y[i][1] - my[1], Y[i][2] - my[2]];
    for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) H[a][b] += y[a] * x[b];
    varX += x[0] * x[0] + x[1] * x[1] + x[2] * x[2];
  }
  for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) H[a][b] /= n;
  varX /= n;

  // H = U S Vᵀ，用 HᵀH 的特征分解拿 V，再 U = H V S⁻¹
  const HtH = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) {
    let s = 0;
    for (let k = 0; k < 3; k++) s += H[k][a] * H[k][b];
    HtH[a][b] = s;
  }
  const { vals, vecs } = eigSym3(HtH);
  // 特征值降序
  const ord = [0, 1, 2].sort((a, b) => vals[b] - vals[a]);
  const V = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) V[r][c] = vecs[r][ord[c]];
  const sv = [Math.sqrt(Math.max(0, vals[ord[0]])), Math.sqrt(Math.max(0, vals[ord[1]])), Math.sqrt(Math.max(0, vals[ord[2]]))];

  // U = H V S⁻¹
  const U = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let c = 0; c < 3; c++) {
    const inv = sv[c] > 1e-12 ? 1 / sv[c] : 0;
    for (let r = 0; r < 3; r++) {
      let s = 0;
      for (let k = 0; k < 3; k++) s += H[r][k] * V[k][c];
      U[r][c] = s * inv;
    }
  }
  // 反射修正（保证 R 是纯旋转）
  const R = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const S = [1, 1, 1];
  const UVt = mul3(U, transpose3(V));
  if (det3(UVt) < 0) S[2] = -1;
  for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) {
    let s = 0;
    for (let k = 0; k < 3; k++) s += U[a][k] * S[k] * V[b][k];
    R[a][b] = s;
  }
  // 尺度 = tr(S·Σ)/σ_x²
  const tr = sv[0] * S[0] + sv[1] * S[1] + sv[2] * S[2];
  const s = varX > 1e-12 ? tr / varX : 1;

  const t = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    let r = 0;
    for (let j = 0; j < 3; j++) r += R[k][j] * mx[j];
    t[k] = my[k] - s * r;
  }
  // 残差
  let e = 0;
  for (let i = 0; i < n; i++) {
    const p = applySim({ R, t, s }, X[i]);
    e += (p[0] - Y[i][0]) ** 2 + (p[1] - Y[i][1]) ** 2 + (p[2] - Y[i][2]) ** 2;
  }
  return { R, t, s, rms: Math.sqrt(e / n) };
}

export function applySim(T, p) {
  const q = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    let r = 0;
    for (let j = 0; j < 3; j++) r += T.R[k][j] * p[j];
    q[k] = T.s * r + T.t[k];
  }
  return q;
}

export function transpose3(m) {
  return [[m[0][0], m[1][0], m[2][0]], [m[0][1], m[1][1], m[2][1]], [m[0][2], m[1][2], m[2][2]]];
}

/**
 * 用**位姿（位置 + 朝向）**拟合一个 "yaw + 缩放 + 平移" 的对齐变换。
 *
 * 为什么不能用 3D Umeyama：相机位姿是一个"近似共面"的点集（视角都在同一层楼面上），
 * 3×3 协方差的最小奇异值接近 0，第三条轴在数学上不可观，拟合会把竖直方向随便转
 * —— 实测搬出来比不对齐还差（3.2 cm → 18.3 cm）。
 *
 * 为什么不能只用位置：**纯朝向误差完全不影响相机位置**（`yawBias=3` 时位置一字不动），
 * 位置拟合会得出"误差为 0"的荒谬结论，然后把一个歪了 3° 的地图判成完美。
 * 所以 yaw 必须**从朝向里读**，尺度和平移从位置里读。
 *
 * 这正是地面机器人的做法：竖向靠重力对齐，水平面里只有 yaw / 尺度 / 平移三个自由度。
 *
 * @param {Array<{pos:number[],yaw:number}>} est 估计（脏的）
 * @param {Array<{pos:number[],yaw:number}>} tru 真实
 */
export function fitAlign2D(est, tru) {
  const n = Math.min(est.length, tru.length);
  if (n < 3) throw new Error('对齐至少要 3 个位姿');
  // yaw 偏差的圆均值
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) {
    let d = (tru[i].yaw - est[i].yaw) * Math.PI / 180;
    sx += Math.cos(d); sy += Math.sin(d);
  }
  const dyaw = Math.atan2(sy, sx);
  const c = Math.cos(dyaw), s0 = Math.sin(dyaw);
  // 质心
  let ex = 0, ez = 0, ey = 0, tx = 0, tz = 0, ty = 0;
  for (let i = 0; i < n; i++) {
    ex += est[i].pos[0]; ey += est[i].pos[1]; ez += est[i].pos[2];
    tx += tru[i].pos[0]; ty += tru[i].pos[1]; tz += tru[i].pos[2];
  }
  ex /= n; ey /= n; ez /= n; tx /= n; ty /= n; tz /= n;
  // 尺度：把 est 绕质心转完之后，两个点云的 RMS 半径之比
  let re = 0, rt = 0;
  for (let i = 0; i < n; i++) {
    re += (est[i].pos[0] - ex) ** 2 + (est[i].pos[2] - ez) ** 2;
  }
  for (let i = 0; i < n; i++) {
    rt += (tru[i].pos[0] - tx) ** 2 + (tru[i].pos[2] - tz) ** 2;
  }
  const scale = re > 1e-9 ? Math.sqrt(rt / re) : 1;
  const dy = ty - ey;
  let e = 0;
  for (let i = 0; i < n; i++) {
    const px = scale * (c * (est[i].pos[0] - ex) - s0 * (est[i].pos[2] - ez)) + tx;
    const pz = scale * (s0 * (est[i].pos[0] - ex) + c * (est[i].pos[2] - ez)) + tz;
    e += (px - tru[i].pos[0]) ** 2 + (pz - tru[i].pos[2]) ** 2;
  }
  return {
    scale, yawDeg: dyaw * 180 / Math.PI, shift: [tx, ty, tz],
    apply: (p) => [
      scale * (c * (p[0] - ex) - s0 * (p[2] - ez)) + tx,
      p[1] + dy,
      scale * (s0 * (p[0] - ex) + c * (p[2] - ez)) + tz,
    ],
    rms: Math.sqrt(e / n),
  };
}

/**
 * **只拟合 yaw + 缩放 + 平移**（2D 相似变换 + 一个 y 偏移）。
 *
 * 为什么不直接用上面的 3D Umeyama：我们的相机位姿是一个"近似共面"的点集
 * （35 个视角都在同一层楼面上），3×3 协方差的最小奇异值接近 0 —— 第三条轴
 * 在数学上不可观，拟合会把竖直方向**随便转**，搬出来的地图比不对齐还差
 * （实测 3.2 cm → 18.3 cm）。真实的地面机器人重定位也是这么做的：
 * 用重力对齐竖向，只在水平面上求 yaw/尺度/平移。
 */
export function fitSimilarity2D(X, Y) {
  const n = Math.min(X.length, Y.length);
  if (n < 3) throw new Error('2D 相似变换至少要 3 个点');
  let mx = 0, mz = 0, my = 0, nx = 0, nz = 0, ny = 0;
  for (let i = 0; i < n; i++) {
    mx += X[i][0]; mz += X[i][2]; my += X[i][1];
    nx += Y[i][0]; nz += Y[i][2]; ny += Y[i][1];
  }
  mx /= n; mz /= n; my /= n; nx /= n; nz /= n; ny /= n;
  // 复数形式的最小二乘：Σ (y_j - ȳ) = a·Σ (x_j - x̄)  （a 为复数，含旋转与尺度）
  let sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const xr = X[i][0] - mx, xz = X[i][2] - mz;
    const yr = Y[i][0] - nx, yz = Y[i][2] - nz;
    // conj(x) * y，实部/虚部
    sxx += xr * yr + xz * yz;
    syy += xr * yz - xz * yr;
  }
  let norm = 0;
  for (let i = 0; i < n; i++) {
    const xr = X[i][0] - mx, xz = X[i][2] - mz;
    norm += xr * xr + xz * xz;
  }
  const aRe = norm > 1e-12 ? sxx / norm : 1;
  const aIm = norm > 1e-12 ? syy / norm : 0;
  const s = Math.hypot(aRe, aIm);
  const th = Math.atan2(aIm, aRe);
  const c = Math.cos(th), sn = Math.sin(th);
  // x' = s·(c·xr − sn·xz) + nx ；z' = s·(sn·xr + c·xz) + nz
  const t = [nx - s * (c * mx - sn * mz), ny - my, nz - s * (sn * mx + c * mz)];
  let e = 0;
  for (let i = 0; i < n; i++) {
    const xr = X[i][0] - mx, xz = X[i][2] - mz;
    const px = s * (c * xr - sn * xz) + nx;
    const pz = s * (sn * xr + c * xz) + nz;
    const py = Y[i][1];
    e += (px - Y[i][0]) ** 2 + (pz - Y[i][2]) ** 2 + (py - Y[i][1]) ** 2;
    void py;
  }
  return {
    s, yawDeg: (th * 180) / Math.PI,
    apply: (p) => {
      const xr = p[0] - mx, xz = p[2] - mz;
      return [s * (c * xr - sn * xz) + nx, p[1] + t[1], s * (sn * xr + c * xz) + nz];
    },
    rms: Math.sqrt(e / n),
    t,
  };
}

export function mul3(a, b) {
  const o = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    let s = 0;
    for (let k = 0; k < 3; k++) s += a[i][k] * b[k][j];
    o[i][j] = s;
  }
  return o;
}

/**
 * 3×3 对称矩阵特征分解（循环 Jacobi，稳定且短）。
 * @returns {{vals:number[], vecs:number[][]}} vecs[行][列]
 */
export function eigSym3(A) {
  const a = [[A[0][0], A[0][1], A[0][2]], [A[1][0], A[1][1], A[1][2]], [A[2][0], A[2][1], A[2][2]]];
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 32; sweep++) {
    let off = 0;
    for (let p = 0; p < 3; p++) for (let q = p + 1; q < 3; q++) off += a[p][q] * a[p][q];
    if (off < 1e-20) break;
    for (let p = 0; p < 3; p++) for (let q = p + 1; q < 3; q++) {
      if (Math.abs(a[p][q]) < 1e-18) continue;
      const th = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) {
        const akp = a[k][p], akq = a[k][q];
        a[k][p] = c * akp - s * akq;
        a[k][q] = s * akp + c * akq;
      }
      for (let k = 0; k < 3; k++) {
        const apk = a[p][k], aqk = a[q][k];
        a[p][k] = c * apk - s * aqk;
        a[q][k] = s * apk + c * aqk;
      }
      for (let k = 0; k < 3; k++) {
        const vkp = v[k][p], vkq = v[k][q];
        v[k][p] = c * vkp - s * vkq;
        v[k][q] = s * vkp + c * vkq;
      }
    }
  }
  return { vals: [a[0][0], a[1][1], a[2][2]], vecs: v };
}

/**
 * 位姿 → 3×3 旋转矩阵，**列**是相机三轴在世界里的方向 `[right up fwd]`。
 *
 * 和 `packages/visual/scene/depth.js::basisOf` 同一个约定（别自己另发明一套）：
 * `fwd = (-sy·cp, -sp, cy·cp)`、`right = (-cy, 0, -sy)`、`up = right × fwd`。
 */
export function basisMatrix(yawDeg, pitchDeg) {
  const y = (yawDeg * Math.PI) / 180, p = (pitchDeg * Math.PI) / 180;
  const cy = Math.cos(y), sy = Math.sin(y), cp = Math.cos(p), sp = Math.sin(p);
  const fwd = [-sy * cp, -sp, cy * cp];
  const right = [-cy, 0, -sy];
  const up = [
    right[1] * fwd[2] - right[2] * fwd[1],
    right[2] * fwd[0] - right[0] * fwd[2],
    right[0] * fwd[1] - right[1] * fwd[0],
  ];
  // 列 = 轴
  return [[right[0], up[0], fwd[0]], [right[1], up[1], fwd[1]], [right[2], up[2], fwd[2]]];
}

/** 旋转矩阵（列 = [right up fwd]）→ {yaw,pitch}。用来把整流后的朝向写回旧接口。
 *
 * 🔴 **带滚转时这个函数给不出正确的 yaw** —— 它从 `right` 取 yaw，而带 roll 的 right
 * 有 y 分量，`atan2(-right[2],-right[0])` 会系统性偏。要完整的三个角用
 * `scene/depth.js::yprOfBasis`（它从 fwd 取，fwd 不受 roll 影响）。
 * 这个函数保留是为了不破坏旧调用点（那些地方都保证 roll=0）。
 */
export function yawPitchOf(M) {
  const fwd = [M[0][2], M[1][2], M[2][2]];
  const right = [M[0][0], M[1][0], M[2][0]];
  const yaw = Math.atan2(-right[2], -right[0]) * 180 / Math.PI;
  const pitch = -Math.asin(Math.max(-1, Math.min(1, fwd[1]))) * 180 / Math.PI;
  return { yaw, pitch };
}

/**
 * 位姿 → 3×3 旋转矩阵（列 = [right up fwd]），**带滚转**。
 *
 * 与 `scene/depth.js::basisOfYPR` 同一个约定（绕 −fwd 转 roll，`roll=0` 逐位等于
 * `basisMatrix(yaw,pitch)`）。融合层（`tsdf.js:265`）吃 `cam.basis`，所以只要把这里的
 * 结果塞进 `cam.basis` 就行 —— 几何主链一行都不用改。
 */
export function basisMatrixYPR(yawDeg, pitchDeg, rollDeg = 0) {
  const M = basisMatrix(yawDeg, pitchDeg);
  const r = ((rollDeg ?? 0) * Math.PI) / 180;
  if (r === 0) return M;
  const fwd = [M[0][2], M[1][2], M[2][2]];
  const k = [-fwd[0], -fwd[1], -fwd[2]];
  const c = Math.cos(r), s = Math.sin(r);
  const rotCol = (col) => {
    const v = [M[0][col], M[1][col], M[2][col]];
    const cx = k[1] * v[2] - k[2] * v[1];
    const cy = k[2] * v[0] - k[0] * v[2];
    const cz = k[0] * v[1] - k[1] * v[0];
    return [v[0] * c + cx * s, v[1] * c + cy * s, v[2] * c + cz * s];
  };
  const R = rotCol(0), U = rotCol(1);
  return [[R[0], U[0], fwd[0]], [R[1], U[1], fwd[1]], [R[2], U[2], fwd[2]]];
}

// ───────────────────────────────────────────────────────────────────────────
// 包一层"脏位姿的 scene"
// ───────────────────────────────────────────────────────────────────────────

/**
 * 造一个**位姿被弄脏的替身 scene**：`depth/gray/gt/w/h/f` 全部复用原对象，
 * 只有 `frames` 和 `views()` 换成脏位姿。
 *
 * 🔴 **评测必须用原 scene**（`visibleSamples` 要知道"真实上哪些表面被看见过"，
 * 这是数据集的属性，不是运行时的估计）。只有 SGM 和融合走这个替身。
 *
 * @param {object} scene `dataset.loadScene()` 的返回值
 * @param {object} spec  见 `POSE_SPEC_DEFAULTS`
 */
/**
 * **用给定的位姿表**替换场景位姿（`--pose-from vo` 用）。
 *
 * 和 `wrapScenePoses` 的唯一差别：脏位姿不是"造出来的"，是 `vo.mjs` 跑出来的
 * （每一帧的 `{pos,yaw,pitch}`）。其余结构完全一样 —— 这样下游（前端/融合/验收）
 * 一行都不用改。
 *
 * @param {object} scene 干净场景
 * @param {Map<string,{pos:number[],yaw:number,pitch:number}>} byId 帧 id → 位姿
 */
export function wrapSceneFromPoseMap(scene, byId) {
  const noisy = new Map();
  for (const f of scene.frames) {
    const e = byId.get(f.id) ?? f;
    noisy.set(f.id, { ...f, pos: e.pos, yaw: e.yaw, pitch: e.pitch });
  }
  const cam = (id) => {
    const f = noisy.get(id);
    return f ? { pos: f.pos, yaw: f.yaw, pitch: f.pitch, f: scene.f, cx: scene.cx, cy: scene.cy } : null;
  };
  const origViews = scene.views();
  return {
    ...scene,
    frames: [...noisy.values()],
    frame: (id) => noisy.get(id),
    views: () => origViews.map((v) => ({
      view: v.view,
      a: noisy.get(v.a.id),
      b: v.b ? noisy.get(v.b.id) : undefined,
      c: v.c ? noisy.get(v.c.id) : undefined,
      camA: cam(v.a.id),
      camB: v.b ? cam(v.b.id) : null,
      camC: v.c ? cam(v.c.id) : null,
    })),
  };
}

export function wrapScenePoses(scene, spec) {
  const posed = driftPoses(scene.frames, spec);
  const noisy = new Map();
  for (const f of scene.frames) {
    const e = posed.get(f.id);
    noisy.set(f.id, { id: f.id, pos: e.pos, yaw: e.yaw, pitch: e.pitch, offset: f.offset });
  }
  const cam = (id) => {
    const f = noisy.get(id);
    return f ? { pos: f.pos, yaw: f.yaw, pitch: f.pitch, f: scene.f, cx: scene.cx, cy: scene.cy } : null;
  };
  const origViews = scene.views();
  return {
    ...scene,
    poseNoise: spec,
    frames: [...noisy.values()],
    frame: (id) => noisy.get(id),
    views: () => origViews.map((v) => ({
      view: v.view,
      a: noisy.get(v.a.id),
      b: v.b ? noisy.get(v.b.id) : undefined,
      c: v.c ? noisy.get(v.c.id) : undefined,
      camA: cam(v.a.id),
      camB: v.b ? cam(v.b.id) : null,
      camC: v.c ? cam(v.c.id) : null,
    })),
  };
}
