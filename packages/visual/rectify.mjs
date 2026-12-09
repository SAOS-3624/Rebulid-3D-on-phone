/**
 * rectify.mjs — 把一对"位姿不完美对齐"的立体图像**整流**成标准平行立体对。
 *
 * ## 为什么非做不可
 *
 * 整条链里 SGM 只沿**水平方向**搜视差（`sgm-extra.mjs` 的代价体是 `(u, v, d)`，
 * `v` 不变）。这条假设的物理前提是：
 *
 *   1. 两台相机**朝向完全一致**；
 *   2. 基线**严格沿着图像 x 轴**。
 *
 * 数据集里这两条是靠"`/tp` 精确摆位 + a/b/c 三帧共用同一个 yaw/pitch"硬保证的。
 * 一旦位姿被弄脏（现实里必然脏），两条都破：
 *
 * | 破法 | 量级（f=257, 1° 误差）| 后果 |
 * |---|---|---|
 * | 相对 yaw 差 1° | 画面两端竖直偏移 **±2.2 px** | 代价体在 `v` 上不重叠，整幅锁错 |
 * | 基线带竖直分量 5 cm（5 m 处） | 竖直偏移 **2.6 px** | 同上，且离得越近越狠 |
 * | 基线带前后分量 | 极点进画面 | 中间一带视差恒 0，反相关 |
 *
 * 🔴 **这三条不是"精度掉一点"，是"整幅图扫不出来"** —— 实测相对 yaw 1° 时
 * 有效像素率从 ~17% 掉到个位数，而深度图上看起来"只是有点糊"。所以弄脏位姿
 * 而不整流，量出来的不是"漂移的影响"，是"没做整流的代价"。
 *
 * ## 做法：把两台相机都投到同一套"标准朝向"上
 *
 * 取标准朝向 `M_c = [x y z]`（列向量）：
 *  - `x` = 基线方向（单位化）—— 保证极点在无穷远、极线水平；
 *  - `z` = 两台 fwd 的归一化平均（再对 x 正交化）—— 尽量少重采样；
 *  - `y` = `x × z`（右乘，和 `basisOf` 的 `up = right × fwd` 一致）。
 *
 * 然后对每张图做**纯旋转单应** `H = K·M_sᵀ·M_c·K⁻¹`（K 不变，旋转绕光心，
 * 所以对任意场景深度的点是**精确**的）。整流后的两张图满足上面两条前提，
 * 深度图属于 `{pos: C_L, basis: M_c}` 那台相机，基线 `b = |C_R − C_L|`。
 *
 * 有一个前提必须诚实：整流只是"把几何摆正"，**不能补回位姿本身的错误**。
 * 位姿错 1° 时整流后的深度图仍然是"按错的朝向算出来的正确深度" ——
 * 融合进世界时照样错 1°，只是不再连累邻帧的匹配。这两件事要分开量。
 */

import { basisMatrix } from './pose.mjs';

/** 3×3 矩阵 · 3 维向量 */
const mv = (M, v) => [
  M[0][0] * v[0] + M[0][1] * v[1] + M[0][2] * v[2],
  M[1][0] * v[0] + M[1][1] * v[1] + M[1][2] * v[2],
  M[2][0] * v[0] + M[2][1] * v[1] + M[2][2] * v[2],
];

/** Mᵀ · v */
const mtv = (M, v) => [
  M[0][0] * v[0] + M[1][0] * v[1] + M[2][0] * v[2],
  M[0][1] * v[0] + M[1][1] * v[1] + M[2][1] * v[2],
  M[0][2] * v[0] + M[1][2] * v[1] + M[2][2] * v[2],
];

const norm = (v) => {
  const L = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / L, v[1] / L, v[2] / L];
};
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

/**
 * 相机三轴（列）+ 一个世界方向向量 → 相机系分量。
 * `S` 是 `[[right],[up],[fwd]]`（列）。
 */
export const toCam = (M, d) => mtv(M, d);

/**
 * 计算整流所需的"标准朝向"，以及两台相机相对它的旋转残差。
 *
 * @param {object} camL @param {object} camR
 * @param {number[][]} [force] 强制使用这套朝向（同一个视角的几条基线共用一套，
 *   这样它们落在**同一个像素栅格**上，`consensusDepth` 的逐像素比较才有意义）
 * @returns {{basis:number[][], rotL:number, rotR:number, vertBase:number, fwdBase:number,
 *            baseline:number, need:boolean}}
 *   `need=false` 表示本来就平行且基线与 x 轴一致，**不必重采样**（精确数据集走这条）
 */
export function planRectify(camL, camR, force = null) {
  const ML = basisMatrix(camL.yaw, camL.pitch);
  const MR = basisMatrix(camR.yaw, camR.pitch);
  const bv = [
    camR.pos[0] - camL.pos[0],
    camR.pos[1] - camL.pos[1],
    camR.pos[2] - camL.pos[2],
  ];
  const baseline = Math.hypot(bv[0], bv[1], bv[2]);
  let x, y, z;
  if (force) {
    x = [force[0][0], force[1][0], force[2][0]];
    y = [force[0][1], force[1][1], force[2][1]];
    z = [force[0][2], force[1][2], force[2][2]];
  } else {
    x = norm(bv);
    const fL = [ML[0][2], ML[1][2], ML[2][2]];
    const fR = [MR[0][2], MR[1][2], MR[2][2]];
    z = norm([fL[0] + fR[0], fL[1] + fR[1], fL[2] + fR[2]]);
    // z 对 x 正交化（否则 M_c 不是正交阵）
    const zx = dot(z, x);
    z = norm([z[0] - zx * x[0], z[1] - zx * x[1], z[2] - zx * x[2]]);
    // 🔴 `y = x × z`（不是 z × x）：`basisOf` 的 `up = right × fwd` 让 [right up fwd]
    //    这个基的**行列式是 −1**（整条链一直这么用的，不是 bug）。这里必须照抄同一
    //    个手性，否则 Msᵀ·Mc 会变成"反射 + 旋转"，整流出来的图是**镜像**的 ——
    //    视差符号翻号，深度全反，但画面上看不出任何异常。
    y = cross(x, z);
  }
  const basis = [
    [x[0], y[0], z[0]],
    [x[1], y[1], z[1]],
    [x[2], y[2], z[2]],
  ];
  // 残差：每台相机 fwd 与标准 z 的夹角；基线在 y/z 上的投影
  const ang = (a, b) => Math.acos(Math.max(-1, Math.min(1, dot(a, b)))) * 180 / Math.PI;
  const fL = [ML[0][2], ML[1][2], ML[2][2]];
  const fR = [MR[0][2], MR[1][2], MR[2][2]];
  const rotL = ang(fL, z), rotR = ang(fR, z);
  const vertBase = Math.abs(dot(bv, y));
  const fwdBase = Math.abs(dot(bv, z));
  // 1e-3° / 0.1 mm 以内视为等同（精确数据集的浮点噪声在这之下）
  const need = rotL > 1e-3 || rotR > 1e-3 || vertBase > 1e-4 || fwdBase > 1e-4;
  return { basis, rotL, rotR, vertBase, fwdBase, baseline, need, ML, MR };
}

/**
 * 把一张灰度图重采样成"标准朝向"下的样子。
 *
 * 逐输出像素反查源像素（前向映射会留洞，反向映射不会）。
 * 源超出边界 → `valid=0`，调用方必须把这些像素排除掉（否则边界一圈假深度）。
 *
 * @returns {{gray:Uint8Array, valid:Uint8Array}}
 */
export function warpTo(gray, w, h, f, cx, cy, Ms, Mc) {
  const out = new Uint8Array(w * h);
  const valid = new Uint8Array(w * h);
  // 逐像素做 3×3 乘法太慢（w·h·18 次乘），折成一次预乘的 3×3 单应：
  //   cam_c = A·m ，d = Mc·cam_c ，cam_s = Msᵀ·d  ⇒  cam_s = (Msᵀ·Mc·A)·m
  const H = [
    [0, 0, 0], [0, 0, 0], [0, 0, 0],
  ];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    let s = 0;
    for (let k = 0; k < 3; k++) s += Ms[k][i] * Mc[k][j];   // (Msᵀ)[i][k] = Ms[k][i]
    H[i][j] = s;
  }
  // A = diag(1,-1,1) 折进去
  for (let i = 0; i < 3; i++) H[i][1] = -H[i][1];

  const invF = 1 / f;
  for (let v = 0; v < h; v++) {
    const my = (v - cy) * invF;
    for (let u = 0; u < w; u++) {
      const mx = (u - cx) * invF;
      // cam_s = H · [mx, my, 1]
      const xs = H[0][0] * mx + H[0][1] * my + H[0][2];
      const ys = H[1][0] * mx + H[1][1] * my + H[1][2];
      const zs = H[2][0] * mx + H[2][1] * my + H[2][2];
      if (zs <= 1e-6) continue;                     // 背面（不会发生，防御）
      const su = f * xs / zs + cx;
      const sv = cy - f * ys / zs;
      if (su < 0.5 || sv < 0.5 || su > w - 1.5 || sv > h - 1.5) continue;
      const x0 = su | 0, y0 = sv | 0;
      const fx = su - x0, fy = sv - y0;
      const i0 = y0 * w + x0;
      const a = gray[i0], b = gray[i0 + 1], c = gray[i0 + w], d = gray[i0 + w + 1];
      out[v * w + u] = (a * (1 - fx) * (1 - fy) + b * fx * (1 - fy)
        + c * (1 - fx) * fy + d * fx * fy) | 0;
      valid[v * w + u] = 1;
    }
  }
  return { gray: out, valid };
}

/**
 * 整流一对图。`need=false` 时原样返回（**零成本、零重采样**，精确数据集不受影响）。
 *
 * @param {object} o
 * @param {Uint8Array} o.gL 左（`depthsrc` 已经判好哪边是左）
 * @param {Uint8Array} o.gR 右
 * @param {object} o.camL `{pos,yaw,pitch}`
 * @param {object} o.camR `{pos,yaw,pitch}`
 * @param {number} o.w @param {number} o.h @param {number} o.f @param {number} o.cx @param {number} o.cy
 * @returns {{gL:Uint8Array, gR:Uint8Array, valid:Uint8Array|null, basis:number[][],
 *            baseline:number, rectified:boolean, plan:object}}
 */
export function rectifyPair(o) {
  const { gL, gR, camL, camR, w, h, f, cx, cy, forceBasis } = o;
  const plan = planRectify(camL, camR, forceBasis ?? null);
  if (!plan.need) {
    return { gL, gR, valid: null, basis: forceBasis ?? null, baseline: plan.baseline, rectified: false, plan };
  }
  const L = warpTo(gL, w, h, f, cx, cy, plan.ML, plan.basis);
  const R = warpTo(gR, w, h, f, cx, cy, plan.MR, plan.basis);
  // 两张图都有效的像素才可信。再腐蚀一圈：双线性重采样在边界会带进邻域混色。
  const valid = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (!L.valid[i] || !R.valid[i]) continue;
      let ok = 1;
      for (let j = -1; j <= 1 && ok; j++) {
        for (let k = -1; k <= 1; k++) {
          const q = i + j * w + k;
          if (!L.valid[q] || !R.valid[q]) { ok = 0; break; }
        }
      }
      valid[i] = ok;
    }
  }
  return { gL: L.gray, gR: R.gray, valid, basis: plan.basis, baseline: plan.baseline, rectified: true, plan };
}
