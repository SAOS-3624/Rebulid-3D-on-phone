/**
 * actions/policy.mjs — **代码先试一把**：在"该干什么已经确定"的时候，不问模型。
 *
 * ## 为什么要有这一层
 *
 * 真机一轮 75 秒要问 13~14 次模型、花 42~46 k 入 token，其中**一半以上没让 AI 前进一步**：
 *
 * | 浪费 | 真机证据 |
 * |---|---|
 * | 静止时被 `idle_wake` 叫醒，想半天还是 `turn` | 一轮里 35~46 秒什么都不发生 |
 * | 任务明明没做完，砍完一刀就不再砍 | 木头 +1 之后原地念 40 秒 |
 * | 目标不在视野里也不转身，硬叫 `goTo` 撞 12 次 | `goTo chest` ×12 全 not_visible |
 *
 * 这三件事的答案**代码都知道**（背包几个、目标在不在 4.5 m 内、全景记的方位），
 * 没有一件需要"看懂画面"。所以拿回来。
 *
 * ## 这条层的边界（很重要，别越界）
 *
 * - **纯函数**：不读盘、不发网络、不 await。给同样的输入必须给同样的输出 —— 能单测。
 * - **只在"下一步唯一合理"时才接管**：任务要木头、木头就在 4.5 m 内 ⇒ 就是砍它，没有第二种选择。
 * - **没主意就返回 `null`**，原路去问模型。**默认路径不变**（`--no-auto` 可整体关掉）。
 * - **不接管"新情况"**：怪出现、掉血、画面冒出新东西 —— 那些必须模型判断。
 * - **连续接管 3 次还没推进**（`ctx.streak >= 3`）⇒ 自动交回模型，防止一套死规则把轮次耗死。
 */

import { CRAFT_TARGETS, nextCraftStep } from './craftplan.mjs';

/**
 * 物品 → 视野真值里的物种名。
 *
 * 只有"砍下来自动进背包的方块"才在这里。写死一张表，**不猜**：
 * 猜错会变成"去砍一个不存在的东西"，比不接管更糟。
 */
export const ITEM_TO_GROUP = Object.freeze({
  oak_log: 'oak_tree',
  birch_log: 'birch_tree',
  spruce_log: 'spruce_tree',
  jungle_log: 'jungle_tree',
  acacia_log: 'acacia_tree',
  dark_oak_log: 'dark_oak_tree',
  cherry_log: 'cherry_tree',
  mangrove_log: 'mangrove_tree',
  /**
   * **挖矿**：任务写 `inventory.count(cobblestone) >= 3` 时，这里反查到 `stone` 这一簇。
   * 掉落物名和方块名不一样（stone → cobblestone、coal_ore → coal），别按前缀猜。
   */
  cobblestone: 'stone',
  coal: 'coal_ore',
  raw_iron: 'iron_ore',
  cobbled_deepslate: 'deepslate',
});

/** 任务里最多一次砍几格（别为了凑数把整棵树刨了） */
const MAX_BLOCKS_PER_CHOP = 4;
/** 交互距离：4.5 m 之外按左键一格也挖不动（见 state.mjs 的 REACH_M） */
const REACH_M = 4.5;
/** 连续接管上限：超了就交回模型 */
const MAX_STREAK = 3;
/**
 * 连续几手"世界没变化"就收手（背包不涨）。
 * 比"动作失败"更可靠：`chopNearest` 在掏空的树上会"成功返回、砍下 0 格"。
 */
const MAX_STALL = 3;

/**
 * 从 `--task-done` 的表达式里读出"要什么物品、要几个"。
 *
 * 只认一种形状：`inventory.count(<item>) >= <数字>` —— 也就是 `--task-done` 唯一推荐写法。
 * 别的形状一律返回 `null`（**不接管**），因为读不出意图就不该替模型做主。
 *
 * @param {string|null} expr
 * @returns {{item:string, count:number, group:string}|null}
 */
export function wantedFromTaskDone(expr) {
  if (typeof expr !== 'string') return null;
  const m = /^\s*inventory\.count\(\s*([A-Za-z0-9_:]+)\s*\)\s*>=\s*(\d+)\s*$/.exec(expr);
  if (!m) return null;
  const item = m[1].replace(/^minecraft:/, '');
  const count = Number(m[2]);
  const group = ITEM_TO_GROUP[item];
  if (!group || !Number.isFinite(count) || count <= 0) return null;
  return { item, count, group };
}

/** 背包里现在有几个（`state.inv` 是观测探针写的真值；读不到就当 0） */
function haveCount(state, item) {
  const v = Number(state?.inv?.[item]);
  return Number.isFinite(v) ? v : 0;
}

/**
 * 视野真值里最近的那个同类目标。
 * 只认 `nearest.dist` 是数字的 cluster —— 缺字段的当"没有"，别拿 undefined 去比大小。
 */
function nearestCluster(clusters, group) {
  if (!Array.isArray(clusters)) return null;
  let best = null;
  for (const c of clusters) {
    if (c?.group !== group) continue;
    const d = Number(c?.nearest?.dist);
    if (!Number.isFinite(d)) continue;
    if (!best || d < best.dist) best = { dist: d, count: c.count ?? 1 };
  }
  return best;
}

/**
 * 从 `--task-done` 里读出**任意**物品名（`inventory.count(X) >= n` → X）。
 *
 * 和 `wantedFromTaskDone` 的区别：那个只认"能直接从树上砍下来的东西"（还要查 `ITEM_TO_GROUP`），
 * 这个是给合成链用的 —— `wooden_pickaxe` 不是砍出来的，是从工作台上做出来的。
 */
export function targetItemOf(expr) {
  const m = /^\s*inventory\.count\(\s*([A-Za-z0-9_:]+)\s*\)\s*>=\s*(\d+)\s*$/.exec(String(expr ?? ''));
  return m ? m[1].replace(/^minecraft:/, '') : null;
}

/**
 * **拿主意**。返回 `null` = 我去问模型。
 *
 * @param {object} ctx
 * @param {object} ctx.event        当前事件（`events.jsonl` 那条 + `enrich` 补的字段）
 * @param {object} [ctx.state]      观测探针的最后一拍（含 `inv` / `pos`）
 * @param {Array}  [ctx.clusters]   视野真值的 cluster 数组
 * @param {object} [ctx.known]      上一次全景（绝对方位）
 * @param {object} [ctx.event.items] 地上最近的掉落物 `{id, dist}`（由 `enrich` 用 RCON 探到）
 * @param {number} [ctx.streak]     连续接管次数
 * @returns {{actionId:string, args:object, by:'policy', saw:string, note:string}|null}
 */
export function autoPolicy(ctx = {}) {
  const {
    event, state, clusters, known, streak = 0, stall = 0,
    isBlocked = () => false, supports = null,
  } = ctx;
  if (!event) return null;

  /**
   * **R0｜有目标点就走过去**（`--goal`）—— 放在 streak/stall **之前**。
   *
   * 为什么不跟其它规则共用熔断：走路是**长动作**，走 20 m 要连推好几次，
   * 而"背包没变"对走路来说本来就成立 —— 拿它当"没进展"会把导航直接掐死。
   * 真机（2026-12-05 出门考场）：柱子在 20 m 外、被墙挡着，全景和视野都看不见它，
   * 模型只能原地转圈撞墙 24 拍；而"往北 20 m、目标是 C1 块"一行代码就能算。
   */
  const g = event.taskGoal;
  const navOk = !supports || supports.includes('gotoLabel');
  if (g && navOk && Number.isFinite(g.x) && Number.isFinite(g.z) && Number(g.dist) > 2.5) {
    const args = g.label ? { label: g.label, pace: 'run' } : { x: g.x, z: g.z, pace: 'run' };
    if (!isBlocked('gotoLabel', args)) {
      return {
        actionId: 'gotoLabel',
        args,
        by: 'policy',
        saw: `代码判的：目标在 ${g.dist} m 外（${g.label ?? `${g.x},${g.z}`}）`,
        note: `policy:R0 走过去（${g.dist} m）`,
      };
    }
  }

  if (streak >= MAX_STREAK) return null; // 接管太多次了，交回模型
  /**
   * **连着几手世界都没变**（背包不动）⇒ 收手，交回模型。
   *
   * 真机（2026-12-05）：树被掏到只剩高处几格，`chopNearest` 每回都"成功、砍下 0 格"，
   * 背包一直是 1 —— 它自报成功，所以"失败拦截"拦不住，只能靠**世界有没有变**来判断。
   */
  if (stall >= MAX_STALL) return null;

  const want = wantedFromTaskDone(event.taskDone);
  /**
   * **R1｜地上有货就先捡**（2026-12-09）。
   *
   * 掉落物是**实体**，`--visible` 读的是方块表 ⇒ 视野真值里永远看不到它。
   * 所以这条以前根本没有入口：`chop` 里靠"往前瞎走 2.5 m"，模型侧更是完全瞎
   * （木头掉在草上，图里分不出来）。现在 `enrich` 每次花 ~2 ms 问一句"最近掉落物是什么、多远"，
   * 这里据此直接派 `pickupNear` —— 判定仍然只看**背包真值**（`pickupNear` 内部就是这么做的）。
   *
   * 触发条件（保守）：
   * - 任务读得懂 ⇒ 只捡**任务要的那个物品**（别捡泥土）；
   * - 任务读不懂 ⇒ 只捡 4 m 内的（顺手捡，不为它专门跑一趟）。
   */
  const it = event.items;
  if (it && Number.isFinite(it.dist) && it.id) {
    const match = want ? it.id === want.item : it.dist <= 4.5;
    if (match && it.dist <= 10) {
      const args = { want: it.id, radius: 10 };
      if (!isBlocked('pickupNear', args)) {
        return {
          actionId: 'pickupNear',
          args,
          by: 'policy',
          saw: `代码判的：地上有 ${it.id}，${it.dist} m 外`,
          note: `policy:R1 捡起来（${it.dist} m）`,
        };
      }
    }
  }
  if (!want) {
    /**
     * **R5｜要的是"做出来的东西"** ⇒ 按合成链一步一步推（2026-12-09）。
     *
     * 「做一把木镐」是五步（原木→木板×3→木棍→工作台→木镐），每一步都要重新算"还差几块"。
     * 真机上模型算不明白这个（会把木板全用去搭工作台，然后卡在没料）。
     * 算不出来（没原木/没料）就返回 `null` 交回模型 —— **不许硬凑**。
     */
    const targetItem = targetItemOf(event.taskDone);
    if (targetItem && CRAFT_TARGETS.includes(targetItem)) {
      const step = nextCraftStep({ inv: state?.inv ?? {}, target: targetItem });
      if (!step) return null;
      if (isBlocked(step.actionId, step.args)) return null;
      return {
        actionId: step.actionId,
        args: step.args,
        by: 'policy',
        saw: `代码算的合成链（第 ${step.step}/${step.steps} 步）：${step.why}`,
        note: `policy:R5 ${step.actionId}（${step.step}/${step.steps}）`,
      };
    }
    return null; // 没有任务、或者任务读不懂 ⇒ 不接管
  }

  const have = haveCount(state, want.item);
  const remaining = want.count - have;
  if (remaining <= 0) return null; // 做完了：收工由 main 的 checkTaskDone 负责，这里不抢

  /**
   * **R2｜目标就在够得着的地方** ⇒ 直接砍，别问。
   *
   * 为什么敢替模型做这个决定：任务要 `oak_log`、视野里 4.5 m 内有 `oak_tree` ——
   * 下一步只有一种合理选择。距离是代码量的真值，不是模型目测的（它永远估不准）。
   */
  const near = nearestCluster(clusters, want.group);
  if (near && near.dist <= REACH_M) {
    const args = { group: want.group, blocks: Math.min(Math.max(remaining, 1), MAX_BLOCKS_PER_CHOP) };
    /**
     * 🔴 **刚连败过的招不许再出**。
     *
     * 真机（2026-12-04，加策略层当天）：树其实已经被挖掉/挖空了，`chopNearest` 回 `not_visible`，
     * 而策略层每次都重新算一遍"视野里有树在 3 m 内"（读的是缓存方块表），于是**连推 34 次**，
     * 一次都没成。拦截层能挡住执行，但挡不住"策略层还在原地打算盘" —— 得让它自己换招。
     */
    if (!isBlocked('chopNearest', args)) {
      return {
        actionId: 'chopNearest',
        args,
        by: 'policy',
        saw: `代码判的：${want.group} 在 ${near.dist.toFixed(1)} m 内，还差 ${remaining} 个 ${want.item}`,
        note: `policy:R2 够得着直接砍（${near.dist.toFixed(1)} m，差 ${remaining}）`,
      };
    }
  }

  /**
   * **R3｜看不见，但刚才转圈记过它在哪** ⇒ 让它去砍（`chopNearest` 内部会先按方位转过去）。
   *
   * 这条治的是真机上的 `goTo` 连败：模型拿着"南 6 m 有树"直接撞 12 次，
   * 因为它不知道"那棵树不在我当前视锥里"这件事要先转身。
   */
  const t = known?.targets?.[want.group];
  if (t && Number.isFinite(t.yaw)) {
    const args = { group: want.group, blocks: Math.min(Math.max(remaining, 1), MAX_BLOCKS_PER_CHOP) };
    if (!isBlocked('chopNearest', args)) {
      return {
        actionId: 'chopNearest',
        args,
        by: 'policy',
        saw: `代码判的：视野里没有 ${want.group}，但全景记着它在${t.dir ?? '某个方位'}（${t.dist ?? '?'} m）`,
        note: `policy:R3 按全景方位去砍（${t.dir ?? t.yaw}°）`,
      };
    }
  }

  /**
   * **R4｜什么都不知道** ⇒ 原地转一圈（2.7 秒、0 token），比问一次模型便宜 3000 倍。
   *
   * 只在"空闲唤醒"上做：动作刚做完的那一拍不做（那时画面里通常已经有信息了，
   * 而且刚做完动作就转圈会把"掉落物在脚下"这类信息甩出视野）。
   */
  const idle = event?.kind === 'idle' || event?.action === 'idle_wake';
  const scannedRecently = known?.at && Date.now() - known.at < 20000;
  /** 砍这一手刚被拦过 = 手上的"树在哪"已经不可信了，值得重扫一次（哪怕不是空闲事件） */
  const chopBlocked = isBlocked('chopNearest', {
    group: want.group,
    blocks: Math.min(Math.max(remaining, 1), MAX_BLOCKS_PER_CHOP),
  });
  if ((idle || chopBlocked) && !scannedRecently) {
    return {
      actionId: 'panorama',
      args: {},
      by: 'policy',
      saw: `代码判的：不知道 ${want.group} 在哪，先转一圈`,
      note: chopBlocked ? 'policy:R4 砍不动了 ⇒ 重扫' : 'policy:R4 空旷 ⇒ 全景',
    };
  }

  return null;
}
