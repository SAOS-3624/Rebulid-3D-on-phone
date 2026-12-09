/**
 * mc/vision.mjs — **纯视觉的目标检测**：从深度点云里找"地图解释不了的东西"。
 *
 * ## 为什么这么做（而不是读 `bot.entities`）
 *
 * 读实体列表是"作弊"：真机上没有这个接口，代码就白写了。这里只用法：
 * **静态地图里是空的、但这一帧扫到了实心点** ⇒ 那东西是"新出现的"，也就是动态物体。
 *
 * 这套逻辑和现实完全同构：
 * - 现实里是"重建好的房间 + 一个走进来的人"；
 * - 这里是"重建好的房间 + 一只走进来的僵尸"。
 * 唯一的差别是深度从哪来（真机是双目，MC 里可以先给真值深度当上界）。
 *
 * ## 三步
 *
 * ```
 * 点云（世界坐标） ──① 过滤──> 落在自由空间 + 离地 0.4~2.4 m 的点
 *                              ──② 聚类──> 0.35 m 网格的连通块
 *                                          ──③ 判据──> 像不像人形（点数 / 竖直跨度 / 密度）
 * ```
 *
 * ## 已知边界（别当它能打所有怪）
 *
 * - **只认"动的东西"**：站着不动的怪和墙没区别（现实里也一样，这是这套方法的固有性质）。
 * - **地图要更新**：怪站久了会被 TSDF 融进去，之后就"消失"了 —— 所以真实实现要
 *   "最近 N 秒的地图"（滑窗）或者干脆不打进地图（`carve`/dynamic mask 那套）。
 * - **只给方位和距离**，不给"这是僵尸还是骷髅"。分类要另做（颜色/形状/时序）。
 */

const K = (x, y, z) => `${x},${y},${z}`;

/**
 * 深度图 → 世界坐标点云。
 *
 * @param {Float32Array|number[]} depth 行优先的深度（米），`0` / `NaN` 视为无效
 * @param {number} w
 * @param {number} h
 * @param {{fx:number,fy:number,cx:number,cy:number,r:number[],t:number[]}} cam
 *   相机内参 + **相机到世界**的旋转 `r`（长度 9，行优先）与平移 `t`
 * @param {object} [o] `{stride=2, zmin=0.3, zmax=16}`
 * @returns {Float32Array} `[x,y,z, x,y,z, ...]`
 */
export function unproject(depth, w, h, cam, o = {}) {
  const stride = o.stride ?? 2;
  const zmin = o.zmin ?? 0.3;
  const zmax = o.zmax ?? 16;
  const { fx, fy, cx, cy, r, t } = cam;
  const out = [];
  for (let v = 0; v < h; v += stride) {
    for (let u = 0; u < w; u += stride) {
      const d = depth[v * w + u];
      if (!(d > zmin && d < zmax)) continue;
      // 相机系 → 世界系
      const xc = ((u - cx) / fx) * d;
      const yc = ((v - cy) / fy) * d;
      const zc = d;
      out.push(
        r[0] * xc + r[1] * yc + r[2] * zc + t[0],
        r[3] * xc + r[4] * yc + r[5] * zc + t[1],
        r[6] * xc + r[7] * yc + r[8] * zc + t[2],
      );
    }
  }
  return Float32Array.from(out);
}

/**
 * 点云 → 候选团块（动态物体）。
 *
 * @param {Float32Array|number[][]} pts 世界坐标点云（`[x,y,z,...]` 或 `[[x,y,z],...]`）
 * @param {object} map `{ occupied(x,y,z): boolean }` —— 静态地图（TSDF 占据查询）
 * @param {object} [o]
 * @param {number[]} [o.cam] 相机位置（算方位角用）
 * @param {number} [o.groundY] 地面高度；不给就用点云的 3% 分位估
 * @param {number} [o.cell=0.35] 聚类格边长（米）
 * @param {number} [o.minPts=25] 一个团块至少多少点
 * @param {number} [o.minHeightM=0.8] 竖直跨度下限（人形）
 * @param {number} [o.maxHeightM=2.4]
 * @param {number} [o.minY=0.4] 离地多高开始算（跳过地面/脚边噪声）
 * @param {number} [o.maxY=2.6]
 * @returns {Array<{centroid:number[], n:number, heightM:number, bearingDeg:number|null, rangeM:number|null}>}
 */
export function findBlobs(pts, map, o = {}) {
  const cell = o.cell ?? 0.35;
  const minPts = o.minPts ?? 25;
  const flat = pts instanceof Float32Array ? pts : Float32Array.from(pts.flat());
  const n = Math.floor(flat.length / 3);

  // 地面：没有真值就用低分位（站着的地面点永远是最多的那一批）
  let groundY = o.groundY;
  if (groundY === undefined) {
    const ys = [];
    for (let i = 0; i < n; i += 7) ys.push(flat[i * 3 + 1]);
    ys.sort((a, b) => a - b);
    groundY = ys.length ? ys[Math.floor(ys.length * 0.03)] : 0;
  }
  const minY = groundY + (o.minY ?? 0.4);
  const maxY = groundY + (o.maxY ?? 2.6);

  // ① 过滤：地图解释不了 + 离地高度像"人" + 不在相机脚边（0.3 m 内是自己）
  const keepX = [], keepY = [], keepZ = [];
  const cx0 = o.cam?.[0], cy0 = o.cam?.[1], cz0 = o.cam?.[2];
  for (let i = 0; i < n; i++) {
    const x = flat[i * 3], y = flat[i * 3 + 1], z = flat[i * 3 + 2];
    if (y < minY || y > maxY) continue;
    if (map?.occupied && map.occupied(x, y, z)) continue;      // 静态地图里有东西 ⇒ 不是新目标
    if (cx0 !== undefined && (x - cx0) ** 2 + (y - cy0) ** 2 + (z - cz0) ** 2 < 0.09) continue;
    keepX.push(x); keepY.push(y); keepZ.push(z);
  }

  // ② 聚类：3D 网格 + 26 邻域 BFS（DBSCAN 的廉价版；点云密度够，不用算距离）
  const occ = new Map();
  for (let i = 0; i < keepX.length; i++) {
    const gx = Math.floor(keepX[i] / cell), gy = Math.floor(keepY[i] / cell), gz = Math.floor(keepZ[i] / cell);
    const k = `${gx},${gy},${gz}`;
    if (!occ.has(k)) occ.set(k, []);
    occ.get(k).push(i);
  }
  const seen = new Set();
  const blobs = [];
  for (const k0 of occ.keys()) {
    if (seen.has(k0)) continue;
    const q = [k0];
    seen.add(k0);
    const members = [];
    while (q.length) {
      const k = q.pop();
      for (const i of occ.get(k)) members.push(i);
      const [gx, gy, gz] = k.split(',').map(Number);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const nk = `${gx + dx},${gy + dy},${gz + dz}`;
            if (!occ.has(nk) || seen.has(nk)) continue;
            seen.add(nk);
            q.push(nk);
          }
        }
      }
    }
    if (members.length < minPts) continue;

    // ③ 判据：竖直跨度像个人；质心给方位
    let sx = 0, sy = 0, sz = 0, ymin = Infinity, ymax = -Infinity;
    for (const i of members) {
      sx += keepX[i]; sy += keepY[i]; sz += keepZ[i];
      if (keepY[i] < ymin) ymin = keepY[i];
      if (keepY[i] > ymax) ymax = keepY[i];
    }
    const m = members.length;
    const centroid = [sx / m, sy / m, sz / m];
    const heightM = +(ymax - ymin).toFixed(2);
    if (heightM < (o.minHeightM ?? 0.8) || heightM > (o.maxHeightM ?? 2.4)) continue;

    let bearingDeg = null, rangeM = null;
    if (cx0 !== undefined) {
      const dx = centroid[0] - cx0, dz = centroid[2] - cz0;
      // MC 口径：yaw = atan2(-dx, dz) 度；−90° = 正东
      bearingDeg = +((Math.atan2(-dx, dz) * 180) / Math.PI).toFixed(1);
      rangeM = +Math.hypot(dx, dz).toFixed(2);
    }
    blobs.push({ centroid, n: m, heightM, bearingDeg, rangeM });
  }

  // 近的先看（打怪就是从最近的开始）
  blobs.sort((a, b) => (a.rangeM ?? 1e9) - (b.rangeM ?? 1e9));
  return blobs;
}

/** 点云里的点在不在已占据体素里（给 `map` 用的默认实现） */
export function occupancyOf(solidSet) {
  return { occupied: (x, y, z) => solidSet.has(K(Math.floor(x), Math.floor(y), Math.floor(z))) };
}
