/**
 * tracking-map.mjs — **帧到模型跟踪**（frame-to-model / scan-to-map）。
 *
 * ## 与 `vo.mjs` 的帧到帧有什么不同
 *
 * `vo.mjs::runVO` 把当前帧对上**上一帧**：单步只错 0.02%，但误差是**乘起来**的
 * （实测 56 m 漂 6.5 m）。`vo.mjs:13` 自己写着「没有关键帧/局部地图，
 * 帧到帧的漂移率会比帧到图高一些」。
 *
 * 这里改成对上**整张 TSDF 地图**：
 *
 * ```
 * 先验位姿 T0 ──raycast──→ 预测深度 D_pred ──反投影──→ 点云 A（T0 系）
 * 实拍深度 D_real ────────反投影──────────────→ 点云 B（T_real 系）
 *                                    ↓
 *                        ICP(B → A) = δT
 *                                    ↓
 *                        T_new = T0 ∘ δT      ← 误差不累乘，每帧都重新咬住地图
 * ```
 *
 * ## 为什么是几何不是光度
 *
 * 白墙上没有梯度可做光度对齐，而**深度残差不需要纹理**。
 * 颜色只在纹理足够时才有补充价值 —— 而"纹理够"正是现实场景最缺的。
 * （`tsdf.js::consistency` 也警告过：地图错了只会自我确认，所以跟踪不能替代前端。）
 *
 * ## 🔴 必须遵守的顺序
 *
 * **先用旧地图跟踪，再融合这一帧。** 反过来（先融合再跟踪）等于拿"刚被自己污染的
 * 地图"去验证自己 —— 那正是自我确认。
 *
 * @see tools/probe-tracking.mjs —— 帧到帧 vs 帧到图的漂移对比实验
 */
import { Tsdf } from './tsdf.js';
import { cloudFromDepth, icpPointToPlane, orthonormalize, poseOf, applyPose } from './vo.mjs';
import { basisOfCam } from './scene/depth.js';

/** 单位位姿（`R` 的列 = [right up fwd]）。 */
export const IDENT = { R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t: [0, 0, 0] };

/**
 * `T_new = T0 ∘ dT` —— 先经 `dT` 变到 T0 的相机系，再经 T0 变到世界。
 *
 * `R_new = R0·Rd`、`t_new = R0·td + t0`。这两行合起来才叫"复合"，
 * 只乘 R 不换 t 是最常见的写法错误（表现为"转对了但不往前走"）。
 */
export function composePose(T0, dT) {
  const R = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      R[i][j] = T0.R[i][0] * dT.R[0][j] + T0.R[i][1] * dT.R[1][j] + T0.R[i][2] * dT.R[2][j];
    }
  }
  const t = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    t[i] = T0.R[i][0] * dT.t[0] + T0.R[i][1] * dT.t[1] + T0.R[i][2] * dT.t[2] + T0.t[i];
  }
  return { R: orthonormalize(R), t };
}

/**
 * 从 raycast 结果造点云（相机系 + 法向）。
 *
 * ## 🔴 为什么不能直接复用 `vo.mjs::cloudFromDepth`
 *
 * 那边要求**每个点的 4 个邻域像素都有效**（否则法向是编出来的）。但 `raycastDepth`
 * 用 `stride=4` 时只填 1/16 的像素、其余是 NaN ⇒ 邻域检查几乎全不通过 ⇒ **0 个点**。
 * 第一版就是这么撞的：日志只有"点太少（模型 0 / 实拍 50456）"，
 * 看不出是 stride 不匹配，还以为是地图没覆盖。
 *
 * 所以这里换两条路：
 *   · 点：从 `rc.depth` 的有效像素直接反投影（不做邻域检查）；
 *   · 法向：取 **TSDF 梯度**（解析、比有限差分稳），再乘 `Rᵀ` 旋到相机系。
 *
 * @param {Tsdf} tsdf
 * @param {{depth:Float32Array, hit:Uint8Array}} rc `raycastDepth` 的返回
 */
export function cloudFromRaycast(tsdf, rc, w, h, cam) {
  const { fwd, right, up } = basisOfCam(cam);
  const f = cam.f, cx = cam.cx, cy = cam.cy;
  const C = cam.pos;
  const pts = [];
  const nrm = [];
  for (let v = 0; v < h; v++) {
    const yc = (cy - v) / f;
    for (let u = 0; u < w; u++) {
      const i = v * w + u;
      if (!rc.hit[i]) continue;
      const Z = rc.depth[i];
      if (!(Z > 0) || !Number.isFinite(Z)) continue;
      const xc = (u - cx) / f;
      /**
       * 🔴 **相机系点就是 `(xc·Z, yc·Z, Z)`，不要再乘 right/up/fwd。**
       *
       * 第一版写成 `right·(xc·Z) + up·(yc·Z) + fwd·Z`，那是"把世界系的三个相机轴
       * 当成了相机系的坐标轴"—— 在 yaw=pitch=0 时 right=(−1,0,0) 会让 x 镜像、
       * z 恰好还是 Z，所以**小规模测试（正对墙面）能过**；
       * 但真实场景 fwd≈(0.30, 0.65, −0.70)，点全跑到相机背后，z 中位 −0.85 m，
       * 和实拍点云（z 中位 2.17 m）差了 **3 m** ⇒ ICP 一个内点都配不上。
       *
       * 世界系坐标只在**查 TSDF 梯度**时要用（见下）。
       */
      const px = xc * Z;
      const py = yc * Z;
      const pz = Z;
      // 世界系点 = pos + R·p_cam（R 的列 = [right up fwd]）
      const g = tsdf.gradient(
        C[0] + right[0] * px + up[0] * py + fwd[0] * pz,
        C[1] + right[1] * px + up[1] * py + fwd[1] * pz,
        C[2] + right[2] * px + up[2] * py + fwd[2] * pz,
      );
      // 世界系法向旋回相机系：n_cam = Rᵀ g
      const nx = right[0] * g[0] + right[1] * g[1] + right[2] * g[2];
      const ny = up[0] * g[0] + up[1] * g[1] + up[2] * g[2];
      const nz = fwd[0] * g[0] + fwd[1] * g[1] + fwd[2] * g[2];
      const L = Math.hypot(nx, ny, nz);
      if (!(L > 1e-9)) continue;
      let a = nx / L, b = ny / L, c = nz / L;
      // 统一朝相机（和 cloudFromDepth 的约定一致，否则一半点会把 ICP 往反方向推）
      if (a * px + b * py + c * pz > 0) { a = -a; b = -b; c = -c; }
      pts.push(px, py, pz);
      nrm.push(a, b, c);
    }
  }
  return { pts: Float32Array.from(pts), nrm: Float32Array.from(nrm), n: pts.length / 3, stride: 1, w, h };
}

/** 位姿 → `(yaw, pitch, roll)`（度）。R 的列是 [right up fwd]，交给 `basisOfCam` 的逆。 */export function yprOfPose(P) {
  const b = {
    right: [P.R[0][0], P.R[1][0], P.R[2][0]],
    up: [P.R[0][1], P.R[1][1], P.R[2][1]],
    fwd: [P.R[0][2], P.R[1][2], P.R[2][2]],
  };
  // 这里不能直接用 yprOfBasis —— 它在 depth.js 里，而我们要的是同一套公式
  const lift = Math.max(-1, Math.min(1, b.fwd[1]));
  const pitch = -Math.asin(lift) * 180 / Math.PI;
  const yaw = Math.atan2(-b.fwd[0], b.fwd[2]) * 180 / Math.PI;
  const k = [-b.fwd[0], -b.fwd[1], -b.fwd[2]];
  let r0 = [b.fwd[1] * 0 - b.fwd[2] * 1, b.fwd[2] * 0 - b.fwd[0] * 0, b.fwd[0] * 1 - b.fwd[1] * 0];
  let n = Math.hypot(r0[0], r0[1], r0[2]);
  if (n < 1e-9) { r0 = [b.right[0], 0, b.right[2]]; n = Math.hypot(...r0) || 1; }
  r0 = r0.map((v) => v / n);
  const cosR = r0[0] * b.right[0] + r0[1] * b.right[1] + r0[2] * b.right[2];
  const cx = r0[1] * b.right[2] - r0[2] * b.right[1];
  const cy = r0[2] * b.right[0] - r0[0] * b.right[2];
  const cz = r0[0] * b.right[1] - r0[1] * b.right[0];
  const sinR = cx * k[0] + cy * k[1] + cz * k[2];
  return { yaw, pitch, roll: Math.atan2(sinR, cosR) * 180 / Math.PI };
}

/**
 * 一帧的跟踪结果。
 *
 * `rms` / `used` / `inlierRatio` 三个数**就是"位姿可不可信"的信号** ——
 * 残差小、内点比例高 ⇒ 咬得住地图；否则该怀疑位姿、甚至触发重扫。
 * 这比"只看 IMU 有没有超阈值"实在得多。
 */
export class ModelTracker {
  /**
   * @param {Tsdf} tsdf 已经建好的地图（**跟踪只读它，不写**）
   * @param {object} [opts]
   * @param {number} [opts.rayStride=4]  raycast 像素步长（手机上 4 约 190 ms，精度不掉）
   * @param {number} [opts.icpStride=2]  点云采样步长
   * @param {number} [opts.maxDist]      ICP 对应点最大距离（先验越准越小）
   * @param {number} [opts.minUsed=200]  内点少于此值就判这次跟踪不可信
   */
  constructor(tsdf, opts = {}) {
    this.tsdf = tsdf;
    this.opts = {
      rayStride: opts.rayStride ?? 4,
      icpStride: opts.icpStride ?? 2,
      maxDist: opts.maxDist ?? 0.5,
      minUsed: opts.minUsed ?? 200,
      huber: opts.huber ?? 0.05,
    };
  }

  /**
   * 把一帧"吸附"到地图上。
   *
   * @param {Float32Array} depth 实拍前向深度（米，NaN = 无效）
   * @param {number} w @param {number} h
   * @param {object} cam 先验位姿（IMU / 匀速 / 上一帧）—— 必须已经进 ICP 收敛域（度级、分米级）
   * @param {Uint8Array|null} [mask] 1 = 跳过（动态物体、纹理掩膜）
   * @returns {{ok:boolean, why?:string, cam?:object, P?:object, rms?:number, used?:number,
   *            dRotDeg?:number, dTransM?:number, ms?:number, coverage?:number}}
   */
  track(depth, w, h, cam, mask = null) {
    /** 🔴 一个函数里只能用**一个**时钟。混用 `Date.now()` 和 `performance.now()`
     *  会让"耗时"变成 1.7e12 ms 这种荒谬的数（两者基准不同）。 */
    const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const t0 = clock();
    const el = () => clock() - t0;
    const T0 = poseOf(cam);

    // ① 用**旧地图** + 先验位姿，问"从这里应该看到什么"
    const rc = this.tsdf.raycastDepth(w, h, cam, { stride: this.opts.rayStride });
    if (rc.hits < Math.max(50, w * h * 0.02)) {
      return { ok: false, why: `地图没覆盖这个视角（命中 ${rc.hits}/${rc.rays}）`, ms: el() };
    }

    // ② 两边都变成相机系点云 —— 同一套内参，所以可以在同一个系里直接 ICP
    // ⚠️ A 必须走 `cloudFromRaycast`：预测深度是稀疏的（raycast 用 stride），
    //    `cloudFromDepth` 的 4 邻域检查会把它全丢掉，得到 0 个点。
    const A = cloudFromRaycast(this.tsdf, rc, w, h, cam);
    const B = cloudFromDepth(depth, w, h, cam, mask, this.opts.icpStride);
    if (A.n < 50 || B.n < 50) {
      return { ok: false, why: `点太少（模型 ${A.n} / 实拍 ${B.n}）`, ms: el() };
    }

    // ③ ICP：把 B 对到 A 上，得 δT（两者都在相机系，所以入参位姿是单位阵）
    const r = icpPointToPlane(A, IDENT, B, IDENT, {
      maxDist: this.opts.maxDist,
      huber: this.opts.huber,
      maxIter: 12,
      cell: 0.1,
    });

    const used = r.used;
    if (used < this.opts.minUsed) {
      return {
        ok: false,
        why: `内点太少（${used}，模型 ${A.n} 点 / 实拍 ${B.n} 点）`,
        rms: r.rms, used, aN: A.n, bN: B.n, ms: el(),
      };
    }

    // ④ 复合：δT 在 T0 的相机系里，所以新位姿 = T0 ∘ δT（不是简单相加）
    const P = composePose(T0, r.P);
    const ypr = yprOfPose(P);
    const b = basisOfCam({ yaw: ypr.yaw, pitch: ypr.pitch, roll: ypr.roll });
    const camNew = {
      ...cam,
      pos: P.t.slice(),
      yaw: ypr.yaw, pitch: ypr.pitch, roll: ypr.roll,
      basis: [
        [b.right[0], b.up[0], b.fwd[0]],
        [b.right[1], b.up[1], b.fwd[1]],
        [b.right[2], b.up[2], b.fwd[2]],
      ],
    };

    // ⑤ 修正量本身也是信号：几度/几厘米是正常，几十度说明先验崩了
    const dRotDeg = Math.acos(Math.max(-1, Math.min(1,
      (r.P.R[0][0] + r.P.R[1][1] + r.P.R[2][2] - 1) / 2))) * 180 / Math.PI;
    const dTransM = Math.hypot(r.P.t[0], r.P.t[1], r.P.t[2]);

    return {
      ok: true, cam: camNew, P, rms: r.rms, used,
      dRotDeg, dTransM,
      coverage: rc.hits / rc.rays,
      ms: el(),
    };
  }
}
