/**
 * mc/track.mjs — **外观跟踪**：给定一次"看见"，之后每帧回答"它现在在哪"。
 *
 * ## 为什么需要它（而不是继续用差分）
 *
 * 差分（`mc/detect.mjs`）回答的是"这一帧**新出现了什么**"。它的三个性质决定了它打不了近战：
 *
 * 1. **相机必须停住** —— 走一步要等 398 ms 画面才静，这段时间全是废帧；
 * 2. **只给"动了的那一圈"** —— 朝你走来的人，差分是"新旧轮廓之间的一道环"，不是实心人；
 * 3. **没有身份** —— 挥剑时手也在动、而且离相机更近（面积更大），"最大块"必然被手抢走。
 *
 * 第 3 条在上一轮被判定为"判据层面无解（形状和近处僵尸一样）"。
 * 对**形状**确实无解，但**外观**有解：手/铁剑和僵尸长得完全不一样。
 *
 * ## 🔴 为什么必须是**彩色** NCC，不能是灰度
 *
 * 第一版用灰度 NCC，实测**连丢 3 帧**。原因很物理：MC 的僵尸是一大片**纯绿**，
 * 灰度图上几乎是常数 —— 方差 d2 趋近 0，NCC 退化成噪声。而灰度恰恰把手（肤色）
 * 和僵尸（绿色）压成了差不多的亮度。
 *
 * 换成 RGB 三通道之后，判别信息回来了：
 * ```
 * 僵尸   绿通道高、红通道低   （G−R ≈ +40）
 * 手/剑  红绿都高 / 都低      （G−R ≈ 0）
 * 草地   绿高但更暗、更"平"
 * ```
 * 三通道 NCC 的分子分母都按通道累加，等于把"颜色 + 纹理"一起当特征用。
 *
 * ## 实现
 *
 * ```
 * 种子（一次可信的差分团块）  →  模板 T（只取掩膜内的像素，RGB）
 * 每帧：在预测位置周围搜 —— 尺度 3 档 / 粗搜 step8 → 细搜 step1
 *       分数 = NCC(T, I) ∈ [-1,1]，>0.45 认，>0.7 才更新模板
 * 自运动补偿：我们知道自己转了多少度（yawBook）⇒ Δu = -fx·tan(Δyaw) 可预测
 * ```
 *
 * ## 三条边界
 *
 * - **必须有一次成功检测当种子**。跟踪器不负责"发现"，只负责"记住"。
 * - **尺度是"吸收式"的**：每次匹配成功后把尺度乘进采样偏移里，所以下一帧只在 1.0 附近搜。
 *   走完一步/挥完一刀这种尺度突变要用 `wide:true`（0.45~2.1）。
 * - **会漂**。模板混合只给 0.15、且要求 score > 0.7；连续低分直接判丢，不硬跟。
 */

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/** 复用的累加器（避免每个候选位置都新建数组） */
const _sI = [0, 0, 0];
const _sI2 = [0, 0, 0];
const _sIT = [0, 0, 0];

function stats(samples, ch) {
  const sum = new Float64Array(ch);
  const sum2 = new Float64Array(ch);
  for (const p of samples) {
    for (let c = 0; c < ch; c += 1) { sum[c] += p.t[c]; sum2[c] += p.t[c] * p.t[c]; }
  }
  return { sum, sum2 };
}

/**
 * 从一帧里按 bbox + 掩膜取模板。
 *
 * @param {object} seed
 * @param {Uint8Array} seed.img 图像（`channels=1` 是灰度，`3` 是 RGB）
 * @param {number} [seed.channels=1]
 * @param {number} seed.w @param {number} seed.h
 * @param {number[]} seed.box `[x0,y0,x1,y1]`（含端点）
 * @param {Uint8Array} [seed.mask] 整帧大小的掩膜；不给就用整个 bbox
 * @param {number} [seed.maxSamples=600] 采样点上限（决定单帧耗时）
 * @returns {object|null}
 */
export function createTracker(seed) {
  const { img, w, h, box } = seed || {};
  const ch = seed?.channels ?? 1;
  if (!img || !w || !h || !box) return null;
  const x0 = Math.max(0, Math.round(box[0]));
  const y0 = Math.max(0, Math.round(box[1]));
  const x1 = Math.min(w - 1, Math.round(box[2]));
  const y1 = Math.min(h - 1, Math.round(box[3]));
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  if (bw < 8 || bh < 12) return null;

  const ccx = (x0 + x1) / 2;
  const ccy = (y0 + y1) / 2;
  const maxSamples = Math.max(64, seed.maxSamples ?? 600);

  const inside = (x, y) => (seed.mask ? seed.mask[y * w + x] === 1 : true);
  let total = 0;
  for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) if (inside(x, y)) total += 1;
  if (total < 40) return null;
  const step = Math.max(1, Math.ceil(Math.sqrt(total / maxSamples)));

  const samples = [];
  for (let y = y0; y <= y1; y += step) {
    for (let x = x0; x <= x1; x += step) {
      if (!inside(x, y)) continue;
      const base = (y * w + x) * ch;
      const t = new Float32Array(ch);
      for (let c = 0; c < ch; c += 1) t[c] = img[base + c];
      samples.push({ dx: x - ccx, dy: y - ccy, t });
    }
  }
  if (samples.length < 32) return null;

  const st = stats(samples, ch);
  const sub = samples.filter((_, i) => i % 3 === 0);
  const st2 = stats(sub, ch);

  return {
    ch,
    /** 模板基准尺寸（吸收尺度后跟着变） */
    baseW: bw,
    baseH: bh,
    samples,
    sumT: st.sum,
    sumT2: st.sum2,
    /** 粗搜用的稀疏子集 */
    coarse: { samples: sub, sumT: st2.sum, sumT2: st2.sum2 },
    cx: ccx,
    cy: ccy,
    vx: 0,
    vy: 0,
    score: 1,
    misses: 0,
    hits: 0,
    lost: false,
  };
}

/**
 * 在 (ccx, ccy, s) 处算**多通道** NCC。越界返回 -2（当作不可用，不参与比较）。
 */
function nccAt(img, w, h, ch, ccx, ccy, s, samples, sumT, sumT2) {
  const n = samples.length;
  for (let c = 0; c < ch; c += 1) { _sI[c] = 0; _sI2[c] = 0; _sIT[c] = 0; }
  for (let k = 0; k < n; k += 1) {
    const p = samples[k];
    const u = Math.round(ccx + p.dx * s);
    const v = Math.round(ccy + p.dy * s);
    if (u < 0 || u >= w || v < 0 || v >= h) return -2;
    const base = (v * w + u) * ch;
    for (let c = 0; c < ch; c += 1) {
      const iv = img[base + c];
      _sI[c] += iv;
      _sI2[c] += iv * iv;
      _sIT[c] += iv * p.t[c];
    }
  }
  let num = 0;
  let d1 = 0;
  let d2 = 0;
  for (let c = 0; c < ch; c += 1) {
    num += n * _sIT[c] - _sI[c] * sumT[c];
    d1 += n * _sI2[c] - _sI[c] * _sI[c];
    d2 += n * sumT2[c] - sumT[c] * sumT[c];
  }
  if (d1 <= 1e-6 || d2 <= 1e-6) return 0;
  return num / Math.sqrt(d1 * d2);
}

/**
 * 推进一帧。
 *
 * @param {object} tr `createTracker` 的返回
 * @param {Uint8Array} img 当前帧（通道数要和模板一致）
 * @param {number} w @param {number} h
 * @param {object} [o]
 * @param {number} [o.shiftU=0] 自运动补偿：**这一帧之前转过的角度**换成的像素位移
 *   （向右转 yaw 增大 ⇒ 画面里的东西左移 ⇒ shiftU = -fx·tan(Δyaw)）
 * @param {number} [o.shiftV=0] 俯仰带来的纵向位移（一般 0）
 * @param {boolean} [o.wide=false] 尺度突变（刚走完一步/刚挥完）时放宽到 0.45~2.1
 * @param {number} [o.minScore=0.45] 低于这个分数算"这一帧没认出来"
 * @param {number} [o.updateScore=0.7] 高于这个分数才更新模板
 * @param {number} [o.maxMisses=3] 连续几帧认不出就判丢
 * @param {number} [o.step] 粗搜步长（默认按模板尺寸自适应）
 * @returns {{ok:boolean, box:number[], cx:number, cy:number, score:number, scale:number,
 *            wPx:number, hPx:number, misses:number, lost:boolean}}
 */
export function updateTracker(tr, img, w, h, o = {}) {
  const minScore = o.minScore ?? 0.45;
  const updateScore = o.updateScore ?? 0.7;
  const maxMisses = o.maxMisses ?? 3;
  const ch = tr.ch;

  // ① 预测：匀速 + 自运动补偿
  let pcx = tr.cx + tr.vx + (o.shiftU ?? 0);
  let pcy = tr.cy + tr.vy + (o.shiftV ?? 0);
  pcx = clamp(pcx, 0, w - 1);
  pcy = clamp(pcy, 0, h - 1);

  const scales = o.wide
    /**
     * 🔴 **尺度突变要搜得够宽**。
     *
     * 一轮挥击 650 ms，僵尸 2 m/s ⇒ 它能在两次跟踪之间走近 1.3 m。
     * 3 m → 1.7 m 是 **1.76 倍**的尺度变化，`[0.86,1.0,1.16]` 根本覆盖不到。
     * 所以"刚走完/刚挥完"这一帧用 0.45~2.1 全搜一遍（贵 ~50 ms，但只在这一帧贵）。
     */
    ? [0.45, 0.55, 0.68, 0.84, 1.0, 1.2, 1.45, 1.75, 2.1]
    /**
     * 🔴 **常规档也要 ±30%，不能只有 ±16%。**
     *
     * 实测：目标 2.85 m、AI 站着不动，两次跟踪之间只隔 0.1 s，但它 2 m/s 走过来
     * ⇒ 尺度涨 7%；连续 5 帧低分就判丢 —— 而它其实一直在画面里。
     * 更糟的是"挥一刀 650 ms"那一档：尺度涨 **40%+**，`[0.86,1.16]` 直接搜不到。
     *
     * 这套 5 档覆盖 0.75~1.3（±30%），代价是粗搜多两档（约 +8 ms）。
     */
    : [0.75, 0.88, 1.0, 1.14, 1.3];
  const rx = Math.max(20, tr.baseW * (o.wide ? 0.65 : 0.4));
  const ry = Math.max(20, tr.baseH * (o.wide ? 0.45 : 0.3));
  const step = Math.max(3, o.step ?? Math.round(Math.max(6, Math.min(12, Math.min(tr.baseW, tr.baseH) / 8))));

  // ② 粗搜（稀疏采样 + 大步长）
  let best = { score: -3, cx: pcx, cy: pcy, s: 1 };
  for (const s of scales) {
    for (let dy = -ry; dy <= ry; dy += step) {
      for (let dx = -rx; dx <= rx; dx += step) {
        const sc = nccAt(img, w, h, ch, pcx + dx, pcy + dy, s,
          tr.coarse.samples, tr.coarse.sumT, tr.coarse.sumT2);
        if (sc > best.score) best = { score: sc, cx: pcx + dx, cy: pcy + dy, s };
      }
    }
  }
  // ③ 细搜（全采样 + 1 px，尺度再收一档）
  let fineBest = { score: -3, cx: best.cx, cy: best.cy, s: best.s };
  for (const s of [best.s * 0.94, best.s, best.s * 1.06]) {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const sc = nccAt(img, w, h, ch, best.cx + dx, best.cy + dy, s, tr.samples, tr.sumT, tr.sumT2);
        if (sc > fineBest.score) fineBest = { score: sc, cx: best.cx + dx, cy: best.cy + dy, s };
      }
    }
  }

  const sc = fineBest.score;
  tr.score = sc;
  const ok = sc >= minScore;

  if (ok) {
    const nvx = (fineBest.cx - tr.cx) * 0.5 + tr.vx * 0.5;
    const nvy = (fineBest.cy - tr.cy) * 0.5 + tr.vy * 0.5;
    const vmax = Math.max(6, tr.baseW * 0.25);
    tr.vx = clamp(nvx, -vmax, vmax);
    tr.vy = clamp(nvy, -vmax, vmax);

    // 尺度吸收：把 s 乘进采样偏移，下一帧只在 1.0 附近搜
    if (Math.abs(fineBest.s - 1) > 0.02) {
      for (const p of tr.samples) { p.dx *= fineBest.s; p.dy *= fineBest.s; }
      for (const p of tr.coarse.samples) { p.dx *= fineBest.s; p.dy *= fineBest.s; }
      tr.baseW *= fineBest.s;
      tr.baseH *= fineBest.s;
    }
    tr.cx = fineBest.cx;
    tr.cy = fineBest.cy;
    tr.hits += 1;
    tr.misses = 0;

    // 模板缓慢更新（要求高分；低分宁可不更，也不要把背景吃进来）
    if (sc >= updateScore) {
      const a = 0.15;
      const blend = (list) => {
        for (const p of list) {
          const u = Math.round(tr.cx + p.dx);
          const v = Math.round(tr.cy + p.dy);
          if (u < 0 || u >= w || v < 0 || v >= h) continue;
          const base = (v * w + u) * ch;
          for (let c = 0; c < ch; c += 1) p.t[c] = p.t[c] * (1 - a) + img[base + c] * a;
        }
      };
      blend(tr.samples);
      blend(tr.coarse.samples);
      const st = stats(tr.samples, ch);
      tr.sumT = st.sum;
      tr.sumT2 = st.sum2;
      const st2 = stats(tr.coarse.samples, ch);
      tr.coarse.sumT = st2.sum;
      tr.coarse.sumT2 = st2.sum2;
    }
  } else {
    tr.misses += 1;
    tr.cx = pcx;
    tr.cy = pcy;
    tr.vx *= 0.8;
    tr.vy *= 0.8;
  }

  tr.lost = tr.misses >= maxMisses;
  const hw = tr.baseW / 2;
  const hh = tr.baseH / 2;
  return {
    ok,
    box: [Math.round(tr.cx - hw), Math.round(tr.cy - hh), Math.round(tr.cx + hw), Math.round(tr.cy + hh)],
    cx: tr.cx,
    cy: tr.cy,
    score: sc,
    wPx: Math.round(tr.baseW),
    hPx: Math.round(tr.baseH),
    misses: tr.misses,
    lost: tr.lost,
  };
}
