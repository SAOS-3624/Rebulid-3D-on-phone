/**
 * layout.js — 把选好的帧摆进一张图。**首帧末帧通栏，中间按权重分宽度。**
 *
 * ## 为什么不用 see-now 那套 pack.js
 *
 * 那套是"给定档位求最大占用率"的装箱器（DP + skyline + 允许裁切），为**批量分镜**调的：
 * 40 帧混合档位要在方画布上塞满，所以格子会被拉到相邻一档之间、允许裁 30%。
 *
 * 陪玩这张图不是这个需求。它只有 3～9 帧，而且**必须一眼看懂**：
 * 上面是"做之前"，下面是"做之后"，中间是"过程"。
 * 用装箱器反而会把首尾挤成小格去填缝 —— 那正是我们要避免的。
 *
 * 所以这里是一个**确定性的行式排版**：不求解、不裁切、不看占用率，只保证：
 *   首行 = 首帧 + 末帧（各占一半）
 *   其余行 = 中间帧，一行最多 4 个，宽度按权重分
 *
 * ## 坐标系
 *
 * 归一化到**画布宽度 = 1**，y 向下。返回的 `height` 是画布高度（同样以宽度为 1）。
 * 换算像素时乘 `width` 即可 —— 所以整张图的比例是 `1 : height`。
 */

export const LAYOUT_DEFAULTS = Object.freeze({
  /** 单格的宽高比。16:9 的源用 1.6（约 16:10）—— 只裁掉左右各 5%，HUD 还在。 */
  cellAspect: 1.6,
  /** 一行最多几帧。4 个已经 1/4 宽，再多就认不出画面了。 */
  maxPerRow: 4,
  /** 格子间距（以画布宽度为 1）。 */
  gutter: 0.006,
  /** 中间帧的宽度下限：低于这个值就摊薄到更多行，别挤成竖条。 */
  minCellWidth: 0.17,
});

/**
 * @param {Array<{frame:any, role:string, weight:number}>} picks 时间升序
 * @param {typeof LAYOUT_DEFAULTS} [opts]
 */
export function layoutSheet(picks, opts = {}) {
  const o = { ...LAYOUT_DEFAULTS, ...opts };
  const g = Math.max(0, o.gutter);
  const aspect = Math.max(0.5, o.cellAspect);

  const edges = picks.filter((p) => p.role === 'first' || p.role === 'last');
  const middles = picks.filter((p) => p.role !== 'first' && p.role !== 'last');

  const rows = [];

  // ── 首行：首帧 + 末帧 ────────────────────────────────────────────────
  if (edges.length) {
    // 顺序永远是 first 在左、last 在右。左边是"做之前"，右边是"做之后"，读起来就是因果。
    const first = edges.find((p) => p.role === 'first');
    const last = edges.find((p) => p.role === 'last');
    const ordered = [first, last].filter(Boolean);
    rows.push(makeRow(ordered, 1, { g, aspect, fixed: true }));
  }

  // ── 中间：每行最多 maxPerRow 个，按权重分宽度 ────────────────────────
  if (middles.length) {
    for (const chunk of chunkBy(middles, o.maxPerRow)) {
      rows.push(makeRow(chunk, 1, { g, aspect, minWidth: o.minCellWidth }));
    }
  }

  // 没有首尾（理论上不会发生）也要有东西输出
  if (!rows.length) rows.push(makeRow(picks, 1, { g, aspect }));

  // ── 堆叠 ────────────────────────────────────────────────────────────
  return stackRows(rows, g);
}

/**
 * 把若干行摞起来，返回 `{rows, cells, height}`。归一化宽度 = 1，y 向下。
 * `layoutSheet` 和 `layoutFocusLast` 共用这一段，省得两处各写一遍 y 累加。
 */
function stackRows(rows, g) {
  let y = 0;
  const cells = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    for (const c of r.cells) cells.push({ ...c, y: y + c.y });
    y += r.height;
    if (i < rows.length - 1) y += g;
  }
  return { rows: rows.length, cells, height: y, aspect: 1 / y };
}

/**
 * **末帧为主**的排版 —— 陪玩/操作回放专用。
 *
 * ## 和 `layoutSheet` 的区别
 *
 * `layoutSheet` 是"首帧末帧各一半"，读的是**因果对比**（做之前 vs 做之后）。
 * 但这里要回答的是另一个问题：**"我做完这一下，眼前到底是什么样"** ——
 * 末帧就是"现在"，必须看清（怪在哪、脚下有没有坑、准星对着什么）。首帧和中间帧
 * 只是"刚才发生了什么"的上下文，看不清可以接受。
 *
 * 所以：**末帧永远最大**。
 *
 * | 帧数 | 排法 |
 * |---|---|
 * | 1 | 整张就是它 |
 * | 2 | 一行：前 38% / 末 62% |
 * | ≥3 | 第一行放其余（等分，最多 4 个），**第二行末帧通栏** |
 *
 * ⚠️ 为什么不靠 `shareWidths` 加权重：它把单格夹在 `[minWidth, 0.6]`，
 * 60% 是上限 —— 1280 的画布上只有 768px，小字和方块边缘还是糊。要"看清"就得通栏。
 *
 * @param {Array<{frame:any, role:string, weight:number}>} picks 时间升序
 * @param {object} [opts] 额外支持 `lastShare`（两帧时的末帧占比，默认 0.62）
 */
export function layoutFocusLast(picks, opts = {}) {
  const o = { ...LAYOUT_DEFAULTS, ...opts };
  const g = Math.max(0, o.gutter);
  const list = Array.isArray(picks) ? picks.filter(Boolean) : [];
  if (!list.length) return { rows: 0, cells: [], height: 0, aspect: 1 };
  /**
   * 格子比例**跟着真帧走**。
   *
   * `cellAspect` 的默认 1.6 是给"多格拼图"留的字号余量；只有一张图的时候，
   * 用 1.6 去装 16:9 的帧等于凭空多出 10% 的黑边（实测 1280×720 → 1280×800，
   * 底下一条黑）。单帧场景没有"排版"可言，就该 1:1 还原。
   * 显式传了 `cellAspect` 就听显式的（测试/特殊版式还要用）。
   */
  const frameAspect = (() => {
    const f = list.find((p) => p?.frame?.width > 0 && p?.frame?.height > 0);
    return f ? f.frame.width / f.frame.height : null;
  })();
  const aspect = Math.max(0.5, Number(opts.cellAspect) || frameAspect || o.cellAspect);

  const last = list.find((p) => p.role === 'last') ?? list[list.length - 1];
  const others = list.filter((p) => p !== last);

  const rows = [];
  if (!others.length) {
    rows.push(makeRow([last], 1, { g, aspect }));
  } else if (others.length === 1) {
    // 两帧：一行两格，末帧略大。夹在 0.5~0.75 —— 再大就把"之前"挤没了
    const share = Math.min(0.75, Math.max(0.5, Number(o.lastShare) || 0.68));
    rows.push(makeRow(
      [{ ...others[0], weight: 1 - share }, { ...last, weight: share }],
      1,
      { g, aspect, minWidth: 0.25 },
    ));
  } else {
    // 三帧以上：其余先铺一行（等分，最多 4 个），末帧独占一行通栏
    for (const chunk of chunkBy(others, o.maxPerRow)) {
      rows.push(makeRow(chunk, 1, { g, aspect, minWidth: 0.18 }));
    }
    rows.push(makeRow([last], 1, { g, aspect }));
  }

  return stackRows(rows, g);
}

/**
 * 排一行。宽度按 `weight` 分；`fixed` 时平均分（首尾那一行）。
 *
 * 行高 = 行内最高的那格。格子**上沿对齐**（和 see-now 的约定一致）——
 * 底部参差比顶部参差好看，因为文字/地平线一般在上半部。
 */
function makeRow(items, totalWidth, { g, aspect, minWidth = 0, fixed = false }) {
  const n = items.length;
  if (!n) return { cells: [], height: 0 };
  const avail = Math.max(0.05, totalWidth - g * (n - 1));

  let widths;
  if (fixed || n === 1) {
    widths = new Array(n).fill(avail / n);
  } else {
    widths = shareWidths(items.map((p) => p.weight), avail, minWidth);
  }

  let x = 0;
  const cells = [];
  let maxH = 0;
  for (let i = 0; i < n; i += 1) {
    const w = widths[i];
    const h = w / aspect;
    if (h > maxH) maxH = h;
    cells.push({ pick: items[i], x, y: 0, w, h });
    x += w + g;
  }
  return { cells, height: maxH };
}

/**
 * 权重 → 宽度。夹到 `[minWidth, 0.6]` 之后重新归一化，
 * 否则一个 0.85 的事件帧会把同行另外三个挤成竖条。
 */
export function shareWidths(weights, avail, minWidth = 0) {
  const n = weights.length;
  const clampLo = Math.max(0, Math.min(minWidth, avail / n));
  const clampHi = Math.max(clampLo, 0.6);

  let w = weights.map((v) => Math.max(clampLo, Math.min(clampHi, Number(v) || clampLo)));
  // 夹完可能总量不对（全部顶到上下限），迭代两轮把它拉回 avail
  for (let k = 0; k < 3; k += 1) {
    const sum = w.reduce((a, b) => a + b, 0);
    if (!(sum > 0)) { w = new Array(n).fill(avail / n); break; }
    const scale = avail / sum;
    const next = w.map((v) => Math.max(clampLo, Math.min(clampHi, v * scale)));
    const moved = next.some((v, i) => Math.abs(v - w[i]) > 1e-9);
    w = next;
    if (!moved) break;
  }
  const sum = w.reduce((a, b) => a + b, 0) || 1;
  return w.map((v) => (v / sum) * avail);
}

export function chunkBy(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}
