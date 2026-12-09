/**
 * depth.js — 两帧灰度 + **实测**位移 → 世界坐标的点（带误差）。
 *
 * 这一层只做几何：输入两张灰度图和两个位姿，输出一串「世界坐标 + 精度权重」的点。
 * 不碰 IO，不碰地图，全部可单测。
 *
 * ```
 * 灰度 → SGM 视差 → Z = f·b/d → (X,Y) = 像素反投影 → 世界坐标
 *                                        ↑
 *                          相机系 = right·X + up·Y + fwd·Z
 * ```
 *
 * ## 三个必须写死的约定
 *
 * 1. **坐标**：MC 的定义 `fwd = (-sin yaw·cos pitch, -sin pitch, cos yaw·cos pitch)`、
 *    `right = (-cos yaw, 0, -sin yaw)`、`up = right × fwd`。
 *    yaw 0 朝 +Z、90 朝 −X，pitch 正 = 低头。换游戏要整段换掉，不能混着用。
 * 2. **基线的符号决定哪一帧是"左"**。相机往右挪 b，同一个点在新帧里往左走，
 *    所以 `d = u_before − u_after > 0` 只在"往右挪"时成立。往左挪就把两帧对调。
 * 3. **只对横向位移成立**。同时有前后位移时，极点（运动方向的像）会落在画面里，
 *    那里视差恒 0、测不出来，整幅图的匹配也会被拉歪。所以前后位移的容差卡得很紧
 *    （默认 0.15 格），超了直接判这次扫描不可信 —— 宁可不测，也不往地图里灌错点。
 *
 * ## 误差怎么来的
 *
 * `σ_Z = Z²·σ_d/(f·b)`（闭式，见 `sgm.js` 的 `depthSigma`）。它随深度平方增长，
 * 所以 16 格外的点在权重上几乎自动消失，不需要另外设一条远距离截断。
 * 权重 `w = 1/(σ²+0.02)` 再**按本次扫描的中位数归一化** —— 这样 0.18 这个遗忘阈值
 * 与"这一帧的绝对尺度"无关，换分辨率也还是同一个数。
 */

import { sgm, disparityToDepth, depthSigma } from './sgm.js';

/** 默认参数。数值来自真存档实测（`docs/视差测深-实测报告.md`）。 */
export const DEPTH_DEFAULTS = Object.freeze({
  /** 采样步长（像素）。6 → 640×360 上约 6400 个候选，过 LR 后剩 800 左右。 */
  stride: 6,
  /** 视差搜索上限（像素）。96 @ f=257 → 最近 2.7 格；再近的东西已经在脸上了。 */
  dmax: 96,
  zMin: 1.5,
  zMax: 16,
  /** 匹配精度（像素）：0.2 是标称，0.4 是实测等效 —— 用它算的权重更诚实。 */
  sigmaD: 0.4,
  /** 前后位移容差（格），见文件头第 3 条。 */
  forwardTol: 0.15,
  /** 上下位移容差（格）：上下台阶会让两帧在竖直方向错开，横向搜索救不回来。 */
  verticalTol: 0.3,
  /** 基线下限（格）。σ_Z ∝ 1/b，太小就全是噪声。 */
  minBaseline: 0.45,
  /** 权重里的常数项：防止 σ→0 时权重爆掉（和 `point_map.py` 同一个数）。 */
  wEps: 0.02,
});

/** RGB24 → 灰度。0.299/0.587/0.114 的定点版：77+150+29 = 256。 */
export function toGray(rgb, w, h) {
  const out = new Uint8Array(w * h);
  for (let i = 0, p = 0; p < out.length; p += 1, i += 3) {
    out[p] = (77 * rgb[i] + 150 * rgb[i + 1] + 29 * rgb[i + 2]) >> 8;
  }
  return out;
}

/** 2×2 盒式降采样。奇数边丢掉最后一行/列。 */
export function half(gray, w, h) {
  const w2 = w >> 1;
  const h2 = h >> 1;
  const out = new Uint8Array(w2 * h2);
  for (let y = 0; y < h2; y++) {
    const r = 2 * y * w;
    for (let x = 0; x < w2; x++) {
      const i = r + 2 * x;
      out[y * w2 + x] = (gray[i] + gray[i + 1] + gray[i + w] + gray[i + w + 1]) >> 2;
    }
  }
  return out;
}

/** 竖直视场角（度）→ 焦距（像素）。**MC 的 FOV 设置是竖直视场**，别当水平用。 */
export function focalFromFov(vfovDeg, h) {
  return (h / 2) / Math.tan((vfovDeg * Math.PI) / 360);
}

/**
 * 位姿 → 相机系三轴（见文件头第 1 条）。
 * `up = right × fwd`，低头时 up 会朝前倾 —— 这是对的（想一下低头看脚时头顶朝哪）。
 */
export function basisOf(yawDeg, pitchDeg) {
  const y = ((yawDeg ?? 0) * Math.PI) / 180;
  const p = ((pitchDeg ?? 0) * Math.PI) / 180;
  const cy = Math.cos(y), sy = Math.sin(y);
  const cp = Math.cos(p), sp = Math.sin(p);
  const fwd = [-sy * cp, -sp, cy * cp];
  const right = [-cy, 0, -sy];
  const up = [
    right[1] * fwd[2] - right[2] * fwd[1],
    right[2] * fwd[0] - right[0] * fwd[2],
    right[0] * fwd[1] - right[1] * fwd[0],
  ];
  return { fwd, right, up };
}

// ───────────────────────────────────────────────────────────────────────────
// 滚转（roll）：给相机模型补上第三个自由度
// ───────────────────────────────────────────────────────────────────────────
/**
 * ## 为什么需要这一段
 *
 * `basisOf(yaw,pitch)` 只有两个自由度。真实手持设备一定有 **1~5° 的滚转**
 * （`pose.mjs` 文件头那条「这条缺口记在文档里，别假装量过了」说的就是它），
 * 而 IMU/标定给的是**四元数**或**旋转矩阵**——两者都表达不了「只有 yaw/pitch」。
 *
 * 融合端（`tsdf.js:265`）早就吃 `cam.basis` 3×3 了，缺的只是**从四元数/矩阵造出这个 basis**
 * 以及**把它拆回 (yaw,pitch,roll)** 的纯函数。这一段补的就是这两件事，几何主链一行不动。
 *
 * ## 滚转的正向（这条要钉死，不然左右会反）
 *
 * 绕 **−fwd** 轴按右手定则转 `roll` 度。等价说法：`roll = +90°` 时
 * `right → up`、`up → −right`（画面顺时针转），在 yaw=pitch=0 时可以直接验：
 * 见 `test/scene-roll.test.mjs` 里那条「roll=90° 时 right 变成 up」。
 *
 * 这个定义是**新加的**，没有历史包袱；凡是能对外的数字（数据集、标定结果）
 * 都要注明用的是这个正向，别和别的库的 roll 混着用。
 */
export function basisOfYPR(yawDeg, pitchDeg, rollDeg = 0) {
  const b = basisOf(yawDeg, pitchDeg);
  const r = ((rollDeg ?? 0) * Math.PI) / 180;
  /**
   * 🔴 `roll=0` 必须**逐位相同**地返回 `basisOf` 的结果（不是"差 1e-16"）。
   * 因为老路径（MC、现有全部数据集）走的都是 roll=0，任何浮点误差都会
   * 让既有 golden 基线整体漂一点点，而那种漂移最难查。
   */
  if (r === 0) return b;
  const k = [-b.fwd[0], -b.fwd[1], -b.fwd[2]];
  const c = Math.cos(r), s = Math.sin(r);
  /** 绕单位轴 k 转 r，且 v ⊥ k 时 v' = v·cos r + (k × v)·sin r。 */
  const rot = (v) => {
    const cx = k[1] * v[2] - k[2] * v[1];
    const cy = k[2] * v[0] - k[0] * v[2];
    const cz = k[0] * v[1] - k[1] * v[0];
    return [v[0] * c + cx * s, v[1] * c + cy * s, v[2] * c + cz * s];
  };
  return { fwd: b.fwd, right: rot(b.right), up: rot(b.up) };
}

const DEG = 180 / Math.PI;

/**
 * basis（列 = [right up fwd]）→ {yaw, pitch, roll}（度），`basisOfYPR` 的逆。
 *
 * yaw/pitch 从 **fwd** 取（fwd 不受滚转影响），**不能**像 `yawPitchOf` 那样从 right 取 ——
 * 带滚转时 right 有 y 分量，`atan2(-right[2], -right[0])` 会给出错的 yaw。
 */
export function yprOfBasis(b) {
  const { right, up, fwd } = b;
  const lift = Math.max(-1, Math.min(1, fwd[1]));
  const pitch = -Math.asin(lift) * DEG;
  // fwd = (−sy·cp, −sp, cy·cp) ⇒ yaw = atan2(−fwd.x, fwd.z)，与 cp 无关。
  const yaw = Math.atan2(-fwd[0], fwd[2]) * DEG;
  /**
   * 无滚转的参考 right0 = normalize(fwd × worldUp)，且 k ⊥ right0。
   * 于是 sin(roll) = ⟨right0 × right, k⟩、cos(roll) = ⟨right0, right⟩。
   */
  const k = [-fwd[0], -fwd[1], -fwd[2]];
  let r0x = fwd[1] * 0 - fwd[2] * 1;
  let r0y = fwd[2] * 0 - fwd[0] * 0;
  let r0z = fwd[0] * 1 - fwd[1] * 0;
  let n = Math.hypot(r0x, r0y, r0z);
  if (n < 1e-9) {
    // 正上/正下看时 fwd ∥ worldUp，参考系退化 —— 退回 right 的水平分量（滚转本身在这里也不可观）
    r0x = right[0]; r0y = 0; r0z = right[2];
    n = Math.hypot(r0x, r0y, r0z) || 1;
  }
  r0x /= n; r0y /= n; r0z /= n;
  const cosR = r0x * right[0] + r0y * right[1] + r0z * right[2];
  const cx = r0y * right[2] - r0z * right[1];
  const cy = r0z * right[0] - r0x * right[2];
  const cz = r0x * right[1] - r0y * right[0];
  const sinR = cx * k[0] + cy * k[1] + cz * k[2];
  const roll = Math.atan2(sinR, cosR) * DEG;
  return { yaw, pitch, roll };
}

// ───────────────────────────────────────────────────────────────────────────
// 四元数 ↔ 相机基
// ───────────────────────────────────────────────────────────────────────────
/**
 * ## 两套惯例，别混（这是这一段唯一的坑）
 *
 * 本项目的相机基是 `[right up fwd]`，**行列式 −1**（左手系，`pgo.mjs:35-52` 记着
 * 因为它按 SE(3) 写解析雅可比，代价反涨 300 倍）。
 * 而四元数只能表示**行列式 +1** 的旋转，所以中间必须过一次**固定的翻转**。
 *
 * 翻转不是随便挑一个轴取负。推导：设 `B0` 是 yaw=pitch=0 时的基
 * （`right=(−1,0,0)`、`up=(0,1,0)`、`fwd=(0,0,1)`，det = −1），
 * 要求 `basis = R · B0` 对所有姿态成立，且 `R` 是纯旋转。
 * `det(R·B0) = det(R)·det(B0) = +1·(−1) = −1` ✓，`R` 自然满足 det=+1。
 * 由 `B0 = diag(−1,1,1)` 得 **`R = basis · diag(−1,1,1)`**，即
 *
 * ```
 * R 的列 = [ −right, up, fwd ]      ← 只有第 0 列取负
 * ```
 *
 * 等价说法：四元数用的相机系是 **`x=相机左手方向(−right)、y=上、z=前`**，
 * 三轴构成右手系，且在 yaw=pitch=0 时恰好对上 MC 的 `right=−x / up=+y / fwd=+z`。
 *
 * > 🔴 别把它当成 OpenCV 那套 `x=右 y=下 z=前` —— 那套在恒等四元数下给出 `right=+x`，
 * > 与 MC 惯例差 180°，而**差值不会报错**，只会让整张地图转半圈
 * > （和 `depth.js` 文件头第 1 条警告的是同一类静默错）。单测 ⑦ 钉死这一格。
 *
 * > Android 的 `TYPE_ROTATION_VECTOR` 给的是「设备系 → 世界系」，设备系是
 * > `x=右, y=屏幕上方, z=屏幕外`，**跟这里差一个固定的安装变换**（摄像头朝向、
 * > 屏幕/镜头的物理夹角，通常还要一个绕 y 的 90°）。那个变换取决于具体机型和装机姿态，
 * > 属于采集端的事，应该在手机侧转好再传进来。这里只保证数学自洽。
 */
const Q_EPS = 1e-12;

/** 单位四元数 `{w,x,y,z}` → 3×3 矩阵，`M[row][col]`，列为旋转后的三轴。 */
export function quatToMatrix(q) {
  let { w, x, y, z } = q;
  const n = Math.hypot(w, x, y, z) || 1;
  w /= n; x /= n; y /= n; z /= n;
  return [
    [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
    [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
    [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
  ];
}

/** 3×3（正交、det=+1）→ 单位四元数 `{w,x,y,z}`。Shepperd 分支法，取最大分量保精度。 */
export function matrixToQuat(M) {
  const m00 = M[0][0], m01 = M[0][1], m02 = M[0][2];
  const m10 = M[1][0], m11 = M[1][1], m12 = M[1][2];
  const m20 = M[2][0], m21 = M[2][1], m22 = M[2][2];
  const tr = m00 + m11 + m22;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    return { w: 0.25 * s, x: (m21 - m12) / s, y: (m02 - m20) / s, z: (m10 - m01) / s };
  }
  if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    return { w: (m21 - m12) / s, x: 0.25 * s, y: (m01 + m10) / s, z: (m02 + m20) / s };
  }
  if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    return { w: (m02 - m20) / s, x: (m01 + m10) / s, y: 0.25 * s, z: (m12 + m21) / s };
  }
  const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
  return { w: (m10 - m01) / s, x: (m02 + m20) / s, y: (m12 + m21) / s, z: 0.25 * s };
}

/** 四元数 → 本项目的 `{right,up,fwd}`（见上面的翻转推导：只有第 0 列取负）。 */
export function basisOfQuat(q) {
  const M = quatToMatrix(q);
  return {
    right: [-M[0][0], -M[1][0], -M[2][0]],
    up: [M[0][1], M[1][1], M[2][1]],
    fwd: [M[0][2], M[1][2], M[2][2]],
  };
}

/** `{right,up,fwd}` → 四元数（`basisOfQuat` 的逆；`R 的列 = [−right, up, fwd]`）。 */
export function quatOfBasis(b) {
  const { right, up, fwd } = b;
  return matrixToQuat([
    [-right[0], up[0], fwd[0]],
    [-right[1], up[1], fwd[1]],
    [-right[2], up[2], fwd[2]],
  ]);
}

/**
 * 从 cam/frame 对象取相机三轴 —— **优先 `cam.basis`，其次 `(yaw,pitch,roll)`，最后退 `(yaw,pitch)`**。
 *
 * 这一个函数替代散在六处的 `basisOf(cam.yaw, cam.pitch)`（`occupancy.js:124`、
 * `render.mjs:29,152`、`planeprior.mjs:186,288`、`groundprior.mjs:99`、`measure.mjs:66`、
 * `tools/make-ground-labels.mjs:99`）。
 *
 * 🔴 散着写就会漏：`tsdf.js:265` 和 `occupancy.js:122` 一直知道要先看 `cam.basis`，
 * 但 `render.mjs` / `planeprior.mjs` / `groundprior.mjs` / **`measure.mjs`（覆盖率）**
 * 还在只读 yaw/pitch。加 roll 之前这种不一致不会发作（basis 与 yaw/pitch 同源），
 * 加了之后就是**静默错**：融合是对的、覆盖率却按错的朝向投影 ⇒ 采样点投到错的像素
 * ⇒ 覆盖率 0，而一个错都不报。真实数据接入的第一天就是这么翻的车。
 * 统一走这里，以后只要新增消费者就不可能漏。
 *
 * @param {{basis?:number[][], yaw?:number, pitch?:number, roll?:number}} cam
 * @returns {{fwd:number[], right:number[], up:number[]}}
 */
export function basisOfCam(cam) {
  if (cam && cam.basis) return basisFromMatrixLocal(cam.basis);
  if (cam && cam.roll !== undefined && cam.roll !== null) {
    return basisOfYPR(cam.yaw, cam.pitch, cam.roll);
  }
  return basisOf(cam?.yaw, cam?.pitch);
}

/** `basisFromMatrix` 的本地副本 —— 避免 `scene/depth.js` 反过来依赖 `tsdf.js`（会造成环）。 */
function basisFromMatrixLocal(M) {
  return {
    right: [M[0][0], M[1][0], M[2][0]],
    up: [M[0][1], M[1][1], M[2][1]],
    fwd: [M[0][2], M[1][2], M[2][2]],
  };
}

/** 世界位移 (dx,dy,dz) 在某个位姿的相机系里的分量。 */
export function decompose(pose, dx, dy, dz) {
  const { fwd, right } = basisOf(pose.yaw, pose.pitch);
  return {
    /** 横向（沿 right）：立体基线的唯一来源。 */
    lateral: right[0] * dx + right[1] * dy + right[2] * dz,
    /** 前后（沿 fwd）：必须是 0，否则极点进画面。 */
    forward: fwd[0] * dx + fwd[1] * dy + fwd[2] * dz,
    /** 竖直：上下台阶会让两帧错开，也得小。 */
    vertical: dy,
  };
}

/**
 * 两张灰度 + 两个位姿 → 世界点。
 *
 * @param {object} o
 * @param {Uint8Array} o.a  位移**之前**那一帧（灰度，w×h）
 * @param {Uint8Array} o.b  位移**之后**那一帧
 * @param {number} o.w @param {number} o.h
 * @param {number} o.f      焦距（像素）
 * @param {{x:number,y:number,z:number,yaw:number,pitch:number}} o.poseA
 * @param {{x:number,y:number,z:number,yaw:number,pitch:number}} o.poseB
 * @param {object} [o.opts] 见 DEPTH_DEFAULTS
 * @returns {{ok:boolean, why?:string, n?:number, pos?:Float32Array, wt?:Float32Array,
 *            baseline?:number, forward?:number, ms?:number}}
 *   `pos` 是 3n 个 float（世界坐标 x,y,z），`wt` 是 n 个权重（已按中位归一化）。
 */
export function framePoints(o) {
  const P = { ...DEPTH_DEFAULTS, ...o.opts };
  const { a, b, w, h, f, poseA, poseB } = o;

  const t0 = Date.now();
  /**
   * 朝向必须有效。`basisOf` 会把 `undefined/null` 当 0 用 —— 那是**静默错 180°**，
   * 点云看着像模像样，其实整个世界转了半圈。宁可在这里直接拒掉。
   */
  if (!Number.isFinite(poseA.yaw) || !Number.isFinite(poseB.yaw)) {
    return { ok: false, why: '位姿里没有朝向（yaw），不能测' };
  }
  const mv = decompose(poseA, poseB.x - poseA.x, poseB.y - poseA.y, poseB.z - poseA.z);
  const baseline = Math.abs(mv.lateral);

  // 前置检查：这三条任何一条不满足，出来的深度都是垃圾（见文件头第 2、3 条）
  if (Math.abs(mv.forward) > P.forwardTol) {
    return { ok: false, why: `这一步前后挪了 ${Math.abs(mv.forward).toFixed(2)} 格（>${P.forwardTol}），测不准` };
  }
  if (Math.abs(mv.vertical) > P.verticalTol) {
    return { ok: false, why: `这一步上下挪了 ${Math.abs(mv.vertical).toFixed(2)} 格（有台阶），测不准` };
  }
  if (baseline < P.minBaseline) {
    return { ok: false, why: `只挪了 ${baseline.toFixed(2)} 格，太短（<${P.minBaseline}）` };
  }

  // 往右挪：a 是左相机；往左挪：b 是左相机（视差符号才恒为正）
  const movedRight = mv.lateral > 0;
  const left = movedRight ? a : b;
  const rightImg = movedRight ? b : a;
  const origin = movedRight ? poseA : poseB;

  const disp = sgm(left, rightImg, w, h, {
    dmax: P.dmax, paths: P.paths ?? 4, lrTol: P.lrTol ?? 1.0, censusWin: P.censusWin ?? 5,
  });
  const Z = disparityToDepth(disp, f, baseline);

  const { fwd, right, up } = basisOf(origin.yaw, origin.pitch);
  const cx = w / 2 - 0.5;
  const cy = h / 2 - 0.5;
  const cap = Math.ceil(w / P.stride) * Math.ceil(h / P.stride);
  const pos = new Float32Array(cap * 3);
  const raw = new Float32Array(cap);
  let n = 0;

  for (let v = 0; v < h; v += P.stride) {
    const row = v * w;
    for (let u = 0; u < w; u += P.stride) {
      const z = Z[row + u];
      if (!(z >= P.zMin && z <= P.zMax)) continue;
      const x = ((u - cx) * z) / f;
      const y = ((cy - v) * z) / f;
      pos[n * 3] = origin.x + right[0] * x + up[0] * y + fwd[0] * z;
      pos[n * 3 + 1] = origin.y + right[1] * x + up[1] * y + fwd[1] * z;
      pos[n * 3 + 2] = origin.z + right[2] * x + up[2] * y + fwd[2] * z;
      const sig = depthSigma(z, f, baseline, P.sigmaD);
      raw[n] = 1 / (sig * sig + P.wEps);
      n += 1;
    }
  }

  // 按中位数归一化（与 `point_map.py` 同口径）：阈值 0.18 才与绝对尺度无关
  const wt = raw.subarray(0, n);
  let med = 1;
  if (n > 0) {
    const s = Float32Array.from(wt).sort();
    med = s[n >> 1] || 1;
  }
  for (let i = 0; i < n; i++) wt[i] /= med;

  return {
    ok: n > 0,
    why: n > 0 ? undefined : '这一帧没测出点（纯色面 / 贴太近）',
    n,
    pos: pos.subarray(0, n * 3),
    wt,
    baseline,
    forward: mv.forward,
    ms: Date.now() - t0,
  };
}
