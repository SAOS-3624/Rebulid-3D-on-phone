/**
 * mc/perceive/range.mjs — **双目横移测距**：一个基线两帧 → 视差 → 距离。
 *
 * 从 `mc/detect-live.mjs` 抽出来的第二件事。
 *
 * ## 为什么它必须单独一个文件
 *
 * 视差**天生要动**：`Z = f·B/d` 里的 `d` 是"相机横移 B 米之后，物体在画面上挪了几像素"。
 * 相机动不了，就一个视差也测不出来。所以它和差分（要求静止）、扫描（要求转头）
 * 是**三种互相冲突的姿态要求** —— 揉在一起就只能每轮全做一遍。
 *
 * 拆出来之后，内环可以只调 `diff`，把 `range` 降到 5 Hz 挂边上。
 *
 * ## 精度边界（写在明处，免得被当成 bug）
 *
 * - 基线是**开环**的（`strafe` 有 ±15% 误差）⇒ 距离同量级偏差。
 * - 1.4 m 以内废掉：0.5 m 基线在 1.4 m 上是 19° 视差，两个视角看到的不是同一个面。
 *   近身改用"框宽反推"（`FX*BODY_W/wPx`），那条在 `vision-combat` 里。
 */

import { disparityInMask, rangeFromDisparity } from '../stereo.mjs';

/** 一堆 ROI 采样里的最小视差搜索窗（米 → 像素）：比 1.2 m 更近的不测 */
export function dMaxFor(fx, baseline, zMin = 1.2) {
  return Math.min(400, Math.ceil((fx * baseline) / zMin));
}

/**
 * ROI 内测距。
 *
 * @param {Uint8Array} gA 横移**前**那一帧的灰度
 * @param {Uint8Array} gB 横移**后**那一帧的灰度
 * @param {number} W @param {number} H
 * @param {Uint8Array} roi 参与匹配的掩膜（见 `diff.mjs::blobRoi`）
 * @param {{fx:number, baseline:number}} cam
 * @returns {{disparity:number|null, rangeM:number|null, matchRate:number, spread:number}}
 */
export function measureRange(gA, gB, W, H, roi, cam) {
  const dis = disparityInMask(gA, gB, W, H, roi, {
    stride: 3,
    erode: 2,
    minSamples: 12,
    match: {
      half: 3,
      dMin: 0,
      dMax: dMaxFor(cam.fx, cam.baseline),
      maxMeanSad: 30,
      minRatio: 1.10,
    },
  });
  const out = {
    disparity: null, rangeM: null, matchRate: dis.matchRate, spread: dis.spread,
  };
  if (dis.medianDisparity) {
    out.disparity = dis.medianDisparity;
    out.rangeM = rangeFromDisparity(dis.medianDisparity, { fx: cam.fx, baseline: cam.baseline });
  }
  return out;
}
