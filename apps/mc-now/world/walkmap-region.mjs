/**
 * world/walkmap-region.mjs — **从服务端 region 文件建一张走行图**（不靠视觉、不靠 mineflayer）。
 *
 * ## 为什么要它
 *
 * `gotoLabel`（点选寻路）早就跑通了，但一直卡在"地图从哪来"：
 * - `tools/minimap.mjs --scene` 要视觉重建（慢，且要求有一段录制）；
 * - `minimap-live.mjs` 要 mineflayer 的 `bot.blockAt`（那条线是"协议身体"）。
 *
 * 而 mcctp + RCON 这条线上**已经有 region 读取器**（`world/anvil.mjs`，`--visible` 在用），
 * 建一张 80×80 格的地图只要 1~2 秒。地图有了，`gotoLabel` 就能在主循环里用 ——
 * 这才是"走出这间屋"缺的那一块。
 *
 * ## 口径（和 `minimap-live.mjs` 一致，别自己另发明一套）
 *
 * - **格中心**：`x0 = 我的 x - R + cell/2`。取方块角会让所有航点偏 0.5 m，
 *   人 0.6 m 宽 ⇒ 贴着门框卡住（真机踩过：原地卡 36 次）。
 * - **一层地面**：一列里取"离参照高度最近的那层地面"。真实地形会有洞穴层/树冠层，
 *   取最高层会把人送到树顶，取最低层会送进洞底（记忆里那条"最低那层是洞穴底"）。
 * - **没观测 ≠ 站不下**：region 里没有的格记 `NaN` 地面（图上画斜纹），
 *   规划器会绕开；但它**不是**"这里能走"。
 *
 * ⚠️ 已知局限（文档里也写了）：只看"我脚下 ±band 米"，跨层（洞/高楼）不建；
 *   一格一层的台阶能走，落差 >2 格的断崖会被判"站不下"（对的，但那片就走不了了）。
 */

import { loadArea } from './anvil.mjs';

/** 参照高度附近的扫描带（米）。±16 对"屋里 + 院子"够用，再大读盘会变慢 */
const BAND = 16;

/**
 * @param {object} o
 * @param {string} o.regionDir  服务端 `world/region`
 * @param {{x:number,y:number,z:number}} o.around 以谁为中心（一般是我）
 * @param {number} [o.radius=40] 半径（米）
 * @param {number} [o.cell=1]    格边长（米）
 * @param {{x0:number,z0:number,nx:number,nz:number}} [o.extent]
 *   **沿用这一张图的网格**（重刷时用）。为什么要它：标号（A1..H8）是相对图原点算的，
 *   图原点一动，`E3` 指的地方就变了 —— 而模型手里拿着的是一个**字符串标号**，
 *   它不会知道"地图换了原点"。所以重刷只换内容，不换网格。
 * @returns {{wm:object, stats:object, ms:number}}
 */
export function buildWalkmapFromRegion({ regionDir, around, radius = 40, cell = 1, extent = null }) {
  const t0 = Date.now();
  const refY = Math.floor(around.y);
  const r = Math.max(8, Number(radius) || 40);
  // 格中心口径：第一格的中心 = 起点 - R + cell/2
  const x0 = extent ? extent.x0 : Math.floor(around.x) - r + cell / 2;
  const z0 = extent ? extent.z0 : Math.floor(around.z) - r + cell / 2;
  const nx = extent ? extent.nx : Math.round((r * 2) / cell);
  const nz = extent ? extent.nz : nx;

  const area = {
    x0: Math.floor(x0 - cell),
    x1: Math.ceil(x0 + nx * cell) + 1,
    z0: Math.floor(z0 - cell),
    z1: Math.ceil(z0 + nz * cell) + 1,
    y0: refY - BAND,
    y1: refY + BAND,
    // 全都要：建图和"看得见什么"不一样，它需要每一层的地面/天花板
    keep: () => true,
  };
  const { blocks, stats: rs } = loadArea(regionDir, area);

  /** "x,z" → 这一列出现过的 y（升序）。blocks 只含"表面候选"，所以这就是可见的那几层 */
  const cols = new Map();
  for (const key of blocks.keys()) {
    const [bx, by, bz] = key.split(',').map(Number);
    const k = `${bx},${bz}`;
    let ys = cols.get(k);
    if (!ys) { ys = []; cols.set(k, ys); }
    ys.push(by);
  }
  for (const ys of cols.values()) ys.sort((a, b) => a - b);

  const n = nx * nz;
  const floor = new Float32Array(n).fill(NaN);
  const ceil = new Float32Array(n).fill(NaN);
  const walk = new Uint8Array(n);
  const st = { walkable: 0, solid: 0, noData: 0 };

  for (let row = 0; row < nz; row += 1) {
    for (let col = 0; col < nx; col += 1) {
      const i = row * nx + col;
      const bx = Math.floor(x0 + col * cell);
      const bz = Math.floor(z0 + row * cell);
      const ys = cols.get(`${bx},${bz}`);
      if (!ys || !ys.length) { st.noData += 1; continue; }   // 没观测：留 NaN

      /**
       * **选地面**：`ys` 里 ≤ refY+1 的最大那个。
       *
       * +1 是给"站高半格"留的余量（台阶第一步）；再高就不是"我这一层"了。
       * 找不到 ⇒ 这一列全是空中的方块（树叶/桥），按"站不下"处理。
       */
      let fy = null;
      for (const y of ys) if (y <= refY + 1 && (fy === null || y > fy)) fy = y;
      if (fy === null) { st.solid += 1; continue; }
      floor[i] = fy;

      /** 天花板：地面往上 2 格以外第一个有东西的 y */
      for (const y of ys) if (y > fy + 1) { ceil[i] = y; break; }

      /**
       * 站得下判据：`floor+1 / floor+2` 都得是空气。
       * 玩家 1.8 m 高 —— 只有一格高的缝钻不进去，别让规划器往里走。
       */
      const has = (y) => ys.includes(y);
      if (!has(fy + 1) && !has(fy + 2)) {
        walk[i] = 1;
        st.walkable += 1;
      } else {
        st.solid += 1;
      }
    }
  }

  const wm = {
    cell, x0, z0, nx, nz, floor, ceil, walk,
    band: { yLo: refY - BAND, yHi: refY + BAND }, refY, version: 0,
    stats: { ...st, blocks: blocks.size, chunks: rs?.chunks ?? 0, source: 'region' },
  };
  return { wm, stats: wm.stats, ms: Date.now() - t0, extent: { x0, z0, nx, nz } };
}
