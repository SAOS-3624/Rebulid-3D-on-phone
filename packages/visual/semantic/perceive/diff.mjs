/**
 * mc/perceive/diff.mjs — **单帧对 → 目标**：两帧差分 → 团块 → 方位。
 *
 * 从 `mc/detect-live.mjs` 抽出来的第一件事。抽出来的理由不是"文件太长"，是
 * **时间尺度**：差分要求相机**静止**，而双目测距要求相机**动**（`range.mjs`），
 * 低头扫描要求相机**转头**（`scan.mjs`）。三件事揉在一个函数里，就只能每轮
 * 把三件事全做一遍 —— 那就是"0.9 s 一轮"的来源。
 *
 * ## 这个模块的契约
 *
 * ```
 * diffPair(f1, f2)   → 变化掩膜（相机在动时**不夹带任何语义**）
 * cameraMoving(d)    → 这一对帧算不算"我自己在动"
 * pickBlob(d)        → 团块 + 方位（含全部"什么不是人"的判据）
 * blobRoi(blob, d)   → 给测距用的实心 ROI
 * ```
 *
 * 全部是**纯函数**（除了读帧对象），所以能直接单测；`detect-live.mjs` 只剩编排。
 *
 * ## 🔴 这里每一条判据都是踩出来的（不许"顺手优化"）
 *
 * | 判据 | 挡的是什么 |
 * |---|---|
 * | `cameraMoving` 要看**铺满程度**而不只是变化比例 | 贴脸的目标占 1/3 画面，会被判成"我在动" |
 * | `rejectBlob` 的 `maxWFrac 0.45` | 相机在动时整屏平移那一块 |
 * | `rejectBlob` 的 `minAspect 0.55` | 走路惯性残留的**横带**（会给出 `offDeg=0` 假方位） |
 * | `rejectBlob` 的 `maxTopFrac 0.55` | 自己的手/剑（永远在画面底部） |
 * | `rejectBlob` 的 `minFill 0.15` | 云和树影（"细条"），实测填充率 3.6% |
 * | `onFace` 单独一条路 | 糊满屏时质心是噪声（±120°），只能"夹到 ±25°" |
 */

import {
  diffChanged, changedSpread, biggestBlob, topBlobs, bearingOffsetDeg, dilateMask, fillHoles,
} from '../detect.mjs';

/**
 * 上下裁剪（上面是云，下面是 HUD/自己的手）。
 * @param {number} H
 * @param {object} [o] `{yTopFrac=0.10, yBotFrac=0.70}`
 */
export function cropRows(H, o = {}) {
  return {
    y0: Math.round(H * (o.yTopFrac ?? 0.10)),
    y1: Math.round(H * (o.yBotFrac ?? 0.70)),
  };
}

/**
 * 一对帧 → 变化掩膜。
 *
 * @param {{w,h,data,channels}} f2 后一帧
 * @param {{w,h,data,channels}} f1 前一帧
 * @param {object} [o] `{thr=40, yTopFrac, yBotFrac}`
 * @returns {{mask:Uint8Array, nChanged:number, area:number, W:number, H:number, y0:number, y1:number}}
 */
export function diffPair(f2, f1, o = {}) {
  const { y0, y1 } = cropRows(f2.h, o);
  const diff = diffChanged(f2, f1, { thr: o.thr ?? 40, y0, y1 });
  return {
    ...diff,
    W: f2.w,
    H: f2.h,
    y0,
    y1,
    area: (y1 - y0 + 1) * f2.w,
  };
}

/**
 * **整幅画面都在动 ⇒ 是我自己在动，不是目标。**
 *
 * 🔴 只看"变化像素占比 > 12%"会把**贴脸的目标**也判成相机在动（一只僵尸在 1.5 m 处
 * 就占画面宽度 1/3）。所以还要看变化**铺没铺满**：相机平移会让 3×3 里大部分块都变，
 * 目标只让它自己那几块变。
 */
export function cameraMoving(d, o = {}) {
  return d.nChanged > d.area * (o.maxChangedFrac ?? 0.12)
    && changedSpread(d.mask, d.W, d.H, {
      x0: 0, x1: d.W - 1, y0: d.y0, y1: d.y1, blockFrac: o.spreadBlockFrac ?? 0.25,
    }) >= (o.spreadHot ?? 0.6);
}

/** 团块填充率（"实心块" vs "细条"） */
export const fillOf = (b) => b.n / Math.max(1, b.wPx * b.hPx);

/**
 * 变化掩膜 → **这一帧的目标团块 + 方位**。
 *
 * @param {ReturnType<typeof diffPair>} d
 * @param {object} [o]
 * @param {number} [o.minArea=250]   团块最小面积
 * @param {number} [o.blobGrow=5]    连通前先膨胀几像素
 * @param {number} [o.minAspect=0.55] `h/w` 低于它 = 横带 = 不是人
 * @param {number} [o.maxWFrac=0.45] 宽度超过画面这个比例 = 整屏平移 = 不是一个人
 * @param {number} [o.minBlobH=55]   高度下限
 * @param {number} [o.maxTopFrac=0.55] 顶部低于这里 = 自己的手
 * @param {number} [o.minFill=0.15]  填充率下限
 * @param {number} [o.bigFrac=0.28]  "贴脸"的宽度门槛
 * @param {number} [o.onFaceFill=0.2] "贴脸"的填充率门槛
 * @param {number} [o.fx] 焦距（算方位要用）
 * @returns {{blob:object|null, onFace:boolean, big:boolean, offDeg:number|null}}
 */
export function pickBlob(d, o = {}) {
  const { mask, W, H } = d;
  const minArea = o.minArea ?? 250;
  const grow = o.blobGrow ?? 5;
  const rejectBlob = (b) => b.hPx < b.wPx * (o.minAspect ?? 0.55)
    || b.wPx > W * (o.maxWFrac ?? 0.45)
    || b.hPx < (o.minBlobH ?? 55)
    || b.y0 > H * (o.maxTopFrac ?? 0.55)
    || fillOf(b) < (o.minFill ?? 0.15);

  const raw = biggestBlob(mask, W, H, { minArea, grow });
  /** 贴脸：又宽又高、还实心 ⇒ 有东西直接糊在脸上 */
  const onFace = !!raw
    && raw.wPx > W * (o.bigFrac ?? 0.28)
    && raw.hPx > H * 0.35
    && fillOf(raw) > (o.onFaceFill ?? 0.2);
  const blob = onFace ? raw : biggestBlob(mask, W, H, { minArea, grow, reject: rejectBlob });
  if (!blob) return { blob: null, onFace, big: onFace, offDeg: null };

  /**
   * 贴脸时**不能用原始质心**（整屏都在动，质心是噪声，实测能给出 ±120°），
   * 但也不能扔 —— 大片糊在左半边和糊在右半边，方向信息是真的。所以**夹到 ±25°**。
   */
  const offRaw = bearingOffsetDeg(blob.cx, W, o.fx);
  const offDeg = onFace ? Math.max(-25, Math.min(25, offRaw)) : offRaw;
  return { blob, onFace, big: onFace, offDeg };
}

/**
 * **测距用的实心 ROI** = 运动轮廓 → 外扩 → 填洞。
 *
 * 填洞不能省：朝你走来的怪，差分只给出"新旧轮廓之间那一圈"，直接外扩到 bbox
 * 会让背景（平地）占多数 —— 背景平面的视差比人更整齐，直方图的峰被它抢走，
 * 实测 8 m 报成 9.65 m。
 *
 * @param {object} blob `biggestBlob` 的返回
 * @param {{W:number,H:number}} d
 * @param {number} [dilate=3]
 */
export function blobRoi(blob, d, dilate = 3) {
  return fillHoles(
    dilateMask(blob.mask, d.W, d.H, dilate),
    d.W, d.H,
    { x0: blob.x0 - 5, x1: blob.x1 + 5, y0: blob.y0 - 5, y1: blob.y1 + 5 },
  );
}

/**
 * 诊断：**前 k 个候选**（"第一名错了、第二名才是对的"这种情况只能看这个）。
 * 只在 `trace` 时调用 —— 多跑一遍连通域要 10~20 ms。
 *
 * @param {ReturnType<typeof diffPair>} d
 * @param {object} [o] `{k=5, minArea, blobGrow, pick}` `pick` = 这一轮选中的那个团块
 */
export function traceTopBlobs(d, o = {}) {
  const minArea = o.minArea ?? 250;
  const pick = o.pick ?? null;
  return topBlobs(d.mask, d.W, d.H, {
    k: o.k ?? 5, minArea: Math.max(40, minArea >> 2), grow: o.blobGrow ?? 5,
  }).map((b) => ({
    n: b.n,
    box: [b.x0, b.y0, b.x1, b.y1],
    w: b.wPx,
    h: b.hPx,
    aspect: +(b.hPx / Math.max(1, b.wPx)).toFixed(2),
    pick: !!pick && (b === pick || (b.x0 === pick.x0 && b.y0 === pick.y0 && b.n === pick.n)),
  }));
}
