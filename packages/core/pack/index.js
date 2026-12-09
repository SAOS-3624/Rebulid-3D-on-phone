/**
 * pack/index.js — 把选好的帧拼成一张图。**装箱用 see-now 的，这里只做三件适配。**
 *
 * `pack.js` / `sheet.js` / `tiers.js` / `tokens.js` 是从 `dsh-see-now/src/` 原样拷来的
 * （只改了 sheet.js 一行 import 路径）。本文件不重复实现任何几何算法。
 *
 * ## 三个必须由"调用方"负责的事
 *
 * 1. **像素宽高映射**：`pack.js` 在**单位方格**里算（每格 s×s），
 *    `toRects(cells, {width, height})` 才把 s 变成像素。要 16:9 的画面不被裁，
 *    必须 `height = width × 帧比例` —— 传 `height = maxY × width`（正方形）就会
 *    按 cover 裁掉左右。**这条是唯一容易搞错的地方。**
 * 2. **档位**：see-now 的档位来自"每秒留几帧"的密度（连续视频的指标）。
 *    陪玩一窗只有 3~16 帧，密度没有意义，所以改成 **格子面积 ∝ 画面变化分数**：
 *    `k = √(总分 / 本帧分数)`。分数一样大 → 档位一样大（整齐）；有爆点 → 那格明显更大。
 * 3. **末帧档位固定 2**（半幅）。它是"当前状态"，必须比历史帧大。
 *    不能给 1：1 档独占整张画布，别的帧塞不进 → 开第二个箱 → 两箱叠在一张画布上。
 *
 * ## 为什么不再自己写缩放
 *
 * 格子算准 16:9 之后，`composePacked` 的 `{src, sw, sh}` 快路径（`coverIntoAt`）
 * **就是严丝合缝的等比缩放** —— 不裁、不补灰。之前那版手写的 contain 是因为格子比例
 * 算错了才需要，现在整段删掉。
 */

import { packTiers, toRects } from './pack.js';
import { composePacked } from './sheet.js';
import { encodePng } from '../rules/png.js';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * 每帧该占多大：**面积 ∝ 分数**。
 *
 * 档位 k 的格子面积是 1/k²，所以要让某帧占 `v/Σv` 的面积，就取 `k = √(Σv / v)`。
 * 分数全为 0（scorer 还没热身）时退化成同一个档位 → 整齐的网格。
 *
 * @param {Array<{frame?:{score?:number}, score?:number}>} picks 时间升序（最后一个是末帧）
 * @param {{lastTier?:number, minTier?:number, maxTier?:number}} [o]
 * @returns {number[]} 档位（1 最大，数字越大格子越小）
 */
export function tiersFromScores(picks, { lastTier = 2, minTier = 2, maxTier = 8 } = {}) {
  const n = picks.length;
  if (!n) return [];
  if (n === 1) return [1];

  const scores = picks.map((p) => {
    const v = p?.frame?.score ?? p?.score;
    return Number.isFinite(v) && v > 0 ? v : 0;
  });
  const sum = scores.reduce((a, b) => a + b, 0);

  const tiers = scores.map((v, i) => {
    if (i === n - 1) return lastTier; // 末帧固定
    if (!sum) return minTier; // 没分数 → 一样大
    return clamp(Math.round(Math.sqrt(sum / v)), minTier, maxTier);
  });

  /**
   * **保证装进一箱**（Σ 1/k² ≤ 1），一次等比放大，不试错：
   * 面积总和超了 `need` 倍，就把每格边长放大 √need 倍。取整后再兜一次底。
   */
  const areaOf = (list) => list.reduce((a, k) => a + 1 / (k * k), 0);
  if (areaOf(tiers) > 1) {
    const f = Math.sqrt(areaOf(tiers));
    tiers.forEach((k, i) => {
      if (i !== n - 1) tiers[i] = clamp(Math.ceil(k * f), minTier, maxTier);
    });
    if (areaOf(tiers) > 1) {
      tiers.forEach((k, i) => { if (i !== n - 1) tiers[i] = maxTier; });
    }
  }
  return tiers;
}

/**
 * 一叠帧 → 一张图。
 *
 * @param {Array<{frame:{buf:Buffer,width:number,height:number,score?:number}}>} picks 时间升序
 * @param {object} o
 * @param {number} o.width       画布宽（像素）
 * @param {number} [o.lastTier]  末帧档位，默认 2
 * @param {number} [o.gutter]    格子间距（像素）
 * @param {'skyline'|'row'} [o.packMode] 默认 skyline（行式排布一行凑不满会空一大块）
 * @returns {{png:Buffer,width:number,height:number,cells:number,tiers:number[]}|null}
 */
export function composePackedSheet(picks, {
  width = 1066, lastTier = 2, gutter = 1, packMode = 'skyline',
} = {}) {
  const list = (Array.isArray(picks) ? picks : []).filter((p) => p?.frame?.buf);
  if (!list.length) return null;

  const tiers = tiersFromScores(list, { lastTier });
  const solved = packTiers(tiers, { packMode });

  let maxY = 0;
  for (const c of solved.cells) maxY = Math.max(maxY, c.y + c.h);

  // 帧比例：格子 s×s 必须映射成 16:9，否则 cover 会裁左右（见文件头第 1 条）
  const first = list[0].frame;
  const ar = (first.height || 9) / (first.width || 16);
  const virtualH = Math.max(1, Math.round(width * ar));
  const rects = toRects(solved.cells, { width, height: virtualH, gutter });
  const height = Math.max(1, Math.round(maxY * virtualH));

  // cells 保序，rects[i] 配 list[i]
  const frames = rects.map((r) => {
    const f = list[r.index - 1]?.frame;
    return f ? { src: f.buf, sw: f.width, sh: f.height } : null;
  });

  const out = composePacked({
    frames, rects, width, height, burn: 'index',
  });

  return {
    png: encodePng(out.buffer, out.width, out.height),
    width: out.width,
    height: out.height,
    cells: rects.length,
    tiers,
  };
}
