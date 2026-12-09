/**
 * actions/skills.js — **"看着办"的动作**：用画面闭环的开环动作。
 *
 * ## 为什么需要这一层
 *
 * 目录里现有的 `walk` / `dig` 是**开环**的：`walk 10` 就是"按住 W 2.3 秒"，
 * 撞墙了它照样报成功；`dig 2` 就是"按左键 3.2 秒"，挖没挖掉它不知道。
 * 于是提示词只能教模型"少走一点、多看一眼"（2026-12-04 之前就是这样），
 * 走路变成 3 米一停 —— 那不是模型笨，是动作没有反馈。
 *
 * 这一层补的是**闭环**：
 *
 * | skill | 开环版 | 闭环版 |
 * |---|---|---|
 * | 走路 | `walk 10`（按 2.3 秒，撞墙不知道） | `walkUntilBlocked`（画面不再变 = 走不动了，松手） |
 * | 挖 | `dig 2`（按 3.2 秒，挖没挖掉不知道） | `digThrough`（准星那块不再变 = 没效果/挖完了，停手） |
 * | 砍树 | `dig 4`（挖一格就停，还得手动抬头） | `chop`（逐格挖穿 + 自动抬头 + 走过去捡） |
 *
 * 🔴 **`digThrough` 现在是真的"一直按住左键"**（2026-12-04）。
 * 旧版是每 300 ms 松一次手再按住 —— MC 一松手进度清零，永远挖不穿。
 * 这需要 mcctp 支持 `attack {state:'start'|'stop'}`，补丁见 `tools/mcctp-patch/`。
 *
 * ## 判据为什么是"画面变不变"
 *
 * 走路时相机在动 ⇒ 画面每一帧都在变；**撞墙/卡住 ⇒ 画面几乎不动**。
 * 这个信号比任何测距都稳（不依赖深度、不依赖模型），而且只需要两帧。
 *
 * 🔴 三个必须避开的坑：
 * 1. **别统计整幅画面**：走路时手臂/剑在晃，屏幕底部一直在变。只统计**上 2/3**。
 * 2. **别统计天空**：云在飘。裁掉最上面 10%。
 * 3. **挖的时候只看准星周围**：别的方块（水、怪、掉落物）也在动，会把"没效果"判成"有进展"。
 */

import { asFrame, diffChanged } from '../../../packages/visual/semantic/detect.mjs';
/**
 * `testPassed` 只认服务端那句唯一的肯定回答（`Test passed`）。
 * `digThrough` 的真值停机靠它 —— 判据脆一次，全绿也是假的（见 docs/测试链路 §7）。
 */
import { testPassed, REACH_M } from '../observe/state.mjs';
/**
 * `gotoLabel` 用的：标号 → 能站的格 → 一条不贴墙的路。
 * **只借 vision 的算法，不借它的地图**（地图由 `deps.getMap()` 给，见那条注释）。
 */
import { planToLabel, planToPoint } from '../../../packages/plan/minimap.mjs';
import { bearingTo, dist2d, headingDelta, stepToward } from './heading.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const median = (a) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** 走路要看的那条带：上沿切掉云，下沿切掉手 */
export const WALK_BAND = Object.freeze({ yTopFrac: 0.12, yBotFrac: 0.62 });

/** `walkUntilBlocked` 默认参数 */
export const WALK_DEFAULTS = Object.freeze({
  maxM: 12,          // 最多走多远（按 4.317 m/s 折算成超时）
  sprint: true,
  stepMs: 240,       // 每 240 ms 比一次帧（≈4 帧）
  stillFrames: 3,    // 连续 3 次"没变" = 走不动（约 0.72 s）
  stillFrac: 0.015,  // "没变"的阈值：变化像素占比 <1.5%
  atLeastMs: 300,    // 起步那 300 ms 不算（刚按下去还没动）
});

/** `digThrough` 默认参数 */
export const DIG_DEFAULTS = Object.freeze({
  maxMs: 8000,
  /** 每 300 ms 看一次画面（不是"每 300 ms 松一次手" —— 手是一直按着的） */
  chunkMs: 300,
  /** 准星方框：以画面中心为准的边长占比（0.18 ⇒ 1280 宽时 230px） */
  boxFrac: 0.18,
  /**
   * 这一块从"开始挖"到现在变了这么多 ⇒ 挖穿了（方块被换掉，画面整片变）。
   *
   * 🔴 2026-12-04 实测（真机，4 格原木，铁斧）：
   * ```
   * 0.25s 22.7%（还在挖，裂纹+粒子）  0.50s 67.2%（**已经破了**）
   * ```
   * 原来取 0.35 ⇒ 在 0.4s 左右误判"挖穿了"，于是提前松手 → MC 清零进度 →
   * 那根原木永远差最后 5%。**0.35 是"挖到一半"的样子，不是"挖穿了"的样子。**
   */
  brokeFrac: 0.55,
  /**
   * 挖这么久还没突破 `noEffectFrac` 的中位数 ⇒ 挖不动，别耗了。
   *
   * 🔴 2026-12-04 从 2200 抬到 3000：砍树第 4 格（仰角 27°，斜着挖）实测要 2.3 s
   * 才到 27%，2.2 s 时中位数刚好 9% —— 被误判成"挖不动"，于是 4 格只砍下 3 格。
   * 基岩那条仍然是 3.4 s 停手（中位数一直在 5~9%，怎么抬都不涨），没被拖慢。
   */
  noEffectMs: 3000,
  noEffectFrac: 0.12,
  /**
   * **挖穿的真值停机**（2026-12-04 加）。
   *
   * 🔴 光看画面治不了"挖掉一格又继续挖到后面的墙"：树干是**连着的同材质方块**，
   * 挖掉一格之后后面那格顶上来，画面差分只有 5~15%（远低于 `brokeFrac 0.55`）——
   * 于是判据认为"还在挖"，手一直按着，把后面那面墙/第二格原木也挖了。
   *
   * 所以多问一条服务端真值：**"准星 d 处那格还是不是方块"**。方块的消失只有服务端知道，
   * 差分会骗人，`execute unless block ... air` 不会。
   *
   * 代价：每 `truthMs` 一条 RCON（实测 20~40 ms，且 `cmd()` 内部串行不会串包）。
   * 拿到 `Test failed` 就立刻松手 —— 比等 3 秒没效果再停**快一个数量级**，而且不会多挖一格。
   */
  truthMs: 150,
  /** 真值开机前的静置：刚按下左键那 100 ms 客户端还没开始挖，别急着问 */
  truthWarmupMs: 120,
  /**
   * **够不着就先走过去**（交互距离 4.5 m，真机上"5~6 m 还硬按"占 3~5 次/轮）。
   * 走过去 0.5 秒 ≪ 白挖 3 秒，而且 `reach` 判据不再红。
   */
  approach: true,
  /**
   * **手会挡住准星下面那一块**。
   *
   * 真机实测：对着基岩挖（挖不动）时，准星方框里每 400 ms 还有 3~9% 的像素在变 ——
   * 不是方块在变，是**挥手的动画**。低头角度越大，手越往上、越容易糊到准星上。
   * 所以判定"有没有变化"时只算方框**上面 75%**（手从下面进来）。
   */
  handGuardFrac: 0.25,
});

/** `chop` 默认参数 */
export const CHOP_DEFAULTS = Object.freeze({
  blocks: 4,        // 原木树一般 4~6 格
  /** 每挖掉一格往上抬多少度。3 m 处一格 = atan(1/3) ≈ 18° */
  pitchStep: 17,
  maxMsPer: 6000,   // 单格上限（原木徒手 3 s，斧子 0.4 s）
  /** 透传给 `digThrough` 的两个节拍参数（调参/测试用） */
  chunkMs: 300,
  noEffectMs: 3000,
  /**
   * **按住左键要多久重发一次**（毫秒）。
   *
   * 🔴 2026-12-06 真机定位：`digHold {on:true}` 只把按键状态置一次，而 MC 的输入系统
   * 会被后续 GLFW 事件重置成"松开"，**挖掘进度直接清零**。短挖掘（土 0.75 s）看不出来，
   * 长挖掘（原木徒手 3 s）几乎必失败，而 `digHold` 永远返回 ok —— 看着像"挖不动"。
   * 300 ms 重发一次（一次约 1 ms），长挖掘才不再靠运气。
   */
  reHoldMs: 300,
  /** 砍完往前走一段捡掉落物（1.5 m 内自动吸附） */
  collect: true,
  collectM: 2.5,
  /**
   * **第一格挖不动时，先往前走近再试一次**。
   *
   * 🔴 2026-12-04 真机：模型在 5.7 m 外 chop，日志里它自己写"树干就在准星正中央，
   * 距离约 3 米" —— **它没有深度，永远估不准距离**，而方块交互距离只有 4.5 m。
   * 于是它反复 chop、反复 turn，全都没用（转方向治不了"太远"）。
   *
   * 所以这一步交给代码：**挖不动就走到树跟前再试**（撞到树上自然会停）。
   * 只对第一格做一次 —— 后面的格子已经在树边上了，再走近反而贴脸看不到。
   */
  approach: true,
  approachMs: 1200,
});

/** `walkToward` 默认参数 */
export const WALKTOWARDS = Object.freeze({
  /**
   * 内环节拍（毫秒）。**只发 `aim`/`move` 包，不问 RCON、不抓帧**，所以能做到 20 Hz。
   *
   * 这一条就是"走走停停"的解药：以前"转向"是一个独立动作（150°/s 匀速转 600ms，停住），
   * "走路"又是一个独立动作（按住 W 1.4 秒，停住）——两次停顿 + 两次决策空转 ≈ 3 秒/6 米。
   * 现在按住 W 的同时每 50ms 修一次朝向，**全程只停一次**。
   */
  stepMs: 50,
  /** 每拍最多修多少度。9°/50ms ≈ 180°/s，和人的转身速度差不多，不会甩头 */
  maxDegPerStep: 9,
  /** 到目标这么近就算到了 */
  arriveM: 0.45,
  /** 离目标留多少余量（砍树要站在 3 m 外才够得着又不至于贴脸） */
  stopBefore: 3,
  sprint: true,
  maxMs: 15000,
  /** 位置反馈节拍：RCON 一条 `data get entity Pos`，约 30~60 ms */
  posEveryMs: 200,
  /** 按住 W 走了这么久位置还没变 ⇒ 撞墙（**用位置判，不用画面判**，不看眼睛） */
  blockedMs: 900,
  /** 这段时间里累计位移小于它 = 没在动 */
  minMoveM: 0.12,
});

/** `goTo` 默认参数 */
export const GOTO_DEFAULTS = Object.freeze({
  group: 'oak_tree',
  standOff: 3,
  maxMs: 15000,
});

/** `scanPanorama` 默认参数 */
export const SCAN_DEFAULTS = Object.freeze({
  /** 转几个方位。4 = 每 90° 一停；想更细就 8（每个 45°，更慢） */
  sectors: 4,
  /** 每次转完等画面稳定（MC 转视角有插值） */
  settleMs: 260,
  /** 每个方位最多报几个东西 */
  maxPerSector: 2,
  /**
   * **抬头补扫的角度**（度）。0 = 不补。
   *
   * 原来 4 档全是 `pitch:0`，等于只扫齐腰那一圈 —— 树干高于视线的那几格永远不在视锥里，
   * 于是"这棵树还剩几格"只能挖一手猜一手（用户 2026-12-05 直接指出来的）。
   * 35° 对 2~5 m 外的树够用：3 m 外抬 35° 看到的是 +2.1 m 高。
   */
  tiltUpDeg: 35,
  /**
   * **超过这么多格的不报**（默认 60）。
   *
   * 真机第一版就是这个毛病：房子里每个方位都在报「石头×356、萤石×441」——
   * 那不是"那边有个东西"，那是**你正站在里面**（地板/墙/天花板连成一整块）。
   * 它把有用的「南 6m 橡木×4」挤到了后面，四个方位看起来一模一样。
   */
  maxBulk: 60,
});

/**
 * MC 的 yaw 与方位的对应（**和小地图那套一致，别再重推一遍**）。
 *
 * `dir = (−sin, cos)`、yaw 0 = +z（南）、90 = −x（西）⇒ 0 南 / 90 西 / 180 北 / 270 东，
 * 图上是**顺时针**。写反过一次：全错 90°，而且测试会跟着一起错。
 */
const YAW_DIRS = Object.freeze([
  [0, '南'], [45, '西南'], [90, '西'], [135, '西北'],
  [180, '北'], [225, '东北'], [270, '东'], [315, '东南'],
]);

/** 把任意角度折到 [0,360) */
const normYaw = (a) => ((Number(a) % 360) + 360) % 360;

/** 角度 → 中文方位（取最近的 45° 档） */
function dirName(yaw) {
  const n = normYaw(yaw);
  let best = YAW_DIRS[0];
  let bestD = 360;
  for (const [deg, name] of YAW_DIRS) {
    const d = Math.abs(((n - deg + 540) % 360) - 180);
    if (d < bestD) { bestD = d; best = [deg, name]; }
  }
  return best[1];
}

/**
 * 全景里**优先报**的物种：能当目标的东西。
 * 别的（石头/土/草/砂砾…）只有"小规模且近"才报 —— 见 `maxBulk`。
 */
/**
 * **物种 → 砍下来会进包的物品**。拾取判定要用（"到底捡到没有"看背包真值）。
 * 只有"砍了会自动掉这个"的才写在这儿；写错会变成"等一个永远不会进包的东西"。
 */
export const GROUP_TO_ITEM = Object.freeze({
  oak_tree: 'oak_log',
  birch_tree: 'birch_log',
  spruce_tree: 'spruce_log',
  jungle_tree: 'jungle_log',
  acacia_tree: 'acacia_log',
  dark_oak_tree: 'dark_oak_log',
  cherry_tree: 'cherry_log',
  mangrove_tree: 'mangrove_log',
  /** 挖石头/矿物：掉落物 != 方块名（stone 掉 cobblestone、coal_ore 掉 coal） */
  stone: 'cobblestone',
  coal_ore: 'coal',
  iron_ore: 'raw_iron',
  deepslate: 'cobbled_deepslate',
});

/**
 * **2×2 手搓配方**（背包自带的那四个格子）。
 *
 * `at` 是"放进哪个合成格"：玩家背包界面的合成格是 **slot 1~4**，排布
 * ```
 *   1 2
 *   3 4
 * ```
 * 木板 = 1 个原木放任意一格；木棍 = 2 个木板**竖着**放（1 和 3）；工作台 = 4 个木板摆满。
 *
 * 🔴 只写"原料 → 产物"这一层事实，**不写槽号推导和点击顺序** —— 那是 `craft()` 的事。
 */
export const HAND_RECIPES = Object.freeze({
  planks: {
    out: (wood) => `${wood}_planks`, outN: 4,
    need: [{ item: (wood) => `${wood}_log`, n: 1, at: [1] }],
  },
  stick: {
    out: () => 'stick', outN: 4,
    need: [{ item: (wood) => `${wood}_planks`, n: 2, at: [1, 3] }],
  },
  crafting_table: {
    out: () => 'crafting_table', outN: 1,
    need: [{ item: (wood) => `${wood}_planks`, n: 4, at: [1, 2, 3, 4] }],
  },
});

/**
 * NBT `Inventory` 的 `Slot` → 界面槽号。
 *
 * 🔴 **两套编号，混了就点错格子**：
 * - NBT：0~8 快捷栏、9~35 主背包
 * - 玩家背包界面：0=合成结果、1~4=2×2 格、5~8=护甲、9~35=主背包、**36~44=快捷栏**
 * - **工作台界面（3×3）又不一样**：0=结果、1~9=3×3、**10~36=主背包、37~45=快捷栏**
 *
 * 差一格看着不多，点下去就是"把木板放进别人的格子"——所以按界面类型分开算。
 */
export const uiSlotOf = (nbtSlot) => (nbtSlot >= 0 && nbtSlot <= 8 ? nbtSlot + 36 : nbtSlot);

/**
 * 按**当前界面类型**换算槽号。
 *
 * 三种界面的背包区起点都不一样，差一格就是"把东西放进别人的格子"：
 * ```
 *   界面          合成格/功能格        主背包(NBT 9~35)   快捷栏(NBT 0~8)
 *   玩家背包      0=结果 1~4=2×2 5~8=护甲   9~35           36~44
 *   工作台(3×3)   0=结果 1~9=3×3          10~36           37~45
 *   熔炉          0=原料 1=燃料 2=产物      3~29            30~38
 * ```
 *
 * @param {number} nbtSlot NBT 里的 `Slot`
 * @param {'inventory'|'crafting'|'furnace'} kind 界面类型
 */
export function uiSlotAt(nbtSlot, kind = 'inventory') {
  if (nbtSlot >= 0 && nbtSlot <= 8) {
    return nbtSlot + (kind === 'crafting' ? 37 : kind === 'furnace' ? 30 : 36);
  }
  /** 主背包：工作台 +1、熔炉 -6（熔炉的背包区从 3 开始）、玩家背包不变 */
  return nbtSlot + (kind === 'crafting' ? 1 : kind === 'furnace' ? -6 : 0);
}

/**
 * **3×3 工作台配方**（槽号是工作台界面的 1~9，行优先）。
 *
 * ```
 *  1 2 3       木镐：木板 1,2,3 + 木棍 5,8
 *  4 5 6
 *  7 8 9
 * ```
 */
export const TABLE_RECIPES = Object.freeze({
  pickaxe: {
    /** 🔴 木制工具就叫 wooden_*（没有 oak_pickaxe 这种东西）—— 第一次就凭"木材前缀"猜错了 */
    out: () => 'wooden_pickaxe', outN: 1,
    need: [
      { item: (wood) => `${wood}_planks`, n: 3, at: [1, 2, 3] },
      { item: () => 'stick', n: 2, at: [5, 8] },
    ],
  },
  axe: {
    out: () => 'wooden_axe', outN: 1,
    need: [
      { item: (wood) => `${wood}_planks`, n: 3, at: [1, 2, 4] },
      { item: () => 'stick', n: 2, at: [5, 8] },
    ],
  },
  sword: {
    out: () => 'wooden_sword', outN: 1,
    need: [
      { item: (wood) => `${wood}_planks`, n: 2, at: [2, 5] },
      { item: () => 'stick', n: 1, at: [8] },
    ],
  },
  /**
   * **石镐 / 石斧 / 石剑**：原料是 `cobblestone`（挖石头得的），工具名是 `stone_*`。
   * 形状和木制那套**完全一样**（只有第一行的料不同），所以槽位直接照抄。
   */
  stone_pickaxe: {
    out: () => 'stone_pickaxe', outN: 1,
    need: [
      { item: () => 'cobblestone', n: 3, at: [1, 2, 3] },
      { item: () => 'stick', n: 2, at: [5, 8] },
    ],
  },
  stone_axe: {
    out: () => 'stone_axe', outN: 1,
    need: [
      { item: () => 'cobblestone', n: 3, at: [1, 2, 4] },
      { item: () => 'stick', n: 2, at: [5, 8] },
    ],
  },
  stone_sword: {
    out: () => 'stone_sword', outN: 1,
    need: [
      { item: () => 'cobblestone', n: 2, at: [2, 5] },
      { item: () => 'stick', n: 1, at: [8] },
    ],
  },
  /** 熔炉：8 个圆石围一圈（中间空心）—— 挖铁之前必须先有这个 */
  furnace: {
    out: () => 'furnace', outN: 1,
    need: [{ item: () => 'cobblestone', n: 8, at: [1, 2, 3, 4, 6, 7, 8, 9] }],
  },
  /** 铁制三件：原料是**铁锭**（要先用熔炉把 raw_iron 烧出来） */
  iron_pickaxe: {
    out: () => 'iron_pickaxe', outN: 1,
    need: [
      { item: () => 'iron_ingot', n: 3, at: [1, 2, 3] },
      { item: () => 'stick', n: 2, at: [5, 8] },
    ],
  },
  iron_axe: {
    out: () => 'iron_axe', outN: 1,
    need: [
      { item: () => 'iron_ingot', n: 3, at: [1, 2, 4] },
      { item: () => 'stick', n: 2, at: [5, 8] },
    ],
  },
  iron_sword: {
    out: () => 'iron_sword', outN: 1,
    need: [
      { item: () => 'iron_ingot', n: 2, at: [2, 5] },
      { item: () => 'stick', n: 1, at: [8] },
    ],
  },
});

/**
 * **熔炼配方**：原料 → 产物，以及每个要多少 tick（1 tick = 50 ms）。
 * 熔炉界面：**0=原料、1=燃料、2=产物**（第三套槽号，见 `uiSlotAt`）。
 */
export const SMELT_RECIPES = Object.freeze({
  iron_ingot: { from: 'raw_iron', out: 'iron_ingot', ticks: 200 },
  gold_ingot: { from: 'raw_gold', out: 'gold_ingot', ticks: 200 },
  charcoal: { from: 'oak_log', out: 'charcoal', ticks: 200 },
  cooked_beef: { from: 'beef', out: 'cooked_beef', ticks: 200 },
  stone: { from: 'cobblestone', out: 'stone', ticks: 200 },
});

/** 燃料能烧多少个（coal/charcoal 8 个，木板 1.5，原木 1.5） —— 只用来估算要放几块 */
export const FUEL_VALUE = Object.freeze({
  coal: 8, charcoal: 8, oak_planks: 1.5, oak_log: 1.5, stick: 0.5,
});

/**
 * **打还是跑**：纯函数，只看真值（血、数量、距离、类型、有没有武器）。
 *
 * 为什么要代码判而不是问模型：
 * - 模型看**一张静态图**，判不出"那只僵尸离我 2.3 m 还是 4.8 m"（实测它估距离永远偏）；
 * - 而"血 6、来三只、其中一只苦力怕"这种组合，规则一句话就说清了。
 *
 * 规则（按优先级，写死了就没人能偷偷改）：
 * 1. **苦力怕 ≤ 5 m ⇒ 跑**（它会炸，打赢也是亏）
 * 2. **血 < 8 ⇒ 跑**（半血别硬碰）
 * 3. **≥3 只 ⇒ 跑**（围攻必输）
 * 4. 有武器（剑/斧）且血 ≥ 8 且 ≤2 只且最近 > 2 m ⇒ **打**
 * 5. 其他 ⇒ 跑（手里没家伙就别逞强）
 *
 * @param {{hp:number, threats:Array, hasWeapon:boolean}} o
 * @returns {{action:'fight'|'flee'|'ignore', target:object|null, why:string}}
 */
export function decideThreat({ hp = 20, threats = [], hasWeapon = false } = {}) {
  /**
   * **自己排序，不依赖调用方**。`stateProbe.threats()` 现在是排好序给的，
   * 但纯函数不该靠这个隐含约定 —— 换个调用方（单测、别的链路）就错。
   */
  const list = (threats ?? [])
    .filter((t) => Number.isFinite(t?.dist))
    .sort((a, b) => a.dist - b.dist);
  if (!list.length) return { action: 'ignore', target: null, why: '附近没有敌对生物' };
  const near = list[0];
  if (near.type === 'creeper' && near.dist <= 5) {
    return { action: 'flee', target: near, why: `苦力怕离 ${near.dist} m —— 会炸，先退` };
  }
  if (hp < 8) return { action: 'flee', target: near, why: `血只有 ${hp}，先跑` };
  /**
   * 🔴 **只能数"种"，数不出"只"**：RCON 的 `if entity` 只回答"有没有"，
   * `data get entity` 又只接受单个实体。所以"三只僵尸"在观测里就是一条 ——
   * 拿 `list.length` 当"几只"来判，第 3 条规则永远不触发（真机 2026-12-05 验证过）。
   * 改成"**三种不同类型**"（僵尸+骷髅+苦力怕同时出现确实该跑），文案也照实说"几种"。
   */
  const kinds = new Set(list.map((t) => t.type)).size;
  if (kinds >= 3) return { action: 'flee', target: near, why: `${kinds} 种怪一起出现，先跑` };
  if (!hasWeapon) return { action: 'flee', target: near, why: '手上没有武器' };
  if (near.dist <= 1.5) return { action: 'fight', target: near, why: `${near.type} 已经贴脸，先打` };
  return { action: 'fight', target: near, why: `血 ${hp}、${kinds} 种、${near.type} 在 ${near.dist} m，打得过` };
}

const INTEREST = new Set([
  'oak_tree', 'birch_tree', 'spruce_tree', 'jungle_tree', 'acacia_tree', 'dark_oak_tree',
  'cave_vines', 'oak', 'birch', 'spruce', 'jungle', 'acacia', 'dark_oak', 'cherry', 'mangrove',
  'water', 'lava', 'chest', 'door', 'torch', 'glass',
]);

/** 物种 → 给人看的短名（`oak` → 橡木，`stone` → 石头） */const GROUP_CN = Object.freeze({
  oak: '橡木', birch: '白桦', spruce: '云杉', jungle: '丛林木',
  acacia: '金合欢', dark_oak: '深色橡木', cherry: '樱花木', mangrove: '红树',
  stone: '石头', cobblestone: '圆石', brick: '石砖', dirt: '土', grass: '草',
  sand: '沙', gravel: '砂砾', water: '水', lava: '岩浆', chest: '箱子',
  glowstone: '萤石', torch: '火把', door: '门', glass: '玻璃',
});

/**
 * @param {object} deps
 * @param {() => Promise<object|null>} deps.grab  抓一帧（`packages/core/shot.js::grabFrame` 的返回）
 * @param {(action:string, args:object, ctx?:object) => Promise<object>} deps.run  驱动
 * @param {object} [deps.cfg]
 * @param {(m:string)=>void} [deps.log]
 * @param {() => Promise<{x:number,y:number,z:number}|null>} [deps.getPos]
 *   **位置反馈**（一条 RCON 命令，约 30~60 ms）。没有它就只能按时间估算距离 ——
 *   能用、但停不准（走过去会差半米到一米）。play-now 里接的是观测探针的 `pos()`。
 */
export function createSkills(deps) {
  const {
    grab, run, queryVisible = null, getPos = null, getPose = null, getMap = null,
    /** 一条裸 RCON（`stateProbe.cmd`）。**只给"真值停机"用**，没有就退回纯画面判据 */
    rconCmd = null,
    /**
     * **最近的掉落物**（`stateProbe.nearestItem`）。掉落物是**实体**，
     * 画面判不出来、方块表里也没有 —— 拾取要可靠就只能问服务端。
     * 没注入时 `pickupNear` 直接报 `no_item_probe`，`chop` 退回旧的"瞎走一段"。
     */
    nearestItem = null,
    /** 背包里有几个（`stateProbe.last().inv`）。判定"到底捡到没有"用它，不看动作自述 */
    invCount = null,
    /** 背包槽位明细（`stateProbe.invSlots`）。合成要按槽号点，没有它做不了 */
    invSlots = null,
    /** 附近有没有敌对生物（）—— 打还是跑全靠它 */
    threats = null,
    user = 'ai',
  } = deps;
  /**
   * 上一次全景的结果（`scanPanorama` 写，`chopNearest`/`goTo` 读）。
   * 只记**绝对方位**：距离会随走动变化，方位不会。
   */
  let lastPanorama = null;
  const log = deps.log ?? (() => {});

  /**
   * **真值朝向 + 把驱动账本校准回来**。
   *
   * 🔴 2026-12-04 真机栽的坑：驱动自己记账的 yaw 是"我发过的 turn/look 加起来"，
   * 而考场是**别的进程** `tp` 出来的（`tp ai x y z 180 0`）。于是账本说"朝 +z"、
   * 真实朝向是 −z，`walkToward` 一步步"修正"的方向全是反的 —— 它按住 W
   * **倒着走**到后墙，日志里写着"走了 0 m 被挡住"，看着像撞墙，其实是方向反了。
   *
   * 修法：每次要"绝对朝向"之前，用 RCON 读一次真值，再用 `face(真值)` 把账本改对。
   * `face` 发的是当前真实角度 ⇒ 画面不动，只是让账本不再撒谎。
   */
  async function syncPose() {
    const book = await run('pose', {}, { timeoutMs: 1000 });
    if (typeof getPose !== 'function') {
      return book?.ok ? { yaw: book.yaw, pitch: book.pitch ?? 0, synced: false } : null;
    }
    const truth = await getPose();
    if (!truth || !Number.isFinite(truth.yaw)) {
      return book?.ok ? { yaw: book.yaw, pitch: book.pitch ?? 0, synced: false } : null;
    }
    const pitch = Number.isFinite(truth.pitch) ? truth.pitch : 0;
    const off = book?.ok
      ? Math.abs(headingDelta(book.yaw, truth.yaw)) > 1 || Math.abs((book.pitch ?? 0) - pitch) > 1
      : true;
    if (off) await run('face', { yaw: truth.yaw, pitch }, { timeoutMs: 1500 });
    return { yaw: truth.yaw, pitch, synced: true };
  }

  async function shot() {
    return asFrame(await grab());
  }

  /**
   * **朝目标走，全程不停**（走 + 转向合成一件事）。
   *
   * ## 为什么必须有它（2026-12-04 量化过的"走走停停"）
   *
   * 真机一轮 75 秒里，**只有 6% 的采样在动**，最长连续静止 42 秒；16 个动作里有
   * 9 次是 `turn`（每次 650ms），其中 7 次是原地左右来回转 90°。原因不是模型笨，
   * 是原语太碎：
   *
   * ```
   * turn 90（停 0.65s，什么也没动）→ 出图 → 问模型 1s → walk 6（停 1.4s）
   * → 出图 → 问模型 1s → turn 20 → …
   * ```
   *
   * 一趟 6 米能花掉 6 秒，其中 4 秒是停着的。
   *
   * ## 现在怎么走
   *
   * ```
   * 按住 W ─┬─ 每 50 ms：按"当前位置→目标"算方位，限速修 9°
   *          ├─ 每 200 ms：RCON 读一次位置，重算方位和剩余距离（真正的弧线）
   *          └─ 到了 / 撞墙 / 超时：才松手（**全程只停一次**）
   * ```
   *
   * 🔴 **撞墙用位置判，不用画面判**：位置 900 ms 没推进就是撞了。画面判要抓帧
   * （native 700ms），会把 20 Hz 的内环拖成 1.4 Hz —— 那正是要治的病。
   *
   * @param {object} o
   * @param {number} [o.toX] 目标点 x（和 `toZ` 一起给）
   * @param {number} [o.toZ] 目标点 z
   * @param {number} [o.yaw] 没有目标点时：朝这个绝对方位走（MC 口径）
   * @param {number} [o.m]   没有目标点时：走多远
   * @param {number} [o.stopBefore=3] 走到离目标这么远就停
   * @returns {Promise<{ok:boolean, arrived:boolean, blocked:boolean, ms:number,
   *   travelledM:number, remaining:number|null, steps:number, reason?:string}>}
   */
  async function walkToward(o = {}) {
    const c = { ...WALKTOWARDS, ...o };
    const hasPoint = Number.isFinite(c.toX) && Number.isFinite(c.toZ);
    if (!hasPoint && !Number.isFinite(c.yaw)) {
      return { ok: false, reason: 'bad_args', detail: 'walkToward 要 toX/toZ 或 yaw' };
    }

    /**
     * **有 `goto` 的驱动（mineflayer + pathfinder）就让它算路，别手搓。**
     *
     * 手搓这一套（20 Hz 修朝向 + 5 Hz 读位置）只是"直线 + 撞墙就停"，
     * 而 pathfinder 手里有精确方块网格和 A*，能绕、能搭桥、能跳坎。
     * 所以先试一下 `goto`：驱动不认识这个动作会回 `unsupported`（没有副作用），
     * 那时再退回下面的手搓循环。
     *
     * 语义对齐：`stopBefore` 在这里换算成"目标点前面的一个落点"，
     * 因为 pathfinder 的 `GoalNear` 只保证到点附近 1 格。
     */
    if (hasPoint) {
      const here0 = typeof getPos === 'function' ? await getPos() : null;
      if (here0) {
        const d0 = dist2d(here0, { x: c.toX, z: c.toZ });
        const keep = d0 > c.stopBefore + 1 ? (d0 - c.stopBefore) / d0 : 0;
        const gx = here0.x + (c.toX - here0.x) * keep;
        const gz = here0.z + (c.toZ - here0.z) * keep;
        const t0 = Date.now();
        const g = await run('goto', { x: +gx.toFixed(2), y: here0.y, z: +gz.toFixed(2) }, { timeoutMs: c.maxMs });
        if (g && g.ok) {
          return {
            ok: true,
            via: 'goto',
            arrived: true,
            blocked: false,
            ms: Date.now() - t0,
            travelledM: +Math.abs(d0 - c.stopBefore).toFixed(2),
            remaining: 0,
            steps: 0,
            detail: g.detail,
          };
        }
        if (g && g.reason !== 'unsupported') {
          return {
            ok: false,
            via: 'goto',
            reason: g.reason ?? 'path_failed',
            arrived: false,
            blocked: true,
            ms: Date.now() - t0,
            travelledM: 0,
            remaining: here0 ? +Math.max(0, d0 - c.stopBefore).toFixed(2) : null,
            steps: 0,
            detail: g.detail,
          };
        }
        /** 回 `unsupported` = 这个驱动没有寻路，落到下面的手搓循环（用刚才那次位置，不重复问） */
      }
    }

    const pose0 = await syncPose();
    if (!pose0 || !Number.isFinite(pose0.yaw)) {
      return { ok: false, reason: 'no_pose', detail: '读不到朝向，没法边走边修方向' };
    }
    let yawNow = pose0.yaw;

    let here = typeof getPos === 'function' ? await getPos() : null;
    let toX = c.toX;
    let toZ = c.toZ;
    if (!hasPoint) {
      if (here) {
        /** 没有坐标点：把"方位 + 米数"折算成一个点，后面走的就是同一条弧线 */
        const rad = (Number(c.yaw) * Math.PI) / 180;
        toX = here.x - Math.sin(rad) * (Number(c.m) || 0);
        toZ = here.z + Math.cos(rad) * (Number(c.m) || 0);
      }
    }

    const speed = c.sprint ? 5.612 : 4.317;
    const capByM = Number.isFinite(c.m) && c.m > 0 ? (c.m / speed) * 1000 * 1.3 + 500 : Infinity;
    const cap = Math.min(c.maxMs, capByM);

    /**
     * **起步前先对一次大方向**：目标在侧后方（>60°）时，先站定转过去。
     *
     * 不这么做就会出现"边走边转 180°"——按住 W 的同时每拍修 9°，
     * 结果人是**沿着一个大弧线**走出去的，多走好几米还容易撞墙。
     * 一次原地转身（1 秒左右）比那个弧线划算得多，也看着像人。
     */
    const initialBearing = (here && Number.isFinite(toX) && Number.isFinite(toZ))
      ? bearingTo(here, { x: toX, z: toZ })
      : (Number.isFinite(c.yaw) ? Number(c.yaw) : null);
    if (initialBearing != null) {
      const d0 = headingDelta(yawNow, initialBearing);
      if (Math.abs(d0) > 60) {
        await run('turn', { deg: +d0.toFixed(1) }, { timeoutMs: 5000 });
        yawNow += d0;
      }
    }

    await run('moveHold', { dir: 'forward', on: true }, { timeoutMs: 1000 });
    if (c.sprint) await run('sprint', { state: 'start' }, { timeoutMs: 1000 });

    const t0 = Date.now();
    let travelled = 0;
    let steps = 0;
    let arrived = false;
    let blocked = false;
    let remaining = (here && Number.isFinite(toX)) ? Math.max(0, dist2d(here, { x: toX, z: toZ }) - c.stopBefore) : null;
    let bestRemaining = remaining;
    let posAt = Date.now();
    let progressAt = Date.now();
    let loggedAt = 0;
    let posFails = 0;
    let failReason = null;

    try {
      for (;;) {
        if (Date.now() - t0 >= cap) break;

        let bearing;
        if (here && Number.isFinite(toX) && Number.isFinite(toZ)) {
          bearing = bearingTo(here, { x: toX, z: toZ });
          remaining = Math.max(0, dist2d(here, { x: toX, z: toZ }) - c.stopBefore);
          if (remaining <= c.arriveM) { arrived = true; break; }
        } else {
          bearing = Number(c.yaw);
        }

        const d = stepToward(yawNow, bearing, c.maxDegPerStep);
        if (Math.abs(d) > 0.25) {
          await run('aim', { dyaw: +d.toFixed(2) }, { timeoutMs: 800 });
          yawNow += d;
          steps += 1;
        }

        await sleep(c.stepMs);

        /**
         * 位置反馈（5 Hz）。这一步是整个循环唯一的"外部输入" ——
         * 所以它慢一点点没关系，转向那一步仍然是 20 Hz。
         */
        if (typeof getPos === 'function' && Date.now() - posAt >= c.posEveryMs) {
          posAt = Date.now();
          const p = await getPos();
          if (!p) {
            /**
             * 🔴 读不到位置必须**马上放弃**，不能"继续盲走"。
             *
             * 2026-12-04 真机：`getPos` 有一次没拿到（RCON 被 `save-all` 卡住），
             * 于是每一拍的方位都算不出来（`bearing = NaN`）、撞墙也判不出来，
             * 结果它按住 W **顶着墙走了 15 秒**（日志里"卡住 18 拍"就是这段）。
             * 会盲走的闭环比不开环更糟 —— 起码开环不会骗自己"我在修正"。
             */
            posFails += 1;
            if (posFails >= 3) { failReason = 'no_pos'; break; }
            continue;
          }
          posFails = 0;
          if (here) travelled += Math.min(1.5, dist2d(here, p)); // 一次跳 1.5 m 以上 = 传送，不算走
          here = p;
          remaining = Math.max(0, dist2d(here, { x: toX, z: toZ }) - c.stopBefore);
          if (remaining <= c.arriveM) { arrived = true; break; }
          /**
           * 撞墙判据：给 600 ms 起步宽限（刚按下 W 那会儿还没动），
           * 之后 900 ms 内"离目标没有更近"就算撞了。
           */
          if (remaining < (bestRemaining ?? Infinity) - 0.08) {
            bestRemaining = remaining;
            progressAt = Date.now();
          } else if (Date.now() - t0 > 600 && Date.now() - progressAt > c.blockedMs) {
            blocked = true;
            break;
          }
          /** 每 500 ms 打一行，出问题的时候能直接看出"它到底朝哪走" */
          if (Date.now() - loggedAt >= 500) {
            loggedAt = Date.now();
            log(`  · 走 ${((Date.now() - t0) / 1000).toFixed(1)}s  剩 ${remaining.toFixed(2)}m`
              + `  朝向 ${yawNow.toFixed(0)}°（目标 ${bearing.toFixed(0)}°）`
              + `  pos(${here.x.toFixed(1)},${here.z.toFixed(1)})`);
          }
        }
      }
    } finally {
      await run('moveHold', { dir: 'forward', on: false }, { timeoutMs: 1000 });
      if (c.sprint) await run('sprint', { state: 'stop' }, { timeoutMs: 1000 });
    }

    return {
      ok: !failReason,
      reason: failReason ?? undefined,
      arrived,
      blocked,
      ms: Date.now() - t0,
      travelledM: +(Number.isFinite(travelled) && travelled > 0 ? travelled : 0).toFixed(2),
      remaining: remaining == null ? null : +remaining.toFixed(2),
      steps,
    };
  }

  /**
   * **精确对准某一格**（yaw + pitch 一起，MC 口径）。
   *
   * 走的过程中方位一直在变（弧线），所以站定后必须再补一次；顺带把俯仰算对 ——
   * 树干在脚下还是齐胸，光凭"抬头/低头 45°"猜是猜不准的（模型没有深度）。
   *
   * @param {{x:number,y:number,z:number}} point 方块坐标（整数）
   */
  async function aimAt(point) {
    const pose = await syncPose();
    if (!pose) return { ok: false, reason: 'no_pose' };
    const pos = typeof getPos === 'function' ? await getPos() : null;
    if (!pos) return { ok: false, reason: 'no_pos' };

    const want = bearingTo(pos, point);
    const dyaw = headingDelta(pose.yaw, want);
    const horiz = Math.max(0.3, dist2d(pos, point));
    /** 眼睛在脚上 1.62 m；`pitch` 正 = 低头，所以是"眼睛高出方块中心多少" */
    const eye = pos.y + 1.62;
    const wantPitch = (Math.atan2(eye - (Number(point.y) + 0.5), horiz) * 180) / Math.PI;
    const dpitch = wantPitch - pose.pitch;

    /**
     * 大角度用 `turn`（平滑，看得出在转身），小角度用 `aim`（瞬发，省 600ms）。
     * 12° 是"肉眼能不能看出跳"的分界。
     */
    if (Math.abs(dyaw) > 12) await run('turn', { deg: +dyaw.toFixed(1) }, { timeoutMs: 4000 });
    else if (Math.abs(dyaw) > 0.5) await run('aim', { dyaw: +dyaw.toFixed(2) }, { timeoutMs: 800 });
    if (Math.abs(dpitch) > 0.5) await run('aim', { dpitch: +dpitch.toFixed(2) }, { timeoutMs: 800 });

    return { ok: true, dyaw: +dyaw.toFixed(1), dpitch: +dpitch.toFixed(1), dist: +horiz.toFixed(2) };
  }

  /**
   * **走到视野里最近的某样东西跟前** —— 一步到位，中间不停。
   *
   * 模型只会说"那边有树/那边有水"，它算不出"转多少度、走几米"（实测：它 turn 三次还是偏）。
   * 所以这个动作把"看 → 算方位 → 边走边转 → 停在 3 m 外"全包了。
   *
   * @param {object} [o]
   * @param {string} [o.group='oak_tree'] 要找什么（`apps/mc-now/world/visible.mjs` 的分类名）
   * @param {number} [o.standOff=3]       走到离目标多少米停（4.5 是交互距离，留余量）
   */
  async function goTo(o = {}) {
    const c = { ...GOTO_DEFAULTS, ...o };
    if (typeof queryVisible !== 'function') {
      return { ok: false, reason: 'no_visible', detail: '这个驱动没接"视野内真值"（--visible）' };
    }
    let v = await queryVisible();
    if (!v?.ok) return { ok: false, reason: v?.reason ?? 'visible_failed', detail: '读不到视野' };
    let list = (v.clusters ?? []).filter((x) => x.group === c.group);
    /**
     * 和 `chopNearest` 同一条修法：视野里没有、但全景记得那个方位 ⇒ **转到那儿再看一次**。
     * 真机上这条占全部失败动作的 35%（6/17），全是"全景说南边有、我在朝北"。
     */
    if (!list.length) {
      const guess = await panoramaTargetFor(c.group);
      if (guess) {
        log(`  🧭 视野里没有 ${c.group}，按全景转到${guess.dir}（yaw ${guess.yaw.toFixed(0)}°）再看一次`);
        await run('face', { yaw: guess.yaw, pitch: 0 }, { timeoutMs: 1500 });
        await sleep(220);
        v = await queryVisible();
        if (v?.ok) list = (v.clusters ?? []).filter((x) => x.group === c.group);
      }
    }
    if (!list.length) {
      return {
        ok: false,
        reason: 'not_visible',
        detail: `视野里没有 ${c.group.replace(/_/g, ' ')} —— 转个身再看看`,
      };
    }
    const t = list.sort((a, b) => a.nearest.dist - b.nearest.dist)[0];
    const goal = { x: t.nearest.x + 0.5, y: t.nearest.y, z: t.nearest.z + 0.5 };
    const w = await walkToward({
      toX: goal.x, toZ: goal.z, stopBefore: c.standOff, maxMs: c.maxMs, sprint: c.sprint,
    });
    return {
      ...w,
      ok: w.ok !== false,
      target: { group: t.group, count: t.count, dist: +t.nearest.dist.toFixed(2) },
      goal,
    };
  }

  /**
   * **一直往前走，直到走不动**。
   *
   * 判据：连续 `stillFrames` 次采样，画面上 2/3 的变化像素 < `stillFrac`。
   * 为什么要连续几次：单帧可能刚好撞上"画面里没什么可变的"（对着天空走）。
   *
   * @param {object} [o]
   * @param {number} [o.maxM=12]
   * @param {boolean} [o.sprint=true]
   * @param {'forward'|'backward'} [o.dir='forward']
   * @returns {Promise<{ok:boolean, blocked:boolean, ms:number, samples:number, lastFrac:number}>}
   */
  async function walkUntilBlocked(o = {}) {
    const c = { ...WALK_DEFAULTS, ...o };
    const dir = c.dir === 'backward' ? 'backward' : 'forward';
    const speed = c.sprint ? 5.612 : 4.317;
    /** 时间上限：按"要走多远"折算，再宽 40%（起步加速、坡道） */
    const deadline = Date.now() + (Math.abs(c.maxM) / speed) * 1000 * 1.4 + 400;

    await run('moveHold', { dir, on: true }, { timeoutMs: 1000 });
    if (c.sprint) await run('sprint', { state: 'start' }, { timeoutMs: 1000 });

    const t0 = Date.now();
    let prev = await shot();
    let still = 0;
    let samples = 0;
    let lastFrac = 1;
    let blocked = false;
    try {
      await sleep(c.atLeastMs);
      while (Date.now() < deadline) {
        await sleep(c.stepMs);
        const cur = await shot();
        if (!prev || !cur) { prev = cur ?? prev; continue; }
        const y0 = Math.round(cur.h * WALK_BAND.yTopFrac);
        const y1 = Math.round(cur.h * WALK_BAND.yBotFrac);
        const d = diffChanged(cur, prev, { thr: 40, y0, y1 });
        lastFrac = d.nChanged / Math.max(1, d.area);
        samples += 1;
        if (lastFrac < c.stillFrac) still += 1;
        else still = 0;
        log(`  · 走 ${Date.now() - t0}ms 变化 ${(lastFrac * 100).toFixed(1)}%${lastFrac < c.stillFrac ? '（没动）' : ''}`);
        if (still >= c.stillFrames) { blocked = true; break; }
        prev = cur;
        if (samples >= 200) break;
      }
    } finally {
      await run('moveHold', { dir, on: false }, { timeoutMs: 1000 });
      if (c.sprint) await run('sprint', { state: 'stop' }, { timeoutMs: 1000 });
    }
    const ms = Date.now() - t0;
    return {
      ok: true, blocked, ms, samples, lastFrac: +lastFrac.toFixed(4),
    };
  }

  /**
   * **对着准星挖，挖到"没变化"为止**。
   *
   * ## 2026-12-04 修：从"每 300ms 松一次手"改成"一直按住"
   *
   * 旧实现每 300 ms 发一次 `dig`，而 `dig` 是脉冲 —— 也就是**每 300 ms 松一次左键**。
   * MC 一松手就把挖掘进度清零，所以这个循环在数学上永远挖不穿任何硬度 >0.3 的方块。
   * mod 补齐 `attack {state}` 之后，这里改成 `digHold on → 边按边看 → off`，
   * 进度才能一路累到 100%。
   *
   * 为什么不是"按 N 秒"：石头 7.5 s、泥土 0.75 s、木头 3 s —— 一个数字管不了所有方块，
   * 而"准星那块不再变"这个信号对所有方块都成立（挖穿了 → 背景换了 → 停；挖不动 → 不动 → 停）。
   *
   * 🔴 **松手必须在 `finally`**：中途抛异常/被取消还按着，角色会走到哪挖到哪。
   *
   * @param {object} [o]
   * @param {number} [o.maxMs=8000]
   * @param {number} [o.chunkMs=300]
   * @param {number} [o.boxFrac=0.18]
   * @returns {Promise<{ok:boolean, stopped:'broke'|'still'|'no-effect'|'timeout'|'no-frame'|'no-hold',
   *   ms:number, chunks:number, lastFrac:number, maxVsFirst:number}>}
   */
  /**
   * 准星 `d` 米处那一格，**现在还是不是方块**（服务端真值）。
   *
   * 两个方向都问（`if air` + `unless air`），只认唯一的肯定回答：
   * - `true`  = 还是方块
   * - `false` = 已经是空气（**挖穿了**）
   * - `null`  = 没答上来（没接 RCON / 超时 / 两个方向自相矛盾）——调用方必须退回画面判据，
   *   不许把"问不出来"当成"挖穿了"（那会让它挖半格就松手，进度清零）。
   */
  async function aimSolid(d) {
    if (typeof rconCmd !== 'function' || !(d > 0)) return null;
    const at = `execute as ${user} at @s anchored eyes positioned ^ ^ ^${d}`;
    try {
      const solid = testPassed(await rconCmd(`${at} unless block ~ ~ ~ minecraft:air`));
      const air = testPassed(await rconCmd(`${at} if block ~ ~ ~ minecraft:air`));
      if (solid === air) return null;
      return solid;
    } catch {
      return null;
    }
  }

  /**
   * 开挖前把"要挖的是第几格"钉死（1~4 m 内第一个非空气）。
   *
   * 为什么钉住而不是每拍重扫：**挖的过程中准星会被粒子和手臂晃到**，
   * 每拍重扫会跳到旁边那格上（于是"隔壁那格还在" = 永远不判挖穿）。
   * 钉一次、之后只问"这一格还在不在"，才是单调可判的。
   */
  async function findAimD(maxD = 4) {
    for (let d = 1; d <= maxD; d += 1) {
      const s = await aimSolid(d);
      if (s === true) return d;
      if (s === null) return null;
    }
    return null;
  }

  async function digThrough(o = {}) {
    const c = { ...DIG_DEFAULTS, ...o };
    /**
     * **先确认够得着，再取基准帧**（方案 §D）。
     *
     * 🔴 顺序不能反：基准帧是"开挖前"的画面，**必须先走完再取**。
     * 反了的话差分基准是"5 米外"的样子，走近之后整幅画面都变了 ⇒ 一上来就判"挖穿了"。
     *
     * 为什么值得这一步：交互距离 4.5 m，准星 5~6 m 时按左键**一格也挖不动**，
     * 真机上一轮里"够不着还硬按"占 3~5 次（`reach` 判据红）。走过去 0.5 秒 ≪ 白挖 3 秒。
     */
    let approached = 0;
    if (c.approach) {
      const aim0 = await findAimD(4);
      if (aim0 != null && aim0 > REACH_M) {
        const w = await walkUntilBlocked({ maxM: Math.min(aim0 - 2.2, 6), sprint: false, stillFrames: 2 });
        approached = +((w.ms / 1000) * 4.317).toFixed(2);
      }
    }
    const first = await shot();
    if (!first) return { ok: false, stopped: 'no-frame', ms: 0, chunks: 0, lastFrac: 0, maxVsFirst: 0 };
    const W = first.w;
    const H = first.h;
    const halfW = Math.round(W * c.boxFrac * 0.5);
    const halfH = Math.round(H * c.boxFrac * 0.5);
    const box = {
      x0: Math.max(0, Math.round(W / 2) - halfW),
      x1: Math.min(W - 1, Math.round(W / 2) + halfW),
      y0: Math.max(0, Math.round(H / 2) - halfH),
      /** 下沿砍掉 `handGuardFrac`：那是挥手动画会扫过的地方 */
      y1: Math.min(H - 1, Math.round(H / 2) + halfH - Math.round(2 * halfH * c.handGuardFrac)),
    };

    /**
     * 判据：**和"开始挖之前"那一帧比**，不是和上一帧比。
     *
     * 为什么：真机实测，挥手的时候准星框里稳定有 5~8% 的像素在变（手/剑扫过画面中央），
     * 拿"相邻两帧"当判据，对着基岩（挖不动）也会一直被当成"有进展"。
     * 和第一帧比就没有这个问题：挖不动 ⇒ 一直停在同样的 5~8%；
     * 挖穿了 ⇒ 整块被换掉 ⇒ 55% 以上。
     *
     * 🔴 **"挖不动"要用中位数，不能用最大值**（2026-12-04 真机踩到的）：
     * 改成真按住之后，手是**持续**挥的，某个采样点手正好糊满准星框 ——
     * 实测对着基岩那一轮的单帧序列是
     * `6.9 8.8 11.9 **33.5** 2.3 5.5 4.4 5.9 4.5 **20.7** 0.4 4.1 7.2 10.0`。
     * 用 `max` 判 ⇒ 33.5% > 12% ⇒ 一直当成"在挖" ⇒ 死挖到超时（基岩那一项就是这么红的）。
     * 用**最近 5 帧的中位数**，尖峰被两边的低值压掉，挖不动就老老实实是 5%。
     * （`broke` 仍然用瞬时值 —— 尖峰最高才 33%，离 55% 很远，不会误判。）
     */
    const t0 = Date.now();
    const recent = [];
    let maxVsFirst = 0;
    let lastFrac = 0;
    let medianFrac = 0;
    let chunks = 0;
    let stopped = 'timeout';

    /**
     * **先把"要挖哪一格"钉住**（真值）。钉住了才有资格说"挖穿了"。
     * 钉不住（没接 RCON / 准星前 4 m 全空）就只靠画面 —— 老行为，但会在结果里标 `truth:false`，
     * 别让上层以为这轮有真值兜底。
     */
    /**
     * 🔴 **动手之前先确保没有界面开着**（2026-12-05 真机第三次踩）：
     * MC 在 GUI 打开时**根本不处理挖掘**（`handleBlockBreaking` 直接被 screen 挡掉），
     * 于是 `digHold on` 返回 `ok:true`、按了 1.8 秒、方块纹丝不动 —— 看着像"挖不动"。
     * close 是幂等的：没界面时什么都不发生。
     */
    await run('close_screen', {}, { timeoutMs: 3000 });
    await sleep(220);

    const aimD = await findAimD(4);

    const hold = await run('digHold', { on: true }, { timeoutMs: 1000 });
    /** 上次"重发按住"的时间 —— 见下面那段循环里的说明（按住会被 GLFW 事件重置） */
    let lastHold = Date.now();
    if (hold?.ok === false) {
      /** 驱动不认 `digHold`（老 mod / 老驱动）⇒ 明说，不许假装在挖 */
      return {
        ok: false, stopped: 'no-hold', ms: 0, chunks: 0, lastFrac: 0, maxVsFirst: 0,
        reason: hold.reason, detail: hold.detail,
      };
    }

    try {
      while (Date.now() - t0 < c.maxMs) {
        /**
         * **睡一段，但每 `truthMs` 问一次真值** —— 一发现那格空了就立刻停手。
         *
         * 为什么不直接 `sleep(chunkMs)` 再判：那要等 300 ms + 一次抓帧（window 34 ms /
         * native 700 ms），而真值是一条 20~40 ms 的 RCON。多挖一格木头/墙就是这 300~1000 ms
         * 里发生的。切片之后"挖穿 → 松手"的延迟是 `truthMs`（150 ms）级。
         */
        let brokeByTruth = false;
        /**
         * 🔴 **按住要周期性重发**（2026-12-06 真机定位）。
         *
         * `digHold {on:true}` 只把 `KeyBinding.pressed` 置 true 一次，而 MC 的输入系统
         * 会被后续的 GLFW 事件（鼠标移动、任何按键）重置成 false —— **挖掘进度随之清零**。
         * 表现是"看运气"：挖 dirt（0.75 秒）几乎都成，挖原木（空手 3 秒）几乎都失败，
         * 而日志里 `digHold` 永远返回 ok。真机对照：对准原木按 3 秒，方块纹丝不动。
         *
         * 每 `reHoldMs` 重发一次，成本约 1 ms，换"长挖掘不再靠运气"。
         */
        if (aimD != null) {
          const slice = Math.max(40, Math.min(c.truthMs, c.chunkMs));
          const deadline = Date.now() + c.chunkMs;
          while (Date.now() < deadline) {
            await sleep(Math.min(slice, Math.max(0, deadline - Date.now())));
            if (Date.now() - t0 < c.truthWarmupMs) continue;
            if (Date.now() - lastHold >= c.reHoldMs) {
              await run('digHold', { on: true }, { timeoutMs: 1000 });
              lastHold = Date.now();
            }
            const still = await aimSolid(aimD);
            if (still === false) { brokeByTruth = true; break; }
            if (still === null) break; // 问不出来了：这一轮别再问，画面判据兜底
          }
          if (brokeByTruth) { stopped = 'broke'; break; }
        } else {
          await sleep(c.chunkMs);
        }
        chunks += 1;
        const cur = await shot();
        if (!cur) { stopped = 'no-frame'; break; }
        const d = diffChanged(cur, first, { thr: 30, ...box });
        lastFrac = d.nChanged / Math.max(1, d.area);
        if (lastFrac > maxVsFirst) maxVsFirst = lastFrac;
        recent.push(lastFrac);
        if (recent.length > 5) recent.shift();
        medianFrac = median(recent);
        log(`  · 挖 ${Date.now() - t0}ms 相对开挖前变化 ${(lastFrac * 100).toFixed(1)}%`
          + `（中位 ${(medianFrac * 100).toFixed(1)}%）`);
        if (lastFrac >= c.brokeFrac) { stopped = 'broke'; break; }
        if (Date.now() - t0 >= c.noEffectMs && medianFrac < c.noEffectFrac) {
          stopped = 'no-effect';
          break;
        }
      }
    } finally {
      await run('digHold', { on: false }, { timeoutMs: 1000 });
    }
    return {
      ok: true,
      stopped,
      /** 这轮有没有钉住"要挖的那一格"（`false` = 只靠画面判，同材质连着时会多挖） */
      truth: aimD != null,
      aimD,
      /** 够不着时先走了几米（0 = 本来就在范围内） */
      approached,
      ms: Date.now() - t0,
      chunks,
      lastFrac: +lastFrac.toFixed(4),
      medianFrac: +medianFrac.toFixed(4),
      maxVsFirst: +maxVsFirst.toFixed(4),
    };
  }

  /**
   * **砍一棵树**：从最下面一格往上，一格一格挖穿，最后走过去捡。
   *
   * ## 调用约定
   *
   * **调用前玩家必须已经对准树的最下面那一格**（`face`/`look` 由调用方或模型做）。
   * `chop` 只管"按住挖 → 抬头一格 → 再挖"，不负责找树 —— 找树要深度/识别，
   * 那是另一条链路（`scan` / 认怪模型）的活。
   *
   * ## 为什么抬头是靠度数，不是靠"重新对准"
   *
   * 没有深度图就没法算出"上一格在画面哪个位置"。但**几何是死的**：
   * 同一个平面上的方块，站在 3 m 外每差一格 = `atan(1/3) ≈ 18°`。
   * 所以只需要一个 `pitchStep`，不需要任何感知 —— 挖穿这件事本身已经告诉我们
   * "这一格没了，该上一格了"。
   *
   * 抬多了会挖空（准星对到空气），`digThrough` 会判 `no-effect` 立刻停，
   * 代价只是浪费 2.2 s —— 比抬少了反复挖同一格安全。
   *
   * @param {object} [o]
   * @param {number} [o.blocks=4] 最多挖几格
   * @param {number} [o.pitchStep=17] 每格抬头度数
   * @returns {Promise<{ok:boolean, broke:number, tries:number, steps:string[], movedM:number,
   *   stopped:string, collectM:number}>}
   */
  /**
   * **走过去把掉落物捡起来**（不靠"砍完朝前走 2.5 米碰运气"）。
   *
   * ## 为什么需要它（真机证据）
   *
   * 2026-12-05：`chop` 报"砍下 3 格"，背包 **+0**。原因是树根还立着，
   * 旧的 `collect` 一脚就顶住（走了 0 m），而掉落物是**实体** ——
   * 方块表里查不到、画面上又小又暗，模型根本没有依据。
   *
   * 现在：每轮先问服务端"最近的掉落物在哪"（两条 RCON），走过去，
   * 然后用**背包真值**判断到底捡到没有（`invCount` 前后对比），不信动作自述。
   *
   * @param {object} [o]
   * @param {string} [o.want]  期望进包的物品（`oak_log`）。给了就用背包判定成功
   * @param {number} [o.radius=10] 找多远以内的掉落物
   * @param {number} [o.maxTries=3]
   * @param {number} [o.maxMs=9000]
   */
  async function pickupNear(o = {}) {
    const c = { radius: 10, maxTries: 3, maxMs: 9000, stopBefore: 0.7, want: null, ...o };
    /**
     * "怎么走过去"可注入 —— 只为**单测**能跑（不用真开 MC 就能钉住"用背包真值判定"这件事）。
     * 不传就是真的 `walkToward`。
     */
    const walk = typeof o.walk === 'function' ? o.walk : walkToward;
    if (typeof nearestItem !== 'function') {
      return { ok: false, reason: 'no_item_probe', detail: '读不到掉落物（要观测探针：--state-every > 0）' };
    }
    const count = () => (typeof invCount === 'function' && c.want ? Number(invCount(c.want)) || 0 : null);
    const before = count();
    const t0 = Date.now();
    const tries = [];
    let walked = 0;

    for (let i = 0; i < c.maxTries; i += 1) {
      if (Date.now() - t0 > c.maxMs) break;
      const it = await nearestItem(c.radius);
      /**
       * **看不到掉落物 = 没有东西可捡，这不算失败**（2026-12-05 真机修正）。
       *
       * 第一版把它记成 `ok:false`，于是 `act` 判据把它算成"失败动作"：
       * 真机第一轮 26 个动作里 3 条 `pickupNear` 全是这个，
       * 直接把这个判据顶红了 —— 而这三次其实是"地上已经干净了"。
       * 动作成功执行 ≠ 一定有东西可捡。
       */
      if (!it) {
        const after = count();
        const gained = before == null ? 0 : Math.max(0, (after ?? 0) - (before ?? 0));
        return {
          ok: true,
          picked: gained,
          tries: i,
          walkedM: +walked.toFixed(2),
          empty: true,
          want: c.want,
          /** 有 `want` 却没涨 = 东西可能已经被吸走（站在 1 m 内挖的常见情况），不是错 */
          note: gained === 0 && i === 0 ? '地上没有掉落物' : '捡完了',
        };
      }
      tries.push(it.id ?? '?');
      const w = await walk({
        toX: it.x, toZ: it.z, stopBefore: c.stopBefore,
        maxMs: Math.max(2500, c.maxMs - (Date.now() - t0)),
      });
      walked += Number(w.travelledM ?? 0);
      /** 物品要落地才可拾取（同 `chop` 里那条 400ms 教训），站定再停一下 */
      await sleep(260);
      const after = count();
      if (before != null && (after ?? 0) > before) {
        return {
          ok: true, picked: after - before, tries: i + 1,
          walkedM: +walked.toFixed(2), want: c.want, blocked: w.blocked === true,
        };
      }
      if (w.blocked) break;
    }

    const after = count();
    const gained = before == null ? null : Math.max(0, (after ?? 0) - before);
    return {
      ok: gained == null ? tries.length > 0 : gained > 0,
      picked: gained ?? tries.length,
      tries: c.maxTries,
      walkedM: +walked.toFixed(2),
      want: c.want,
      reason: gained === 0 ? 'not_picked' : null,
      detail: gained === 0 ? `走到掉落物那儿了，但背包没变（${c.want ?? '物品'}）` : null,
    };
  }

  /**
   * **手搓合成**（2×2）：原木 → 木板 → 木棍 → 工作台。
   *
   * ## 为什么是代码干，不是让模型点
   *
   * 合成是"点第 36 格拿起、右键点第 1 格、再点回第 36 格、shift 点第 0 格"这种**槽位算术**——
   * 模型既看不见槽号也算不对（和"方位"是同一类问题）。而 `inventory_click` 走的是
   * `ClickSlotC2SPacket`，槽号就是我们说了算。
   *
   * ## 一条链的实测（2026-12-05 真机）
   *
   * `open_inventory` → 点原木（pickup 拿起）→ **右键**点合成格（只放 1 个）→
   * 点回原槽（剩下 2 个放回去）→ **shift 点结果格**（4 个木板一次进包）→ `close_screen`。
   * 结果：`oak_log 3 → 2`、`oak_planks ×4`。
   *
   * 🔴 **失败都一样地静默**：包发出去就 `ok:true`，物品可能纹丝不动
   * （真机第一次就是：`button` 传了字符串 `"right"`，mod 里 `getAsInt()` 直接
   * `NumberFormatException`，客户端炸了而 JS 侧全绿）。所以每一步之后**必须**用背包真值验。
   *
   * @param {object} o
   * @param {'planks'|'stick'|'crafting_table'} o.what 做哪一样
   * @param {string} [o.wood='oak'] 木材种类
   * @param {number} [o.times=1] 做几次
   */
  async function craft(o = {}) {
    const c = { what: 'planks', wood: 'oak', times: 1, ...o };
    const rec = HAND_RECIPES[c.what];
    if (!rec) {
      return { ok: false, reason: 'unknown_recipe', detail: `不知道怎么做 ${c.what}（支持：${Object.keys(HAND_RECIPES).join('/')}）` };
    }
    if (typeof invSlots !== 'function') {
      return { ok: false, reason: 'no_inv_probe', detail: '读不到背包槽位（要观测探针）' };
    }
    const wantItem = rec.out(c.wood);
    const need = rec.need.map((x) => ({ item: x.item(c.wood), n: x.n, at: x.at }));

    /** 每次合成前重新读一遍槽位（上一次合成会改变物品位置） */
    const inv = async () => (await invSlots()) ?? [];
    const countOf = (list, id) => list.filter((s) => s.id === id).reduce((sum, s) => sum + s.count, 0);

    const before = await inv();
    const beforeOut = countOf(before, wantItem);
    const steps = [];
    const click = async (slot, args = {}) => {
      const r = await run('inventory_click', { slot, ...args });
      steps.push(`${slot}${args.button === 1 ? '·右' : ''}${args.action ? `·${args.action}` : ''}=${r.ok === false ? '✗' : '✓'}`);
      return r;
    };

    /**
     * **先把界面收干净**：上一轮可能留下一个开着的界面（真机：上一个实验打开工作台就退出了）。
     * 那时 `open_inventory` 反而把它**关掉**，后面每一下点击都落到"没有界面"上 ——
     * 动作全绿、物品没动（这就是最坑的那种失败）。close 是幂等的，没界面也无害。
     */
    await run('close_screen');
    await sleep(240);
    await run('open_inventory');
    await sleep(460);

    try {
      for (let t = 0; t < c.times; t += 1) {
        for (const slot of need) {
          const list = await inv();
          const src = list
            .filter((s) => s.id === slot.item)
            .sort((a, b) => a.slot - b.slot)[0];
          if (!src) {
            return { ok: false, reason: 'missing_ingredient', detail: `背包里没有 ${slot.item}`, steps };
          }
          const ui = uiSlotOf(src.slot);
          /** ① 拿起整摞 */
          await click(ui, { action: 'pickup' });
          await sleep(280);
          /** ② 每格放 1 个（**右键 = 只放 1 个**；左键会整摞倒进去，那就废了） */
          for (const at of slot.at) {
            await click(at, { button: 1 });
            await sleep(260);
          }
          /** ③ 手上剩下的放回原槽（不然它们会被"收结果"挤到奇怪的位置） */
          await click(ui, { action: 'pickup' });
          await sleep(260);
        }
        /** ④ shift 点结果格：一次把产物整摞收进背包 */
        await click(0, { action: 'quick_move' });
        await sleep(240);
      }
    } finally {
      await run('close_screen');
      await sleep(200);
    }

    /** ⑤ **用背包真值结算**（不看点击回包） */
    const after = await inv();
    const afterOut = countOf(after, wantItem);
    const made = afterOut - beforeOut;
    return {
      ok: made >= rec.outN * c.times,
      what: c.what, item: wantItem, made,
      expect: rec.outN * c.times,
      left: after.map((s) => `${s.id}×${s.count}`).join(','),
      steps,
      ...(made >= rec.outN * c.times ? {} : { reason: 'not_crafted', detail: `点了 ${steps.length} 次，${wantItem} 只多了 ${made} 个` }),
    };
  }

  /**
   * **把工作台放下来并打开**（3×3 合成的前置）。
   *
   * 三步都有坑，全踩过：
   * 1. `select_slot` 要切到工作台所在的**快捷栏格**（NBT 0~8 才能直接切；在主背包里得先挪过去）；
   * 2. **对准必须用 `face` 的绝对角**——`aim` 只收 `dyaw/dpitch`，传坐标会被当 0 度直接 skipped，
   *    然后右键就是空挥（真机第一次就这么浪费了一手）；
   * 3. 放完再右键一次才是"打开"。中间不能动视角，否则第二次点空。
   */
  /**
   * **把某个可开界面的方块放下来并打开**（工作台 / 熔炉都走这一条）。
   *
   * 三步都有坑，全踩过：
   * 1. `select_slot` 要切到它所在的**快捷栏格**（主背包里的切不了）；
   * 2. **对准必须用 `face` 的绝对角** —— `aim` 只收 `dyaw/dpitch`，传坐标会被当 0 度
   *    直接 skipped，然后右键就是空挥（真机第一次就这么浪费了一手）；
   * 3. 放完再右键一次才是"打开"。中间不能动视角，否则第二次点空。
   */
  async function placeAndOpen(blockId, label = blockId) {
    if (typeof invSlots !== 'function') {
      return { ok: false, reason: 'no_inv_probe', detail: '读不到背包槽位' };
    }
    if (typeof getPos !== 'function' || typeof getPose !== 'function') {
      return { ok: false, reason: 'no_pose', detail: '读不到位置/朝向，放不了方块' };
    }
    const list = (await invSlots()) ?? [];
    const tbl = list.find((s) => s.id === blockId);
    if (!tbl) return { ok: false, reason: 'not_in_inventory', detail: `背包里没有 ${label}（先做出来）` };
    if (tbl.slot > 8) {
      return { ok: false, reason: 'not_in_hotbar', detail: `${label} 在 NBT 槽 ${tbl.slot}（主背包），先挪到快捷栏` };
    }
    await run('select_slot', { slot: tbl.slot });
    await sleep(180);

    const pos = await getPos();
    const pose = await getPose();
    if (!pos || !pose) return { ok: false, reason: 'no_pose', detail: '读不到位置/朝向' };
    /**
     * **先找一个"脚下有地、脚前是空气"的朝向再放**。
     *
     * 真机（2026-12-05）：熔炉刚烧完铁，紧接着放工作台 —— 脚前那格正是熔炉，
     * 右键点上去是"打开熔炉"，工作台一个都没放出去，而 use 照样返回 ok。
     * 所以：从当前朝向开始，最多试 4 个方向，第一个合格的就用。
     */
    const baseYaw = Number(pose.yaw) || 0;
    let best = null;
    for (let i = 0; i < 4; i += 1) {
      const yawTry = (baseYaw + i * 90) % 360;
      const rad = (yawTry * Math.PI) / 180;
      const cx = pos.x - Math.sin(rad) * 1.5;
      const cz = pos.z + Math.cos(rad) * 1.5;
      const gY = Math.floor(pos.y) - 1;
      if (typeof rconCmd === 'function') {
        const targetAir = /Test passed/i.test(String(
          await rconCmd(`execute if block ${Math.floor(cx)} ${gY + 1} ${Math.floor(cz)} minecraft:air`),
        ));
        /** 脚下那格得是实心的，不然放下去会悬空（MC 允许悬空，但走上去会掉） */
        const groundSolid = !/Test passed/i.test(String(
          await rconCmd(`execute if block ${Math.floor(cx)} ${gY} ${Math.floor(cz)} minecraft:air`),
        ));
        if (targetAir && groundSolid) { best = { fx: cx, fz: cz, gY }; break; }
      } else {
        best = { fx: cx, fz: cz, gY }; break;
      }
    }
    if (!best) return { ok: false, reason: 'no_space', detail: '四个方向都没有空地可放（太挤了）' };
    const { fx, fz, gY: groundY } = best;
    const eyeY = pos.y + 1.62;
    const dx = fx - pos.x;
    const dy = groundY - eyeY;
    const dz = fz - pos.z;
    const yaw = ((Math.atan2(-dx, dz) * 180) / Math.PI + 360) % 360;
    const pitch = (Math.atan2(-dy, Math.hypot(dx, dz)) * 180) / Math.PI;
    await run('face', { yaw, pitch });
    await sleep(200);

    await run('use', {});            // ① 放置
    await sleep(450);
    /**
     * ② **在脚前一小片区域里"找"它**，而不是猜一个坐标。
     *
     * 真机（2026-12-05）：熔炉明明放下了（背包里少了一个），但猜的那一格是空气 ——
     * 射线打在方块**表面**，放置位置落在被点那一面的外侧，差一格是常态。
     * 只看一个坐标就会误判"没放下"，后面每次点击都落到没有界面的地方。
     */
    let at = null;
    if (typeof rconCmd === 'function') {
      const bx0 = Math.floor(fx);
      const by0 = groundY + 1;
      const bz0 = Math.floor(fz);
      outer:
      for (let dy = 0; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          for (let dz = -1; dz <= 1; dz += 1) {
            const x = bx0 + dx;
            const y = by0 + dy;
            const z = bz0 + dz;
            const r = String(await rconCmd(`execute if block ${x} ${y} ${z} minecraft:${blockId}`));
            if (/Test passed/i.test(r)) { at = { x, y, z }; break outer; }
          }
        }
      }
    }
    if (!at) {
      return { ok: false, reason: 'not_placed', detail: `右键没放下（脚前 3×2×3 里找不到 ${label}）` };
    }
    /** ③ 重新对准**实际那一格**再右键（准星可能偏了一格，那样点开的是空气） */
    {
      const pos2 = await getPos();
      if (pos2) {
        const ey = pos2.y + 1.62;
        const ddx = (at.x + 0.5) - pos2.x;
        const ddy = (at.y + 0.5) - ey;
        const ddz = (at.z + 0.5) - pos2.z;
        const y2 = ((Math.atan2(-ddx, ddz) * 180) / Math.PI + 360) % 360;
        const p2 = (Math.atan2(-ddy, Math.hypot(ddx, ddz)) * 180) / Math.PI;
        await run('face', { yaw: y2, pitch: p2 });
        await sleep(200);
      }
    }
    await run('use', {});            // ④ 打开
    await sleep(600);
    return { ok: true, at, detail: `${label} 放在 (${at.x},${at.y},${at.z})，已打开` };
  }

  /** 工作台 = 放工作台并打开（3×3 合成的前置） */
  async function openCraftingTable() {
    return placeAndOpen('crafting_table', '工作台');
  }

  /**
   * **工作台上合成**（3×3）：木镐 / 木斧 / 木剑。
   *
   * 配方见 `TABLE_RECIPES`；槽号是**工作台界面**的 1~9，和背包界面的 1~4 不是一回事。
   * 结算仍然只看背包真值。
   */
  async function craftAtTable(o = {}) {
    const c = { what: 'pickaxe', wood: 'oak', ...o };
    const rec = TABLE_RECIPES[c.what];
    if (!rec) {
      return { ok: false, reason: 'unknown_recipe', detail: `工作台做不了 ${c.what}（支持：${Object.keys(TABLE_RECIPES).join('/')}）` };
    }
    if (typeof invSlots !== 'function') return { ok: false, reason: 'no_inv_probe', detail: '读不到背包槽位' };

    const want = rec.out(c.wood);
    const need = rec.need.map((x) => ({ item: x.item(c.wood), n: x.n, at: x.at }));
    const inv = async () => (await invSlots()) ?? [];
    const countOf = (list, id) => list.filter((s) => s.id === id).reduce((s, x) => s + x.count, 0);
    const before = await inv();
    const beforeOut = countOf(before, want);

    /** 缺料就别开界面了（开了也是白点，还多一次开关） */
    for (const x of need) {
      const have = countOf(before, x.item);
      if (have < x.n) {
        return { ok: false, reason: 'missing_ingredient', detail: `${x.item} 只有 ${have} 个，要 ${x.n} 个` };
      }
    }

    const tbl = before.find((s) => s.id === 'crafting_table');
    const opened = await openCraftingTable();
    if (!opened.ok) return opened;
    /** 表放下之后背包里少了一个工作台，槽位会变 —— 重读 */
    void tbl;

    const steps = [];
    const click = async (slot, args = {}) => {
      const r = await run('inventory_click', { slot, ...args });
      steps.push(`${slot}${args.button === 1 ? '·右' : ''}${args.action ? `·${args.action}` : ''}=${r.ok === false ? '✗' : '✓'}`);
      return r;
    };

    try {
      for (const x of need) {
        const list = await inv();
        const src = list.filter((s) => s.id === x.item).sort((a, b) => a.slot - b.slot)[0];
        if (!src) return { ok: false, reason: 'missing_ingredient', detail: `背包里没有 ${x.item}`, steps };
        const ui = uiSlotAt(src.slot, 'crafting');
        await click(ui, { action: 'pickup' });
        await sleep(280);
        for (const at of x.at) {
          await click(at, { button: 1 });
          await sleep(260);
        }
        await click(ui, { action: 'pickup' });
        await sleep(260);
      }
      await click(0, { action: 'quick_move' });
      await sleep(260);
    } finally {
      await run('close_screen');
      await sleep(200);
    }

    const after = await inv();
    const made = countOf(after, want) - beforeOut;
    return {
      ok: made >= rec.outN,
      what: c.what, item: want, made, expect: rec.outN,
      left: after.map((s) => `${s.id}×${s.count}`).join(','),
      steps, at: opened.at,
      ...(made >= rec.outN ? {} : { reason: 'not_crafted', detail: `点了 ${steps.length} 次，${want} 只多了 ${made} 个` }),
    };
  }

  /**
   * **把某个东西拿到手上**（该换工具时用）。
   *
   * 两件事：
   * 1. 它在**主背包**里 ⇒ 先 shift 点挪到快捷栏（只有快捷栏能"选中"）；
   * 2. `select_slot` 切到那一格。
   *
   * 🔴 为什么工具必须真的在手上：MC 的工具**不看背包**，看 `SelectedItem`。
   * 手上拿着斧子去挖石头，速度是空手的 1/8，而 `digHold` 还会判"没变化"——
   * 表现就是"挖不动"，很容易被误读成"石头挖不了"。
   */
  async function equip(o = {}) {
    const want = String(o.item ?? o.id ?? '').trim();
    if (!want) return { ok: false, reason: 'bad_args', detail: 'equip 要 item（比如 wooden_pickaxe）' };
    if (typeof invSlots !== 'function') return { ok: false, reason: 'no_inv_probe', detail: '读不到背包槽位' };

    let list = (await invSlots()) ?? [];
    let it = list.find((s) => s.id === want);
    if (!it) return { ok: false, reason: 'not_in_inventory', detail: `背包里没有 ${want}` };

    if (it.slot > 8) {
      /** 在主背包：开界面 → shift 点（quick_move 会把整摞挪到快捷栏的空位）→ 关界面 */
      await run('close_screen');
      await sleep(220);
      await run('open_inventory');
      await sleep(440);
      await run('inventory_click', { slot: uiSlotOf(it.slot), action: 'quick_move' });
      await sleep(320);
      await run('close_screen');
      await sleep(260);
      list = (await invSlots()) ?? [];
      it = list.find((s) => s.id === want && s.slot <= 8) ?? list.find((s) => s.id === want);
      if (!it || it.slot > 8) {
        return { ok: false, reason: 'move_failed', detail: `${want} 挪不进快捷栏（快捷栏满了？先丢点东西）` };
      }
    }
    await run('select_slot', { slot: it.slot });
    await sleep(280);
    return {
      ok: true, item: want, slot: it.slot,
      detail: `手上换成 ${want}（快捷栏第 ${it.slot + 1} 格）`,
    };
  }

  /**
   * **看到怪了：打还是跑，然后动手**。
   *
   * 决策是 `decideThreat()`（纯函数、有单测），这里只负责执行：
   * - `flee` ⇒ 背对怪走 8 m（不是"随便跑"，方向由代码算）
   * - `fight` ⇒ 先换武器（剑/斧），每次挥之前重新对准（怪在动）
   *
   * 🔴 动手前一样要 `close_screen`：界面开着时攻击键不生效（真机踩过三次）。
   *
   * @param {object} [o]
   * @param {number} [o.radius=12] 看多远以内的怪
   * @param {number} [o.hits=4] 打几下
   */
  async function handleThreat(o = {}) {
    const c = { radius: 12, hits: 4, ...o };
    if (typeof threats !== 'function') {
      return { ok: false, reason: 'no_threat_probe', detail: '读不到附近生物（要观测探针）' };
    }
    const t = await threats(c.radius);
    if (!t) return { ok: false, reason: 'no_threat_probe', detail: '查询失败' };
    const list = typeof invSlots === 'function' ? ((await invSlots()) ?? []) : [];
    const weapon = list.find((s) => /_(sword|axe)$/.test(s.id));
    const d = decideThreat({ hp: t.hp, threats: t.threats, hasWeapon: Boolean(weapon) });
    if (d.action === 'ignore') {
      return { ok: true, action: 'ignore', hp: t.hp, threats: t.threats, detail: d.why };
    }

    await run('close_screen', {}, { timeoutMs: 3000 });
    await sleep(200);

    if (d.action === 'flee') {
      const me = typeof getPos === 'function' ? await getPos() : null;
      const tg = d.target;
      if (!me || !tg) return { ok: false, action: 'flee', reason: 'no_pos', detail: '读不到位置，跑不了' };
      const dx = me.x - tg.x;
      const dz = me.z - tg.z;
      const len = Math.hypot(dx, dz) || 1;
      /** 背对怪走 8 m —— 方向是"怪 → 我"的延长线，不是随便找个方向 */
      const w = await walkToward({
        toX: me.x + (dx / len) * 8, toZ: me.z + (dz / len) * 8, maxMs: 6000,
      });
      return {
        ok: true, action: 'flee', hp: t.hp, threats: t.threats,
        why: d.why, fledM: +Number(w.travelledM ?? 0).toFixed(2),
        detail: `${d.why}；退了 ${Number(w.travelledM ?? 0).toFixed(1)} m${w.blocked ? '（被挡住）' : ''}`,
      };
    }

    /** fight：先装备武器（有的话），每次挥之前重新对准 */
    if (weapon) await equip({ item: weapon.id });
    let hits = 0;
    let last = null;
    for (let i = 0; i < c.hits; i += 1) {
      const now = typeof threats === 'function' ? await threats(c.radius) : null;
      const tg = now?.nearest;
      /** 目标没了（打死了/跑了）就收手 */
      if (!tg) break;
      last = tg;
      const me = await getPos();
      if (!me) break;
      const eyeY = me.y + 1.62;
      const dx = tg.x - me.x;
      const dy = (tg.y + 0.9) - eyeY;      // 瞄躯干，不瞄脚
      const dz = tg.z - me.z;
      const yaw = ((Math.atan2(-dx, dz) * 180) / Math.PI + 360) % 360;
      const pitch = (Math.atan2(-dy, Math.hypot(dx, dz)) * 180) / Math.PI;
      await run('face', { yaw, pitch }, { timeoutMs: 5000 });
      await sleep(260);
      const r = await run('attack', { n: 1 }, { timeoutMs: 4000 });
      if (r?.ok === false) break;
      hits += 1;
      await sleep(420);                    // 攻击冷却（MC 1.9+ 有冷却条）
    }
    const after = typeof threats === 'function' ? await threats(c.radius) : null;
    return {
      ok: hits > 0,
      action: 'fight', hp: t.hp, threats: t.threats, hits,
      target: last, remaining: after?.threats ?? null,
      detail: hits
        ? `打了 ${hits} 下${after?.nearest ? `，${after.nearest.type} 还在 ${after.nearest.dist} m` : '，附近没怪了'}`
        : '一下都没打出去',
    };
  }

  /**
   * **熔炼**（铁锭/金锭/木炭）：熔炉界面三段式 —— 原料、燃料、产物。
   *
   * 和前两条合成链的差别：
   * 1. **要等**：铁矿石 200 tick = 10 秒/个，期间客户端得在跑；
   * 2. 槽号是第三套（`uiSlotAt(nbt,'furnace')`：0=原料 1=燃料 2=产物）；
   * 3. 产物格**不是"点一下全拿走"**：烧好一个才有一个，`quick_move` 拿的是当前手里的。
   *    所以循环等 + 拿，直到背包里产物够了或者超时。
   *
   * 🔴 燃料不够就烧不完（`coal` 能烧 8 个，木板只有 1.5 个）—— 缺燃料要在开界面之前报。
   *
   * @param {object} o
   * @param {string} o.what 要产出什么（`iron_ingot` 等，见 `SMELT_RECIPES`）
   * @param {number} [o.times=1] 要几个
   * @param {string} [o.fuel] 指定燃料（不给就自动挑：煤 > 木炭 > 木板 > 原木）
   */
  async function smelt(o = {}) {
    const c = { what: 'iron_ingot', times: 1, fuel: null, maxMs: 60000, ...o };
    const rec = SMELT_RECIPES[c.what];
    if (!rec) {
      return { ok: false, reason: 'unknown_recipe', detail: `不知道 ${c.what} 怎么烧（支持：${Object.keys(SMELT_RECIPES).join('/')}）` };
    }
    if (typeof invSlots !== 'function') return { ok: false, reason: 'no_inv_probe', detail: '读不到背包槽位' };

    const inv = async () => (await invSlots()) ?? [];
    const countOf = (list, id) => list.filter((s) => s.id === id).reduce((s, x) => s + x.count, 0);
    const before = await inv();
    const beforeOut = countOf(before, rec.out);

    /** 缺料先报（开了界面才失败就白折腾一趟） */
    const fromHave = countOf(before, rec.from);
    if (fromHave < c.times) {
      return { ok: false, reason: 'missing_ingredient', detail: `${rec.from} 只有 ${fromHave} 个，要 ${c.times} 个` };
    }
    /** 燃料：按 FUEL_VALUE 估够不够 */
    const fuelId = c.fuel
      ? (before.some((s) => s.id === c.fuel) ? c.fuel : null)
      : ['coal', 'charcoal', 'oak_planks', 'oak_log'].find((f) => before.some((s) => s.id === f));
    if (!fuelId) return { ok: false, reason: 'no_fuel', detail: '没有燃料（煤/木炭/木板/原木都行）' };
    const fuelNeed = Math.ceil(c.times / (FUEL_VALUE[fuelId] ?? 1));
    const fuelHave = countOf(before, fuelId);
    if (fuelHave < fuelNeed) {
      return { ok: false, reason: 'not_enough_fuel', detail: `燃料只够 ${(fuelHave * (FUEL_VALUE[fuelId] ?? 1)).toFixed(1)} 个，要 ${c.times} 个` };
    }

    /** 熔炉要在快捷栏才能放下来 */
    const furnace = before.find((s) => s.id === 'furnace');
    if (!furnace) return { ok: false, reason: 'no_furnace', detail: '背包里没有熔炉（先 craftAtTable({what:"furnace"})）' };
    if (furnace.slot > 8) {
      return { ok: false, reason: 'furnace_not_in_hotbar', detail: `熔炉在 NBT 槽 ${furnace.slot}，先挪到快捷栏` };
    }

    const opened = await placeAndOpen('furnace', '熔炉');
    if (!opened.ok) return opened;

    const steps = [];
    const click = async (slot, args = {}) => {
      const r = await run('inventory_click', { slot, ...args });
      steps.push(`${slot}${args.button === 1 ? '·右' : ''}${args.action ? `·${args.action}` : ''}=${r.ok === false ? '✗' : '✓'}`);
      return r;
    };

    let made = 0;
    try {
      /** ① 原料进 0 号格：拿起整摞 → 右键点 0（一次一个）→ 多余的放回去 */
      const list0 = await inv();
      const src = list0.filter((s) => s.id === rec.from).sort((a, b) => a.slot - b.slot)[0];
      if (!src) return { ok: false, reason: 'missing_ingredient', detail: `背包里没有 ${rec.from}`, steps };
      const uiSrc = uiSlotAt(src.slot, 'furnace');
      await click(uiSrc, { action: 'pickup' });
      await sleep(280);
      for (let i = 0; i < c.times; i += 1) {
        await click(0, { button: 1 });
        await sleep(260);
      }
      await click(uiSrc, { action: 'pickup' });
      await sleep(260);

      /** ② 燃料进 1 号格 */
      const list1 = await inv();
      const fsrc = list1.filter((s) => s.id === fuelId).sort((a, b) => a.slot - b.slot)[0];
      const uiFuel = uiSlotAt(fsrc.slot, 'furnace');
      await click(uiFuel, { action: 'pickup' });
      await sleep(280);
      for (let i = 0; i < fuelNeed; i += 1) {
        await click(1, { button: 1 });
        await sleep(260);
      }
      await click(uiFuel, { action: 'pickup' });
      await sleep(280);

      /** ③ 等它烧完（用背包真值判断，不看界面动画） */
      const t0 = Date.now();
      const deadline = c.times * rec.ticks * 50 + 8000;
      while (Date.now() - t0 < Math.min(deadline, c.maxMs)) {
        await sleep(1200);
        const now = await inv();
        const got = countOf(now, rec.out) - beforeOut;
        if (got >= c.times) { made = got; break; }
        /** 产物格里有东西就顺手拿走（不然烧好一个就卡住） */
        await click(2, { action: 'quick_move' });
        const after = await inv();
        made = countOf(after, rec.out) - beforeOut;
        if (made >= c.times) break;
      }
      /** 最后再收一次 */
      await click(2, { action: 'quick_move' });
      await sleep(200);
    } finally {
      await run('close_screen');
      await sleep(220);
    }

    const after = await inv();
    made = countOf(after, rec.out) - beforeOut;
    return {
      ok: made >= c.times,
      item: rec.out, made, expect: c.times, fuel: fuelId,
      left: after.map((s) => `${s.id}×${s.count}`).join(','),
      steps,
      ...(made >= c.times ? {} : { reason: 'not_smelted', detail: `烧出来 ${made}/${c.times} 个 ${rec.out}（燃料 ${fuelId}×${fuelNeed}）` }),
    };
  }

  async function chop(o = {}) {
    const c = { ...CHOP_DEFAULTS, ...o };
    /**
     * **开砍之前背包里有几个**。用来判断"这一手到底捡到没有"：
     * 站在 1~3 m 处挖，掉落物常常在飞出来的瞬间就被吸进背包 ——
     * 那时地上什么都没有，再派 `pickupNear` 只会空跑一趟。
     */
    const invBefore = (typeof invCount === 'function' && c.want) ? Number(invCount(c.want)) || 0 : null;
    const steps = [];
    let broke = 0;
    let lastStop = 'timeout';

    for (let i = 0; i < c.blocks; i += 1) {
      if (i > 0) {
        /** `look` 是 MC 口径之外的另一套：正 = 抬头 */
        await run('look', { deg: c.pitchStep }, { timeoutMs: 3000 });
        await sleep(200);
      }
      let d = await digThrough({ maxMs: c.maxMsPer, chunkMs: c.chunkMs, noEffectMs: c.noEffectMs });

      /**
       * 第一格"挖不动"里最常见的原因**不是没对准，是太远**（模型的 see 里说"3 米"，
       * 实际 5.7 米 —— 它没有深度）。所以先走近再试一次：
       * 对面就是树干，走不过去会自己顶住，走过去了自然就够得着。
       */
      let approached = false;
      if (i === 0 && d.stopped === 'no-effect' && c.approach) {
        approached = true;
        log('  · 挖不动，先走近再试（可能是离得太远）');
        await run('moveHold', { dir: 'forward', on: true }, { timeoutMs: 1000 });
        await sleep(c.approachMs);
        await run('moveHold', { dir: 'forward', on: false }, { timeoutMs: 1000 });
        await sleep(300);
        d = await digThrough({ maxMs: c.maxMsPer, chunkMs: c.chunkMs, noEffectMs: c.noEffectMs });
      }

      lastStop = d.stopped ?? 'unknown';
      steps.push(lastStop);
      if (d.stopped !== 'broke') break;
      broke += 1;
      if (approached) steps[steps.length - 1] = 'broke(走近后)';
    }

    let movedM = 0;
    let pickup = null;
    if (c.collect && broke > 0) {
      /**
       * **背包已经涨了就别去捡**（站在 1~3 m 挖，掉落物多半已经被吸进来了）。
       * 这一步真机量到过：4 次"砍下 1 格"之后背包已经有货，再去 `pickupNear`
       * 只会得到"地上没有掉落物"，纯属多花 2 秒。
       */
      const before = (typeof invCount === 'function' && c.want) ? Number(invCount(c.want)) || 0 : null;
      if (typeof nearestItem === 'function' && (before == null || before === invBefore)) {
        pickup = await pickupNear({ want: c.want, radius: c.collectRadius ?? 10, maxTries: 3 });
        movedM = pickup.walkedM ?? 0;
      } else if (before != null) {
        pickup = { ok: true, picked: Math.max(0, before - invBefore), tries: 0, walkedM: 0, want: c.want, note: '挖的时候就吸进背包了' };
      } else {
        await sleep(400);
        const w = await walkUntilBlocked({ maxM: c.collectM, sprint: false, stepMs: 200, stillFrames: 2 });
        movedM = +Math.min(c.collectM, (w.ms / 1000) * 4.317).toFixed(2);
        await sleep(250);
      }
    }

    return {
      ok: broke > 0,
      broke,
      tries: steps.length,
      steps,
      stopped: lastStop,
      movedM,
      collectM: c.collectM,
      /** 捡起来的结果（`ok/picked/tries`）；`null` = 没去捡（没掉落物或关了 collect） */
      pickup,
    };
  }

  /**
   * **砍视野里最近的那棵树** —— 模型说"去砍"，代码负责"朝哪、走多远"。
   *
   * ## 为什么必须有它（2026-12-04 真机踩的）
   *
   * 只把「视野里有什么」写进 prompt 是不够的：模型知道"正前方 10 m 有 oak tree"，
   * 但它**算不出该转几度**。真机日志里它 `turn 90 → turn 35 → turn 12` 转了三次还是偏，
   * 最后对着**石砖墙**`chop`（`挖 0.0%`，因为压根没对准可挖的东西）。
   *
   * `chop` 的合同是"准星已经压在目标上，我负责挖穿"，它不做对准；
   * 而对准恰恰是**几何问题**，模型做不好、代码一行就能做对：
   *
   * ```
   * 视野真值给出 oak_tree 的方位（相对当前朝向的度）和距离
   *   → turn 到那个方位（角度直接用，不用模型估）
   *   → 距离 > 3.5 m 就先走过去（走完位置变了，重新问一次方位再修一次）
   *   → 交给 chop
   * ```
   *
   * @param {object} [o]
   * @param {string} [o.group='oak_tree'] 要找什么（`defaultGroup` 的分类名）
   * @param {number} [o.blocks=4]        挖几格
   * @param {number} [o.standOff=3]      走到离目标多少米停下（4.5 是交互距离，留余量）
   * @returns {Promise<{ok:boolean, broke?:number, reason?:string, detail?:string,
   *                    found?:object, turnDeg?:number, walked?:number}>}
   */
  async function chopNearest(o = {}) {
    const c = { group: 'oak_tree', blocks: 4, standOff: 3, maxMs: 15000, sprint: true, ...o };
    if (typeof queryVisible !== 'function') {
      return { ok: false, reason: 'no_visible', detail: '这个驱动没接"视野内真值"（--visible）' };
    }

    /** 问一次视野，挑**最近的同类目标** */
    async function pick() {
      const v = await queryVisible();
      if (!v?.ok) return { err: v?.reason ?? 'visible_failed' };
      const list = (v.clusters ?? []).filter((x) => x.group === c.group);
      if (!list.length) return { err: 'not_visible' };
      return { target: list.sort((a, b) => a.nearest.dist - b.nearest.dist)[0] };
    }

    let first = await pick();
    /**
     * **视野里没有，但全景记得那边有** ⇒ 先转到那个方位再看一次。
     *
     * 真机踩到的（2026-12-04，全景上线当天）：模型从「全景」读到"南 6m 有橡树"，
     * 立刻连叫 9 次 `chopNearest` —— 而它当时朝北，树在背后，`pick()` 每次都回
     * `not_visible`（85 ms 一次，连败 9 次，`act` 判据直接红）。
     *
     * 这不是模型贪心：**方位是代码给它的（绝对角度），转身这件事也该代码做**。
     * 让模型自己 `turn 90` 去试，就是又回到"转三四次才找到"的老路。
     */
    if (first.err === 'not_visible') {
      const guess = await panoramaTargetFor(c.group);
      if (guess) {
        log(`  🧭 视野里没有 ${c.group}，按全景转到${guess.dir}（yaw ${guess.yaw.toFixed(0)}°）再看一次`);
        await run('face', { yaw: guess.yaw, pitch: 0 }, { timeoutMs: 1500 });
        await sleep(220);
        first = await pick();
        if (!first.err) first.turnedBy = guess.yaw;
      }
    }
    if (first.err) {
      return {
        ok: false,
        reason: first.err,
        detail: first.err === 'not_visible'
          ? `视野里没有 ${c.group.replace(/_/g, ' ')} —— 转个身再看看`
          : `读不到视野（${first.err}）`,
      };
    }

    const target = first.target;
    /**
     * **按"这棵树有多高"决定挖几格**（2026-12-05）。
     *
     * `cluster.h` 是**整棵树的高度**（连通块穿过"看不见的格子"算出来的，不靠抬头看一眼）。
     * 以前不管树有几格，`blocks` 都是 4 ⇒ 矮树多挖、高树挖一半就停，
     * 而"停"之后模型并不知道头顶还剩几格（用户的原话："经常不知道上下还有木头"）。
     * 现在：给多少挖多少，**封顶 4 格**（挖 6 格要 10 秒，这个时间不值）。
     */
    const treeH = Number(target.h) || 0;
    const blocksArg = o.blocks != null
      ? c.blocks
      : Math.min(Math.max(treeH > 0 ? treeH : c.blocks, 1), 4);
    /** 目标那一格的**中心**（cluster 给的是方块坐标） */
    const goal = { x: target.nearest.x + 0.5, y: target.nearest.y, z: target.nearest.z + 0.5 };

    /**
     * ① **一步走到跟前**：边走边转向，全程不停。
     *
     * 旧版是 `turn → walkUntilBlocked → 重新取方位 → turn → chop` 四段，
     * 每段之间都是一次停顿 + 一次决策空转（真机量到 6 米走掉 6 秒）。
     * 而且 `walkUntilBlocked` 是"朝当前朝向傻走"，目标在侧前方 40° 时会直接走过头。
     */
    const walk = await walkToward({
      toX: goal.x, toZ: goal.z, stopBefore: c.standOff, maxMs: c.maxMs, sprint: c.sprint,
    });

    /**
     * ② 站定后补一次精确对准：走的是弧线，最后朝向必然偏几度；
     * 顺带把**俯仰**也算对（树干在脚下还是齐胸，靠"低头 45°"猜是不准的）。
     */
    const aim = await aimAt(goal);
    if (!aim.ok) {
      /**
       * 读不到位置/朝向就退回"按视野给的**相对方位**转一次 + 大概低头"。
       * 不如算出来的准，但比"完全不对准就挖"强得多 —— 老版本一直是这样，能砍到。
       */
      const ry = Number(target.nearest.yaw);
      if (Number.isFinite(ry) && Math.abs(ry) > 2) {
        await run('turn', { deg: +ry.toFixed(1) }, { timeoutMs: 4000 });
      }
      await run('look', { deg: -25 }, { timeoutMs: 2000 });
    }

    /** ③ 交给 `chop`（它只负责"按住、挖穿、抬头、再挖"） */
    let r = await chop({ blocks: blocksArg, want: GROUP_TO_ITEM[c.group] ?? null });

    /**
     * ④ **一格都没挖动时，退一步再试一次。**
     *
     * 真机（2026-12-04 16:12）抓到的：`goTo` 停在 0.8 m 处（太近），树干占满画面、
     * 准星其实嵌在树皮里，`digThrough` 一直判"没变化" ⇒ 8 秒白挖、木头 +0。
     * 退 1.5 m 再对准，比在原地反复挖划算得多（一次 ≈ 1 秒 + 一次挖）。
     */
    let backedOff = false;
    if (r.broke === 0 && typeof getPos === 'function') {
      const here = await getPos();
      if (here) {
        const away = bearingTo(goal, here);   // 从目标看向我 = 往外退的方向
        backedOff = true;
        log('  · 一格没挖动，退 1.5 m 再对准（多半是贴太近，准星嵌在树皮里）');
        await walkToward({ yaw: away, m: 1.5, maxMs: 3000, stopBefore: 0, sprint: false });
        await aimAt(goal);
        r = await chop({ blocks: blocksArg, want: GROUP_TO_ITEM[c.group] ?? null });
      }
    }

    return {
      ...r,
      /** 文案要按组说话（挖石头不是"砍树"） */
      group: c.group,
      /** `h/yMin/yMax` = 整棵树的高度范围（连通块算的，不是"抬头看到的"） */
      found: {
        dist: target.nearest.dist, yaw: target.nearest.yaw, count: target.count,
        h: target.h ?? null, yMin: target.yMin ?? null, yMax: target.yMax ?? null,
      },
      /** 这棵树一共几格 / 这次挖了几格 —— 模型据此判断"要不要再来一手" */
      treeH,
      turnDeg: aim.ok ? aim.dyaw : 0,
      walked: walk.travelledM,
      arrived: walk.arrived,
      blocked: walk.blocked,
      backedOff,
    };
  }

  /**
   * **点标号就过去**（小地图那条链路的执行端，交接 S4/S5 的接口）。
   *
   * ```
   * 模型说 goto-label{D7} → 地图上查"能站的那一格" → planPath 出一条不贴墙的路
   *                      → 逐点交给执行层（followPath）→ 停在 0.5 m 内
   * ```
   *
   * 🔴 三条边界，别越：
   * 1. **地图从哪来**是 `deps.getMap()` 给的（`--minimap <walkmap.json>`）。没地图就老实报
   *    `no_map` —— 不许现场猜一张出来（那就是"读状态"，这条线会烂）。
   * 2. **台阶上限 `stepUp`（默认 1.05）**：MC 里 1 格台阶**能跳上去**，所以规划要允许
   *    （写 0.15 的话"有台阶的地形一律没有路"）。跳这件事由执行层负责 ——
   *    `followPath`（sidecar 的 pathfinder）自己会跳；本仓库的跟随器按 `navloop.stepAction`
   *    在**台阶前 1 m 提前起跳**。
   * 3. **点出来的点是"能站的格"**，不是"东西在的地方"（交接 §1.3）。
   *
   * 和 `goTo`（视野里找东西）的分工：那个不需要地图、只能去"看得见的"；
   * 这个能去"看不见但地图上知道"的地方 —— 这才是点选的全部意义。
   */
  async function gotoLabel(o = {}) {
    /**
     * 两种给法：`{label:'D7'}`（模型用的，符号坐标）或 `{x,z}`（代码用的，精确点）。
     *
     * 🔴 为什么必须有坐标这一路：标号只是 8×8 的块，`standCellFor` 会把"去这个块"
     *    吸附到**块中心附近**的格。分段远行时那是致命的 ——
     *    "去 B2"会被解释成"去 B2 的中心格"，而我在 B2 里 ⇒ 路长 0 m，原地打转。
     *    实测就是这么打转的（腿 4、腿 5 都是"路 0 m"）。
     */
    const byPoint = Number.isFinite(o.x) && Number.isFinite(o.z);
    const label = byPoint ? `${o.x.toFixed(1)},${o.z.toFixed(1)}` : String(o.label ?? '').trim();
    if (!byPoint && !/^[A-Za-z]{1,2}\s*\d{1,2}$/.test(label)) {
      return { ok: false, reason: 'bad_label', detail: `标号不对："${label}"（形如 D7）` };
    }
    if (typeof getMap !== 'function') {
      return { ok: false, reason: 'no_map', detail: '这一局没有地图：启动加 --minimap <walkmap.json>' };
    }
    const map = await getMap();
    if (!map?.wm || !map?.view) {
      return { ok: false, reason: 'no_map', detail: `地图加载失败：${map?.error ?? '未知'}` };
    }
    const pos = typeof getPos === 'function' ? await getPos() : null;
    if (!pos || !Number.isFinite(pos.x)) {
      return { ok: false, reason: 'no_pos', detail: '读不到位置（没接观测探针）' };
    }
    const stepUp = Number.isFinite(o.stepUp) ? o.stepUp : 1.05;
    /**
     * 节奏：`walk` / `run` / `sprint`（4.3 / 5.6 / 7.1 m/s）。
     * 急着去就 `run`；`sprint` 最快但拐弯要提前收（执行层自己按这个节奏按键）。
     * 上下层都会做一次归一 —— 模型经常回"快跑"这种词，别让它一错就整条动作失败。
     */
    const pace = String(o.pace ?? 'walk').trim().toLowerCase();
    /**
     * 节奏也进**规划**：跑起来好在开阔处、不能在门框上蹭。
     * 越快，贴墙惩罚越大（`wClear`），路自然离墙远一点。
     */
    const wClear = { walk: 0.8, run: 1.6, sprint: 2.6 }[pace] ?? 0.8;
    const planOpts = { view: map.view, maxStepUp: stepUp, cornerLevelEps: stepUp, wClear };
    const planOnce = (m) => (byPoint
      ? planToPoint(m.wm, { x: pos.x, z: pos.z, y: pos.y }, { x: o.x, z: o.z, y: o.y }, { ...planOpts, view: m.view })
      : planToLabel(m.wm, label, { x: pos.x, z: pos.z, y: pos.y }, { ...planOpts, view: m.view, y: pos.y }));
    let plan = planOnce(map);
    /**
     * **规划失败就重读一次地图再试**（2026-12-05）。
     *
     * 真机：开场建的图，走出 9 m 之后从新位置再规划直接 `unreachable` ——
     * 建图只在开跑时做一次，人一动脚下的格就未必还在图的可走分量里。
     * 重读**沿用同一套网格**（`extent`），所以标号 `E3` 指的还是同一个地方。
     */
    if (!plan.ok) {
      try {
        const m2 = await getMap({ refresh: true });
        if (m2?.wm && m2 !== map) plan = planOnce(m2);
      } catch { /* 刷新失败就按原结论报 */ }
    }
    if (!plan.ok) return { ok: false, reason: 'unreachable', detail: plan.why, label };

    const points = plan.points.map((p) => [p.x, p.y, p.z]);
    const budget = clamp(Number(o.timeoutMs ?? 60000) || 60000, 5000, 180000);
    /**
     * 🔴 `goal` 必须一起传下去：执行层在路上要**重规划**（地图变了/走偏了），
     * 重规划得知道"到底去哪"。不传的话它只能拿自己手里的旧标号 —— 分段远行时
     * 每一腿都会被拽回同一个地方（实测 5 腿只挪了 2 m）。
     */
    const goalArg = byPoint ? { x: plan.cell.x, z: plan.cell.z } : { label: plan.cell.label ?? label };
    const r = await run('followPath',
      { points, tol: 0.5, timeoutMs: budget, pace, goal: goalArg },
      { timeoutMs: budget + 5000 });
    /**
     * **驱动没有 `followPath` 就逐段走**（`mcctp` 就是这样：它只有按键原语）。
     *
     * 2026-12-05 真机：A* 明明通了（"能走到 E3"），但 `gotoLabel` 每次都回
     * `unsupported（mcctp 不支持 followPath）` —— 于是"点选寻路"在 mcctp 这条线上
     * 从来就是个死动作，模型只能自己 turn+walk 撞墙。
     *
     * 兜底用 `walkToward`（20 Hz 修朝向 + 5 Hz 读位置），**航点必须抽稀**：
     * A* 给的是每米一个点，一段一段走会"走一步停一次"（那正是要治的病）。
     * 每 3 m 取一个 + 终点，20 m 大约 7 段。
     */
    if (r?.ok === false && r.reason === 'unsupported') {
      const legs = [];
      let last = null;
      for (const p of points) {
        const [x, , z] = p;
        if (!last || Math.hypot(x - last[0], z - last[1]) >= 3) { legs.push([x, z]); last = [x, z]; }
      }
      const tail = points[points.length - 1];
      if (tail && (!last || Math.hypot(tail[0] - last[0], tail[2] - last[1]) > 0.5)) legs.push([tail[0], tail[2]]);

      let walked = 0;
      let blocked = null;
      const t0 = Date.now();
      for (const [lx, lz] of legs) {
        if (Date.now() - t0 > budget) break;
        const w = await walkToward({
          toX: lx, toZ: lz, stopBefore: 0.8, maxMs: Math.max(3000, budget - (Date.now() - t0)),
        });
        walked += Number(w.travelledM ?? 0);
        if (w.blocked || w.ok === false) { blocked = w; break; }
      }
      return {
        ok: !blocked,
        label,
        stand: { x: plan.cell.x, z: plan.cell.z, label: plan.cell.label, moved: plan.cell.moved, level: plan.cell.level },
        length: plan.length,
        points: points.length,
        legs: legs.length,
        walkedM: +walked.toFixed(2),
        via: 'lookahead-legs',
        pace,
        ...(blocked
          ? { reason: 'blocked', detail: `走到第 ${legs.indexOf(blocked) + 1}/${legs.length} 段被挡住（已走 ${walked.toFixed(1)} m）` }
          : {}),
      };
    }
    return {
      ok: r?.ok !== false,
      label,
      stand: { x: plan.cell.x, z: plan.cell.z, label: plan.cell.label, moved: plan.cell.moved, level: plan.cell.level },
      length: plan.length, points: points.length,
      via: 'followPath', pace,
      /** 大改道叫停时，执行层会把"绕了多少"带回来（见 describeSkillResult） */
      escalation: r?.escalation ?? null,
      ...(r?.ok === false ? { reason: r.reason ?? 'stuck', detail: r.detail } : {}),
    };
  }

  /**
   * **转一圈，把四周的地形一次性记下来**（"全景扫描"）。
   *
   * ## 为什么需要它（真机现象）
   *
   * 开局模型不知道该往哪看：它先 `turn 90` → 出图 → 想 → `turn 90` → 出图 → 想 …
   * 3~4 次转身、花掉 10~15 秒才"发现"背后有树。而每次转身都要停、都要重新问一次模型，
   * 一轮 75 秒里开局就烧掉 1/5。
   *
   * 转圈这件事**不该由模型一格一格做**：它是一个可以一次做完的感知动作。
   * 代码转 4 次 × 90°，每个方位读一次视野真值（`--visible`），
   * 合成一句话：`我朝南：南 6m 橡木×4｜西 12m 石砖｜北 空旷｜东 8m 水`。
   * 模型读完这一句就知道"全地图大概长什么样"，不用再拿 turn 去摸。
   *
   * ## 为什么不靠图
   *
   * 转 4 次会得到 4 张图，一张图 660 token、四张还要拼版；而"多远、多少个、哪个方位"
   * 这三件事**图里根本量不出来**（模型没有深度，实测把 8 m 说成 3.6 m）。
   * 所以这里走"代码算结论、模型只读"那条路：数由服务端方块表算，模型只负责选去哪。
   *
   * 🔴 扫完**必须转回原朝向**：不转回去，模型嘴上说"前方有树"、人却朝着墙，
   * 下一拍 `walk` 就照着错的方位走（"账本说朝 +z、真实朝 −z"那个老坑的翻版）。
   *
   * @param {object} [o]
   * @param {number} [o.sectors=4] 转几个方位（4=每 90°）
   * @returns {Promise<{ok:boolean, baseYaw:number, sectors:Array, ms:number, reason?:string}>}
   */
  async function scanPanorama(o = {}) {
    const c = { ...SCAN_DEFAULTS, ...o };
    if (typeof queryVisible !== 'function') {
      return { ok: false, reason: 'no_visible', detail: '这个驱动没接视野真值（要 --visible），扫不了全景' };
    }
    const pose0 = await syncPose();
    if (!pose0) return { ok: false, reason: 'no_pose', detail: '读不到朝向，扫不了全景' };
    /** 记下"在哪儿扫的"：走过一段之后这张全景就不作数了（见 `panoramaTargetFor`） */
    const where = typeof getPos === 'function' ? await getPos() : null;
    const step = 360 / c.sectors;
    const sectors = [];
    /** 抬头补扫了几档（诊断用：为 0 说明这轮压根没触发） */
    let tilted = 0;
    const t0 = Date.now();
    for (let i = 0; i < c.sectors; i += 1) {
      const yaw = normYaw(pose0.yaw + i * step);
      // 绝对角度直接 `face`：不要用 turn（那是相对量，账本一飘就全歪）
      await run('face', { yaw, pitch: 0 }, { timeoutMs: 1500 });
      await sleep(c.settleMs);
      const v = await queryVisible();
      const items = [];
      if (v?.ok !== false && Array.isArray(v?.clusters)) {
        /**
         * **先挑"有意义的"，再按距离**。
         *
         * 一整块地板/墙/天花板（几百格）永远比一棵树近，按距离排就全是"石头"。
         * 所以：树/水/箱子/门这类优先；大块（> `maxBulk`）的不报 —— 那是地形本身，
         * 模型看一眼图就知道自己在屋里，不需要用"石头×356"占掉两个名额。
         */
        const ranked = [...v.clusters]
          .filter((cl) => INTEREST.has(cl.group) || cl.count <= c.maxBulk)
          .sort((x, y) => {
            const ix = INTEREST.has(x.group) ? 0 : 1;
            const iy = INTEREST.has(y.group) ? 0 : 1;
            if (ix !== iy) return ix - iy;
            return Number(x.nearest?.dist ?? 99) - Number(y.nearest?.dist ?? 99);
          });
        for (const cl of ranked.slice(0, c.maxPerSector)) {
          items.push({
            group: cl.group,
            name: GROUP_CN[cl.group] ?? cl.group,
            dist: +Number(cl.nearest?.dist ?? 0).toFixed(1),
            count: cl.count,
            blocks: cl.blocks,
            /** 竖直范围：树"往上还有几格"要靠它，光报格数不知道上下 */
            h: cl.h ?? null,
            yMin: cl.yMin ?? null,
            yMax: cl.yMax ?? null,
          });
        }
      }
      /**
       * **抬头再看一眼**（2026-12-05 用户指出的："扫描不看上下，砍树不知道头顶还有没有"）。
       *
       * 原来 4 档全是 `pitch: 0`，等于**只扫了齐腰那一圈**：树干高于视线的那几格
       * 永远不在视锥里，于是"这棵树还剩几格"只能靠挖一手猜一手。
       *
       * 现在每个方位补一档抬头：只在"这一档没看到值得走的东西"或者"看到了树"时才补
       * （树是唯一会往上长的目标，屋里/院子里别的情况不必多扫）。
       * 🔴 便宜的原因：`queryVisible` 的方块表是**按位置缓存**的，转个头不重读盘，
       * 只是重新做一次视锥判定（几十毫秒）。
       */
      const worthUp = c.tiltUpDeg > 0 && (items.length === 0 || items.some((it) => /_tree$/.test(it.group)));
      if (worthUp) {
        tilted += 1;
        await run('face', { yaw, pitch: c.tiltUpDeg }, { timeoutMs: 1200 });
        await sleep(Math.min(120, c.settleMs));
        const vu = await queryVisible();
        if (vu?.ok !== false && Array.isArray(vu?.clusters)) {
          for (const cl of vu.clusters) {
            if (!INTEREST.has(cl.group) && cl.count > c.maxBulk) continue;
            const prev = items.find((it) => it.group === cl.group);
            const one = {
              group: cl.group,
              name: GROUP_CN[cl.group] ?? cl.group,
              dist: +Number(cl.nearest?.dist ?? 0).toFixed(1),
              count: cl.count,
              blocks: cl.blocks,
              h: cl.h ?? null, yMin: cl.yMin ?? null, yMax: cl.yMax ?? null,
              up: true,
            };
            /** 同一个 group 只留"格数多的那份"（抬头常能看到整棵树，信息更全） */
            if (!prev) items.push(one);
            else if ((one.count ?? 0) > (prev.count ?? 0)) Object.assign(prev, one);
          }
        }
      }
      sectors.push({ yaw, dir: dirName(yaw), ok: v?.ok !== false, items, reason: v?.reason ?? null });
    }
    // 转回原朝向（顺便把 pitch 也还原）
    await run('face', { yaw: pose0.yaw, pitch: pose0.pitch ?? 0 }, { timeoutMs: 1500 });
    /**
     * **把这一圈记下来**：`chopNearest` / `goTo` 在"视野里没有"时会来查这里，
     * 按记下的绝对方位转过去再找一次。记的是**方位**（不会变），距离会变所以只当参考。
     */
    lastPanorama = {
      at: Date.now(),
      where: where ? { x: where.x, y: where.y, z: where.z } : null,
      /** group → 最"值得去"的那个方位（最近的） */
      targets: sectors.reduce((acc, s) => {
        for (const it of s.items) {
          const prev = acc[it.group];
          if (!prev || it.dist < prev.dist) acc[it.group] = { yaw: s.yaw, dir: s.dir, dist: it.dist };
        }
        return acc;
      }, {}),
    };
    return {
      ok: true, baseYaw: pose0.yaw, baseDir: dirName(pose0.yaw), sectors, tilted, ms: Date.now() - t0,
    };
  }

  /**
   * 全景里记下的方位（同一物种取最近的那次）。
   *
   * 🔴 **两个失效条件，缺一个就会害人**：
   * 1. 超时（>90 s）；
   * 2. **人走开了**（离扫描点 >6 m）—— 真机上栽过：开局在南边扫到"南 6m 有树"，
   *    砍完沿墙走了 12 m，模型还在念"南边 6 米有橡树"然后一次次撞墙。
   *    方位是"当时站在那儿看到的方位"，人一动就没有意义了。
   */
  /**
   * 全景要不要重扫（方案 §E）。
   *
   * 判据是"**人走开了**，不是"过了多久"：站着不动，30 秒前的全景仍然准；
   * 走了 10 m 就不准了（真机上它一路念"南边 6 米有橡树"然后撞墙）。
   */
  async function panoramaStale({ movedM = 8, minAgeMs = 8000, maxAgeMs = 120000 } = {}) {
    if (!lastPanorama) return true;
    const age = Date.now() - lastPanorama.at;
    /** 刚扫过就别再扫（一次 2.7 秒，两个决策挨着的时候没必要） */
    if (age < minAgeMs) return false;
    if (age > maxAgeMs) return true;
    if (!lastPanorama.where || typeof getPos !== 'function') return false;
    const here = await getPos().catch(() => null);
    if (!here) return false;
    return dist2d(here, lastPanorama.where) >= movedM;
  }

  async function panoramaTargetFor(group) {
    if (!lastPanorama) return null;
    if (Date.now() - lastPanorama.at > 90000) return null;
    const t = lastPanorama.targets[group];
    if (!t) return null;
    if (lastPanorama.where && typeof getPos === 'function') {
      const here = await getPos().catch(() => null);
      if (here && dist2d(here, lastPanorama.where) > 6) return null;
    }
    return t;
  }

  return {
    walkUntilBlocked, digThrough, chop, chopNearest, gotoLabel, pickupNear, craft, craftAtTable, openCraftingTable, equip, handleThreat, smelt, placeAndOpen,
    /** 目录里的 id 是 `panorama`（动作层按 id 找函数），实现叫 `scanPanorama` 更好读 */
    panorama: scanPanorama,
    /**
     * **上次全景记的方位**，给策略层用（`actions/policy.mjs` 的 R3）。
     * 返回 `{at, targets:{group:{yaw,dir,dist}}}`；没扫过就是 null。
     */
    knownTargets: () => lastPanorama,
    /** 全景是不是该重扫了（走开 8 m 或超过 20 s） */
    panoramaStale: () => panoramaStale(),
    // 内环/闭环原语：模型看不见它们（不在 actions/minecraft.json 里），只给上面几个用
    walkToward, aimAt, goTo,
  };
}

/**
 * 把 skill 结果翻成**给模型看的一句话**（提示词里说的"结果会告诉你"就是它）。
 *
 * @param {string} id
 * @param {object} r
 */
export function describeSkillResult(id, r) {
  if (id === 'panorama' || id === 'scanPanorama') {
    if (r.reason === 'no_visible') return r.detail ?? '没接视野真值，扫不了全景';
    if (r.reason === 'no_pose') return r.detail ?? '读不到朝向';
    const parts = (r.sectors ?? []).map((s) => {
      if (!s.ok) return `${s.dir} 读不到`;
      if (!s.items.length) return `${s.dir} 空旷`;
      return `${s.dir} ${s.items
        .map((it) => `${it.dist}m ${it.name}${it.count > 1 ? `×${it.count}` : ''}`
          + `${it.h > 2 ? `（高 ${it.h} 格，y${it.yMin}~${it.yMax}）` : ''}`
          + `${it.up ? '〔抬头看到〕' : ''}`)
        .join('、')}`;
    });
    return `转了一圈（我朝${r.baseDir}，${((r.ms ?? 0) / 1000).toFixed(1)} 秒）：${parts.join('｜')}`
      + `${r.tilted ? `（其中 ${r.tilted} 个方位抬过头看过）` : ''}`;
  }
  if (id === 'gotoLabel') {
    if (r.reason === 'no_map') return r.detail ?? '这一局没有地图';
    if (r.reason === 'no_pos') return r.detail ?? '读不到位置';
    if (r.reason === 'bad_label') return r.detail ?? '标号不对';
    if (r.reason === 'unreachable') return `图上那块去不了：${r.detail ?? ''}`;
    if (r.reason === 'detour') {
      const e = r.escalation ?? {};
      return `路上要大改：原来还剩 ${e.oldRemainingM ?? '?'} m，现在要绕 ${e.extraM ?? '?'} m`
        + `（${e.ratio ?? '?'} 倍，转角 ${e.turnDeg ?? '?'}°）。**我停下来等你决定**：`
        + `继续走就再叫一次；换个目标也行。`;
    }
    if (r.reason === 'stuck' || r.ok === false) {
      return `往 ${r.label} 走的路上被挡住了（${r.detail ?? '执行层报 stuck'}）—— 换个标号或者先绕开`;
    }
    if (r.via === 'lookahead-legs') {
      return `走到 ${r.label} 了（分 ${r.legs} 段走，共 ${r.walkedM ?? '?'} m）`;
    }
    return `走到 ${r.label} 了（${r.length} m / ${r.points} 个航点，站位 ${r.stand?.label ?? '?'}`
      + `${r.stand?.moved ? `，从块中心偏了 ${r.stand.moved} m` : ''}）`;
  }
  if (id === 'goTo') {
    if (r.reason === 'not_visible') return r.detail ?? '视野里没有那个东西';
    if (r.reason === 'no_visible') return r.detail ?? '这个驱动没接视野真值';
    if (r.blocked) return `朝它走了 ${r.travelledM ?? 0} m 被挡住（离目标还有 ${r.remaining ?? '?'} m）—— 换条路绕过去`;
    if (r.arrived) return `走到它跟前了（${r.travelledM ?? 0} m，用时 ${((r.ms ?? 0) / 1000).toFixed(1)} 秒，中间没停）`;
    return `走了一段（${r.travelledM ?? 0} m），还没到`;
  }
  if (id === 'walkToward') {
    if (r.blocked) return `走 ${r.travelledM} m 被挡住`;
    if (r.arrived) return `走到了（${r.travelledM} m / ${((r.ms ?? 0) / 1000).toFixed(1)} 秒）`;
    return `走了 ${r.travelledM} m，没到`;
  }
  if (id === 'walkUntilBlocked') {
    if (r.blocked) return `走了 ${(r.ms / 1000).toFixed(1)} 秒后被挡住（画面不再变），停在原地 —— 换方向`;
    return `走了 ${(r.ms / 1000).toFixed(1)} 秒，一路通畅（没撞到东西）`;
  }
  if (id === 'digThrough') {
    if (r.stopped === 'broke') {
      return `挖穿了（${r.truth ? '服务端确认那格已经空了' : '准星那块整个换掉了'}），用了 ${(r.ms / 1000).toFixed(1)} 秒`;
    }
    if (r.stopped === 'no-effect') return `挖了 ${(r.ms / 1000).toFixed(1)} 秒，准星那块一直没变化 —— 挖不动（太硬/太远/没对准）`;
    if (r.stopped === 'timeout') return `挖了 ${(r.ms / 1000).toFixed(1)} 秒还在变化（挖到一半），可以再来一次`;
    if (r.stopped === 'no-hold') return '当前客户端不支持"按住左键"（mod 没打补丁），挖不动';
    return `挖的过程中抓不到画面（${r.stopped}）`;
  }
  if (id === 'chop') {
    if (r.broke > 0) {
      return `砍下 ${r.broke} 格木头（每格：${(r.steps ?? []).join(' → ')}），`
        + `往前走 ${r.movedM} m 捡掉落物`;
    }
    if (r.stopped === 'no-effect') return '一格都没挖动 —— 准星没对着树（或者太远/手边有更硬的东西）';
    if (r.stopped === 'no-hold') return '当前客户端不支持"按住左键"（mod 没打补丁），砍不了树';
    return `砍树失败（${r.stopped ?? '未知'}）`;
  }
  if (id === 'pickupNear') {
    if (r.reason === 'no_item_probe') return r.detail ?? '读不到掉落物（要观测探针）';
    if (r.empty) return r.note ?? '地上没有掉落物';
    if (r.ok) {
      return `捡到了${r.want ? ` ${r.picked} 个 ${r.want}` : ''}`
        + `（走了 ${r.walkedM ?? 0} m、试了 ${r.tries} 次${r.blocked ? '，期间被挡住过' : ''}）`;
    }
    if (r.reason === 'not_picked') {
      return `走到掉落物那儿了，但背包没变（${r.want ?? '物品'}）—— 可能被方块挡住、或者那件东西不是它`;
    }
    return `捡东西没成（${r.reason ?? '未知'}）`;
  }
  if (id === 'chopNearest') {
    if (r.broke > 0) {
      /** 目标可能不是树（挖石头时也是这个动作）—— 按 group 说话，别一律叫"树" */
      const what = /_tree$/.test(String(r.group ?? 'oak_tree')) ? '树' : (r.group === 'stone' ? '石头' : String(r.group ?? '目标'));
      return `看到${r.found ? ` ${r.found.dist} m 外的` : ''}${what}`
        + `${r.found?.h > 2 ? `（整棵 ${r.found.h} 格高，y${r.found.yMin}~${r.found.yMax}）` : ''}，`
        + `${r.walked ? `走 ${r.walked} m、` : ''}抬头对准，砍下 ${r.broke} 格`
        + `${r.treeH > r.broke ? `（这簇大概还剩 ${r.treeH - r.broke} 格，要的话再叫一次）` : ''}`;
    }
    if (r.blocked) return `往树那边走被挡住了（离目标还剩 ${r.remaining ?? '?'} m）—— 绕一下`;
    if (r.reason === 'not_visible') return r.detail ?? '视野里没有树';
    if (r.reason === 'no_visible') return r.detail ?? '这个驱动没接视野真值';
    return `砍树没成（${r.reason ?? r.stopped ?? '未知'}）`;
  }
  return `${id} 完成`;
}

export { clamp };

/**
 * **把 skills 挂到一个 driver 上**（不改队列、不改目录、不改 safety）。
 *
 * `queue` 只会调 `driver.run(id, args)`；所以"闭环动作"最省事的接法就是
 * **在 driver 外面套一层**：认识的 id 自己跑，不认识的透传给真 driver。
 *
 * 为什么不用 `Object.assign`：`driver` 上的 `connected` / `injected` / `logs` 是 getter，
 * 展开会拍平成死值（`runner.js` 里同一条教训）。
 *
 * @param {object} driver
 * @param {ReturnType<typeof createSkills>} skills
 */
export function withSkills(driver, skills) {
  const ids = Object.keys(skills).filter((k) => typeof skills[k] === 'function');
  const wrapped = Object.create(driver);
  wrapped.run = async (id, args = {}, ctx = {}) => {
    if (!ids.includes(id)) return driver.run(id, args, ctx);
    const t0 = Date.now();
    try {
      const r = await skills[id](args ?? {});
      return {
        ...r,
        ok: r?.ok !== false,
        skill: id,
        elapsedMs: Date.now() - t0,
        detail: describeSkillResult(id, r ?? {}),
      };
    } catch (e) {
      return {
        ok: false,
        skill: id,
        reason: 'failed',
        detail: `${id} 抛了：${e?.message ?? e}`,
        elapsedMs: Date.now() - t0,
      };
    }
  };
  /** 目录按 `list()` 过滤动作清单 —— 不把新 id 加进去，模型就看不见它们 */
  wrapped.list = () => [...new Set([...(typeof driver.list === 'function' ? driver.list() : []), ...ids])];
  return wrapped;
}
