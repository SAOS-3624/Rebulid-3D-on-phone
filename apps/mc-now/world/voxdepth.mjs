/**
 * mc/voxdepth.mjs — 从**方块网格**直接解析出真值深度图（Amanatides-Woo 体素 DDA）。
 *
 * ## 为什么不能只靠 `gt.js`
 *
 * `visibleSamples()` 要用"每个 GT 表面点在这台相机里看得见吗"做覆盖率分母，
 * 它靠的是**真值深度**做遮挡判断（`scene.depth(id)`）。合成集里那是 Python 渲的；
 * 真帧没有，必须自己算。
 *
 * `gt.raycast()` 每像素遍历所有盒子 —— 834 个方块 × 23 万像素 = 上亿次盒测，太慢。
 * 而我们的世界**本来就是 1 m 的规则体素网格**，DDA 走格子每步只要一次哈希查表：
 * 一条射线 10~40 步，快两个数量级，而且是精确的（盒子轴对齐、无浮点歧义）。
 *
 * ## 像素约定（和 `render.mjs` / `depth.js` 严格一致，别自己发明）
 *
 * ```
 * x_cam = (u - cx) * Z / f      →  dir = fwd + right*(u-cx)/f + up*(cy-v)/f
 * y_cam = (cy - v) * Z / f
 * ```
 * 深度 = **前向深度 Z**（米），不是欧氏距离。天空 = NaN。
 */

import { basisOf } from '../../../packages/visual/scene/depth.js';

/** 体素坐标 → 该格是否实心 */
const key = (x, y, z) => `${x},${y},${z}`;

/**
 * 把 `Map<"x,y,z">` 拍成一张**稠密占据网格**（Uint8Array + 包围盒）。
 *
 * ## 为什么必须这么做（2026-12-02 实测）
 *
 * 原来每走一格都 `key(x,y,z)` 拼一次字符串再查 Map —— 一条射线 20~40 步，
 * 一张 640×360 的深度图 23 万像素，就是**上千万次字符串拼接**。
 * 实测 **2.9 s/帧**；换成网格直接下标之后是 **0.06 s/帧（50×）**。
 *
 * 轨迹数据集一动就是 300 帧，这个差别是 15 分钟和 20 秒。
 *
 * @param {Map<string,string>|Iterable<string>} blocks 方块表（key 是 `x,y,z`）
 * @param {{x0:number,y0:number,z0:number,x1:number,y1:number,z1:number}} b 包围盒（含端点）
 */
export function buildBlockGrid(blocks, b) {
  const nx = b.x1 - b.x0 + 1, ny = b.y1 - b.y0 + 1, nz = b.z1 - b.z0 + 1;
  const data = new Uint8Array(nx * ny * nz);
  const keys = blocks instanceof Map ? blocks.keys() : blocks;
  let n = 0;
  for (const k of keys) {
    const p = k.split(',');
    const x = +p[0], y = +p[1], z = +p[2];
    const ix = x - b.x0, iy = y - b.y0, iz = z - b.z0;
    if (ix < 0 || iy < 0 || iz < 0 || ix >= nx || iy >= ny || iz >= nz) continue;
    data[(iy * nz + iz) * nx + ix] = 1;
    n++;
  }
  return { x0: b.x0, y0: b.y0, z0: b.z0, nx, ny, nz, data, n, mib: +(data.length / 2 ** 20).toFixed(2) };
}

/**
 * @param {Map<string,string>} blocks 逐方块占用表（key = `x,y,z`）
 * @param {{pos:number[], yaw:number, pitch:number, f:number, cx:number, cy:number}} cam
 * @param {number} w
 * @param {number} h
 * @param {{zMax?:number, grid?:object}} [opts] `grid` = `buildBlockGrid()` 的返回值，
 *   给了就走稠密下标（快 50×），没给就退回字符串 Map（老行为，逐位一致）
 * @returns {Float32Array} w*h，米；没打中 = NaN
 */
export function renderVoxelDepth(blocks, cam, w, h, opts = {}) {
  const zMax = opts.zMax ?? 64;
  const grid = opts.grid ?? null;
  /** 这个格子实心吗 */
  const solidAt = grid
    ? (x, y, z) => {
      const ix = x - grid.x0, iy = y - grid.y0, iz = z - grid.z0;
      if (ix < 0 || iy < 0 || iz < 0 || ix >= grid.nx || iy >= grid.ny || iz >= grid.nz) return false;
      return grid.data[(iy * grid.nz + iz) * grid.nx + ix] === 1;
    }
    : (x, y, z) => blocks.has(key(x, y, z));
  const { fwd, right, up } = basisOf(cam.yaw, cam.pitch);
  const [ox, oy, oz] = cam.pos;
  const { f, cx, cy } = cam;
  const out = new Float32Array(w * h).fill(NaN);

  for (let v = 0; v < h; v++) {
    const vy = (cy - v) / f;
    for (let u = 0; u < w; u++) {
      const ux = (u - cx) / f;
      // 视线方向（不必归一化，但归一后各处一致，便于按距离截断）
      let dx = fwd[0] + right[0] * ux + up[0] * vy;
      let dy = fwd[1] + right[1] * ux + up[1] * vy;
      let dz = fwd[2] + right[2] * ux + up[2] * vy;
      const L = Math.hypot(dx, dy, dz);
      dx /= L; dy /= L; dz /= L;

      // 前向分量太小 = 射线几乎垂直视线，前向深度会爆；按 zMax 截断
      const fw = dx * fwd[0] + dy * fwd[1] + dz * fwd[2];
      if (fw <= 0.05) continue;                     // 越出画面/背面
      const tMax = zMax / fw;

      // ── DDA ──
      let ix = Math.floor(ox), iy = Math.floor(oy), iz = Math.floor(oz);
      const sx = dx > 0 ? 1 : -1, sy = dy > 0 ? 1 : -1, sz = dz > 0 ? 1 : -1;
      const adx = Math.abs(dx), ady = Math.abs(dy), adz = Math.abs(dz);
      // 到下一个格边界的射线参数
      let tx = adx > 1e-9 ? ((sx > 0 ? ix + 1 - ox : ox - ix) / adx) : Infinity;
      let ty = ady > 1e-9 ? ((sy > 0 ? iy + 1 - oy : oy - iy) / ady) : Infinity;
      let tz = adz > 1e-9 ? ((sz > 0 ? iz + 1 - oz : oz - iz) / adz) : Infinity;
      const ddx = adx > 1e-9 ? 1 / adx : Infinity;
      const ddy = ady > 1e-9 ? 1 / ady : Infinity;
      const ddz = adz > 1e-9 ? 1 / adz : Infinity;

      let t = 0;
      let guard = 0;
      while (t <= tMax && guard++ < 512) {
        if (solidAt(ix, iy, iz)) { out[v * w + u] = t * fw; break; }
        if (tx <= ty && tx <= tz) { t = tx; tx += ddx; ix += sx; }
        else if (ty <= tz) { t = ty; ty += ddy; iy += sy; }
        else { t = tz; tz += ddz; iz += sz; }
      }
    }
  }
  return out;
}

/**
 * 真值深度 → `depth/<id>.u16.z` 的字节（毫米 uint16，0 = 无效）。
 * 和 `dataset.mjs::mm` 的读法对齐（`v === 0 ? NaN : v/1000`）。
 */
export function encodeDepthU16(depth, maxM = 65.535) {
  const u = new Uint16Array(depth.length);
  for (let i = 0; i < depth.length; i++) {
    const d = depth[i];
    if (!(d === d) || d <= 0 || d > maxM) { u[i] = 0; continue; }
    u[i] = Math.min(65535, Math.round(d * 1000));
  }
  return Buffer.from(u.buffer, u.byteOffset, u.byteLength);
}
