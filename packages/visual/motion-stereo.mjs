/**
 * motion-stereo.mjs — **运动基线立体**：用同一条轨迹上的**两帧**当一台双目。
 *
 * ## 为什么手机端必须走这条
 *
 * 手机只有一颗摄像头。现有 `depthsrc.mjs` 的 SGM 需要"同一时刻、两个位置"的双目对，
 * 真实扫描给不了（`dataset-real.mjs::views()` 的 `b`/`c` 恒为 null）。
 * 但**人走一步，就有了一条基线** —— 只要两帧之间有横向位移，它们就是台双目。
 *
 * 实测对照（office0，真值位姿）：
 *
 * | 深度来源 | 精度中位 | 覆盖率 | 幽灵 |
 * |---|---|---|---|
 * | 真值深度 | 1.9 cm | 81.2% | 116 |
 * | 单目 ZipDepth | 2.1 cm | **41.6%** | **2146** |
 * | **运动基线立体（本模块）** | 见 `tools/probe-motion-stereo.mjs` | | |
 *
 * 单目深度形状还行但尺度每帧漂 37%、覆盖一半；运动基线立体有**真实尺度**
 * （`Z = f·b/d`，b 是真实位移），所以精度上限由基线决定，且不靠模型。
 *
 * ## 深度分辨率由基线决定（这是选帧对的核心公式）
 *
 * ```
 * 视差      d = f·b / Z
 * 深度误差  δZ = Z² / (f·b) · δd      （δd 约 0.2~0.5 像素，亚像素插值后）
 * ```
 *
 * 例：f=300（600 宽降采样）、Z=3 m、b=0.17 m（走一步）
 *   → d = 300·0.17/3 = **17 px**，δZ(δd=0.3) = 9/(300·0.17)·0.3 = **5.3 cm**
 *
 * 所以**基线越长越准，但重叠越少**。`pickPair()` 就是在这两者间挑：
 * 从"最近可用间隔"开始往远处试，直到重叠率掉下阈值。
 *
 * ## 🔴 三种必须拒绝的帧对（否则算出的是"看起来有深度"的噪声）
 *
 * 1. **纯前向运动**：基线沿光轴 ⇒ 横向视差 ≈ 0 ⇒ 深度完全不可观。
 *    判据：`lateral / |Δ|` 太小（默认 < 0.25）。
 * 2. **基线太短**：视差只有几像素 ⇒ 量化误差吃满。
 *    判据：`f·b/Z_tipical < 8 px`。
 * 3. **朝向差太大**：重叠区小、整流重采样损失大。
 *    判据：相对转角 > `maxRotDeg`（默认 25°）。
 *
 * 这三种都不是"精度差一点"，是**结果没有意义**。必须显式拒绝并给出理由。
 */
import { half, basisOfCam } from './scene/depth.js';
import { sgmSolve, sgmFinish } from './depthsrc.mjs';

/**
 * 两帧在世界系里的相对几何 —— 判"能不能当立体对"的全部依据都从这里来。
 *
 * @param {object} fA 帧 A（`{id, pos, yaw, pitch, roll?}`）
 * @param {object} fB 帧 B
 * @returns {{dist:number, baselineLateral:number, baselineVertical:number, baselineForward:number,
 *            lateralRatio:number, rotDeg:number, along:number[]}}
 *   `baselineLateral` 是沿 **A 的 right** 的分量（双目基线长度用它）；
 *   `baselineForward` 沿光轴（纯前向运动时它占主导 ⇒ 退化成"没有基线"）。
 */
export function relativeGeometry(fA, fB) {
  const bA = basisOfCam(fA);
  const bB = basisOfCam(fB);
  const d = [fB.pos[0] - fA.pos[0], fB.pos[1] - fA.pos[1], fB.pos[2] - fA.pos[2]];
  const dist = Math.hypot(d[0], d[1], d[2]);
  const lat = bA.right[0] * d[0] + bA.right[1] * d[1] + bA.right[2] * d[2];
  const ver = bA.up[0] * d[0] + bA.up[1] * d[1] + bA.up[2] * d[2];
  const fwd = bA.fwd[0] * d[0] + bA.fwd[1] * d[1] + bA.fwd[2] * d[2];
  // 两个光轴的夹角（度）。`fwd` 都是单位向量
  const dot = Math.max(-1, Math.min(1, bA.fwd[0] * bB.fwd[0] + bA.fwd[1] * bB.fwd[1] + bA.fwd[2] * bB.fwd[2]));
  const rotDeg = Math.acos(dot) * 180 / Math.PI;
  return {
    dist,
    baselineLateral: Math.abs(lat),
    baselineVertical: Math.abs(ver),
    baselineForward: Math.abs(fwd),
    lateralRatio: dist > 1e-9 ? Math.abs(lat) / dist : 0,
    rotDeg,
    along: d,
  };
}

/**
 * 判一对帧"能不能当立体对"，不能就给出**具体理由**（不要只说 ok=false）。
 *
 * @param {{dist,baselineLateral,lateralRatio,rotDeg}} g `relativeGeometry` 的返回
 * @param {object} [opts]
 * @param {number} [opts.f=300]        焦距（像素）
 * @param {number} [opts.zTypical=3]   典型工作距离（米），用来估视差
 * @param {number} [opts.minDisp=8]    最少要有多少像素视差
 * @param {number} [opts.minLateralRatio=0.25] 横向分量至少要占总位移多少
 * @param {number} [opts.maxRotDeg=25] 两帧朝向差上限
 * @returns {{ok:boolean, why?:string, disparity?:number, depthRes?:number}}
 *   `depthRes` = 在 `zTypical` 处的单像素深度分辨率（米/像素），越小越好。
 */
export function judgePair(g, opts = {}) {
  const f = opts.f ?? 300;
  const z = opts.zTypical ?? 3;
  const minDisp = opts.minDisp ?? 8;
  const minLat = opts.minLateralRatio ?? 0.25;
  const maxRot = opts.maxRotDeg ?? 25;

  if (!(g.baselineLateral > 1e-6)) {
    return { ok: false, why: '基线横向分量为 0（纯前后运动），视差不可观' };
  }
  if (g.lateralRatio < minLat) {
    return {
      ok: false,
      why: `位移主要沿光轴（横向只占 ${(g.lateralRatio * 100).toFixed(0)}%），视差太小`,
    };
  }
  if (g.rotDeg > maxRot) {
    return { ok: false, why: `两帧朝向差 ${g.rotDeg.toFixed(1)}° 超过 ${maxRot}°` };
  }
  const disp = (f * g.baselineLateral) / z;
  if (disp < minDisp) {
    return { ok: false, why: `视差只有 ${disp.toFixed(1)} px（要求 ≥${minDisp}），基线 ${g.baselineLateral.toFixed(2)} m 太短` };
  }
  // 深度分辨率：Z²/(f·b)，单位"米/像素"
  return { ok: true, disparity: disp, depthRes: (z * z) / (f * g.baselineLateral) };
}

/**
 * 沿轨迹给一帧 A 挑最好的搭档。
 *
 * 策略：从 `minStep` 开始逐步加间隔（基线变大、精度变好、重叠变少），
 * 取**第一个满足全部判据、且重叠率仍 ≥ `minOverlap`** 的那个。
 * 没挑到就返回 `null` —— 这一帧做不了立体，如实说，不要硬凑。
 *
 * @param {object[]} frames 整条轨迹
 * @param {number} idxA A 的下标
 * @param {object} [opts]
 * @param {number} [opts.minStep=2] @param {number} [opts.maxStep=12]
 * @param {number} [opts.minOverlap=0.3] 粗估的重叠率下限
 * @returns {{idxB:number, geo:object, judge:object}|null}
 */
export function pickPair(frames, idxA, opts = {}) {
  const f = opts.f ?? 300;
  const minStep = opts.minStep ?? 2;
  const maxStep = opts.maxStep ?? 12;
  const minOverlap = opts.minOverlap ?? 0.3;
  const A = frames[idxA];
  if (!A) return null;

  let best = null;
  for (let step = minStep; step <= maxStep; step++) {
    for (const dir of [1, -1]) {                    // 前后都试：有时前向才有横向
      const j = idxA + dir * step;
      if (j < 0 || j >= frames.length) continue;
      const g = relativeGeometry(A, frames[j]);
      const jd = judgePair(g, { f, zTypical: opts.zTypical ?? 3, ...opts });
      if (!jd.ok) continue;
      // 重叠粗估：视场半角的余弦关系 —— 位移越大、朝向差越大，重叠越少
      const halfFov = (opts.halfFovDeg ?? 30) * Math.PI / 180;
      const overlap = Math.max(0, Math.min(1, 1 - (g.rotDeg / (2 * 180 * halfFov / Math.PI)) - (g.dist / (opts.zTypical ?? 3)) * 0.15));
      if (overlap < minOverlap) continue;
      // 同一个 step 的两个方向，取深度分辨率更好的
      if (!best || jd.depthRes < best.judge.depthRes) best = { idxB: j, geo: g, judge: jd, overlap };
    }
    if (best) break;                                 // 最近的可用间隔就够，别贪长基线
  }
  return best;
}

/**
 * 用两帧做一次立体，出深度图。
 *
 * 🔴 **深度属于 A 的（整流后）相机系**，不是 B 的。返回的 `cam` 就是那台相机，
 * 融合/跟踪必须用它，用 A 原来的 `cam` 会差一个旋转。
 *
 * @param {object} scene `loadRealScene` 的返回
 * @param {string} idA @param {string} idB
 * @param {object} [opts]
 * @param {number} [opts.res=600] 工作宽度（会按整数倍减半）
 * @returns {{ok:boolean, why?:string, depth?:Float32Array, w?:number, h?:number,
 *            cam?:object, baseline?:number, geo?:object, sgm?:object}}
 */
export async function stereoFromPair(scene, idA, idB, opts = {}) {
  const fA = scene.frame(idA);
  const fB = scene.frame(idB);
  if (!fA || !fB) return { ok: false, why: `帧不存在：${!fA ? idA : idB}` };

  const geo = relativeGeometry(fA, fB);
  const res = opts.res ?? 600;
  // 判据用降采样后的焦距（f 会跟着减半）
  let fEff = scene.f, wEff = scene.w;
  while (res * 2 <= wEff) { wEff >>= 1; fEff /= 2; }
  const jd = judgePair(geo, { ...opts, f: fEff, zTypical: opts.zTypical ?? 3 });
  if (!jd.ok) return { ok: false, why: jd.why, geo };

  /**
   * 构造**伪 view**喂给现成的 `sgmSolve`。
   *
   * 为什么要绕这一下：`sgmSolve` 背后是 `preparePair` → `rectifyPair` → `sgmDense`，
   * 这一整条已经把"谁是左相机 / 降采样 / 整流 / 视差转深度"处理得很干净。
   * 为了运动基线另写一份几何，就是第二份会慢慢跑偏的实现。
   */
  const view = {
    view: 0,
    a: fA, b: fB, c: null,
    camA: camOf(scene, fA), camB: camOf(scene, fB), camC: null,
  };
  const r = await sgmSolve(scene, view, {
    ...opts,
    res,
    ref: 'a',
    pair: 'b',
  });
  const fin = sgmFinish(r, opts);
  if (!fin || !fin.depth) {
    return { ok: false, why: 'SGM 没产出深度（可能是有效像素太少）', geo, sgm: r };
  }
  return {
    ok: true, depth: fin.depth, w: fin.w, h: fin.h, cam: fin.cam,
    baseline: r.baseline, geo, judge: jd, sgm: r,
  };
}

/** 帧 → cam（带 basis，因为运动基线必须吃 roll）。 */
function camOf(scene, fr) {
  const b = basisOfCam(fr);
  return {
    pos: fr.pos, yaw: fr.yaw, pitch: fr.pitch, roll: fr.roll ?? 0,
    basis: [
      [b.right[0], b.up[0], b.fwd[0]],
      [b.right[1], b.up[1], b.fwd[1]],
      [b.right[2], b.up[2], b.fwd[2]],
    ],
    f: scene.f, cx: scene.cx, cy: scene.cy,
  };
}

export { half };
