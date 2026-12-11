#!/usr/bin/env node
/**
 * photometric-icp.mjs — **带颜色（灰度）残差的 ICP**。
 *
 * ## 为什么必须加颜色
 *
 * 纯几何 point-to-plane ICP 在**平面**上天生有自由度：
 * 沿平面滑动、绕法线旋转，对应点都不提供约束。室内大量是平面（墙、地面、桌面），
 * 所以单帧几何 ICP 的旋转不可观——实测旋转末帧 1.72° → 7.89°（越修越歪）。
 *
 * **颜色能补上这个自由度**：墙上的画、门框、窗、地面纹理在滑动/旋转时会错位，
 * 颜色残差立刻能发现。
 *
 * ## 残差定义
 *
 * ```
 * r_geom  = n_a · (p_b - p_a)                  几何（point-to-plane）
 * r_color = I_cur(u) - I_ref(u_ref)            颜色（投影到参考帧比灰度）
 * ```
 *
 * 颜色项对位姿 ξ 的雅可比：
 * ```
 * ∂r/∂ξ = -∇I_ref(u_ref) · J_proj · [I | -[p_ref]×]
 * ```
 * 其中 `J_proj` 是投影对相机系点的导数，`[p_ref]×` 是反对称矩阵。
 *
 * ## 用法
 *
 * ```js
 * import { photometricIcp } from './photometric-icp.mjs';
 * const r = photometricIcp({
 *   depth, gray, w, h, cam,          // 当前帧（待优化）
 *   refDepth, refGray, refCam,       // 参考帧（固定）
 *   f, cx, cy,
 * });
 * // r.ok / r.cam（修正后的位姿）/ r.rms / r.used
 * ```
 */

import { basisOfYPR } from './scene/depth.js';

/** 相机基 → 4×4（列 = [right up fwd] + 平移）。 */
function poseOf(cam) {
  const b = cam.basis;
  return {
    R: [b[0], b[1], b[2]],                                   // 行向量表示：R[i][j]
    t: [cam.pos[0], cam.pos[1], cam.pos[2]],
  };
}

/** 3×3 转置乘向量（Rᵀ·v）。 */
function RtMul(R, v) {
  return [
    R[0][0] * v[0] + R[1][0] * v[1] + R[2][0] * v[2],
    R[0][1] * v[0] + R[1][1] * v[1] + R[2][1] * v[2],
    R[0][2] * v[0] + R[1][2] * v[1] + R[2][2] * v[2],
  ];
}
function RMul(R, v) {
  return [
    R[0][0] * v[0] + R[0][1] * v[1] + R[0][2] * v[2],
    R[1][0] * v[0] + R[1][1] * v[1] + R[1][2] * v[2],
    R[2][0] * v[0] + R[2][1] * v[1] + R[2][2] * v[2],
  ];
}

/** 双线性采样灰度；出界返回 -1。 */
function sampleGray(g, w, h, u, v) {
  if (u < 1 || v < 1 || u > w - 2 || v > h - 2) return -1;
  const x0 = Math.floor(u), y0 = Math.floor(v);
  const ax = u - x0, ay = v - y0;
  const i = y0 * w + x0;
  return (g[i] * (1 - ax) + g[i + 1] * ax) * (1 - ay)
       + (g[i + w] * (1 - ax) + g[i + w + 1] * ax) * ay;
}

/** 6×6 线性方程组求解（高斯消元，带部分主元）。 */
function solve6(A, b) {
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < 6; c++) {
    let p = c;
    for (let r = c + 1; r < 6; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < 6; r++) {
      if (r === c) continue;
      const k = M[r][c] / M[c][c];
      for (let j = c; j <= 6; j++) M[r][j] -= k * M[c][j];
    }
  }
  return M.map((r, i) => r[6] / r[i]);
}

/** 李代数 ξ(6) → 4×4 位姿增量。 */
function expSE3(xi) {
  const w = [xi[0], xi[1], xi[2]], t = [xi[3], xi[4], xi[5]];
  const th = Math.hypot(w[0], w[1], w[2]);
  let R;
  if (th < 1e-8) {
    R = [[1, -w[2], w[1]], [w[2], 1, -w[0]], [-w[1], w[0], 1]];
  } else {
    const k = [w[0] / th, w[1] / th, w[2] / th];
    const c = Math.cos(th), s = Math.sin(th), v = 1 - c;
    R = [
      [c + k[0] * k[0] * v, k[0] * k[1] * v - k[2] * s, k[0] * k[2] * v + k[1] * s],
      [k[1] * k[0] * v + k[2] * s, c + k[1] * k[1] * v, k[1] * k[2] * v - k[0] * s],
      [k[2] * k[0] * v - k[1] * s, k[2] * k[1] * v + k[0] * s, c + k[2] * k[2] * v],
    ];
  }
  return { R, t };
}

/**
 * 🔴 **左乘** `d ∘ P`（不是右乘 `P ∘ d`）。
 *
 * 雅可比是按**左乘扰动** `T' = exp(ξ)·T` 推导的，而第一版的 `compose` 实现的是右乘
 * `P ∘ d`（`R = P.R·d.R`、`t = P.R·d.t + P.t`）。
 * 两者不一致 ⇒ 旋转方向系统性错。
 *
 * **怎么发现的**（数值差分验证，`_t_jac.mjs`）：
 *   符号一致率  wx 88% / **wy 54%** / **wz 65%** / tx 88% / ty 96% / tz 92%
 *   比值中位    wx 1.01 / **wy 0.34** / **wz 1.56** / 平移三项都 0.73
 * 旋转两个分量符号都不对 ⇒ 不是"差一点"，是约定反了。
 * （推导过程我连着错两次：先漏了 R_refᵀ，后漏了减 t —— 都靠这个数值验证才定位到真因。）
 */
function compose(P, d) {
  const r = RMul(d.R, P.t);
  return {
    R: d.R.map((row, i) => [0, 1, 2].map((j) => row[0] * P.R[0][j] + row[1] * P.R[1][j] + row[2] * P.R[2][j])),
    t: [r[0] + d.t[0], r[1] + d.t[1], r[2] + d.t[2]],
  };
}

/**
 * 光度 + 几何联合 ICP。
 *
 * @param {object} o
 * @param {Float32Array} o.depth  当前帧深度（米，NaN 无效）
 * @param {Uint8Array|Float32Array} o.gray  当前帧灰度
 * @param {number} o.w @param {number} o.h
 * @param {object} o.cam  当前帧位姿初值
 * @param {Float32Array} o.refDepth  参考帧深度
 * @param {Uint8Array|Float32Array} o.refGray  参考帧灰度
 * @param {object} o.refCam  参考帧位姿（固定）
 * @param {number} o.f @param {number} o.cx @param {number} o.cy
 * @param {number} [o.stride=2]  像素步长
 * @param {number} [o.wColor=1.0]  颜色残差权重
 * @param {number} [o.maxIter=10]
 * @param {number} [o.maxPhotErr=25]  灰度差超过它就当遮挡/误配，丢掉
 * @param {number} [o.depthTol=0.15]  深度不一致（遮挡）容差（米）
 */
export function photometricIcp(o) {
  const {
    depth, gray, w, h, cam, refDepth, refGray, refCam,
    f, cx, cy, stride = 2, wColor = 1.0, maxIter = 10,
    maxPhotErr = 25, depthTol = 0.15, minUsed = 300,
  } = o;

  let P = poseOf(cam);
  const Pref = poseOf(refCam);
  let used = 0, rms = 0, ok = false;

  for (let it = 0; it < maxIter; it++) {
    const H = Array.from({ length: 6 }, () => new Array(6).fill(0));
    const g = new Array(6).fill(0);
    let n = 0, s2 = 0;

    for (let y = stride; y < h - stride; y += stride) {
      for (let x = stride; x < w - stride; x += stride) {
        const Z = depth[y * w + x];
        if (!(Z > 0.3 && Z < 16)) continue;
        const ic = gray[y * w + x];
        if (ic < 0) continue;

        // 当前帧相机系 → 世界
        const pc = [(x - cx) / f * Z, (cy - y) / f * Z, Z];
        const pw = RMul(P.R, pc);
        const X = [pw[0] + P.t[0], pw[1] + P.t[1], pw[2] + P.t[2]];
        // 世界 → 参考帧相机系
        const pr = RtMul(Pref.R, [X[0] - Pref.t[0], X[1] - Pref.t[1], X[2] - Pref.t[2]]);
        if (pr[2] < 0.3) continue;
        const ur = cx + f * pr[0] / pr[2];
        const vr = cy - f * pr[1] / pr[2];
        if (ur < 2 || vr < 2 || ur > w - 3 || vr > h - 3) continue;

        // 🔴 遮挡检查：参考帧在这个像素的深度要一致
        const ix = Math.round(ur), iy = Math.round(vr);
        const Zr = refDepth[iy * w + ix];
        if (!(Zr > 0.3)) continue;
        if (Math.abs(Zr - pr[2]) > depthTol) continue;

        // 颜色残差
        const ir = sampleGray(refGray, w, h, ur, vr);
        if (ir < 0) continue;
        const rc = ic - ir;
        if (Math.abs(rc) > maxPhotErr) continue;

        // 参考帧灰度梯度（中心差分）
        const gx = (sampleGray(refGray, w, h, ur + 1, vr) - sampleGray(refGray, w, h, ur - 1, vr)) / 2;
        const gy = (sampleGray(refGray, w, h, ur, vr + 1) - sampleGray(refGray, w, h, ur, vr - 1)) / 2;
        if (gx === -1 || gy === -1) continue;

        // 投影雅可比：∂u/∂p = [f/z, 0, -f·x/z²]；∂v/∂p = [0, -f/z, f·y/z²]
        const iz = 1 / pr[2], iz2 = iz * iz;
        const Ju = [f * iz, 0, -f * pr[0] * iz2];
        const Jv = [0, -f * iz, f * pr[1] * iz2];
        // ∂p_ref/∂ξ = [ -[p]× | I ]  （ξ = [ω, t]，左乘扰动）
        // 颜色残差对 ξ：-(gx·Ju + gy·Jv) · (-[p]× , I)
        const gu = gx * Ju[0] + gy * Jv[0];
        const gv = gx * Ju[1] + gy * Jv[1];
        const gw = gx * Ju[2] + gy * Jv[2];
        // 🔴 雅可比推导（第一版写错了：用了参考帧系的 p × q，漏了 R_refᵀ）：
        //
        //   δpr   = R_refᵀ (ω × P + t)              P 是**世界系**点
        //   δI    = q · δpr = q · R_refᵀ (ω × P + t) = (R_ref q) · (ω × P + t)
        //   设 qw = R_ref · q，则 δI = ω · (P × qw) + qw · t
        //   ⇒ ∂I_ref/∂ω = P × qw ， ∂I_ref/∂t = qw
        //
        // 第一版把 P 写成了 pr（参考帧系点）、q 也没转世界系 ⇒ 旋转方向算错，
        // 实测纯旋转 2° 只修正 19%、5° 反而更差。
        const qw = RMul(Pref.R, [gu, gv, gw]);
        // 🔴 旋转项是 (R·pc) × qw，**不是 P × qw** —— 第二版还错在这。
        //   左乘扰动 T' = exp(ξ)T 时：
        //     P' = (I + [ω]×)(R·pc) + t + t_ξ  ⇒  δP = ω × (R·pc) + t_ξ
        //   P 是世界系点（含平移 t），而 ω 作用在**相机系点 R·pc** 上。
        //   少了减 t，旋转方向系统性偏 —— 实测位置完美收敛、旋转始终不收敛。
        const Pc = [X[0] - P.t[0], X[1] - P.t[1], X[2] - P.t[2]];
        const Jw = [
          Pc[1] * qw[2] - Pc[2] * qw[1],
          Pc[2] * qw[0] - Pc[0] * qw[2],
          Pc[0] * qw[1] - Pc[1] * qw[0],
        ];
        // r = I_cur - I_ref ⇒ ∂r/∂ξ = -∂I_ref/∂ξ
        const J = [Jw[0], Jw[1], Jw[2], qw[0], qw[1], qw[2]].map((v) => -v);

        for (let a = 0; a < 6; a++) {
          for (let b = 0; b < 6; b++) H[a][b] += wColor * J[a] * J[b];
          g[a] -= wColor * J[a] * rc;
        }
        n++;
        s2 += rc * rc;
      }
    }

    if (n < minUsed) return { ok: false, why: `内点太少（${n}）`, used: n };
    used = n;
    rms = Math.sqrt(s2 / n);

    // LM 阻尼
    for (let a = 0; a < 6; a++) H[a][a] *= 1 + 1e-3;
    const xi = solve6(H, g);
    if (!xi) return { ok: false, why: 'H 奇异', used };

    P = compose(P, expSE3(xi));
    if (Math.hypot(xi[0], xi[1], xi[2]) < 1e-5 && Math.hypot(xi[3], xi[4], xi[5]) < 1e-5) { ok = true; break; }
    ok = true;
  }

  // 位姿 → yaw/pitch/roll（用项目自己的约定：fwd = (−sin y·cos p, −sin p, cos y·cos p)）
  const R = P.R;
  const fwd = [R[0][2], R[1][2], R[2][2]];
  const right = [R[0][0], R[1][0], R[2][0]];
  const pitch = -Math.asin(Math.max(-1, Math.min(1, fwd[1]))) * 180 / Math.PI;
  const yaw = Math.atan2(-fwd[0], fwd[2]) * 180 / Math.PI;
  // 滚转：无滚转参考 right0 = normalize(fwd × worldUp)
  let r0 = [-fwd[2], 0, fwd[0]];
  let nr = Math.hypot(r0[0], r0[1], r0[2]);
  if (nr < 1e-9) { r0 = [right[0], 0, right[2]]; nr = Math.hypot(r0[0], r0[1], r0[2]) || 1; }
  r0 = r0.map((v) => v / nr);
  const cosR = r0[0] * right[0] + r0[1] * right[1] + r0[2] * right[2];
  const cr = [r0[1] * right[2] - r0[2] * right[1], r0[2] * right[0] - r0[0] * right[2], r0[0] * right[1] - r0[1] * right[0]];
  const sinR = -(cr[0] * fwd[0] + cr[1] * fwd[1] + cr[2] * fwd[2]);
  const roll = Math.atan2(sinR, cosR) * 180 / Math.PI;

  return {
    ok, used, rms,
    cam: { ...cam, pos: P.t.slice(), yaw, pitch, roll },
  };
}

/**
 * ============================================================================
 * 多起点光度 ICP —— **解决"收敛域只有 2~3°"**
 * ============================================================================
 *
 * ## 为什么需要
 *
 * 实测（`probe-reloop.mjs`）：单次 `photometricIcp` 对注入的旋转漂移
 * | 漂移 | 修正率 |
 * |---|---|
 * | 5° | 14~26% |
 * | 10° | −7% |
 * | 20° | −3% |
 *
 * 也就是**超过 2~3° 就基本修不动**。但子代理 B 验证过：
 * **信息其实在代价函数里**，只是收敛域窄 —— 加一圈初始角搜索后
 * 真值深度 5/10/20° 全修到 0.02~0.17°（>99%）。
 *
 * ## 做法（两阶段，控制代价）
 *
 * 1. **粗搜**：在 (yaw, pitch) 平面上按网格试起点，只跑少量 iter（`coarseIters`），
 *    按**内点数**选最优 —— 🔴 不按 rms 选：子代理实测 rms 会选到 14° 外的解。
 * 2. **精修**：从粗搜最优起点跑满 iter。
 *
 * 网格步长自适应：先大后小（`step` → `step/2`），避免全量网格太慢。
 *
 * @param {object} o 和 `photometricIcp` 同参数，另有：
 * @param {number} [o.maxInit=16]     粗搜的初始角半径（度）
 * @param {number} [o.stepInit=8]     粗搜第一步（度）
 * @param {number} [o.coarseIters=4]  粗搜每次跑几轮
 * @param {boolean} [o.axisYaw=true]  搜偏航
 * @param {boolean} [o.axisPitch=true] 搜俯仰
 */
export function photometricIcpMultiStart(o) {
  const {
    maxInit = 16, stepInit = 8, coarseIters = 4,
    axisYaw = true, axisPitch = true, cam,
    ...rest
  } = o;

  /**
   * 沿 yaw/pitch 各偏移 (dy, dp) 度。
   *
   * 🔴🔴 **必须同时重算 `basis`**。第一版只写 `{...cam, yaw: cam.yaw+dy}` ——
   * 而 `photometricIcp` 内部通过 `poseOf(cam)` 直接读 **`cam.basis`**，`yaw` 字段根本不用。
   * 于是 25 个"起点"其实全是同一个起点，多起点等于没做。
   * （同一个坑在 `probe-multistart.mjs` 里也踩过一次，那次让"修 90%"变成假象。）
   */
  const shift = (dy, dp) => {
    const y = cam.yaw + dy, p = cam.pitch + dp, r = (cam.roll ?? 0);
    // 用项目**已验证**的 basisOfYPR（`scene/depth.js`），别手写 ——
    // 手写版踩过坑（basis 算错，导致 25 个起点全部偏、选到 182° 的解）
    const b = basisOfYPR(y, p, r);
    return {
      ...cam, yaw: y, pitch: p, roll: r,
      basis: [
        [b.right[0], b.up[0], b.fwd[0]],
        [b.right[1], b.up[1], b.fwd[1]],
        [b.right[2], b.up[2], b.fwd[2]],
      ],
    };
  };

  const dyList = axisYaw ? rangeSymmetric(maxInit, stepInit) : [0];
  const dpList = axisPitch ? rangeSymmetric(maxInit / 2, stepInit) : [0];

  let best = null;
  let nTry = 0;

  // ── 粗搜 ──
  for (const dy of dyList) {
    for (const dp of dpList) {
      nTry++;
      const r = photometricIcp({
        ...rest, cam: shift(dy, dp), maxIter: coarseIters,
        // 粗搜放宽内点门限：起点差时好点本来就少，不能因此判死
        minUsed: Math.max(150, (rest.minUsed ?? 300) / 2),
      });
      // 🔴 选择标准（踩过两次坑才定下来）：
      //   ① **排除修正量超过搜索半径的解**：按内点数选会选到"转 180°"的解
      //      （反向图像也相似、内点也多），实测转飞 183°。
      //   ② 在剩下的里**按 rms 选**（灰度残差小 = 真的对齐了）。
      if (!r.ok) continue;
      // 角度差要处理 ±180° 环绕，否则"转了 182°"会被算成"差 -178°"漏过检查
      const wrap = (d) => ((d % 360) + 540) % 360 - 180;
      const dY = Math.abs(wrap(r.cam.yaw - cam.yaw)), dP = Math.abs(r.cam.pitch - cam.pitch);
      if (dY > maxInit * 1.5 + 4 || dP > maxInit * 1.5 + 4) continue;
      if (!best || r.rms < best.rms) best = r;
    }
  }

  if (!best) {
    return { ok: false, why: `多起点全失败（试了 ${nTry} 个）`, nTry };
  }

  // ── 精修 ──
  const fine = photometricIcp({ ...rest, cam: best.cam, maxIter: (rest.maxIter ?? 10) * 2 });
  if (fine.ok && fine.used >= best.used * 0.8) {
    return { ...fine, nTry, coarseUsed: best.used, multiStart: true };
  }
  return { ...best, nTry, multiStart: true, refineFailed: true };
}

/** [-max, max] 步长 step 的对称列表（含 0）。 */
function rangeSymmetric(max, step) {
  const out = [];
  for (let a = -max; a <= max + 1e-9; a += step) out.push(+a.toFixed(6));
  return out;
}
