/**
 * planeprior.mjs — **水平面先验：试过，四个变体全否掉**（2026-12-02）。
 *
 * 放在 `attic/` 而不是删掉：里面**有一半是能用的**（水位读数精确到毫米），
 * 另一半（拿它去改深度）在 MC 这类数据上不成立。删了就会有人原地重做一遍。
 *
 * ## 这个想法为什么诱人（数字是真的）
 *
 * `natopen` 373、第 2 视角，只看真值里落在主地面 ±5 cm 的像素（占全图 9%）：
 *
 * | | |
 * |---|---|
 * | SGM 有效像素 | 76% |
 * | 其中 \|ΔZ\| < 15 cm | **33%** |
 * | 错 > 15 cm | **67%**（P50 0.24 m / P90 0.82 m / P99 2.51 m） |
 *
 * 物理账：σ_z ∝ Z²，掠射角再沿地面放大 `1/sinθ`（8 m 处 ×5）。
 * 而水平面上"世界 y"只有一个值 —— 看起来换个自由度就能救。
 *
 * ## 四个变体，四个死法（全部有数）
 *
 * | 变体 | 结果 |
 * |---|---|
 * | ① 单帧估水位 + y 落在 ±4 cm | 水位**偏 6 cm**（74.94 vs 真值 75.00），把好帧弄坏：P90 0.05→0.14 m |
 * | ② 改从**图里**读水位（毫米级）+ y 落在 ±4 cm | 深度错得越厉害 y 也越偏 → 正好漏掉要修的像素，只动 **85 px/帧**（0.13%），覆盖率 30.8%→30.8% |
 * | ③ 水位放宽到 ±25 cm + **光度检验**（单像素 / 9×9 窗口都试了） | SGM 的视差是它自己代价图的 argmin，拿假设比 argmin 永远输：代价比 **恒 > 0.9**，一个都取不出来 |
 * | ④ 水位 + **图像空间区域生长**（残差连续） | 纯度 **63%**、召回 **10~25%** —— 两头都不够 |
 *
 * ## 根因（这条最重要）
 *
 * 用平面先验的前提是"**知道哪些像素在那个面上**"。而所有能负担的判据都不独立：
 *   · y 落点依赖深度 ⇒ 深度错得越多越判不出来；
 *   · 光度代价被 SGM 自己的 argmin 主导 ⇒ **错得一致**时它也一致地低；
 *   · 残差连续性会在错误斑块之间断掉。
 *
 * 这就是这个项目已经撞过三次的那面墙（整数倍锁错 / 跨视角一致性 / TSDF 查图），
 * 第四次以"平面先验"的形式出现。
 *
 * ## 结论：地面覆盖的瓶颈是**前端错值**，不是"缺先验"
 *
 * 反过来说：如果**能**把地面像素认出来，平面是极好的观测（水位精确到毫米）。
 * 所以下一步该做的是**认地面**（语义/学习式前端，见 `重建地基-20261202.md` §2.7），
 * 不是拿平面去猜。
 *
 * ## 这个文件里**能用**的部分
 *
 * · `estimateLevels(ys)` —— 一堆世界 y → 水位列表。
 * · `estimateLevelsFromTsdf(t)` —— 从一个**建好的 TSDF** 里读水位。实测：
 *   GT 图 → `[65.001, 67.999, 69.000, 70.000]`（真值就是整数）；
 *   SGM 图 → `[61.00, 61.98, 62.99, 65.00, 65.99, 67.00, 68.99, 70.00]`（误差 ≤ 1 cm）。
 *   60 行，47 ms。台阶识别 / 走行图分层 / 增量建图都可能用得上，只是现在没人调它。
 *
 * 没法用的：`applyPlanePrior`（变体 ①②④ 那个），留着当反例。
 */

import { basisOfCam } from './scene/depth.js';
import { blockKey } from './tsdf.js';

/**
 * 从一批世界 y 坐标里找**水位**（水平面的高度）。
 *
 * ## 为什么不能用一个细直方图直接取峰
 *
 * SGM 的 y 噪声 ≈ `|d_y|·σ_Z`：掠射处 d_y≈0.15、σ_Z≈0.24 m ⇒ **σ_y ≈ 3.6 cm**。
 * 而 MC 的水位只隔 1 m。2 cm 的细格子会被这层噪声抹平成一排小包，
 * 峰值低到过不了支持度门槛（实测 `natopen` 视角 2：**一个水位都找不到**）。
 * 所以就三步：
 *   ① 粗格（默认 6 cm）+ 3 格平滑 → 让峰从噪声里冒出来；
 *   ② **支持度按"峰心 ±tol 内的像素数"数**，不按单格高度 —— 这才是"这个面有多少人投票"；
 *   ③ 用 ±eps 内的均值**精修一次**（把粗格的 6 cm 量化误差消掉，落到 ~5 mm）。
 *
 * 1 m 的水位间距 >> 6 cm 的格宽，所以粗格不会把两级台阶并成一级。
 *
 * @param {Float32Array|number[]} ys 每个有效像素的世界 y（无效用 NaN）
 * @param {object} [o]
 * @param {number} [o.bin=0.06]      直方图格宽（米）
 * @param {number} [o.tol=0.05]      判定"属于这个峰"的 y 容差（支持度计数用）
 * @param {number} [o.eps=0.04]      精修用的容差
 * @param {number} [o.minFrac=0.05]  一个峰至少占多少有效像素才算数
 * @param {number} [o.minCount=400]  绝对下限（小图保护）
 * @param {number} [o.maxLevels=4]   最多几个水位
 * @param {number} [o.minSep=0.30]   两个水位至少隔多远（米）
 * @returns {{levels:number[], support:number, nValid:number}}
 */
export function estimateLevels(ys, o = {}) {
  const bin = o.bin ?? 0.06;
  const tol = o.tol ?? 0.05;
  const eps = o.eps ?? 0.04;
  const minFrac = o.minFrac ?? 0.05;
  const minCount = o.minCount ?? 400;
  const maxLevels = o.maxLevels ?? 4;
  const minSep = o.minSep ?? 0.30;

  let nValid = 0, lo = Infinity, hi = -Infinity;
  for (let i = 0; i < ys.length; i++) {
    const y = ys[i];
    if (!(y === y)) continue;
    nValid++;
    if (y < lo) lo = y;
    if (y > hi) hi = y;
  }
  if (nValid < minCount || !(hi >= lo)) return { levels: [], support: 0, nValid };

  const nb = Math.min(2048, Math.max(1, Math.round((hi - lo) / bin) + 1));
  const hist = new Float64Array(nb);
  for (let i = 0; i < ys.length; i++) {
    const y = ys[i];
    if (!(y === y)) continue;
    hist[Math.min(nb - 1, Math.floor((y - lo) / bin))]++;
  }
  const sm = new Float64Array(nb);
  for (let k = 0; k < nb; k++) {
    const l = k > 0 ? hist[k - 1] : 0;
    const r = k + 1 < nb ? hist[k + 1] : 0;
    sm[k] = hist[k] + 0.5 * (l + r);
  }

  const cand = [];
  for (let k = 0; k < nb; k++) {
    const l = k > 0 ? sm[k - 1] : -1;
    const r = k + 1 < nb ? sm[k + 1] : -1;
    if (sm[k] < l || sm[k] < r) continue;
    cand.push([k, sm[k]]);
  }
  cand.sort((a, b) => b[1] - a[1]);

  const need = Math.max(minCount, minFrac * nValid);
  const levels = [];
  for (const [k] of cand) {
    if (levels.length >= maxLevels) break;
    const c = lo + k * bin;
    // ① 支持度 = 峰心 ±tol 内的像素数（不是单格高度）
    let n = 0, s = 0;
    for (let i = 0; i < ys.length; i++) {
      const y = ys[i];
      if (!(y === y) || Math.abs(y - c) > tol) continue;
      n++; s += y;
    }
    if (n < need) continue;
    // ② 精修：反复用"±eps 内的均值"重新定心。
    //    只精修一次会偏 —— 粗格中心通常**不在**真值上，第一刀取的是个不对称窗口
    //    （实测 66.0 被估成 65.98）。迭代三次就收敛到固定点。
    let y0 = s / n;
    for (let it = 0; it < 3; it++) {
      let n2 = 0, s2 = 0;
      for (let i = 0; i < ys.length; i++) {
        const y = ys[i];
        if (!(y === y) || Math.abs(y - y0) > eps) continue;
        n2++; s2 += y;
      }
      if (n2 < need * 0.7) break;
      y0 = s2 / n2;
    }
    if (levels.some((l) => Math.abs(l - y0) < minSep)) continue;
    levels.push(y0);
  }
  levels.sort((a, b) => a - b);
  return { levels, support: need / nValid, nValid };
}

/**
 * 对一帧深度图施加水平面先验。
 *
 * @param {Float32Array} depth 逐像素前向深度（米），无效 NaN
 * @param {number} w @param {number} h
 * @param {{pos:number[],yaw:number,pitch:number,f:number,cx:number,cy:number,basis?:number[][]}} cam
 * @param {object} [o]
 * @param {number} [o.sinMax=0.35]  只改 \|d_y\| 小于它的像素（掠射）
 * @param {number} [o.minDy=0.05]   \|d_y\| 太小时 Z_plane 对 y0 的误差放大到不可用
 * @param {number} [o.eps=0.04]     y 与水位差多少以内算"在这个面上"
 * @param {number} [o.maxShift=1.5] 改动量上限（米）
 * @param {number} [o.zMin=0.3] @param {number} [o.zMax=16]
 * @param {number[]} [o.levels]     已经知道的水位（给就用它，不给就本帧自己估 —— 后者不准，见 estimateLevelsFromTsdf）
 * @param {number} [o.minShift=0.05] 改动量小于它就**不动**：观测和平面本来就一致，没必要拿先验换测量
 * @returns {{depth:Float32Array, stats:object}}  总是返回**新数组**（输入不动）
 */
export function applyPlanePrior(depth, w, h, cam, o = {}) {
  const sinMax = o.sinMax ?? 0.35;
  const minShift = o.minShift ?? 0.05;
  const minDy = o.minDy ?? 0.05;
  const eps = o.eps ?? 0.04;
  const maxShift = o.maxShift ?? 1.5;
  const zMin = o.zMin ?? 0.3;
  const zMax = o.zMax ?? 16;

  const { fwd, right, up } = basisOfCam(cam);
  const ox = cam.pos[0], oy = cam.pos[1], oz = cam.pos[2];
  const f = cam.f, cx = cam.cx, cy = cam.cy;

  // 每像素的**单位**方向（世界系），顺便把 y 取出来
  const n = w * h;
  const dyw = new Float32Array(n);      // 单位方向的 y 分量 = sin(俯仰角)
  const ys = new Float32Array(n).fill(NaN);
  for (let v = 0; v < h; v++) {
    const vv = (cy - v) / f;
    const row = v * w;
    for (let u = 0; u < w; u++) {
      const i = row + u;
      const uu = (u - cx) / f;
      let dx = uu * right[0] + vv * up[0] + fwd[0];
      let dy = uu * right[1] + vv * up[1] + fwd[1];
      let dz = uu * right[2] + vv * up[2] + fwd[2];
      const L = Math.sqrt(dx * dx + dy * dy + dz * dz);
      dyw[i] = dy / L;
      const Z = depth[i];
      if (!(Z > zMin && Z <= zMax)) continue;
      ys[i] = oy + dy * Z;
    }
  }

  const lev = o.levels ? { levels: o.levels, nValid: 0 } : estimateLevels(ys, o);
  const out = new Float32Array(depth);
  let snapped = 0, shifted = 0, agree = 0, dropped = 0;
  let sumShift = 0;
  /**
   * 第一遍：每个像素算出"按平面应该是什么深度"，先不写。
   *
   * 🔴 为什么需要第二遍（邻域腐蚀）：**竖直面上 y 每像素变 4.4 cm**
   * （13 m 处 `d_y/f·Z ≈ 0.0034·13`），所以"y 落在水位 ±4 cm 内"在竖直面上是一条
   * **2~3 像素高的薄带**，宽得能横跨整片树叶/方块侧面。实测 `natopen` 的 gt 深度上
   * 它凭空改了 432 px/帧（均值 15 cm，全是树冠侧面的像素被按到"树顶平面"上）。
   * 真正的水平面则**整片都是候选**，腐蚀对它无害。所以这一刀只杀薄带。
   */
  const zp = lev.levels.length ? new Float32Array(n).fill(NaN) : null;
  if (zp) {
    // Z_plane = (y0 − oy)/dy_forward。这里 dy_forward 是"每单位前向深度"的 y 变化，
    // 不是单位方向的 y 分量 —— 两者差一个 |d|（因为 t 是前向深度）。
    for (let v = 0; v < h; v++) {
      const vv = (cy - v) / f;
      const row = v * w;
      for (let u = 0; u < w; u++) {
        const i = row + u;
        const Z = depth[i];
        if (!(Z > zMin && Z <= zMax)) continue;
        // 掠射判定用单位方向的 y 分量（= sin 俯仰），几何含义直接
        if (Math.abs(dyw[i]) > sinMax) continue;
        const uu = (u - cx) / f;
        const dyf = uu * right[1] + vv * up[1] + fwd[1];   // d·ŷ，d 的前向深度为 1
        if (Math.abs(dyf) < minDy) continue;
        const y = ys[i];
        let best = null;
        for (const y0 of lev.levels) {
          const d = Math.abs(y - y0);
          if (d <= eps && (best === null || d < best.d)) best = { y0, d };
        }
        if (!best) continue;
        const Zp = (best.y0 - oy) / dyf;
        if (!(Zp > zMin && Zp <= zMax)) continue;
        const dZ = Math.abs(Zp - Z);
        if (dZ < minShift) { agree++; continue; }
        if (dZ > maxShift) continue;
        zp[i] = Zp;
      }
    }
    // 第二遍：4 邻域里至少 3 个也是候选才动（见上面那段"薄带"的注释）
    for (let v = 0; v < h; v++) {
      const row = v * w;
      for (let u = 0; u < w; u++) {
        const i = row + u;
        const Zp = zp[i];
        if (!(Zp === Zp)) continue;
        let nb = 0;
        if (u > 0 && zp[i - 1] === zp[i - 1]) nb++;
        if (u + 1 < w && zp[i + 1] === zp[i + 1]) nb++;
        if (v > 0 && zp[i - w] === zp[i - w]) nb++;
        if (v + 1 < h && zp[i + w] === zp[i + w]) nb++;
        if (nb < 3) { dropped++; continue; }
        out[i] = Zp;
        snapped++; sumShift += Math.abs(Zp - depth[i]);
        if (Zp !== depth[i]) shifted++;
      }
    }
  }

  return {
    depth: out,
    stats: {
      levels: lev.levels, levelCount: lev.levels.length,
      valid: lev.nValid, snapped, shifted,
      meanShift: shifted ? +(sumShift / shifted).toFixed(3) : 0,
      skippedAgree: agree, droppedThin: dropped,
    },
  };
}

/** 把一帧的逐像素世界 y 拿出来（诊断/测试用）。 */
export function worldYs(depth, w, h, cam) {
  const { fwd, right, up } = basisOfCam(cam);
  const ys = new Float32Array(w * h).fill(NaN);
  for (let v = 0; v < h; v++) {
    const vv = (cam.cy - v) / cam.f;
    const row = v * w;
    for (let u = 0; u < w; u++) {
      const Z = depth[row + u];
      if (!(Z > 0)) continue;
      const uu = (u - cam.cx) / cam.f;
      ys[row + u] = cam.pos[1] + (uu * right[1] + vv * up[1] + fwd[1]) * Z;
    }
  }
  return ys;
}

/**
 * 从**已经建好的 TSDF**里读水位（水平面的高度）。
 *
 * ## 为什么必须从图上读，不能从单帧深度图上读
 *
 * 深度图上的 y 噪声 ≈ `|d_y|·σ_Z`。`natopen` 373 的掠射地面 d_y≈0.15、σ_Z≈0.24 m
 * ⇒ **σ_y ≈ 3.6 cm**，而且是**空间相关**的（一整块一起错）⇒ 一帧里几百个"票"其实只有
 * 几个独立样本。实测单帧估计落在 74.94（真值 75.00），**偏 6 cm** ——
 * 拿这个去"修正"本来只有 5 cm 误差的好像素，只会把好帧弄坏（P90 0.05→0.14）。
 *
 * TSDF 是几十帧的加权平均，而且只保留**表面 ±μ** 的壳子，所以朝上的零交叉
 * 是这个世界真正的水平面 —— MC 里它精确到毫米。这就是"先把图建干净，
 * 再从图里读先验"的理由。
 *
 * @param {import('./tsdf.js').Tsdf} t
 * @param {object} [o] 同 `estimateLevels`，另加：
 * @param {number} [o.minWeight=4] 只用权重大于它的体素（看过几眼才算数）
 * @returns {{levels:number[], support:number, nValid:number, crossings:number}}
 */
export function estimateLevelsFromTsdf(t, o = {}) {
  const minWeight = o.minWeight ?? 4;
  const S = t.sdf, W = t.wht, vs = t.voxel;
  const ys = [];
  const BVOX = 4096;
  /** 隔壁体素的 sdf（跨块查一次 Map，只在块边界上发生） */
  const at = (vx, vy, vz) => {
    const slot = t.blocks.get(blockKey(vx >> 4, vy >> 4, vz >> 4));
    if (slot === undefined) return NaN;
    const i = slot * BVOX + ((vy & 15) << 8) + ((vz & 15) << 4) + (vx & 15);
    return W[i] >= minWeight ? S[i] : NaN;
  };
  let crossings = 0;
  for (const [slot, m] of t.meta) {
    const base = slot * BVOX;
    for (let ly = 0; ly < 15; ly++) {
      const rowBase = base + (ly << 8);
      for (let lz = 0; lz < 16; lz++) {
        const r2 = rowBase + (lz << 4);
        for (let lx = 0; lx < 16; lx++) {
          const i = r2 + lx;
          if (W[i] < minWeight) continue;
          const s0 = S[i];
          const s1 = W[i + 256] >= minWeight ? S[i + 256] : at(m.bx * 16 + lx, m.by * 16 + ly + 1, m.bz * 16 + lz);
          if (!(s1 === s1)) continue;
          if ((s0 > 0) === (s1 > 0)) continue;
          // 零交叉在体素中心之间插值（少了 0.5 就整层偏 5 cm）
          ys.push((m.by * 16 + ly + 0.5 + s0 / (s0 - s1)) * vs);
          crossings++;
        }
      }
    }
  }
  const r = estimateLevels(Float32Array.from(ys), o);
  return { ...r, crossings };
}
