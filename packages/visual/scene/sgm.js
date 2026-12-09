/**
 * sgm.js — 半全局立体匹配（SGM），零依赖、纯 TypedArray。
 *
 * ## 这份实现的算法来源（不是我发明的，署名在这里）
 *
 * 1. **半全局匹配（SGM）**
 *    H. Hirschmüller, "Accurate and Efficient Stereo Processing by Semi-Global
 *    Matching and Mutual Information", CVPR 2005；
 *    以及 "Stereo Processing by Semiglobal Matching and Mutual Information",
 *    IEEE TPAMI 30(2), 2008.
 *    → 本文件取的是它的核心：沿多条一维路径做动态规划聚合，
 *      代价 `L(p,d) = C(p,d) + min(L(p-1,d), L(p-1,d±1)+P1, min_d L(p-1)+P2) - min_d L(p-1)`，
 *      再把多条路径的 L 相加。P1/P2 的不连续惩罚是我的默认值（6/24），不是论文原值。
 *
 * 2. **Census 变换作为匹配代价**
 *    R. Zabih, J. Woodfill, "Non-parametric Local Transforms for Computing Visual
 *    Correspondence", ECCV 1994.
 *    → 比较局部灰度序而不是灰度值本身，对曝光/增益变化免疫（手机自动曝光必需）。
 *
 * 3. **AD-Census 的组合思路**
 *    X. Mei, X. Sun, M. Zhou, S. Jiao, H. Wang, X. Zhang, "On Building an Accurate
 *    Stereo Matching System on Graphics Hardware", ICCV Workshops 2011.
 *    → 这里用了它的"绝对差 + Census 加权组合"思想（本实现默认 w=0.5/0.5）。
 *
 * 4. **左右一致性检查（LR check）**
 *    立体匹配的标准做法，也是 OpenCV StereoSGBM 的 `disp12MaxDiff` 语义。
 *    → 本实现独立跑一遍反向匹配再比对，不做近似。
 *
 * 5. **亚像素抛物线细化**
 *    经典块匹配做法（多篇 1980s 文献），SGM 原文也用。
 *
 * 本文件是按上述论文的公式**自己写的实现**，没有拷贝任何代码。
 * 上面每一项的作者与出处必须随文件保留。
 *
 * ## 一个前提（很重要）
 *
 * 侧移取的两帧**朝向完全相同、基线沿 x 轴**，所以它们天然是**已校正的立体对**，
 * 不需要 rectify。这个前提不成立时（比如转着头取帧），本模块的输出无意义。
 * 基线长度 B 不必是 1，也不必精确 —— 调用方把**实测**的横向位移传进来即可。
 *
 * ## 路径遍历（2026-11-29 修）
 *
 * 旧版按"行优先，行内按方向"遍历，于是垂直/对角路径的"上一个像素"其实是隔了一整行
 * 的另一个位置，`prevValid` 在每行开头被重置 —— 四条路径实际退化成四条**水平**路径。
 * 这解释了当时"8 路径只比 4 路径好 0.001 格"的假象：后四条根本没做新的事。
 *
 * 现在每条路径都是一条真正的直线：`p = p0 + i·step`。水平 step=1、垂直 step=w、
 * 对角 step=w±1，一个内核通吃。DP 的滚动缓冲只有 dmax 个整数，与图像尺寸无关，
 * 所以垂直/对角路径的访存同样是"每像素连续读 dmax 个"——不需要换 `d·wh+p` 布局
 * （那种布局会让水平路径变成跨行跳读，两个方向的局部性只能保一个）。
 *
 * ## 性能（为什么要写成这样）
 *
 * 1. **不建索引数组**：旧版每条路径往 JS 数组里 push 一遍 `w·h` 个坐标。
 * 2. **滚动缓冲 + 交换引用**：`prev.set(cur)` 每像素拷 dmax 个整数，640×360×176 时
 *    是 6.5 亿次元素拷贝（实测 63 s）。交换引用是 15 倍。
 * 3. **min 顺手算**：写 `C[d]` 的时候顺带记下最小值，省掉每像素再扫一遍 dmax。
 * 4. **两次遍历并一次**：`total` 的累加与 `C` 的写出在同一个 d 循环里。
 * 5. **缓冲尾部留哨兵**：`P[dmax] = INF`，内层循环就少一个 `d+1 < dmax` 分支。
 */

/** 16 位 popcount（Census 汉明距离用）。2^16 项，一次查表 2 个字节。 */
const POP16 = (() => {
  const t = new Uint8Array(65536);
  for (let i = 0; i < 65536; i++) {
    let v = i;
    v = v - ((v >> 1) & 0x5555);
    v = (v & 0x3333) + ((v >> 2) & 0x3333);
    v = (v + (v >> 4)) & 0x0f0f;
    t[i] = (v + (v >> 8)) & 0x1f;
  }
  return t;
})();

const popcount32 = (x) => POP16[x & 0xffff] + POP16[(x >>> 16) & 0xffff];

/** 一块"无穷大"。Int32 能表示，加 P1/P2 也不会溢出。 */
const INF = 1 << 28;

/** SGM 的路径：`[dx, dy]`。4 条 = 上下左右，8 条再加两条对角线（各正反）。 */
const PATHS4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const PATHS8 = [...PATHS4, [1, 1], [-1, 1], [1, -1], [-1, -1]];

/**
 * Census 变换：以每个像素为中心取 win×win 邻域，比较灰度序，压成位串。
 * 5×5 去掉中心 = 24 位，正好一个 Uint32。
 *
 * **边界用复制而不是跳过**：跳过会让边界像素少几个 bit、位序整体错位，
 * 而 L 和 R 的对应对并不落在同一条边界上 —— 那会凭空造出一圈匹配失败的像素。
 */
export function census(img, w, h, win = 5) {
  const r = win >> 1;
  const out = new Uint32Array(w * h);
  // 每个 dx 对应的列索引（含复制边界），省掉内层的 clamp
  const cols = [];
  for (let dx = -r; dx <= r; dx++) {
    const c = new Int32Array(w);
    for (let x = 0; x < w; x++) c[x] = Math.min(w - 1, Math.max(0, x + dx));
    cols.push(c);
  }
  const rows = new Int32Array(2 * r + 1);
  for (let y = 0; y < h; y++) {
    for (let dy = -r; dy <= r; dy++) rows[dy + r] = Math.min(h - 1, Math.max(0, y + dy)) * w;
    for (let x = 0; x < w; x++) {
      const c = img[y * w + x];
      let bits = 0;
      for (let dy = -r; dy <= r; dy++) {
        const row = rows[dy + r];
        const col = cols[dy + r];
        for (let dx = -r; dx <= r; dx++) {
          if (dx === 0 && dy === 0) continue;
          bits = (bits << 1) | (img[row + col[x]] > c ? 1 : 0);
        }
      }
      out[y * w + x] = bits >>> 0;
    }
  }
  return out;
}

/**
 * 代价体：census 汉明距离与灰度绝对差的加权组合（AD-Census 思想）。
 *
 * 布局是 `(y·w + x)·dmax + d` —— 每个像素的 d 向量连续。这是 DP 聚合真正需要的顺序：
 * 内层循环一次读满 dmax 个值。
 */
export function costVolume(grayL, grayR, cenL, cenR, w, h, dmax, wCensus = 0.5) {
  const cost = new Uint8Array(w * h * dmax);
  const wAD = 1 - wCensus;
  // 汉明距离 0..24 先乘好权重，内层就只剩两次查表 + 一次加法
  const hamW = new Float64Array(25);
  for (let i = 0; i <= 24; i++) hamW[i] = (wCensus * 255 * i) / 24;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const p = row + x;
      const cl = cenL[p];
      const gl = grayL[p];
      const base = p * dmax;
      // x-d < 0 的那一段没有对应点：给最差代价（不是 0，0 会被当成"完美匹配"）
      const dEnd = Math.min(dmax, x + 1);
      for (let d = dEnd; d < dmax; d++) cost[base + d] = 255;
      for (let d = 0; d < dEnd; d++) {
        const q = p - d;
        const ham = popcount32(cl ^ cenR[q]);
        const v = hamW[ham] + wAD * Math.abs(gl - grayR[q]);
        cost[base + d] = v > 254 ? 254 : v | 0;
      }
    }
  }
  return cost;
}

/**
 * 一条路径上的 DP。像素序列是 `p0 + i·step`（i = 0..n-1），等距直线。
 *
 * `P` / `C` 是两条长度为 `dmax+1` 的滚动缓冲（第 dmax 位是 INF 哨兵）。
 * 每条路径的第一像素直接抄代价，之后一步递推。
 */
function dpLine(cost, total, p0, step, n, dmax, P1, P2, A, B) {
  let P = A;
  let C = B;
  let base = p0 * dmax;

  // ── 第一个像素：L = C ──
  let minPrev = INF;
  for (let d = 0; d < dmax; d++) {
    const v = cost[base + d];
    C[d] = v;
    let s = total[base + d] + v;
    if (s > 65535) s = 65535;
    total[base + d] = s;
    if (v < minPrev) minPrev = v;
  }

  for (let i = 1; i < n; i++) {
    base += step * dmax;
    const sw = P; P = C; C = sw;          // 交换，不拷贝
    const p2 = minPrev + P2;
    let left = INF;                        // L(p-1, d-1)
    let minCur = INF;
    for (let d = 0; d < dmax; d++) {
      const self = P[d];
      let best = self;
      const a = left + P1;
      if (a < best) best = a;
      const b = P[d + 1] + P1;
      if (b < best) best = b;
      if (p2 < best) best = p2;
      const v = cost[base + d] + best - minPrev;
      C[d] = v;
      if (v < minCur) minCur = v;
      let s = total[base + d] + v;
      if (s > 65535) s = 65535;
      total[base + d] = s;
      left = self;
    }
    minPrev = minCur;
  }
}

/**
 * 一条方向上的所有直线。每条是 `[起点, 步长, 点数]` —— 一条线上第 i 个像素就是
 * `起点 + i·步长`，这样"上一个像素"天然就是 `p − 步长`，不需要任何判界。
 *
 * 导出是为了让测试能盯着遍历本身：**"是不是真的沿这条线走"只能查这个函数**
 * （在总代价上查不出来 —— SGM 的 `−min(L)` 归一化会把沿线的差异抹平）。
 */
export function pathLines(w, h, dx, dy) {
  const out = [];
  if (dy === 0) {
    const p0 = dx > 0 ? 0 : w - 1;
    for (let y = 0; y < h; y++) out.push([y * w + p0, dx, w]);
  } else if (dx === 0) {
    const p0 = dy > 0 ? 0 : (h - 1) * w;
    for (let x = 0; x < w; x++) out.push([p0 + x, dy * w, h]);
  } else {
    const step = dy * w + dx;
    const yEdge = dy > 0 ? 0 : h - 1;      // 从顶边或底边出发
    const xEdge = dx > 0 ? 0 : w - 1;      // 从左列或右列出发
    /** 从 (x,y) 沿 (dx,dy) 能走几步（含起点）。 */
    const len = (x, y) => 1 + Math.min(
      dx > 0 ? w - 1 - x : x,
      dy > 0 ? h - 1 - y : y,
    );
    for (let x = 0; x < w; x++) out.push([yEdge * w + x, step, len(x, yEdge)]);
    for (let y = 0; y < h; y++) {
      if (y === yEdge) continue;           // 那个角第一条循环已经走过
      out.push([y * w + xEdge, step, len(xEdge, y)]);
    }
  }
  return out;
}

/**
 * 多方向聚合。每条路径沿一个方向做一维动态规划，然后把 L 累加到总代价里。
 * 减去 min(L) 是为了防止数值无限增长（SGM 原文的归一化）。
 *
 * @param {number} [paths=4] 4 = 上下左右（文献里的甜点）；8 = 再加两条对角线各正反。
 *   实测：修好遍历之后两者精度**完全一样**（0.027 / P90 0.16），8 条慢 2.3 倍。
 */
export function aggregate(cost, w, h, dmax, P1 = 6, P2 = 24, paths = 4) {
  const total = new Uint16Array(w * h * dmax);
  const A = new Int32Array(dmax + 1).fill(INF);
  const B = new Int32Array(dmax + 1).fill(INF);
  const dirs = paths >= 8 ? PATHS8 : PATHS4;

  for (const [dx, dy] of dirs) {
    for (const [p0, step, n] of pathLines(w, h, dx, dy)) {
      dpLine(cost, total, p0, step, n, dmax, P1, P2, A, B);
    }
  }
  return total;
}

/** 赢者通吃 + 亚像素抛物线。返回 Float32Array 视差，-1 表示无效。 */
export function winnerTakeAll(total, w, h, dmax) {
  const disp = new Float32Array(w * h).fill(-1);
  for (let p = 0; p < w * h; p++) {
    const base = p * dmax;
    let best = 65536, bi = -1;
    for (let d = 0; d < dmax; d++) {
      const v = total[base + d];
      if (v < best) { best = v; bi = d; }
    }
    if (bi < 0) continue;
    let sub = 0;
    if (bi > 0 && bi + 1 < dmax) {
      const a = total[base + bi - 1];
      const c = total[base + bi + 1];
      const den = a - 2 * best + c;
      if (den !== 0) sub = (0.5 * (a - c)) / den;
      if (sub > 0.5) sub = 0.5; else if (sub < -0.5) sub = -0.5;
    }
    disp[p] = bi + sub;
  }
  return disp;
}

/** 水平镜像。反向匹配必须做这一步：
 *  以左图为基准时，右图上的对应点在"左边"（x-d）；但以右图为基准时，
 *  对应点在"右边"，而代价体只搜 x-d。把两张图都镜像一下就统一了。 */
function mirrorGray(img, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) out[row + x] = img[row + (w - 1 - x)];
  }
  return out;
}

function mirrorFloat(arr, w, h) {
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) out[row + x] = arr[row + (w - 1 - x)];
  }
  return out;
}

/** 左右一致性检查：反向再算一遍，双向差值超过 tol 的判为无效。 */
export function leftRightCheck(dispL, dispR, w, h, tol = 1.0) {
  const out = new Float32Array(dispL);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const p = row + x;
      const d = dispL[p];
      if (d < 0) continue;
      const xr = Math.round(x - d);
      if (xr < 0 || xr >= w) { out[p] = -1; continue; }
      const dr = dispR[row + xr];
      if (dr < 0 || Math.abs(dr - d) > tol) out[p] = -1;
    }
  }
  return out;
}

/**
 * 完整流程：两帧灰度 -> 稠密视差。
 * 前提：两帧同朝向、基线沿 +x（已校正）。左图 = 位移**之前**那一帧。
 *
 * @param {object} [opts]
 * @param {number} [opts.dmax=96]    视差搜索上限（= f·B / 最近距离）
 * @param {number} [opts.censusWin=5]
 * @param {number} [opts.P1=6] @param {number} [opts.P2=24]
 * @param {number} [opts.paths=4]    4 或 8
 * @param {boolean} [opts.lr=true]   左右一致性检查（2 倍代价，换掉绝大部分飞点）
 * @param {number} [opts.lrTol=1.0]
 */
export function sgm(grayL, grayR, w, h, opts = {}) {
  const dmax = opts.dmax ?? 96;
  const win = opts.censusWin ?? 5;
  const P1 = opts.P1 ?? 6;
  const P2 = opts.P2 ?? 24;
  const paths = opts.paths ?? 4;
  const tol = opts.lrTol ?? 1.0;
  const wCensus = opts.wCensus ?? 0.5;

  const run = (a, b) => winnerTakeAll(
    aggregate(costVolume(a, b, census(a, w, h, win), census(b, w, h, win), w, h, dmax, wCensus),
      w, h, dmax, P1, P2, paths),
    w, h, dmax);

  const disp = run(grayL, grayR);
  if (opts.lr === false) return disp;

  // 反向：镜像后按同样方向算，再镜像回来 —— 见 mirrorGray 的注释
  const dispR = mirrorFloat(run(mirrorGray(grayR, w, h), mirrorGray(grayL, w, h)), w, h);
  return leftRightCheck(disp, dispR, w, h, tol);
}

/** 视差 -> 前向深度（格/米）。Z = f·B / d。无效处为 NaN。 */
export function disparityToDepth(disp, f, B) {
  const out = new Float32Array(disp.length);
  for (let i = 0; i < disp.length; i++) {
    out[i] = disp[i] > 0.5 ? (f * B) / disp[i] : NaN;
  }
  return out;
}

/** 深度不确定度闭式：σ_Z = Z²·σ_d/(f·B)。用于信息滤波权重。 */
export function depthSigma(Z, f, B, sigmaD = 0.2) {
  return (Z * Z * sigmaD) / (f * B);
}
