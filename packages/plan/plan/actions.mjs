/**
 * plan/actions.mjs — **腿脚**：每种身体一份"能走哪些边、每条边多贵"。
 *
 * 为什么要把这件事从 `planner.mjs` 里抽出来：
 * **规划器不该知道"MC"或"小车"这两个词。** 它只做搜索；"怎么走"由 ActionSet 决定。
 * 抽出来之后，同一个规划器换一份 ActionSet 就变成另一种身体能走的路：
 *
 * | ActionSet | 谁用 | 上台阶 | 跳跃 | 挖 | 放 |
 * |---|---|---|---|---|---|
 * | `grid8` | 2.5D 走行图（真机底盘 / SGM 建图） | 0.62 m | ❌ | ❌ | ❌ |
 * | `mc`（T3，在 `mc/actions.mjs`） | 3D 方块世界（MC bot） | 1 格 | ✅ | ✅ | ✅ |
 * | `diffdrive`（T6，在 `robot/real/actions.mjs`） | 真机差速底盘 | 0.15 m | ❌ | ❌ | ❌ |
 *
 * ## 🔴 一条铁律：这里是**纯搬家**，不是重写
 *
 * `grid8ActionSet.neighbors` 是 `planner.mjs::astarWalk` 内层循环的**逐行翻译**，
 * 包括：邻域遍历顺序（dz 外层、dx 内层）、斜走只挡"已知障碍"的那条规则、
 * 代价公式的**运算顺序**。任何一处"顺手优化"都会让浮点结果变一位，
 * `regress` 就红 —— 而 T1 的验收标准正是"三条路逐位一致"。
 *
 * 代价单位是**秒**（§4.2 的口径），但 `grid8` 这一份暂时还是"米"，因为
 * 底盘的秒/米还没标定过。T1 只搬不改数，等 T3 有了 MC 的真实耗时再统一。
 */

/**
 * 8 邻域的可达边。
 *
 * @param {object} wm 走行图 `{nx,nz,cell,x0,z0,walk,floor}`
 * @param {number} cur 当前格索引
 * @param {{maxStep:number,maxDrop:number,wClear:number,clear:Float32Array}} ctx
 * @returns {Array<{to:number,cost:number,kind:string,dh:number,stepLen:number}>}
 */
function grid8Neighbors(wm, cur, ctx) {
  const { nx, nz, walk, floor, cell } = wm;
  const { maxStep, maxDrop, wClear, clear } = ctx;
  const cz = (cur / nx) | 0;
  const cx = cur % nx;
  const out = [];

  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dz) continue;
      const x = cx + dx, z = cz + dz;
      if (x < 0 || z < 0 || x >= nx || z >= nz) continue;
      const nb = z * nx + x;
      if (!walk[nb]) continue;

      // 🔴 斜走只挡**已知障碍**，不挡**未知**：一刀切会把图切碎
      //    （实测 mcroom5 的可走格经常斜着连成一条，中间夹没数据的洞，
      //    带角规则会让 1128 格只剩 1 格可达）。详见 planner.mjs 里的长注释。
      //
      // 🔴 `cornerLevelEps`：**"能站但站不上"的邻格也算挡**。
      //    只有 `!walk` 才算挡的话，"比我高 2 格的墙顶"（MC 里 walk=1）就不算挡，
      //    于是一堵**斜着摆的墙**在网格上是"棱边相接"，规划器会给出"从缝里钻过去"的路，
      //    人一走过去就撞棱边卡死（实测：墙就在眼前，规划器照直穿）。
      //    默认 `Infinity` = 老行为（视觉那边逐位一致的要求，见文件头），
      //    MC 那边传 `cornerLevelEps = maxStep` 打开它。
      if (dx && dz) {
        const o1 = cz * nx + cx + dx, o2 = (cz + dz) * nx + cx;
        const eps = ctx.cornerLevelEps ?? Infinity;
        const blocked = (i) => {
          if (!walk[i]) return floor[i] === floor[i];          // 已知障碍
          if (!Number.isFinite(eps)) return false;             // 老行为
          const f = floor[i];
          return Number.isFinite(f) && Math.abs(f - floor[cur]) > eps;
        };
        if (blocked(o1) || blocked(o2)) continue;
      }

      const dh = floor[nb] - floor[cur];
      if (dh > maxStep || dh < -maxDrop) continue;

      const stepLen = (dx && dz ? Math.SQRT2 : 1) * cell;
      // 净空惩罚：贴墙走代价涨（d 是到最近不可走格的距离）
      const pen = 1 + wClear / Math.max(0.15, clear[nb]);
      out.push({
        to: nb,
        kind: dh > 0 ? 'stepUp' : dh < 0 ? 'drop' : 'walk',
        dh,
        stepLen,
        // ⚠️ 运算顺序保持和旧实现一模一样（浮点逐位一致的前提）
        cost: stepLen * pen + Math.max(0, dh) * 1.5,
      });
    }
  }
  return out;
}

/** 2.5D 走行图那套腿脚（真机底盘 / SGM 建图）。 */
export const grid8ActionSet = {
  id: 'grid8',
  spec: {
    radius: 0.30,      // 身体半径（validateOnGt 用同一个数）
    height: 1.80,
    stepUp: 0.62,      // 能上多高的台阶（底盘：过门槛行、上台不行）
    maxDrop: 1.2,
    jumpUp: 0,
    jumpGap: 0,
    canDig: false,
    canPlace: false,
    /**
     * 巡航速度（米/秒）。**只用于 `Step.costS` 换算成秒，不进 A\* 的代价** ——
     * 底盘的真实巡航速度还没标定过（0.6 是保守值），贸然乘进 A* 会让
     * `regress` 的逐位一致性失效。标定之后（T6）两边再统一。
     */
    speed: 0.6,
  },
  neighbors: grid8Neighbors,
  /** 代价口径：这份腿脚暂时就是"米"，见文件头。 */
  costS(edge) { return edge.cost; },
};
