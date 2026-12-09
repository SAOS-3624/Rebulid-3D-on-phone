/**
 * mc/stereo.mjs — **双目测距**：横移一个已知基线，用视差算距离。
 *
 * ```
 * 相机在 P0 拍 A ─┐
 *                 ├─ 目标在两张图里差 d 像素 ──> Z = fx·B/d
 * 相机横移 B 拍 B ─┘
 * ```
 *
 * ## 为什么只要"横移"，不用真双目
 *
 * 真机上两个镜头是**同时**曝光的；这里只有一个镜头，所以分两次拍。
 * 只要中间**只有平移、没有旋转**，两帧就是标准立体像对（已"极线校正"），
 * 不需要做 rectify —— 这是这套方案能在 MC 里立刻验证的原因。
 * （真机上等价于"单目 + 已知基线平移"= 看起来像人左右挪一下头。）
 *
 * ## 符号约定（搞反了会得到负距离）
 *
 * 相机向**右**挪 B ⇒ 目标在第二张图里向**左**移 d 像素：
 *
 * ```
 * u_B = u_A − d      d > 0
 * ```
 *
 * 所以匹配时是"拿 A 的 patch 去 B 里 `u−d` 处找"。
 *
 * ## 已知边界
 *
 * - **只测 z 向深度**（相机前向）。目标偏离视轴很多时要换成欧氏距离，
 *   见 `point3dFrom`。
 * - 深度误差 ∝ 1/d²：远处 d 小，误差放大。8 m + B=0.5 m + fx=514 时 d≈32 px，
 *   半像素误差 ≈ 1.6%。
 * - 无纹理表面（纯色墙）匹配不出来 → `matchRate` 会掉下来，**必须看这个数**。
 */

/**
 * RGB(A) → 灰度（BT.601 整数近似）。
 *
 * @param {{w,h,data,channels}} f
 * @returns {Uint8Array} 长度 w*h
 */
export function toGray(f) {
  const { w, h, data } = f;
  const ch = f.channels ?? 3;
  const g = new Uint8Array(w * h);
  for (let i = 0, o = 0; i < g.length; i++, o += ch) {
    g[i] = (data[o] * 77 + data[o + 1] * 150 + data[o + 2] * 29) >> 8;
  }
  return g;
}

/**
 * 某个像素在视差 d 下的 SAD（绝对差之和）。越界返回 Infinity。
 *
 * @param {Uint8Array} gA 参考帧灰度
 * @param {Uint8Array} gB 横移后那一帧灰度
 * @param {number} u @param {number} v 参考帧上的位置
 * @param {number} d 视差（像素）
 * @param {number} half patch 半径（half=3 ⇒ 7×7）
 */
export function sadAt(gA, gB, w, h, u, v, d, half) {
  const ub = u - d;
  if (u - half < 0 || u + half >= w) return Infinity;
  if (ub - half < 0 || ub + half >= w) return Infinity;
  if (v - half < 0 || v + half >= h) return Infinity;
  let s = 0;
  for (let dy = -half; dy <= half; dy++) {
    const ra = (v + dy) * w + (u - half);
    const rb = (v + dy) * w + (ub - half);
    for (let k = 0; k <= half * 2; k++) s += Math.abs(gA[ra + k] - gB[rb + k]);
  }
  return s;
}

/** 抛物线插值，把整数视差推到亚像素。返回值恒在 [d−0.5, d+0.5]。 */
export function subpixelPeak(cMinus, c0, cPlus) {
  const den = cMinus - 2 * c0 + cPlus;
  if (!(den > 1e-9)) return 0;
  const s = (0.5 * (cMinus - cPlus)) / den;
  return s > 0.5 ? 0.5 : (s < -0.5 ? -0.5 : s);
}

/**
 * 单个像素的视差匹配。
 *
 * 三道闸：① SAD 够小（真的像）；② 次优解明显更差（不是重复纹理锁错）；
 * ③ 亚像素细化。
 *
 * @param {object} [o]
 * @param {number} [o.half=3]        patch 半径
 * @param {number} [o.dMin=0] @param {number} [o.dMax=200]
 * @param {number} [o.maxMeanSad=22] 平均每像素灰度差上限（0~255）
 * @param {number} [o.minRatio=1.15] 次优/最优 的比值下限
 * @returns {{d:number, cost:number, ratio:number, ok:boolean, sub:number}|null}
 */
export function matchAt(gA, gB, w, h, u, v, o = {}) {
  const half = o.half ?? 3;
  const dMin = Math.max(0, o.dMin ?? 0);
  const dMax = o.dMax ?? 200;
  const maxMean = o.maxMeanSad ?? 22;
  const minRatio = o.minRatio ?? 1.15;
  const patch = (half * 2 + 1) ** 2;

  let best = Infinity;
  let bestD = -1;
  const span = dMax - dMin + 1;
  const costs = new Float64Array(span).fill(Infinity);
  for (let d = dMin; d <= dMax; d++) {
    const c = sadAt(gA, gB, w, h, u, v, d, half);
    costs[d - dMin] = c;
    if (!Number.isFinite(c)) continue;
    if (c < best) { best = c; bestD = d; }
  }
  if (bestD < 0) return null;

  /**
   * 唯一性：**排掉峰顶 ±1** 再找次优。
   *
   * 真值落在两个整数之间时（d=7.5），7 和 8 的代价天生几乎一样高 ——
   * 第一版拿"全局次优"当歧义判据，于是**越是亚像素越被判成配不上**。
   * 那不是歧义，那是同一个峰。歧义指的是"别处另有一个一样好的峰"。
   */
  let second = Infinity;
  for (let d = dMin; d <= dMax; d++) {
    if (Math.abs(d - bestD) <= 1) continue;
    const c = costs[d - dMin];
    if (c < second) second = c;
  }

  /**
   * 唯一性比值。🔴 两个 0 都可能是 0（纯色区每处代价都是 0）——
   * 那时 `second/best` 是 `0/0`，写成 `Infinity` 就会把一个**完全无纹理**的区块
   * 判成"极其可信"。无纹理的含义恰恰是"每个 d 都一样好"，所以比值该是 1。
   */
  const ratio = !Number.isFinite(second) ? Infinity : (second <= 0 ? 1 : (best <= 0 ? Infinity : second / best));
  const meanSad = best / patch;

  // 亚像素：两侧都在搜索范围里才插值
  let sub = 0;
  if (bestD > dMin && bestD < dMax) {
    const cm = costs[bestD - 1 - dMin];
    const cp = costs[bestD + 1 - dMin];
    if (Number.isFinite(cm) && Number.isFinite(cp)) sub = subpixelPeak(cm, best, cp);
  }
  return {
    d: bestD + sub,
    cost: best,
    ratio,
    ok: Number.isFinite(meanSad) && meanSad <= maxMean && ratio >= minRatio,
    sub,
  };
}

/** 掩膜在 (u,v) 处是否为 1（越界算 0）。 */
function m1(mask, w, h, u, v) {
  if (u < 0 || v < 0 || u >= w || v >= h) return 0;
  return mask[v * w + u] ? 1 : 0;
}

/**
 * 把 mask **腐蚀**掉 r 像素的边界。
 *
 * 为什么要：目标边缘的像素一半是目标、一半是背景，匹配出来是背景的视差，
 * 一个边缘圈就足以把中位数带偏。
 */
export function erodeOk(mask, w, h, u, v, r) {
  if (!r) return m1(mask, w, h, u, v) === 1;
  return m1(mask, w, h, u, v) === 1
    && m1(mask, w, h, u - r, v) === 1 && m1(mask, w, h, u + r, v) === 1
    && m1(mask, w, h, u, v - r) === 1 && m1(mask, w, h, u, v + r) === 1;
}

/** 中位数（会排序，别在热循环里调）。 */
export function median(arr) {
  if (!arr.length) return null;
  const s = Array.prototype.slice.call(arr).sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * mask 里所有（采样）像素的视差 → 一个稳健的中位数。
 *
 * 两个稳健化：① 只取**腐蚀后**的内部像素；② 丢掉偏离中位数 > k·MAD 的样本
 * （MAD = 绝对中位差，比标准差抗野值）。
 *
 * @param {Uint8Array} gA @param {Uint8Array} gB @param {number} w @param {number} h
 * @param {Uint8Array} mask
 * @param {object} [o]
 * @param {number} [o.stride=3]      采样步长（1 = 每个像素都算，慢）
 * @param {number} [o.erode=3]       边界腐蚀半径
 * @param {number} [o.kMad=3.5]      野值剔除倍数
 * @param {number} [o.minSamples=20] 少于这个数就判失败（"没配到"）
 * @param {object} [o.match]         透传给 `matchAt`
 * @returns {{medianDisparity:number|null, mad:number, n:number, nRaw:number, matchRate:number,
 *            spread:number, samples:number[]}|{medianDisparity:null, n:0}}
 */
export function disparityInMask(gA, gB, w, h, mask, o = {}) {
  const stride = Math.max(1, o.stride ?? 3);
  const erode = o.erode ?? 3;
  const kMad = o.kMad ?? 3.5;
  const minSamples = o.minSamples ?? 20;
  const matchOpts = o.match ?? {};

  const raw = [];
  let tried = 0;
  let matched = 0;
  for (let v = erode; v < h - erode; v += stride) {
    for (let u = erode; u < w - erode; u += stride) {
      if (!erodeOk(mask, w, h, u, v, erode)) continue;
      tried += 1;
      const m = matchAt(gA, gB, w, h, u, v, matchOpts);
      if (!m) continue;
      if (m.ok) matched += 1;
      raw.push(m.ok ? m.d : NaN);
    }
  }
  const good = raw.filter((d) => Number.isFinite(d));
  const matchRate = tried ? matched / tried : 0;
  if (good.length < minSamples) {
    return { medianDisparity: null, mad: null, n: 0, nRaw: raw.length, matchRate, spread: null, samples: [] };
  }
  const med = median(good);
  const dev = good.map((d) => Math.abs(d - med));
  const mad = median(dev);
  const keep = good.filter((d) => Math.abs(d - med) <= kMad * Math.max(mad, 0.35));
  const finalMed = median(keep);
  return {
    medianDisparity: finalMed,
    mad,
    n: keep.length,
    nRaw: raw.length,
    matchRate,
    spread: keep.length ? Math.max(...keep) - Math.min(...keep) : null,
    samples: keep,
  };
}

/**
 * 视差 → 深度（米）。`Z = fx·B/d`
 *
 * @param {number} d 视差（像素）
 * @param {{fx:number, baseline:number}} calib
 * @returns {number|null}
 */
export function rangeFromDisparity(d, { fx, baseline }) {
  if (!(d > 0) || !(fx > 0) || !(baseline > 0)) return null;
  return (fx * baseline) / d;
}

/** 深度 → 视差（给"我应该看到多少像素"用的反解）。 */
export function disparityForRange(z, { fx, baseline }) {
  if (!(z > 0) || !(fx > 0) || !(baseline > 0)) return null;
  return (fx * baseline) / z;
}

/**
 * **凭空标定 fx**：已知真实距离时反解焦距。
 *
 * `fx = d·Z/B`。三个距离各算一次，值应该一致 —— 不一致就说明要么 B 错了、
 * 要么视差算错了、要么"距离"根本不是我以为的那个。
 *
 * @param {number} d @param {number} zTruth @param {number} baseline
 */
export function solveFx(d, zTruth, baseline) {
  if (!(d > 0) || !(zTruth > 0) || !(baseline > 0)) return null;
  return (d * zTruth) / baseline;
}

/**
 * **fx 和"表面偏置"一起解**。
 *
 * 为什么单靠 `solveFx` 不够：实测三点（3/5/8 m）反解出的 fx 是 540/524/512 ——
 * 一路递减。递减不是"焦距错了"，那是**加性偏置**的特征：双目量到的是**能看见的那个面**
 * （僵尸伸出来的手臂 + 身体正面），它比实体 `Pos` 更靠前，通常差 0.2~0.3 m。
 *
 * 所以模型是 `Z_truth = a/d + δ`（`a = fx·B`），两参数最小二乘：
 *
 * - `δ` 稳定在 0.2~0.3 m ⇒ 内参是对的，残差就是"表面 vs 中心"这个物理事实；
 * - `δ` 随距离变 ⇒ 那是真的标定错了，别自己骗自己。
 *
 * @param {Array<{d:number, z:number}>} measures 每一组"视差 / 真值距离"
 * @param {number} baseline
 * @returns {{fx:number, offset:number, rms:number, n:number}|null}
 */
export function solveFxOffset(measures, baseline) {
  const use = (measures ?? []).filter((m) => m && m.d > 0 && m.z > 0);
  if (use.length < 2 || !(baseline > 0)) return null;
  // 正规方程（线性最小二乘，y = a·x + δ，x = 1/d）
  let s11 = 0, s12 = 0, s22 = 0, b1 = 0, b2 = 0;
  for (const { d, z } of use) {
    const x = 1 / d;
    s11 += x * x; s12 += x; s22 += 1;
    b1 += x * z; b2 += z;
  }
  const det = s11 * s22 - s12 * s12;
  if (!(Math.abs(det) > 1e-12)) return null;
  const a = (b1 * s22 - b2 * s12) / det;
  const offset = (s11 * b2 - s12 * b1) / det;
  let se = 0;
  for (const { d, z } of use) {
    const pred = a / d + offset;
    se += (pred - z) ** 2;
  }
  return { fx: a / baseline, offset, rms: Math.sqrt(se / use.length), n: use.length };
}

/**
 * 像素 + 深度 → **相机系**三维点（x 右, y 下, z 前）。
 *
 * 距离要的是"到目标的直线距离"而不是"前向深度"：目标在画面边上时两者差很多
 * （3 m 深、偏 20° ⇒ 欧氏 3.19 m）。
 *
 * @param {number} u @param {number} v @param {number} z
 * @param {{fx:number, fy?:number, cx:number, cy:number}} cam
 * @returns {{x:number, y:number, z:number, range:number, horizontal:number}}
 */
export function point3dFrom(u, v, z, cam) {
  const fy = cam.fy ?? cam.fx;
  const x = ((u - cam.cx) / cam.fx) * z;
  const y = ((v - cam.cy) / fy) * z;
  return {
    x, y, z,
    /** 相机系里的直线距离 */
    range: Math.hypot(x, y, z),
    /** 水平面上的距离（打怪判"够不够 3 格"用这个） */
    horizontal: Math.hypot(x, z),
  };
}

/**
 * **稀疏全图视差**（不是 mask 内那一个中位数）。
 *
 * 打怪只要"目标多远"一个数；绕障要的是"画面里每个方向上最近的东西多远"，
 * 也就是一整张稀疏深度图。做法一样，只是采样的地方从"mask 内"换成"整个下半个画面"。
 *
 * ## 为什么稀疏 + 为什么只扫下半
 *
 * 全图 stride=1 在 1495×703 上是 100 万次块匹配（几十秒，没法用）。
 * 而导航只关心**脚下到胸口之间**的东西 —— 那是画面下半部分。
 * stride=12、只扫 0.35H~0.85H ⇒ 约 3600 个点、0.2 s 量级。
 *
 * @param {Uint8Array} gA @param {Uint8Array} gB @param {number} w @param {number} h
 * @param {object} [o]
 * @param {number} [o.stride=12]
 * @param {number} [o.dMin=1] @param {number} [o.dMax=200]
 * @param {number} [o.half=3]
 * @param {number} [o.y0] @param {number} [o.y1] @param {number} [o.x0] @param {number} [o.x1]
 * @param {number} [o.maxMeanSad=28] @param {number} [o.minRatio=1.08]
 * @returns {{d:Float32Array, n:number, tried:number, stride:number, x0:number, y0:number}}
 *   `d[v*w+u]` 有效处才有值。**`x0/y0` 必须带出去**：采样网格是从 `(x0,y0)` 起步的，
 *   下游若从 0 开始按同一个 stride 走，两个网格对不齐 —— 一个点都读不到（踩过）。
 */
export function disparityMap(gA, gB, w, h, o = {}) {
  const stride = Math.max(1, o.stride ?? 12);
  const half = o.half ?? 3;
  const dMin = Math.max(0, o.dMin ?? 1);
  const dMax = o.dMax ?? 200;
  const y0 = Math.max(0, o.y0 ?? 0);
  const y1 = Math.min(h - 1, o.y1 ?? h - 1);
  const x0 = Math.max(0, o.x0 ?? 0);
  const x1 = Math.min(w - 1, o.x1 ?? w - 1);
  const match = {
    half, dMin, dMax,
    maxMeanSad: o.maxMeanSad ?? 28,
    minRatio: o.minRatio ?? 1.08,
  };
  const d = new Float32Array(w * h);
  let n = 0;
  let tried = 0;
  for (let v = y0; v <= y1; v += stride) {
    for (let u = x0; u <= x1; u += stride) {
      tried += 1;
      const m = matchAt(gA, gB, w, h, u, v, match);
      if (!m || !m.ok) continue;
      d[v * w + u] = m.d;
      n += 1;
    }
  }
  return { d, n, tried, stride, x0, y0 };
}

/**
 * 稀疏视差图 → 相机系点云。
 *
 * ## `cam.pitchDeg`：镜头低头时把点云**转回水平朝前系**
 *
 * 不转的话，低头 25° 之后"地面"在相机系里不再是 `y = eyeH` 那个平面，
 * `polarScan` 那套只看 `y` 的判据全部失效（地面会被当成"比脚下低"⇒满屏是坑）。
 *
 * 旋转是绕 x 轴的纯旋转（低着头，水平角没变）：
 *
 * ```
 * y0 =  y·cosθ + z·sinθ      θ = 低头角（正 = 低头）
 * z0 = −y·sinθ + z·cosθ
 * ```
 *
 * 验证：画面中心（y=0, z=d）在水平系里是 `y0 = d·sinθ`（向下）、`z0 = d·cosθ`
 * —— 正是"光轴压下去 θ"该有的样子。
 *
 * @param {{d:Float32Array, stride:number, x0?:number, y0?:number}} dmap `disparityMap` 的输出
 * @param {number} w @param {number} h
 * @param {{fx:number, fy?:number, cx:number, cy:number, baseline:number, pitchDeg?:number}} cam
 *   `pitchDeg` 正 = **低头**（和 MC 的 pitch 相反，和驱动 `look {deg}` 的"正=抬头"也相反——
 *   这里写的是角度本身，谁调谁负责换算）
 * @param {object} [o] `{zMin=0.4, zMax=12, skipMask}`
 *   `skipMask`：**这些像素不要**（长度 `w*h`）。用来把"已经知道是目标"的那块剔掉 ——
 *   详见 `mc/detect-live.mjs` 里"目标不是障碍"那段。
 * @returns {{xyz:Float32Array, n:number}} 每 3 个数一个点（**水平朝前**的相机系：x 右 / y 下 / z 前）
 */
export function pointsFromDisparity(dmap, w, h, cam, o = {}) {
  const { d, stride } = dmap;
  // 🔴 必须从采样起点走，不能从 0 走（见 `disparityMap` 的返回说明）
  const xs = dmap.x0 ?? 0;
  const ys = dmap.y0 ?? 0;
  const zMin = o.zMin ?? 0.4;
  const zMax = o.zMax ?? 12;
  const skipMask = o.skipMask ?? null;
  const { fx, baseline } = cam;
  const fy = cam.fy ?? fx;
  const pitch = ((cam.pitchDeg ?? 0) * Math.PI) / 180;
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const out = [];
  for (let v = ys; v < h; v += stride) {
    for (let u = xs; u < w; u += stride) {
      if (skipMask && skipMask[v * w + u]) continue;
      const disp = d[v * w + u];
      if (!(disp > 0)) continue;
      // 🔴 `zMin/zMax` 在**旋转前**裁：它挡的是自己的手（贴着镜头），跟朝向无关
      const z = (fx * baseline) / disp;
      if (!(z > zMin && z < zMax)) continue;
      const x = ((u - cam.cx) / fx) * z;
      const y = ((v - cam.cy) / fy) * z;
      if (cp === 1) {
        out.push(x, y, z);
      } else {
        out.push(x, y * cp + z * sp, -y * sp + z * cp);
      }
    }
  }
  return { xyz: Float32Array.from(out), n: out.length / 3 };
}
