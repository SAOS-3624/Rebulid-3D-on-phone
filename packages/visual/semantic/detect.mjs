/**
 * mc/detect.mjs — **两帧差分 → "新出现的东西" → 方位角**。
 *
 * 这是从 `tools/vision-fight.mjs` 里抽出来的东西，抽出来是为了让 T2 的
 * `combat.fight({detect})` 能直接接上：检测器只认像素，不认实体。
 *
 * ## 为什么用差分
 *
 * "这一帧出现了上一帧没有的东西" = 动态目标。和 `mc/vision.mjs` 的
 * "地图解释不了的点"是同一个原理，只是这里是**时间**上的差分。
 * 好处：完全不依赖目标长什么样（僵尸/骷髅/动物/玩家都一样）。
 *
 * ## 边界
 *
 * - **相机必须停住**。相机一动，整幅画面都在变，差分就废了。
 *   所以"拍两帧"这一步必须由调用方保证静止（或者先做运动补偿）。
 * - **只给方位，不给距离**。距离要走 `mc/stereo.mjs`（双目视差）。
 * - 上下要切：上面是飘动的云，下面是 HUD（聊天、血条、字幕）。
 */

/**
 * 把 `packages/core/shot.js::grabFrame()` 的返回统一成 `{w, h, data, channels}`。
 *
 * 🔴 `grabFrame` 给的是 `{buf, width, height}`（3 通道 RGB），不是 `{data,w,h}`。
 * 这个转换写在库里，省得每个调用方各写一遍、各踩一次。
 */
export function asFrame(f) {
  if (!f) return null;
  if (f.data && f.w > 0 && f.h > 0) return { w: f.w, h: f.h, data: f.data, channels: f.channels ?? 3 };
  if (f.buf && f.width > 0 && f.height > 0) {
    return { w: f.width, h: f.height, data: f.buf, channels: 3 };
  }
  return null;
}

/**
 * 逐像素差分，标记"变了"的像素。
 *
 * @param {{w,h,data,channels}} a 前一帧
 * @param {{w,h,data,channels}} b 后一帧
 * @param {object} [o]
 * @param {number} [o.thr=40]   三通道差之和的阈值（0~765）
 * @param {number} [o.x0] @param {number} [o.x1] @param {number} [o.y0] @param {number} [o.y1]
 *   只看这个矩形（**上下一定要切**：云在飘、HUD 在动）
 * @returns {{mask:Uint8Array, nChanged:number, area:number}}
 */
export function diffChanged(a, b, o = {}) {
  if (!a || !b) throw new Error('diffChanged 要两张帧');
  if (a.w !== b.w || a.h !== b.h) throw new Error(`两张帧尺寸不一致：${a.w}x${a.h} vs ${b.w}x${b.h}`);
  const { w, h } = a;
  const ca = a.channels ?? 3;
  const cb = b.channels ?? 3;
  const thr = o.thr ?? 40;
  const x0 = Math.max(0, o.x0 ?? 0);
  const x1 = Math.min(w - 1, o.x1 ?? w - 1);
  const y0 = Math.max(0, o.y0 ?? 0);
  const y1 = Math.min(h - 1, o.y1 ?? h - 1);
  const mask = new Uint8Array(w * h);
  let nChanged = 0;
  for (let y = y0; y <= y1; y++) {
    const row = y * w;
    for (let x = x0; x <= x1; x++) {
      const i = row + x;
      const oa = i * ca;
      const ob = i * cb;
      const d = Math.abs(a.data[oa] - b.data[ob])
        + Math.abs(a.data[oa + 1] - b.data[ob + 1])
        + Math.abs(a.data[oa + 2] - b.data[ob + 2]);
      if (d > thr) { mask[i] = 1; nChanged += 1; }
    }
  }
  const area = (x1 - x0 + 1) * (y1 - y0 + 1);
  return { mask, nChanged, area };
}

/**
 * **变化是不是"铺满整幅画面"**（3×3 分块，返回"热块占比"）。
 *
 * ## 为什么光看"变化像素比例"会误判
 *
 * 判"是我自己在动"原来只有一条：`nChanged / area > 12%`。可**目标走近了本来就占大片**：
 * 一只 0.6×1.95 m 的僵尸在 1.5 m 处就占画面宽度的 1/3，它稍微一动，
 * 变化像素轻松过 30%。实测（`--range-probe`，AI **站着完全不动**）：
 *
 * ```
 * 整体在动（33%）  →  整体在动（81%）  →  画面整体在动（72%）
 * ```
 *
 * 于是"贴脸"被当成"相机在动"，帧全丢 —— 这正是"4 下挥空 3 下"的直接原因。
 *
 * ## 物理区别
 *
 * 相机平移/旋转 ⇒ **整幅画面同时变**（每块都在变）。
 * 目标在动 ⇒ 只有它占的那几块在变，地板、天空、两侧的墙都不动。
 *
 * 所以判据加成"热块占比 ≥ 0.6"：9 块里有 6 块以上都在变，才是我在动。
 *
 * @param {Uint8Array} mask @param {number} w @param {number} h
 * @param {object} [o] `{x0,x1,y0,y1, gx=3, gy=3, blockFrac=0.25}`
 * @returns {number} 0~1，热块 / 总块
 */
export function changedSpread(mask, w, h, o = {}) {
  const x0 = Math.max(0, o.x0 ?? 0);
  const x1 = Math.min(w - 1, o.x1 ?? w - 1);
  const y0 = Math.max(0, o.y0 ?? 0);
  const y1 = Math.min(h - 1, o.y1 ?? h - 1);
  const gx = o.gx ?? 3;
  const gy = o.gy ?? 3;
  const blockFrac = o.blockFrac ?? 0.25;
  const bw = (x1 - x0 + 1) / gx;
  const bh = (y1 - y0 + 1) / gy;
  let hot = 0;
  for (let by = 0; by < gy; by++) {
    for (let bx = 0; bx < gx; bx++) {
      const ux0 = Math.round(x0 + bx * bw);
      const ux1 = Math.round(x0 + (bx + 1) * bw) - 1;
      const vy0 = Math.round(y0 + by * bh);
      const vy1 = Math.round(y0 + (by + 1) * bh) - 1;
      let n = 0;
      let tot = 0;
      for (let v = vy0; v <= vy1; v += 2) {
        const row = v * w;
        for (let u = ux0; u <= ux1; u += 2) {
          tot += 1;
          if (mask[row + u]) n += 1;
        }
      }
      if (tot && n / tot > blockFrac) hot += 1;
    }
  }
  return hot / (gx * gy);
}

/**
 * 把差分 mask 分成若干连通块，**可选先膨胀再连通**（`grow`）。
 *
 * ## 🔴 `grow` 解决的是"方位偏 20~35°"，不是小修小补
 *
 * 一只**朝你走来**的僵尸，运动差分给的不是实心人，是"旧轮廓和新轮廓之间那一圈"。
 * 近到 2 m 时这一圈会自然断成几块：手臂一块、腿一块、躯干边缘一块。
 * 在**未膨胀**的 mask 上做 4 邻域连通，只能选到其中一块 ——
 * 选到腿，质心在 y=0.4 m；选到手臂，质心在侧面。
 *
 * 交付文档里那个 `260×262`、`h/w = 1.0`、"和近处僵尸分不开"的团块，
 * 很可能根本不是手，**是僵尸自己的手臂**（手臂横着摆，h/w 就是 1.0）。
 *
 * 先膨胀 `grow` 像素（默认 0 = 保持老行为），3~6 px 的缝被填上，几块合成一整块；
 * **统计仍然只用原始差分像素**（`n / cx / cy / bbox` 都不会被撑大）。
 *
 * @param {Uint8Array} mask
 * @param {number} w @param {number} h
 * @param {object} [o] `{minArea=0, grow=0}`
 * @returns {{blobs:Array<{n,cx,cy,x0,x1,y0,y1,wPx,hPx,pixels:number[]}>, nComp:number}}
 */
export function labelBlobs(mask, w, h, o = {}) {
  const minArea = o.minArea ?? 0;
  const grow = Math.max(0, Math.round(o.grow ?? 0));
  const src = grow > 0 ? dilateMask(mask, w, h, grow) : mask;
  const seen = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  const blobs = [];
  let nComp = 0;
  for (let i0 = 0; i0 < w * h; i0++) {
    if (!src[i0] || seen[i0]) continue;
    let sp = 0;
    stack[sp++] = i0;
    seen[i0] = 1;
    const pixels = [];
    let sx = 0, sy = 0, x0 = w, x1 = -1, y0 = h, y1 = -1;
    while (sp > 0) {
      const i = stack[--sp];
      const x = i % w;
      const y = (i - x) / w;
      // 只把**原始**差分像素算进统计；膨胀出来的像素只负责"把块连起来"
      if (mask[i]) {
        pixels.push(i);
        sx += x; sy += y;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
      // 4 邻域（8 邻域会把贴着的东西连成一片，对"一个人"没必要）
      if (x > 0) { const n = i - 1; if (src[n] && !seen[n]) { seen[n] = 1; stack[sp++] = n; } }
      if (x + 1 < w) { const n = i + 1; if (src[n] && !seen[n]) { seen[n] = 1; stack[sp++] = n; } }
      if (y > 0) { const n = i - w; if (src[n] && !seen[n]) { seen[n] = 1; stack[sp++] = n; } }
      if (y + 1 < h) { const n = i + w; if (src[n] && !seen[n]) { seen[n] = 1; stack[sp++] = n; } }
    }
    nComp += 1;
    const n = pixels.length;
    if (n === 0 || n < minArea) continue;
    blobs.push({
      n, cx: sx / n, cy: sy / n, x0, x1, y0, y1,
      wPx: x1 - x0 + 1, hPx: y1 - y0 + 1,
      pixels,
    });
  }
  return { blobs, nComp };
}

/**
 * 最大连通块（4 邻域）。
 *
 * @param {Uint8Array} mask `diffChanged` 的输出
 * @param {number} w @param {number} h
 * @param {object} [o] `{minArea=200, grow=0, reject}`
 *   `reject(blob) => true` 的块**直接跳过**（当作不存在），取剩下最大的那个。
 *   用来挡"很明显不是人"的东西 —— 见 `mc/detect-live.mjs` 里"横条不是人"那段。
 *   `grow` 见 `labelBlobs`（先膨胀再连通，统计用原始像素）。
 * @returns {{n:number, cx:number, cy:number, x0:number, x1:number, y0:number, y1:number,
 *            wPx:number, hPx:number, mask:Uint8Array, nComp:number}|null}
 */
export function biggestBlob(mask, w, h, o = {}) {
  const minArea = o.minArea ?? 200;
  const reject = o.reject ?? null;
  const { blobs, nComp } = labelBlobs(mask, w, h, { minArea, grow: o.grow ?? 0 });
  let best = null;
  for (const c of blobs) {
    // 🔴 被拒绝的块**直接跳过**，取剩下最大的 —— 不是"best 被拒就返回 null"
    if (reject && reject(c)) continue;
    if (!best || c.n > best.n) best = c;
  }
  if (!best) return null;
  // 只把"最大那块"的像素留成 mask（给双目的 ROI 用）
  const own = new Uint8Array(w * h);
  for (const i of best.pixels) own[i] = 1;
  return { ...best, mask: own, nComp };
}

/**
 * 按面积取前 k 个连通块 —— **"最大块"之外的候选也要看得见**。
 *
 * 交付文档 §7 的要求："下次先连跑 20 次，把每次的 `blobBox` 存下来，
 * 看清楚'打不着的那些轮次'里团块到底是什么"。
 * 只存最大块看不出"第二名是谁"，而手/剑抢块恰恰是"第一名错了、第二名才是对的"。
 *
 * @param {Uint8Array} mask @param {number} w @param {number} h
 * @param {object} [o] `{k=5, minArea=0, grow=0, reject}`
 * @returns {Array} 每个元素同 `biggestBlob`（含 `mask`）
 */
export function topBlobs(mask, w, h, o = {}) {
  const k = Math.max(1, o.k ?? 5);
  const reject = o.reject ?? null;
  const { blobs, nComp } = labelBlobs(mask, w, h, { minArea: o.minArea ?? 0, grow: o.grow ?? 0 });
  const sorted = blobs.filter((b) => !(reject && reject(b))).sort((a, b) => b.n - a.n).slice(0, k);
  return sorted.map((b) => {
    const own = new Uint8Array(w * h);
    for (const i of b.pixels) own[i] = 1;
    return { ...b, mask: own, nComp };
  });
}

/**
 * 像素列 → 相对相机的方位偏移（度）。>0 = 目标在右边。
 *
 * MC 口径：yaw 增大 = 向右转；fx = (h/2)/tan(fovV/2)。
 *
 * @param {number} u 像素列（质心）
 * @param {number} w
 * @param {number} fx
 * @returns {number} 度
 */
export function bearingOffsetDeg(u, w, fx) {
  return (Math.atan2(u - w / 2, fx) * 180) / Math.PI;
}

/**
 * 相机竖直 fov → 焦距（像素）。MC 的 fov 是**竖直**视场，像素是正方形。
 * @param {number} h @param {number} fovVDeg
 */
export function fxFromFov(h, fovVDeg) {
  return (h / 2) / Math.tan((fovVDeg * Math.PI) / 360);
}

/** 把方位角归一化到 (-180, 180]。 */
export function wrap180(deg) {
  let d = ((deg + 180) % 360 + 360) % 360 - 180;
  if (d === -180) d = 180;
  return d;
}

/**
 * 掩膜外扩 r 像素（可分离两趟，O(n)）。
 *
 * 为什么要：**运动差分只覆盖"动了的那一圈"**，而"这个人"是整块。
 * 拿那圈细边去算视差，能用的样本既少、又全在轮廓上（最不可靠的地方）。
 * 外扩一下，ROI 才装得下身体。
 *
 * @param {Uint8Array} mask @param {number} w @param {number} h @param {number} r
 * @returns {Uint8Array}
 */
export function dilateMask(mask, w, h, r = 4) {
  if (!(r > 0)) return mask;
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!mask[row + x]) continue;
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w - 1, x + r);
      for (let k = x0; k <= x1; k++) tmp[row + k] = 1;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      if (!tmp[y * w + x]) continue;
      const y0 = Math.max(0, y - r);
      const y1 = Math.min(h - 1, y + r);
      for (let k = y0; k <= y1; k++) out[k * w + x] = 1;
    }
  }
  return out;
}

/**
 * 把掩膜里的**洞填掉**（只看 `box` 范围）。
 *
 * ## 为什么这一步是必须的
 *
 * 一只朝你走过来的怪，运动差分给出的是一个**圈**（旧轮廓和新轮廓之间那一带），
 * 不是实心的人。拿这个圈当视差 ROI，会同时踩两个坑：
 * 1. 圈上的点全在轮廓上，两边视图看到的背景不同 ⇒ 匹配最不可靠；
 * 2. 圈中间那一大片"人"反而没被用上。
 *
 * 而如果改成"把 ROI 外扩到整块 bbox"，背景（尤其是一整片平地）会占掉多数像素 ——
 * 实测就是这里翻的车：8 m 的怪被算成 9.65 m，因为背景平面的视差比目标更"整齐"，
 * 把直方图的峰抢走了。
 *
 * 填洞 = 在 bbox 里从边界泛洪，凡是泛洪到不了的（被掩膜围住的）就填上：
 * 圈变成了实心剪影，ROI 里绝大多数像素落在目标身上。
 *
 * @param {Uint8Array} mask @param {number} w @param {number} h
 * @param {{x0:number,x1:number,y0:number,y1:number}} box
 * @returns {Uint8Array} 新掩膜（原掩膜 ∪ 洞）
 */
export function fillHoles(mask, w, h, box) {
  const x0 = Math.max(0, box.x0), x1 = Math.min(w - 1, box.x1);
  const y0 = Math.max(0, box.y0), y1 = Math.min(h - 1, box.y1);
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  if (bw <= 0 || bh <= 0) return mask;
  // outside = 从 box 边界能走到的"非掩膜"像素
  const outside = new Uint8Array(bw * bh);
  const stack = new Int32Array(bw * bh);
  let sp = 0;
  const push = (lx, ly) => {
    const li = ly * bw + lx;
    if (outside[li]) return;
    const gi = (y0 + ly) * w + (x0 + lx);
    if (mask[gi]) return;
    outside[li] = 1;
    stack[sp++] = li;
  };
  for (let lx = 0; lx < bw; lx++) { push(lx, 0); push(lx, bh - 1); }
  for (let ly = 0; ly < bh; ly++) { push(0, ly); push(bw - 1, ly); }
  while (sp > 0) {
    const li = stack[--sp];
    const lx = li % bw;
    const ly = (li - lx) / bw;
    if (lx > 0) push(lx - 1, ly);
    if (lx + 1 < bw) push(lx + 1, ly);
    if (ly > 0) push(lx, ly - 1);
    if (ly + 1 < bh) push(lx, ly + 1);
  }
  const out = mask.slice();
  for (let ly = 0; ly < bh; ly++) {
    for (let lx = 0; lx < bw; lx++) {
      if (outside[ly * bw + lx]) continue;
      out[(y0 + ly) * w + (x0 + lx)] = 1;
    }
  }
  return out;
}
