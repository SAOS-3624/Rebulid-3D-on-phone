/**
 * measure.mjs — 第 1 步的五条验收线怎么量。
 *
 * | 指标 | 目标 | 这里怎么算 |
 * |---|---|---|
 * | 表面距离误差 | 中位 < 2 cm / P90 < 5 cm | 每个重建顶点到 GT 盒子表面的最小距离 |
 * | 覆盖率 | > 85% | GT 表面上"被看见过"的采样点，有多少在 5 cm 内有重建 |
 * | 单帧融合耗时 | < 30 ms | `Tsdf.integrate` 的墙钟 |
 * | 内存 | < 64 MB | 块池的实际字节数 |
 * | 连续融合 | ≥ 10 fps | 端到端每帧耗时（含 SGM） |
 *
 * 两个口径上的讲究（不写下来一定会算错）：
 *  1. **覆盖率的分母是"看得见的表面"，不是"整个世界的表面"。**
 *     柜子背面、地被底下那些从 20 个视角根本看不见的东西永远重建不出来，
 *     拿它们当分母只会得到一条永远达不标的线。
 *  2. **"看得见"用 GT 深度图判**（投影过去深度对得上），不用射线求交 ——
 *     后者会把"被自身背面挡住的面"算成可见。
 */

import { basisOfCam } from './scene/depth.js';

/** 每个重建顶点到 GT 表面的距离。返回 {med, p90, p99, mean, bad5, n}（米）。 */
export function accuracy(mesh, gt) {
  const n = mesh.nv;
  const d = new Float32Array(n);
  let bad5 = 0, bad10 = 0, ghost = 0, sum = 0, inside = 0;
  for (let i = 0; i < n; i++) {
    const x = mesh.pos[i * 3], y = mesh.pos[i * 3 + 1], z = mesh.pos[i * 3 + 2];
    const r = gt.distance(x, y, z);
    d[i] = r.d;
    sum += r.d;
    if (r.d > 0.05) bad5++;
    // 「幽灵」口径：离任何静态表面都 >10 cm、且悬在地面之上。
    // 动态物体（人）被误当静态融进来时，长的就是这种东西 —— 它和人身上的
    // 衣服褶皱、地面噪声都分得开，比 bad5 敏感得多。
    if (r.d > 0.10) { bad10++; if (y > 0.25) ghost++; }
    if (r.inside) inside++;
  }
  const sorted = Float32Array.from(d).sort();
  return {
    n,
    med: sorted[n >> 1] ?? NaN,
    p90: sorted[Math.floor(n * 0.9)] ?? NaN,
    /** P99 是尾巴：P90 好看而 P99 差 = "整体准、局部飘" —— 小车上是"看着没事，走着撞墙"。 */
    p99: sorted[Math.floor(n * 0.99)] ?? NaN,
    mean: n ? sum / n : NaN,
    bad5, bad10, ghost, inside,
  };
}

/**
 * GT 表面采样点里"被这些相机看见过"的那些。
 * 判据：投影在画面内、且该像素的 GT 深度与采样点到相机的前向距离差 < tol。
 */
export function visibleSamples(scene, samples, opts = {}) {
  const tol = opts.tol ?? 0.10;
  // 🔴 必须按**工作距离**截断（默认 16 m = TSDF 的 zMax）。
  // 不截断的话，80 m 外那块地面的采样点也算"看得见"，而重建根本不管那里 ——
  // open 场景的覆盖率会莫名其妙掉到 37%，掉的都是永远不该被算进分母的东西。
  const maxZ = opts.maxZ ?? 16;
  const w = scene.w, h = scene.h, f = scene.f, cx = scene.cx, cy = scene.cy;
  const vis = new Uint8Array(samples.n);
  const frames = scene.frames;
  for (const fr of frames) {
    const d = scene.depth(fr.id);
    // 🔴 用 `basisOfCam` 而不是 `basisOf(fr.yaw, fr.pitch)`：真实扫描帧带 30°+ 滚转，
    //    只读 yaw/pitch 会把采样点投到错的像素 ⇒ 覆盖率静默变成 0（第一天就翻了车）。
    const { fwd, right, up } = basisOfCam(fr);
    const C = fr.pos;
    for (let i = 0; i < samples.n; i++) {
      if (vis[i]) continue;
      const px = samples.pos[i * 3] - C[0];
      const py = samples.pos[i * 3 + 1] - C[1];
      const pz = samples.pos[i * 3 + 2] - C[2];
      const z = px * fwd[0] + py * fwd[1] + pz * fwd[2];
      if (z < 0.4 || z > maxZ) continue;
      const x = px * right[0] + py * right[1] + pz * right[2];
      const y = px * up[0] + py * up[1] + pz * up[2];
      const u = Math.round(f * x / z + cx);
      const v = Math.round(cy - f * y / z);
      if (u < 0 || v < 0 || u >= w || v >= h) continue;
      const dz = d[v * w + u];
      if (!(dz === dz)) continue;
      if (Math.abs(dz - z) < tol) vis[i] = 1;
    }
  }
  let c = 0;
  for (let i = 0; i < samples.n; i++) c += vis[i];
  return { vis, nVis: c, ratio: c / samples.n };
}

/**
 * 覆盖率：可见采样点里，TSDF 在 tol 范围内有零交叉的比例。
 * 按真值面的朝向分三档报（地面/天花板/竖直面）—— 掉覆盖率的时候第一件事
 * 就是看掉在哪一档：竖直面掉 = 视差不行，地面掉 = 掠射角截断太薄。
 * @param {import('./tsdf.js').Tsdf} t
 */
export function coverage(t, samples, visInfo, opts = {}) {
  const tol = opts.tol ?? 0.05;
  const vis = visInfo.vis;
  let covered = 0, total = 0;
  const by = { up: [0, 0], down: [0, 0], side: [0, 0] };     // [covered, total]
  const miss = [];
  for (let i = 0; i < samples.n; i++) {
    if (!vis[i]) continue;
    total++;
    const ny = samples.nrm[i * 3 + 1];
    const g = ny > 0.7 ? by.up : ny < -0.7 ? by.down : by.side;
    g[1]++;
    const s = t.sdfWorld(samples.pos[i * 3], samples.pos[i * 3 + 1], samples.pos[i * 3 + 2]);
    if (!Number.isNaN(s) && Math.abs(s) < tol) { covered++; g[0]++; }
    else if (miss.length < 400) miss.push(i);
  }
  return { covered, total, ratio: total ? covered / total : 0, miss, by };
}

/** 分位数（就地排序，会改输入）。 */
export function pct(arr, q) {
  if (!arr.length) return NaN;
  const a = Float32Array.from(arr).sort();
  return a[Math.min(a.length - 1, Math.floor(a.length * q))];
}

/**
 * 三态占位的验收：**自由空间说得对不对**。
 *
 * 覆盖率只回答"表面建出来没有"，下游问的是"这块地方能不能穿过去"。
 * 两者的错误代价完全不同：
 *   · 漏建一面墙 = 少一点覆盖（无害，会被当成未知）；
 *   · **自信地说是空的、其实有东西 = 撞车**。
 *
 * ## 口径（不写下来一定算错，前三版都错在这里）
 *
 * 1. **"空"要排除"地下"**。自然地形 GT 只存表面方块，"地表下面那一格"在实心集合里
 *    是"非实心"——但它显然不是空的。方块 GT 用**朝天开孔**判，
 *    解析式 GT（有完整体积）直接用 `inside()`。漏这条 → 未知率虚高到 98%。
 * 2. **在 25 cm 的**判据格**上算精度**，不并成 1 m。自由证据是光线扫出来的 25 cm 管，
 *    并成 1 m 再投票会把所有管子投掉（实测：管里 1.2 万格，1 m 格心法只捞到 2683）。
 *    "这一带有没有被看到"这种**覆盖率**问题才在 1 m 上问。
 * 3. **未知不算错，但必须单列**。"一片全未知"也能拿 100% precision，那是自欺。
 * 4. **只在相机够得着的范围内评**（相机盒 ± 射程）。包围盒里大片天空和远山不是这次扫描的责任。
 *
 * ## 输出怎么读
 *
 * | 字段 | 人话 |
 * |---|---|
 * | `freePrecision` | 我说"空"的地方，多少是真能走的 —— **这个才是撞车的那个数** |
 * | `occPrecision` | 我说"有东西"的地方，多少真有东西（浪费空间，不致命） |
 * | `nearResolved` | 贴着障碍的那一带（走廊/门洞），我有多少敢下结论 |
 * | `nearBlocked` | 那一带被判成"过不去"的比例 |
 *
 * @param {import('./occupancy.js').OccGrid} occ
 * @param {object} gt `{bounds(), set?, n?, lo?, hi?, inside?}`
 * @param {{views?:{pos:number[]}[], range?:number}} [opts]
 */
export function occupancyScore(occ, gt, opts = {}) {
  /**
   * 🔴 **内外不可判的真值（点云）直接不评分**。
   *
   * `occupancyScore` 的两个判据都建立在"这个格是不是实心"上，而实心与否靠
   * `gt.inside()` 判。点云没有封闭曲面 ⇒ `inside()` 恒 false ⇒
   * "真值空"会把整个包围盒都算成空 ⇒ **"说空正确率"恒 0%**。
   *
   * 那是**假红灯**，不是"空间判断坏了"。按铁律：没观测给 `—`，不给假数。
   * 返回 `null`，调用方打印成 `—`。
   */
  if (gt.canInside === false) return null;
  const b = gt.bounds();
  let lo = [Math.floor(b.lo[0]), Math.floor(b.lo[1]), Math.floor(b.lo[2])];
  let hi = [Math.ceil(b.hi[0]), Math.ceil(b.hi[1]), Math.ceil(b.hi[2])];
  if (opts.views && opts.views.length) {
    const r = opts.range ?? occ.maxRange ?? 16;
    const clo = [Infinity, Infinity, Infinity], chi = [-Infinity, -Infinity, -Infinity];
    for (const v of opts.views) {
      for (let k = 0; k < 3; k++) {
        if (v.pos[k] - r < clo[k]) clo[k] = Math.floor(v.pos[k] - r);
        if (v.pos[k] + r > chi[k]) chi[k] = Math.ceil(v.pos[k] + r);
      }
    }
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.max(lo[k], clo[k]);
      hi[k] = Math.min(hi[k], chi[k]);
    }
  }

  const key = (x, y, z) => x + ',' + y + ',' + z;
  const inBox = (x, y, z) => x >= lo[0] && x <= hi[0] && y >= lo[1] && y <= hi[1] && z >= lo[2] && z <= hi[2];

  // ── 真值实心格（1 m）
  const solid = new Set();
  if (gt.set) { for (const k of gt.set) solid.add(k); }
  else {
    for (let i = 0; i < gt.n; i++) {
      const x0 = Math.floor(gt.lo[i * 3]), x1 = Math.floor(gt.hi[i * 3] - 1e-6);
      const y0 = Math.floor(gt.lo[i * 3 + 1]), y1 = Math.floor(gt.hi[i * 3 + 1] - 1e-6);
      const z0 = Math.floor(gt.lo[i * 3 + 2]), z1 = Math.floor(gt.hi[i * 3 + 2] - 1e-6);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) {
        if (inBox(x, y, z)) solid.add(key(x, y, z));
      }
    }
  }

  // ── "真正的空"
  const air = new Set();
  if (gt.inside) {
    for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) {
      const k = key(x, y, z);
      if (!solid.has(k) && !gt.inside(x + 0.5, y + 0.5, z + 0.5)) air.add(k);
    }
  } else {
    for (let x = lo[0]; x <= hi[0]; x++) for (let z = lo[2]; z <= hi[2]; z++) {
      for (let y = hi[1]; y >= lo[1]; y--) {
        const k = key(x, y, z);
        if (solid.has(k)) break;            // 地表以下 = 地下，不算空
        air.add(k);
      }
    }
  }

  const NB = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const near = new Set();
  for (const k of solid) {
    const p = k.split(',').map(Number);
    for (const d of NB) {
      const kk = key(p[0] + d[0], p[1] + d[1], p[2] + d[2]);
      if (!solid.has(kk) && air.has(kk)) near.add(kk);
    }
  }

  // ── 一趟遍历判据格，顺手把"这个 1 m 格里有没有自由证据"记下来
  const free1m = new Set(), occ1m = new Set();
  let claimFree = 0, claimOcc = 0, freeTrue = 0, occTrue = 0;
  const cs = occ.cell;
  // ── 按"到最近相机多远"分档：砍不砍射程、要不要 C 的多分辨率，全靠这张表
  const edges = opts.bands ?? [0, 4, 8, 12, 16];
  const bands = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    bands.push({ lo: edges[i], hi: edges[i + 1], free: 0, freeTrue: 0, occ: 0, occTrue: 0 });
  }
  const cams = (opts.views || []).map((v) => v.pos);
  const bandOf = (x, y, z) => {
    if (!cams.length) return -1;
    let best = Infinity;
    for (const c of cams) {
      const dx = x - c[0], dy = y - c[1], dz = z - c[2];
      const d = dx * dx + dy * dy + dz * dz;
      if (d < best) best = d;
    }
    best = Math.sqrt(best);
    for (let i = 0; i < bands.length; i++) if (best >= bands[i].lo && best < bands[i].hi) return i;
    return -1;
  };
  occ.forEachCell((x, y, z, l) => {
    const bx = Math.floor((x + cs * 0.5) / 1), by = Math.floor((y + cs * 0.5) / 1), bz = Math.floor((z + cs * 0.5) / 1);
    const k = key(bx, by, bz);
    const isSolid = solid.has(k);
    const isAir = !isSolid && air.has(k);
    const bi = bandOf(x, y, z);
    if (l >= occ.occThresh) {
      claimOcc++;
      if (bi >= 0) bands[bi].occ++;
      if (isSolid) { occTrue++; occ1m.add(k); if (bi >= 0) bands[bi].occTrue++; }
    } else if (l <= occ.freeThresh) {
      claimFree++;
      if (bi >= 0) bands[bi].free++;
      if (isAir) { freeTrue++; free1m.add(k); if (bi >= 0) bands[bi].freeTrue++; }
    }
  });

  let nNear = 0, nearFree = 0, nearOcc = 0;
  for (const k of near) {
    nNear++;
    if (free1m.has(k)) nearFree++;
    else if (occ1m.has(k)) nearOcc++;
  }
  const d = (a, b2) => (b2 > 0 ? a / b2 : NaN);
  return {
    nNear, nFree: claimFree, nOcc: claimOcc,
    /** 说"空"的地方有多少真能走 —— 撞车的那个数 */
    freePrecision: d(freeTrue, claimFree),
    /** 说"有东西"的地方有多少真有东西 */
    occPrecision: d(occTrue, claimOcc),
    /** 贴脸带里敢下结论的比例 */
    nearResolved: d(nearFree + nearOcc, nNear),
    /** 贴脸带里被判成过不去的比例 */
    nearBlocked: d(nearOcc, nNear),
    /** 贴脸带里还没判的比例 */
    nearUnknown: d(nNear - nearFree - nearOcc, nNear),
    nearFreeShare: d(nearFree, nNear),
    /** 按"到最近相机距离"分档：说空 P / 说占 P 随距离怎么烂 */
    bands: bands.map((b) => ({
      lo: b.lo, hi: b.hi,
      free: b.free, freeP: d(b.freeTrue, b.free),
      occ: b.occ, occP: d(b.occTrue, b.occ),
    })),
  };
}
