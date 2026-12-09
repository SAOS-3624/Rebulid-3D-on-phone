/**
 * mc/blockworld.mjs — 方块清单 → **查询接口**（`solid` / `standable` / 净空）。
 *
 * 为什么单独一个模块：`tools/parkour-census.mjs` 和 `tools/mc-actions-bench.mjs` 都要这张图，
 * 但工具文件一 import 就会**执行 CLI**（顶层代码）。所以世界构造这种"被复用的东西"
 * 必须住在 `mc/` 里，工具只负责打印和写文件。
 *
 * 两套世界的区别（别混）：
 * - 这里：从 `mcroom.mjs` 的 layout（`fills`）长出来的**合成测试道**，方块名可用（挖的耗时）；
 * - `mcpath.mjs::blockWorld`：从 `world.json`（重建出来的真值方块）长出来的，只有占用集合。
 *   两者给出的接口是同一套（`solid/standable/headClear2/airAbove2`），所以动作集能通吃。
 */

import { expandFills } from './mcroom.mjs';

const K = (x, y, z) => `${x},${y},${z}`;
/** 墙的材质：普查的分母要把"墙顶"排除掉（不然 15 格高的墙顶全算可站格） */
export const WALL_BLOCK = 'stone_bricks';

/**
 * @param {Array<{from:number[],to:number[],block:string,acc:boolean}>} fills
 */
export function makeWorld(fills, seed = 20261201) {
  const { blocks } = expandFills(fills, seed);
  const solid = (x, y, z) => blocks.has(K(x, y, z));
  /** 脚位 (x,y,z) 可站：脚下实心、脚位与头位都空 */
  const standable = (x, y, z) => solid(x, y - 1, z) && !solid(x, y, z) && !solid(x, y + 1, z);
  const headClear2 = (x, y, z) => !solid(x, y, z) && !solid(x, y + 1, z);
  const airAbove2 = (x, y, z) => !solid(x, y + 2, z);
  return { blocks, solid, standable, headClear2, airAbove2 };
}

/** 可玩区里的可站格（排除墙顶）。`zone = {x:[a,b], z:[a,b], y:[a,b]}` */
export function standableCells(W, zone) {
  const out = [];
  for (const [k, block] of W.blocks) {
    if (block === WALL_BLOCK) continue;
    const [x, y, z] = k.split(',').map(Number);
    if (!W.standable(x, y + 1, z)) continue;
    if (zone) {
      if (x < zone.x[0] || x > zone.x[1]) continue;
      if (z < zone.z[0] || z > zone.z[1]) continue;
      if (y + 1 < zone.y[0] || y + 1 > zone.y[1]) continue;
    }
    out.push([x, y + 1, z]);
  }
  return out;
}
