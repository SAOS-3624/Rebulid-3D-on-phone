/**
 * mc/perceive/scan.mjs — **环境扇区**：横移一对帧 → 点云 → VFH 扇区表。
 *
 * 从 `mc/detect-live.mjs` 抽出来的第三件事。算法本身在 `mc/scan.mjs`（`polarScan` /
 * `mergeScans` / `pickHeading`），这里只负责**取数**：什么时候横移、什么时候低头、
 * 点云按什么范围裁。
 *
 * ## 为什么它要单独一个文件
 *
 * 它要求相机**转头**（低头补扫）并**横移**（视差），一次 1~2 s。
 * 打怪时这个钱花得不值（怪会自己走过来）；探路时非花不可（坑边进了 3 m 就从平视画面里消失）。
 * 所以它必须是"可以按需调、可以降频调"的独立能力，而不是每轮捆绑。
 *
 * ## 🔴 三档俯角各自的数（改之前先读 `mc/scan.mjs` 和交接文档 §4）
 *
 * | 俯角 | 能看到的地面 | 用途 |
 * |---|---|---|
 * | 0°  | 3 ~ 9 m | 远处障碍、坎 |
 * | 25° | 1.2 ~ 7.9 m | 坑边 |
 * | 45° | **0.5 ~ 2.6 m** | 站到坑边之后的最后一眼 |
 *
 * 45° 那一档的参数是**单独一套**（`zMin 1.05 / zMax 3.2 / minObstacleH 1.2 / minFarForPit 1.5`）：
 * 不单独调的话，近场深度低估会把平地判成 0.7 m 高的障碍，AI 站在台中央不敢动。
 */

import { toGray } from '../stereo.mjs';
import { disparityMap, pointsFromDisparity } from '../stereo.mjs';
import { polarScan, mergeScans } from '../../scan.mjs';
import { asFrame } from '../detect.mjs';
import { dMaxFor } from './range.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * @param {object} deps
 * @param {() => Promise<object|null>} deps.grab
 * @param {(m:number) => Promise<any>} deps.strafe
 * @param {(deg:number) => Promise<any>} [deps.look]  相对俯仰（**正 = 抬头**）
 * @param {() => Promise<any>} [deps.level]           绝对放平
 * @param {number} deps.fx @param {number} deps.baseline
 * @param {object} [deps.opts]
 */
export function createScan(deps) {
  const { grab, strafe, look, level, fx, baseline } = deps;
  const o = deps.opts ?? {};
  const settleMs = o.settleMs ?? 160;
  const log = o.log ?? (() => {});

  /**
   * 一对灰度帧 → 环境扇区。`gA` 是**横移前**那一帧，`gB` 是**横移后**（相机往右挪）。
   * 单独抽出来是为了让"只扫不看目标"（纯导航）也能复用同一套参数。
   *
   * @param {number} [pitchDeg=0] 拍这对帧时**镜头低了多少度**（正 = 低头）。
   *   点云会按它转回水平朝前系，所以 `polarScan` 那套"地面就是 y=eyeH"的判据照样成立。
   * @param {Uint8Array|null} [skipMask] 不参与扫描的像素（目标自己不是障碍）
   */
  function computeScan(gA, gB, W, H, dMax, pitchDeg = 0, skipMask = null) {
    const dm = disparityMap(gA, gB, W, H, {
      stride: o.scanStride ?? 12,
      dMin: 1,
      dMax,
      y0: Math.round(H * (o.scanTopFrac ?? 0.33)),
      y1: Math.round(H * (o.scanBotFrac ?? 0.88)),
      maxMeanSad: 30,
      minRatio: 1.06,
    });
    const { xyz } = pointsFromDisparity(dm, W, H,
      /**
       * 🔴 `zMin` 必须把**自己的手/手上的东西**排除掉。
       *
       * 第一人称的手和剑在画面底部中央、离相机 0.4~1.5 m，会被当成"正前方 1 m 有个障碍"——
       * 于是每轮都往旁边偏 10°，日志里 `扇区 障碍` 的中间几档永远是个 1~2。
       * 而 1.8 m 以内本来也不需要避障（那已经是贴脸了）。
       *
       * **45° 要降到 1.05**：那时 0.5 m 的地面在相机系里只有 `z_c=1.5`，
       * 用 1.8 会把整片近场连同坑边一起裁掉 —— 那就白低头了。
       */
      { fx, fy: fx, cx: W / 2, cy: H / 2, baseline, pitchDeg },
      {
        zMin: pitchDeg >= 40 ? 1.05 : (o.scanMinZ ?? 1.8),
        zMax:
          /**
           * 45° 的物理视野上沿只有 2.6 m（画面 0.33H 那一行）。
           * 再远的东西必然是野值 —— 实测有一个 4.33 m 的"坑底点"，
           * 它一个人就让 `eof` 成立，把整档判成坑。
           */
          pitchDeg >= 40 ? 3.2 : (o.scanMaxZ ?? 10),
        skipMask,
      });
    const s = polarScan(xyz, {
      binDeg: o.binDeg ?? 5,
      maxDeg: o.maxDeg ?? 80,
      eyeH: o.eyeH ?? 1.62,
      /**
       * 45° 近场扫描**不判障碍**，只判"脚下有没有地"（近场深度低估 ⇒ 平地会被判成 0.7 m 的墙）。
       */
      minObstacleH: pitchDeg >= 40 ? 1.2 : (o.minObstacleH ?? 0.6),
      ...(pitchDeg >= 40 ? { minFarForPit: 1.5 } : {}),
      ...(o.debugBin !== undefined ? { debugBin: o.debugBin } : {}),
    });
    s.pts2 = dm.n;
    s.tried = dm.tried;
    s.pitchDeg = pitchDeg;
    return s;
  }

  /** 横移一个基线、拍一对帧、算一张扇区表。**不动俯仰**（调用方负责）。 */
  async function scanPair(pitchDeg = 0) {
    const f1 = asFrame(await grab());
    if (!f1) return null;
    await sleep(settleMs);
    await strafe(baseline);
    await sleep(settleMs);
    const f2 = asFrame(await grab());
    await strafe(-baseline);
    if (!f2) return null;
    return computeScan(toGray(f1), toGray(f2), f2.w, f2.h, dMaxFor(fx, baseline), pitchDeg);
  }

  /**
   * **低头扫一遍（可能两遍）**，然后一定要抬回平视。
   *
   * 不传 `look`/`level` 就整个跳过（离线单测没有镜头）。
   */
  async function scanDown() {
    if (!look || !level) return null;
    await level();
    await sleep(settleMs);
    const out = [];
    try {
      for (const deg of (o.downDegs ?? [o.downDeg ?? 25])) {
        await look(-Math.abs(deg));
        await sleep(o.downSettleMs ?? 260);
        const s = await scanPair(Math.abs(deg));
        if (s) out.push(s);
      }
    } finally {
      await level();          // 绝对放平，不靠累加（累加会漂）
      await sleep(settleMs);
    }
    return out.length ? (out.length === 1 ? out[0] : out) : null;
  }

  /**
   * **只扫不看**：不要求画面里有"动的东西"，纯粹量一遍环境。
   * 纯导航（没有目标）时用这个 —— `detect()` 没有运动团块会直接返回 null。
   *
   * @param {object} [callOpts] `{lookDown}`
   */
  async function scanOnly(callOpts = {}) {
    const wantDown = callOpts.lookDown ?? o.lookDown ?? false;
    const flat = await scanPair(0);
    if (!wantDown) return flat;
    const down = await scanDown();
    if (!down) {
      if (!flat) return null;
      log('（没有镜头控制，低头扫描跳过）');
      return flat;
    }
    const parts = [flat, ...[].concat(down)].filter(Boolean);
    const m = mergeScans(parts);
    if (m) {
      m.flatPts = flat?.nPts ?? 0;
      m.downPts = [].concat(down).reduce((a, s) => a + (s?.nPts ?? 0), 0);
    }
    return m;
  }

  return { computeScan, scanPair, scanDown, scanOnly };
}
