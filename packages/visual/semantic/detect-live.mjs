/**
 * mc/detect-live.mjs — **在线检测器的编排层**：抓帧 → 差分 → 测距 → 扫描。
 *
 * 拆过一轮（2026-12-04）：原来这 506 行里揉着**三种时间尺度完全不同的感知**，
 * 为了同时满足它们，只能每轮把三件事全做一遍 —— 那就是"0.9 s 一轮"的直接来源。
 *
 * | 里面有什么 | 姿态要求 | 现在在哪 |
 * |---|---|---|
 * | 两帧差分 → 团块 → 方位 | **相机静止** | `perceive/diff.mjs` |
 * | 双目横移测距（视差） | **必须动**（`Z=f·B/d`） | `perceive/range.mjs` |
 * | 低头补扫 + 扇区（VFH） | **必须转头** | `perceive/scan.mjs` |
 *
 * 这个文件现在只干一件事：**按调用方要的东西，决定这一轮做哪几件**。
 * 行为由 `test/golden/detect-live.json` 锁住（`node --test test/detect-live-golden.test.mjs`）——
 * 拆文件期间它必须逐位一致。
 *
 * ## 一次 `detect()` 干什么（约 0.7 s）
 *
 * ```
 * 拍 F1 ──等 280 ms──> 拍 F2      相机**不动**：F1/F2 的差异 = 动的东西
 *        ↓
 *   差分 → 最大连通块 → 质心 → 方位偏移 = atan2(u−cx, fx)
 *        ↓
 *   横移基线 B → 拍 F3 → mask 内块匹配 → 视差 → Z = fx·B/d
 *        ↓
 *   横移回来（否则每轮都会往右漂，人也越走越偏）
 * ```
 *
 * ## 三条边界（都不是 bug，是方法的性质）
 *
 * 1. **相机必须停住**。转头/走路的那一帧不能拿来差分。调用方负责"停下来再问"。
 * 2. **完全静止的怪看不见**。差分靠运动 —— 现实里"站着不动的人"和"蜡像"也分不开。
 *    要打静止目标只能靠认怪模型（`perceive/mobs.mjs`）。
 * 3. **横向基线是开环的**（`strafe` 有 ±15% 误差），所以距离有同量级偏差。
 */

import { asFrame, dilateMask } from './detect.mjs';
import { toGray } from './stereo.mjs';
import { mergeScans } from '../scan.mjs';
import {
  diffPair, cameraMoving, pickBlob, blobRoi, traceTopBlobs,
} from './perceive/diff.mjs';
import { measureRange, dMaxFor } from './perceive/range.mjs';
import { createScan } from './perceive/scan.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * @param {object} deps
 * @param {() => Promise<object|null>} deps.grab 抓一帧（`grabFrame` 的返回就行）
 * @param {(m:number) => Promise<any>} deps.strafe 沿**相机右手**平移 m 米（负数 = 左）
 * @param {(deg:number) => Promise<any>} [deps.look] 相对俯仰（**正 = 抬头**），低头扫描要用
 * @param {() => Promise<any>} [deps.level] 把视线**绝对**放平（不传就没法低头扫）
 * @param {number} deps.fx 焦距（像素）
 * @param {number} deps.baseline 每次视差测量用的横移量（米）
 * @param {object} [opts]
 * @param {number} [opts.gapMs=280]      两帧之间隔多久（太短动得不够、太长会撞上别的变化）
 * @param {number} [opts.settleMs=160]   横移之后等画面稳定
 * @param {number} [opts.yTopFrac=0.10]  裁剪上沿（云）
 * @param {number} [opts.yBotFrac=0.70]  裁剪下沿（HUD + 自己的手）
 * @param {number} [opts.thr=40]         差分阈值
 * @param {number} [opts.minArea=250]    团块最小面积
 * @param {number} [opts.dilate=3]       给视差 ROI 外扩多少像素
 * @param {boolean} [opts.withRange=true] 要不要测距（false 就只给方位，快一半）
 * @param {number[]} [opts.downDegs=[25,45]] 低头扫描的角度（正数 = 低头多少度，多级互补）
 * @param {(m:string)=>void} [opts.log]
 */
export function createVision(deps) {
  const { grab, strafe, fx, baseline, look, level } = deps;
  const o = deps.opts ?? {};
  const gapMs = o.gapMs ?? 280;
  const settleMs = o.settleMs ?? 160;
  const yTopFrac = o.yTopFrac ?? 0.10;
  const yBotFrac = o.yBotFrac ?? 0.70;
  const thr = o.thr ?? 40;
  const minArea = o.minArea ?? 250;
  const dilate = o.dilate ?? 3;
  const withRange = o.withRange !== false;
  const log = o.log ?? (() => {});

  const scanner = createScan({ grab, strafe, look, level, fx, baseline, opts: o });
  const { computeScan, scanOnly, scanDown } = scanner;

  let last = null;

  async function detect(callOpts = {}) {
    const wantRange = callOpts.withRange ?? withRange;
    // 采样前先站定：刚走完/刚转完的那一两百毫秒里人还在减速，整幅画面都在平移
    await sleep(o.preMs ?? 150);
    let f1 = asFrame(await grab());
    if (!f1) { log('抓帧失败'); return null; }
    await sleep(gapMs);
    let f2 = asFrame(await grab());
    if (!f2) { log('抓帧失败'); return null; }

    let d = diffPair(f2, f1, { thr, yTopFrac, yBotFrac });

    /**
     * **整幅画面都在动 ⇒ 是我自己在动，不是目标。**
     *
     * 🔴 但"还没停稳"不等于"看不见"，必须重抓，不能丢这一轮：实测走完 1.2 m 之后
     * 182 ms 还有 58% 像素在变，398 ms 才降到 0.0%，而调用方只等 220+150 ms。
     * 原来丢掉这一帧，调用方记成"没看见"，连着三轮就判 `target-gone`。
     */
    for (let t = 0; t < (o.stillTries ?? 2) && cameraMoving(d, o); t++) {
      log(`整体在动（${(100 * d.nChanged / d.area).toFixed(0)}%），等 ${o.stillWaitMs ?? 300} ms 重抓`);
      await sleep(o.stillWaitMs ?? 300);
      f1 = asFrame(await grab());
      if (!f1) break;
      await sleep(gapMs);
      f2 = asFrame(await grab());
      if (!f2) break;
      d = diffPair(f2, f1, { thr, yTopFrac, yBotFrac });
    }
    const { nChanged } = d;

    if (cameraMoving(d, o)) {
      last = { blob: null, nChanged, cameraMoving: true, noData: true, reason: 'camera-moving' };
      log(`画面整体在动（${(100 * nChanged / d.area).toFixed(0)}%），这一帧不算`);
      return null;
    }

    const { blob, big, offDeg } = pickBlob(d, { ...o, fx });
    if (!blob) {
      /**
       * 🔴 **这是"没看见"，不是"看不清"** —— 必须让调用方记成一次 miss。
       * 相机在动/抓帧失败才是"这一帧不可用"。
       */
      last = { blob: null, nChanged, reason: 'no-blob' };
      return null;
    }

    /** 灰度帧留一份：近身跟踪（`mc/track.mjs`）要拿它当模板种子 */
    const g2 = toGray(f2);

    /** 诊断：前 5 个候选都记下来（只在 `trace` 时算） */
    const blobs = o.trace
      ? traceTopBlobs(d, { minArea, blobGrow: o.blobGrow ?? 5, pick: blob })
      : null;

    let rangeM = null;
    let disparity = null;
    let matchRate = null;
    let spread = null;
    let scan = null;
    if (big) rangeM = o.closeRangeM ?? 1.2;
    else if (wantRange) {
      // 横移 → 拍 → 移回。移回失败也不致命（下一轮会重新转向）
      await strafe(baseline);
      await sleep(settleMs);
      const f3 = asFrame(await grab());
      await strafe(-baseline);
      if (f3) {
        const g3 = toGray(f3);
        const r = measureRange(g2, g3, d.W, d.H, blobRoi(blob, d, dilate), { fx, baseline });
        matchRate = r.matchRate;
        spread = r.spread;
        if (r.disparity) {
          disparity = r.disparity;
          rangeM = r.rangeM;
        }
        /**
         * **同一对视差图，顺手做一次环境扫描**（绕障要用整片，不是只要目标那一点）。
         *
         * 🔴 **目标不是障碍**：扫描和测距用的是同一对帧，僵尸自己在画面里就是一片
         * "比脚面高"的点。不剔掉的话 `pickHeading` 会朝着**离开僵尸**的方向偏 10~45°
         * （实测空场日志 `测 45.5° 偏移` = AI 自己转偏 25°）。
         */
        if (o.withScan !== false) {
          const skip = blob.mask ? dilateMask(blob.mask, d.W, d.H, o.scanSkipDilate ?? 4) : null;
          scan = computeScan(g2, g3, d.W, d.H, dMaxFor(fx, baseline), 0, skip);
          /**
           * 低头补扫**只在要往前走的时候才值这个钱**（多 4 帧 + 两次转视角 ≈ 1.2 s）。
           * 打怪前 4 m 都是怪自己送上门，没必要；探路（`scanOnly`）默认开。
           */
          if (callOpts.lookDown ?? o.lookDown ?? false) {
            const down = await scanDown();
            if (down) scan = mergeScans([scan, down]) ?? scan;
          }
        }
      }
    }

    last = {
      blob, nChanged, disparity, matchRate, spread, W: d.W, H: d.H, big, scan,
      gray: g2,
      /** 原始帧（近身跟踪要 RGB 模板，见 `mc/track.mjs`） */
      frame: f2,
      blobs,
    };
    return {
      offDeg,
      rangeM,
      disparity,
      matchRate,
      big,
      scan,
      centroid: [blob.cx, blob.cy],
      wPx: blob.wPx,
      hPx: blob.hPx,
      /** bbox 左上右下（像素）—— 调"团块到底是什么"只能看这个 */
      blobBox: [blob.x0, blob.y0, blob.x1, blob.y1],
      n: blob.n,
      W: d.W,
      H: d.H,
      /** 诊断用：前 5 个候选（只有 `opts.trace` 才有） */
      blobs,
    };
  }

  return { detect, scanOnly, get last() { return last; } };
}
