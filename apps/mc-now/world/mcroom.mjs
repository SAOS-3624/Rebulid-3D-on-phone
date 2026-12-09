/**
 * mc/mcroom.mjs — 在 MC 里用方块搭一个**有真值**的测试房间。
 *
 * ## 为什么要在 MC 里自己搭一个（而不是直接扫自然地形）
 *
 * 自然地形没有解析式真值。要量"重建精度 P90 多少厘米"，分母必须是
 * "每个重建顶点到真实表面的距离" —— 这需要世界是一串**轴对齐盒子**（`gt.js` 的输入）。
 * 自己搭 = 真值免费且完美（每个方块就是 [x,y,z,x+1,y+1,z+1]），
 * 和 `gen_scenes.py` 造合成世界是同一个思路，只是换成真渲染器。
 *
 * 搭好之后，自然地形只是"换个更难的场景"，评测口径完全不变。
 *
 * ## 🔴 两条设计约束（都是从合成集踩出来的，别删）
 *
 * 1. **打散贴图周期**。原版每个 `stone_bricks` 方块长得一模一样，周期正好 1 m，
 *    而双目基线正好 1 m —— 合成集踩过这个坑（视差在每个深度都等于一个纹理周期，
 *    匹配从数学上有歧义，P90 190 cm）。这里用**确定性随机**把每块换成
 *    {原版, 苔石, 裂纹, 石头, 圆石} 之一，周期被打散，且可复现。
 * 2. **灯嵌在天花板里**，屋内封闭。开顶会被天空/云污染（云在 192 m 高，
 *    是"远处的白块"，SGM 上全是假视差）。
 */

import { basisOf } from '../../../packages/visual/scene/depth.js';

/** 地面方块层的 y（方块占据 [y, y+1]，所以站人面 = y+1） */
export const FLOOR_Y = 100;
export const EYE_H = 1.62;              // 站姿眼高（原版）

const BOX = (x0, y0, z0, x1, y1, z1, block, acc) => ({ from: [x0, y0, z0], to: [x1, y1, z1], block, acc });

/**
 * 房间 + 走廊的方块清单。
 *
 * 坐标是**方块坐标**，`from`/`to` 都是闭区间（和 `/fill` 一致）。
 * `acc` = 这一块要不要按种子打散贴图（见文件头第 1 条）。
 */
export function mcRoomFills() {
  const F = [];
  // 房间内部：x -5..5 × z -3..3（10×6 m，和合成集 room 的 8×6 同量级）
  // 🔴 尺寸是刻意压小的：320/640 档下 1 px 在 8 m 处就是 25 cm，
  //    房间一大，误差就被 Z² 压死了，量出来的是"距离惩罚"不是"前端能力"。
  F.push(BOX(-5, FLOOR_Y, -3, 5, FLOOR_Y, 3, 'stone', true));             // 地板（'stone' 是噪点面，比 stone_bricks 好匹配）
  F.push(BOX(-5, 104, -3, 5, 104, 3, 'smooth_stone', true));               // 天花板（3 m 高）
  F.push(BOX(-6, 101, -3, -6, 103, 3, 'stone', true));                    // 西墙
  F.push(BOX(-5, 101, -4, 5, 103, -4, 'stone', true));                    // 北墙
  F.push(BOX(-5, 101, 3, 5, 103, 3, 'stone', true));                      // 南墙
  F.push(BOX(5, 101, -3, 5, 103, -2, 'stone', true));                     // 东墙（下段）
  F.push(BOX(5, 101, 1, 5, 103, 3, 'stone', true));                       // 东墙（上段）
  F.push(BOX(5, 103, -1, 5, 103, 0, 'stone', true));                      // 门楣
  // 走廊（x 6..9，z -1..0）
  F.push(BOX(6, FLOOR_Y, -1, 9, FLOOR_Y, 0, 'bricks', true));
  F.push(BOX(6, 104, -1, 9, 104, 0, 'smooth_stone', true));
  F.push(BOX(6, 101, -2, 9, 103, -2, 'bricks', true));
  F.push(BOX(6, 101, 1, 9, 103, 1, 'bricks', true));
  F.push(BOX(10, 101, -2, 10, 103, 1, 'bricks', true));                   // 尽头墙
  // 室内结构
  F.push(BOX(-3, 101, -2, -2, 103, -1, 'smooth_stone', false));              // 柱子
  F.push(BOX(2, 101, -3, 3, 102, -2, 'cobblestone', true));               // 两级平台
  F.push(BOX(0, 101, 2, 0, 102, 3, 'bricks', true));                      // 半墙
  F.push(BOX(-4, 101, 2, -3, 101, 3, 'oak_planks', false));               // 桌面
  // 灯：天花板层每 2 格一颗（灯少了整间屋子会暗到没纹理）
  for (let x = -5; x <= 5; x += 2) for (let z = -3; z <= 3; z += 2) {
    F.push(BOX(x, 104, z, x, 104, z, 'glowstone', false));
  }
  for (let x = 7; x <= 9; x += 2) F.push(BOX(x, 104, 0, x, 104, 0, 'glowstone', false));
  return F;
}

/**
 * 第二个布局：**房间 → 门洞 → 走廊 → 四级台阶 → 二层平台**（全部封闭）。
 *
 * 这个布局专治"盒子房间太好建"：有连续的竖直面、有 4 级台阶（每级 1 m，
 * 超过原版 0.6 m 自动上台阶上限，所以走行图上**必须是断的**）、有拐角、
 * 有两个不同高度的地面 —— 2.5D 走行图的边界正好在这里。
 */
export function mcStairsFills() {
  const F = [];
  const B = FLOOR_Y;                      // 100：地面方块所在层，站人面 = 101
  const S = (x0, y0, z0, x1, y1, z1, b, acc = true) => F.push(BOX(x0, y0, z0, x1, y1, z1, b, acc));

  // ── 房间 A（6×5，地面 101，天花板 105）
  S(-3, B, -2, 3, B, 2, 'stone_bricks');
  S(-3, 105, -2, 3, 105, 2, 'stone_bricks');
  S(-4, 101, -2, -4, 104, 2, 'stone_bricks');     // 西墙
  S(-3, 101, -3, 3, 104, -3, 'stone_bricks');     // 北墙
  S(-3, 101, 2, 3, 104, 2, 'stone_bricks');       // 南墙
  S(3, 101, -2, 3, 104, -2, 'stone_bricks');      // 东墙（下段）
  S(3, 101, 1, 3, 104, 1, 'stone_bricks');        // 东墙（上段）
  S(3, 104, -1, 3, 104, 0, 'stone_bricks');       // 门楣
  // 房间里放个矮台 + 柱子，制造遮挡和多个深度层
  S(-2, 101, 0, -1, 101, 1, 'oak_planks', false);
  S(1, 101, -2, 2, 103, -1, 'bricks', false);

  // ── 走廊 B（x 4..6，z -1..0，地面 101，天花板 105）
  S(4, B, -1, 6, B, 0, 'bricks');
  S(4, 105, -1, 6, 105, 0, 'stone_bricks');
  S(4, 101, -2, 6, 104, -2, 'bricks');
  S(4, 101, 1, 6, 104, 1, 'bricks');

  // ── 四级台阶（x 7..10，每级 +1 m，宽度占满 z -1..0）
  for (let i = 0; i < 4; i++) {
    S(7 + i, B, -1, 7 + i, B + i, 0, 'cobblestone');
    S(7 + i, B + i + 1, -2, 7 + i, B + i + 1, 1, 'bricks');   // 台阶侧墙
  }
  S(7, 105, -1, 10, 108, 0, 'stone_bricks');                  // 楼梯段天花板

  // ── 平台 C（x 11..15，z -2..2，地面 105）
  S(11, B, -2, 15, B + 3, 2, 'stone_bricks');                 // 实心体（顶面 105）
  S(11, 109, -2, 15, 109, 2, 'stone_bricks');                 // 天花板
  S(11, 105, -2, 15, 108, -2, 'bricks');                      // 北墙
  S(11, 105, 2, 15, 108, 2, 'bricks');                        // 南墙
  S(15, 105, -2, 15, 108, 2, 'stone_bricks');                 // 尽头墙
  S(12, 105, 0, 13, 107, 1, 'bricks', false);                     // 平台上的一个方墩

  // ── 灯（每个区各自的天花板层）
  for (let x = -3; x <= 3; x += 2) for (let z = -2; z <= 2; z += 2) S(x, 105, z, x, 105, z, 'glowstone', false);
  for (let x = 4; x <= 6; x += 2) S(x, 105, 0, x, 105, 0, 'glowstone', false);
  for (let x = 7; x <= 10; x += 3) S(x, 108, 0, x, 108, 0, 'glowstone', false);
  for (let x = 12; x <= 15; x += 2) for (let z = -2; z <= 2; z += 2) S(x, 109, z, x, 109, z, 'glowstone', false);
  return F;
}

/**
 * 第三个布局：**露天院子**（没有天花板，抬头就是天空）。
 *
 * 为什么必须测：MC 的真实世界是户外的。天空在立体里等于"没有视差"，
 * 云在 192 m 高、是白块 —— 这两样会不会把 TSDF 污染成一片幽灵，必须量。
 * 院子四周砌 3 m 高的围墙，保证视线里"远处"不会跑出场景。
 */
export function mcYardFills() {
  const F = [];
  const B = FLOOR_Y;
  const S = (x0, y0, z0, x1, y1, z1, b, acc = true) => F.push(BOX(x0, y0, z0, x1, y1, z1, b, acc));
  // 地面（一层，顶面 101）
  S(-6, B, -6, 6, B, 6, 'grass_block');
  // 围墙（3 m 高，围一圈，北墙留 2 m 宽的门洞）
  S(-7, 101, -7, -7, 103, 7, 'stone_bricks');     // 西
  S(7, 101, -7, 7, 103, 7, 'stone_bricks');       // 东
  S(-7, 101, 7, 7, 103, 7, 'stone_bricks');       // 南
  S(-7, 101, -7, -2, 103, -7, 'stone_bricks');    // 北（左段）
  S(2, 101, -7, 7, 103, -7, 'stone_bricks');      // 北（右段）
  S(-1, 103, -7, 1, 103, -7, 'stone_bricks');     // 门楣
  // 院子里：两根柱、一堵矮墙、一个两级台、一棵"树"（树干+树叶，都是方块）
  S(-3, 101, -3, -2, 104, -2, 'sandstone', false);
  S(3, 101, 2, 4, 104, 3, 'sandstone', false);
  S(-4, 101, 2, 2, 102, 2, 'bricks');             // 矮墙
  S(4, 101, -5, 5, 102, -4, 'cobblestone');       // 两级台
  S(-5, 101, 4, -5, 104, 4, 'sandstone', false);                   // 树干
  S(-6, 105, 3, -4, 105, 5, 'grass_block');              // 树冠（顶面 106）
  return F;
}

/**
 * 第四~六条布局：**动作测试道**（T0，2026-12-03）。
 *
 * 为什么要造：`room` / `stairs` / `yard` 三个场景里，"加不加跳跃"的净增可达格
 * 是 **0** —— 地形里根本没有需要跳/挖/放的地方。这三条道不是重建场景，
 * 是**腿脚能力的测量台**：每条都有一条"只有 L1 能过"和一条"只有 L2/L3 能过"的路。
 *
 * 三条设计约束（都是踩出来的，别改）：
 * 1. **走廊 3 格宽、两侧砌墙**。没有墙，bot 会从侧面绕过去，跳/挖永远测不到。
 * 2. **沟底比台面低 6 格**（> `maxFall=4`）。掉下去 = 这次失败，但**摔不死**
 *    —— T4 要在生存模式下跑，不能让人掉进虚空。
 * 3. **陡坡每级必须进深 2 格**。进深 1 格时，"挖掉这一级的顶块"会把人送进凹槽，
 *    下一级立刻变成 dh=3，越挖越深 —— 退化成螺旋挖，不是要测的 dh=2。
 */

const Y0 = FLOOR_Y;                       // 100：地面方块层，站人面 = 101

/** 三条道共用：从上往下按 x 分段的实心台阶（`top` = 顶面方块 y） */
function trackFills(sections, { x1, wallH = 15, wallBlock = 'stone_bricks' }) {
  const F = [];
  const S = (x0, y0, z0, a, b, z1, blk = 'stone') => F.push(BOX(x0, y0, z0, a, b, z1, blk, false));
  for (const [a, b, top] of sections) S(a, Y0, -1, b, top, 1);
  // 侧墙（z=±2）+ 尽头墙
  S(-1, Y0, -2, x1 + 1, Y0 + wallH, -2, wallBlock);
  S(-1, Y0, 2, x1 + 1, Y0 + wallH, 2, wallBlock);
  S(x1 + 1, Y0, -2, x1 + 1, Y0 + wallH, 2, wallBlock);
  return F;
}

/** `mcslope`：缓坡（2 格升 1，L0 能走）→ 陡坡（2 格升 2，每级要挖 1 块或垫 1 块）。 */
export function mcSlopeFills() {
  const S = [];
  S.push([0, 5, Y0]);                                   // 起点平台，脚位 101
  for (let i = 0; i < 5; i++) S.push([6 + i * 2, 7 + i * 2, Y0 + 1 + i]);   // 缓坡
  S.push([16, 17, Y0 + 5]);                             // 缓坡顶，脚位 106
  for (let i = 0; i < 3; i++) S.push([18 + i * 2, 19 + i * 2, Y0 + 7 + i * 2]); // 陡坡
  S.push([24, 28, Y0 + 11]);                            // 顶平台，脚位 112
  return trackFills(S, { x1: 28 });
}

/** `mcgap`：3 / 4 / 5 格沟各一道（冲刺跳极限 3 格；4 格以上只能搭桥）。 */
export function mcGapFills() {
  const F = [];
  const S = (x0, y0, z0, a, b, z1, blk = 'stone') => F.push(BOX(x0, y0, z0, a, b, z1, blk, false));
  const X1 = 38;
  S(-1, Y0, -1, X1 + 1, Y0, 1);                          // 沟底：脚位 101（比台面低 6）
  for (const [a, b] of [[0, 8], [12, 17], [22, 27], [33, X1]]) S(a, Y0 + 1, -1, b, Y0 + 6, 1); // 台面：脚位 107
  // 南北两道墙必须分开填（填成一整块会把走廊也填实）
  S(-1, Y0, -2, X1 + 1, Y0 + 15, -2, 'stone_bricks');
  S(-1, Y0, 2, X1 + 1, Y0 + 15, 2, 'stone_bricks');
  S(X1 + 1, Y0, -2, X1 + 1, Y0 + 15, 2, 'stone_bricks');  // 尽头墙
  return F;
}

/**
 * `mcpillar`：1 格对角间距的柱列（**只有斜跳能过**）+ 1 格宽门洞（**斜着进会蹭墙角**）。
 *
 * 🔴 柱距是 **1 格对角**（(5,-3)→(6,-2)→…）。上一版写成"x 走 2 格"（√5 距离），
 *    那不是对角跳，是"两次正交跳够不着 / 一次跳又太远"的废场景。
 */
export function mcPillarFills() {
  const F = [];
  const S = (x0, y0, z0, a, b, z1, blk = 'stone') => F.push(BOX(x0, y0, z0, a, b, z1, blk, false));
  const X1 = 27;
  S(-1, Y0, -5, X1, Y0, 5);                              // 沟底：脚位 101
  // 🔴 进近必须是**单格宽**（z=-3）。3 格宽时，平台边上任意一格都能"正交跳"到
  //    对角链里的某一根柱子（柱列穿过 z 行），斜跳就永远测不到 —— 实测 L1 直接过。
  //    两侧还要砌墙：不砌的话 bot 会"往外铺 15 块桥"从北边绕过整条柱列（L3 预算内）。
  S(0, Y0 + 1, -3, 4, Y0 + 6, -3);                       // 进近走廊（1 格宽）
  S(0, Y0 + 1, -4, 4, Y0 + 12, -4, 'stone_bricks');      // 走廊北墙
  S(0, Y0 + 1, -2, 4, Y0 + 12, -2, 'stone_bricks');      // 走廊南墙
  S(12, Y0 + 1, -4, X1, Y0 + 6, 4);                      // 对岸平台（一直到门后）
  for (let i = 0; i < 7; i++) S(5 + i, Y0 + 1, -3 + i, 5 + i, Y0 + 6, -3 + i);  // 柱列
  // 门洞：x=20..22 一堵 **3 格厚** 的墙，只留 z=0 的两格（脚 107 / 头 108）。
  // 🔴 厚度必须 > 2：`digTunnel` 允许挖穿 2 格厚的墙，1~2 格厚时"挖穿"会绕过门洞，
  //    门洞就成了废测试（现实里 1 格墙是对的，但这里是测量台）。
  for (let x = 20; x <= 22; x++) {
    S(x, Y0 + 7, -4, x, Y0 + 12, -1, 'stone_bricks');
    S(x, Y0 + 7, 1, x, Y0 + 12, 4, 'stone_bricks');
    S(x, Y0 + 9, 0, x, Y0 + 12, 0, 'stone_bricks');      // 门楣
  }
  S(-1, Y0 + 7, -5, X1, Y0 + 12, -5, 'stone_bricks');    // 侧墙
  S(-1, Y0 + 7, 5, X1, Y0 + 12, 5, 'stone_bricks');
  S(X1, Y0 + 7, -4, X1, Y0 + 12, 4, 'stone_bricks');     // 尽头墙
  return F;
}

/**
 * 每条道的**起点与里程碑**（`parkour-census.mjs` 和 T4 的实跑脚本都读这张表）。
 * 坐标一律是**脚位整数** `[x,y,z]`。
 *
 * `zone` 是"可玩区"（不含墙顶）：普查的分母 = 这盒子里的可站格数。
 * 不划盒子的话，15 格高的墙顶会被算进分母，覆盖率永远难看且没意义。
 */
export const TRACKS = {
  mcslope: {
    start: [1, Y0 + 1, 0],
    zone: { x: [-1, 28], z: [-1, 1], y: [Y0 + 1, Y0 + 14] },
    marks: [
      { name: '缓坡顶', at: [16, Y0 + 6, 0] },
      { name: '陡坡顶', at: [25, Y0 + 12, 0] },
    ],
  },
  mcgap: {
    start: [1, Y0 + 7, 0],
    zone: { x: [-1, 38], z: [-1, 1], y: [Y0 + 1, Y0 + 10] },
    marks: [
      { name: '3格沟对岸', at: [13, Y0 + 7, 0] },
      { name: '4格沟对岸', at: [23, Y0 + 7, 0] },
      { name: '5格沟对岸', at: [34, Y0 + 7, 0] },
    ],
  },
  mcpillar: {
    start: [1, Y0 + 7, -3],
    zone: { x: [-1, 26], z: [-4, 4], y: [Y0 + 1, Y0 + 10] },
    marks: [
      { name: '柱列末', at: [11, Y0 + 7, 3] },
      { name: '门洞后', at: [23, Y0 + 7, 0] },
    ],
  },
};

/** 布局选择：`room`（10×6 单间）/ `stairs`（房间+走廊+台阶+平台）/ `yard`（露天院子）
 *  / `mcslope` `mcgap` `mcpillar`（动作测试道，见上）。 */
export function layout(name) {
  if (name === 'stairs') return mcStairsFills();
  if (name === 'yard') return mcYardFills();
  if (name === 'mcslope') return mcSlopeFills();
  if (name === 'mcgap') return mcGapFills();
  if (name === 'mcpillar') return mcPillarFills();
  return mcRoomFills();
}

/**
 * 打散贴图周期用的候选方块 —— **必须选平均亮度差别大的**。
 *
 * 合成集当年的解药是"每方块亮度扰动 + 纹理相位抖动"，MC 里改不了贴图，
 * 只能靠**换方块类型**近似。实测（20261201）：只用 {石头, 苔石, 裂纹石, 圆石}
 * 这种同色系的时候，SGM 反而在"纹理强的像素上更差" —— 因为它在**方块边界**
 * 上锁错了：边界在相邻方块之间长得一模一样，等于一个 1 m 周期的栅格。
 * 换成明暗差得多的组合，每个方块自带一个"亮度标签"，周期被彻底打散。
 */
const ACCENTS = {
  stone: ['stone', 'cobblestone', 'granite', 'diorite', 'andesite', 'tuff', 'mossy_cobblestone'],
  stone_bricks: ['stone_bricks', 'diorite', 'deepslate_tiles', 'granite', 'andesite', 'tuff', 'sandstone'],
  deepslate_tiles: ['deepslate_tiles', 'diorite', 'tuff', 'andesite', 'stone_bricks'],
  bricks: ['bricks', 'nether_bricks', 'sandstone', 'diorite', 'stone', 'deepslate_tiles'],
  cobblestone: ['cobblestone', 'diorite', 'deepslate_tiles', 'granite', 'andesite', 'sandstone'],
};

/** 确定性随机（同一个种子出同样的墙，方便复现）。 */
export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 把 `mcRoomFills()` 展开成"逐方块"的清单（含打散），并给出 GT 盒子。
 *
 * @returns {{blocks: Map<string,string>, boxes: Array<{c:number[],t:string}>}}
 *   `blocks` key = `x,y,z`，value = 方块名（`minecraft:` 前缀由调用方补）
 */
export function expandFills(fills = mcRoomFills(), seed = 20261201) {
  const rnd = mulberry32(seed);
  const blocks = new Map();
  for (const f of fills) {
    const [x0, y0, z0] = f.from;
    const [x1, y1, z1] = f.to;
    const choices = f.acc ? ACCENTS[f.block] ?? [f.block] : [f.block];
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        for (let z = z0; z <= z1; z++) {
          const b = f.acc ? choices[Math.floor(rnd() * choices.length)] : choices[0];
          blocks.set(`${x},${y},${z}`, b);
        }
      }
    }
  }
  const boxes = [];
  for (const [k, t] of blocks) {
    const [x, y, z] = k.split(',').map(Number);
    boxes.push({ c: [x, y, z, x + 1, y + 1, z + 1], t });
  }
  return { blocks, boxes };
}

/** 这个方块坐标是不是实心（用于校验相机没站在墙里）。 */
export const isSolid = (blocks, x, y, z) => blocks.has(`${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`);

/**
 * 沿视线走，返回**第一次撞到实心的距离**（米）；没撞到返回 maxT。
 *
 * 为什么必须有这一步：只用"人站得下"来挑视角，会挑到"脸贴柱子"的位置 ——
 * 实测第一版有一半视角是 0.5 m 外的一堵墙，整张图全是墙，深度误差统计全被它带偏。
 */
export function firstHit(blocks, eye, dir, maxT = 20, step = 0.08) {
  const L = Math.hypot(dir[0], dir[1], dir[2]) || 1;
  const d = [dir[0] / L, dir[1] / L, dir[2] / L];
  for (let t = 0.25; t <= maxT; t += step) {
    if (isSolid(blocks, eye[0] + d[0] * t, eye[1] + d[1] * t, eye[2] + d[2] * t)) return t;
  }
  return maxT;
}

/** 让相机看向某点，返回 MC 口径的 yaw/pitch（度）。和 `gen_scenes.py::look_at` 同一个公式。 */
export function lookAt(eye, target) {
  const d = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]];
  const L = Math.hypot(...d);
  const f = [d[0] / L, d[1] / L, d[2] / L];
  return {
    yaw: (Math.atan2(-f[0], f[2]) * 180) / Math.PI,
    pitch: (-Math.asin(Math.max(-1, Math.min(1, f[1]))) * 180) / Math.PI,
  };
}

/**
 * 视角表：眼睛位置（**脚**坐标，眼在 +1.62）+ 看向哪个点。
 *
 * 选点原则：能看到的像素尽量都是"近处、有结构、有纹理"的面；
 * 每条边（地面/天花板/竖直面）都要被覆盖到，否则覆盖率那栏看不出问题。
 */
export function roomViews() {
  const E = (x, z) => [x + 0.5, FLOOR_Y + 1 + EYE_H, z + 0.5];   // 站在格中心
  return [
    // —— 横穿（看清对面整面墙）——
    { eye: E(-4, -2), at: [5, 102.2, 2] },
    { eye: E(4, 2), at: [-5, 102.2, -2] },
    { eye: E(-4, 2), at: [5, 102.2, -2] },
    { eye: E(4, -2), at: [-5, 102.2, 2] },
    // —— 沿墙看（掠射角，最难）——
    { eye: E(-4, -2), at: [-4, 102.0, 3] },
    { eye: E(4, -2), at: [4, 102.0, 3] },
    { eye: E(-4, 2), at: [-4, 102.0, -4] },
    { eye: E(4, 2), at: [4, 102.0, -4] },
    // —— 正对门 / 走廊 ——
    { eye: E(-2, 0), at: [5, 102.0, -0.5] },
    { eye: E(2, 0), at: [5, 102.0, -0.5] },
    { eye: E(7, 0), at: [10, 102.0, 0] },
    { eye: E(9, 0), at: [0, 102.0, 0] },
    // —— 家具/柱子特写 ——
    { eye: E(0, 0), at: [-3, 101.8, -1.5] },
    { eye: E(1, -1), at: [3, 101.5, -2.5] },
    { eye: E(-1, 1), at: [0, 101.8, 3] },
    { eye: E(-3, 1), at: [-4, 101.3, 3] },
    // —— 地面 / 天花板 ——
    { eye: E(0, 0), at: [0, 101.1, 2] },
    { eye: E(0, 0), at: [0, 103.8, 0] },
    { eye: E(2, 2), at: [-2, 101.2, -2] },
    { eye: E(-2, -1), at: [2, 103.6, 1] },
  ];
}

/**
 * 给每个视角配上 a/b/c 三帧（a 基准；b 长基线 1 m；c 短基线 0.31 m）。
 *
 * 横向用 `basisOf().right`，和 `depthsrc` 判"哪台是左相机"用的是**同一个** right，
 * 所以方向不会反。左右哪边放得下就放哪边（和生成器一样：一个方向不行就翻符号）。
 *
 * @param {Map<string,string>} blocks 逐方块占用表（用来判断相机位置有没有撞墙）
 */
/**
 * 自动选视角：在房间内部按格取样，每个位置试 12 个方向 × 3 个俯仰，
 * 只保留"视线撞到东西的距离在 2.2~8 m"的，再贪心挑位置尽量散开的 N 个。
 *
 * 为什么不再手写表：手写的表里一半视角是"脸贴柱子"（0.5 m 的墙），
 * 深度误差统计会被这些视角带偏，而且换房间尺寸就全废。
 */
export function autoViews(blocks, {
  want = 20, seed = 7, yFrom = null, yTo = null, groundMode = 'lowest',
  pitches = [-20, -8, 6, 18], perEyeCap = 2,
} = {}) {
  const rnd = mulberry32(seed);
  // 眼位取样范围按**方块包围盒**算（每种布局尺寸不同，写死就废）
  let bx0 = Infinity, bx1 = -Infinity, bz0 = Infinity, bz1 = -Infinity;
  for (const k of blocks.keys()) {
    const [x, , z] = k.split(',').map(Number);
    if (x < bx0) bx0 = x; if (x > bx1) bx1 = x;
    if (z < bz0) bz0 = z; if (z > bz1) bz1 = z;
  }
  const y0 = yFrom ?? (FLOOR_Y + 1);
  const y1 = yTo ?? (FLOOR_Y + 8);
  const eyes = [];
  for (let x = bx0 + 1; x <= bx1 - 1; x++) {
    for (let z = bz0 + 1; z <= bz1 - 1; z++) {
      const fx = x + 0.5, fz = z + 0.5;
      // 脚下实心、头顶两格空的那个层（户外/台阶/自然地形都适用）
      //  `lowest` = 从低往高找第一个（自己搭的房间：站着的地板）
      //  `highest` = 从高往低找第一个（自然地形：地表那一层）
      const step = groundMode === 'highest' ? -1 : 1;
      const start = groundMode === 'highest' ? y1 : y0;
      for (let fy = start; step > 0 ? fy <= y1 : fy >= y0; fy += step) {
        // 🔴 脚下**必须**是实心（这里写反过一次：眼位整体高了 1 m，所有视角全废）
        if (!isSolid(blocks, fx, fy - 0.1, fz)) continue;
        if (isSolid(blocks, fx, fy, fz)) continue;            // 脚所在的格要空
        if (isSolid(blocks, fx, fy + 1.0, fz)) continue;
        if (isSolid(blocks, fx, fy + 1.7, fz)) continue;      // 头要空
        eyes.push([fx, fy + EYE_H, fz]);
        break;
      }
    }
  }
  // 位置的"开阔度"：8 个水平方向的最小视线距离。贴墙/窄走廊里的位置
  // 画面一半是 1 m 内的掠射面，SGM 在那上面基本无效（实测有效像素 21.6% → 13.5%）。
  const openAt = (eye) => {
    let m = Infinity;
    for (let k = 0; k < 8; k++) {
      const { fwd } = basisOf(k * 45, 0);
      m = Math.min(m, firstHit(blocks, eye, fwd, 8));
    }
    return m;
  };
  const openEyes = eyes.filter((e) => openAt(e) >= 1.5);

  // 每个位置 × 每个俯仰档 → 挑"看得最远"的那个朝向（2.2~8 m 之内）
  // 这样方向自然覆盖"平视 / 略仰 / 略俯"三档，而不是全挤在同一个朝向上
  const cands = [];
  for (const eye of (openEyes.length >= 6 ? openEyes : eyes)) {
    for (const pitch of pitches) {
      let best = null;
      for (let k = 0; k < 24; k++) {
        const yaw = -180 + k * 15;
        const { fwd } = basisOf(yaw, pitch);
        const hit = firstHit(blocks, eye, fwd, 14);
        if (hit < 2.2 || hit > 8) continue;
        if (!best || hit > best.hit) best = { yaw, hit };
      }
      if (best) cands.push({ eye, yaw: best.yaw, pitch, hit: best.hit });
    }
  }
  // 轮流从四个俯仰档里取（不轮的话 -20° 这一档最长，会把 20 个名额吃光，
  // 结果全是"略仰"的视角，地面一张都没看到）
  const bands = pitches.map((p) => cands.filter((c) => c.pitch === p));
  const picked = [];
  const perEye = new Map();
  let guard = 0;
  while (picked.length < want && guard++ < 500) {
    let added = false;
    for (const band of bands) {
      if (picked.length >= want) break;
      let best = null, bestD = -1;
      for (const c of band) {
        if (picked.includes(c)) continue;
        if ((perEye.get(c.eye) ?? 0) >= perEyeCap) continue;
        let d = Infinity;
        for (const p of picked) d = Math.min(d, Math.hypot(c.eye[0] - p.eye[0], c.eye[2] - p.eye[2]));
        if (picked.length === 0) d = 1;
        if (d > bestD) { bestD = d; best = c; }
      }
      if (best) { picked.push(best); perEye.set(best.eye, (perEye.get(best.eye) ?? 0) + 1); added = true; }
    }
    if (!added) break;
  }
  return picked.map((c) => ({ eye: c.eye, yaw: c.yaw, pitch: c.pitch, hit: c.hit }));
}

export function stereoViews(blocks, { side = 1.0, short = 0.31, want = 20, views = null, minHit = 2.0, maxHit = 9.0 } = {}, dropped = []) {
  const out = [];
  for (const v of (views ?? autoViews(blocks, { want }))) {
    const { yaw, pitch } = (Number.isFinite(v.yaw) && Number.isFinite(v.pitch))
      ? { yaw: v.yaw, pitch: v.pitch }
      : lookAt(v.eye, v.at);
    const { right } = basisOf(yaw, pitch);
    const free = (off) => {
      const p = [v.eye[0] + right[0] * off, v.eye[1] + right[1] * off, v.eye[2] + right[2] * off];
      // 眼高 1.62 处和脚下 0.1 处都不能是实心
      return !isSolid(blocks, p[0], p[1], p[2]) && !isSolid(blocks, p[0], p[1] - 1.6, p[2]);
    };
    // 视线不能贴脸（<2 m）也不能打到太远/空处（>9 m，那种视差基本测不准）
    const { fwd } = basisOf(yaw, pitch);
    const hit = firstHit(blocks, v.eye, fwd, 12);
    if (hit < minHit || hit > maxHit) { dropped.push({ ...v, yaw, pitch, why: `视线 ${hit.toFixed(1)}m` }); continue; }

    let sgn = 0;
    for (const s of [1, -1]) {
      if (free(side * s) && free(short * s)) { sgn = s; break; }
    }
    if (!sgn) { dropped.push({ ...v, yaw, pitch, why: '两侧放不下基线' }); continue; }
    const at = (off) => [v.eye[0] + right[0] * off, v.eye[1] + right[1] * off, v.eye[2] + right[2] * off];
    out.push({
      eye: v.eye, yaw, pitch, sgn,
      offsets: { a: 0, b: side * sgn, c: short * sgn },
      pos: { a: v.eye, b: at(side * sgn), c: at(short * sgn) },
    });
  }
  return out;
}
