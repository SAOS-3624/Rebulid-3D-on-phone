/**
 * actions/craftplan.mjs — **"下一步该合成什么"**：把合成链算出来，模型只管执行。
 *
 * ## 为什么需要它
 *
 * `craft`（2×2）和 `craftAtTable`（3×3）都会自己算槽位、自己点格子、做完用背包真值确认 ——
 * 单个动作是可靠的。但"做一把木镐"是**五步**：
 *
 * ```
 * 原木 → 木板 ×3（9 块）→ 木棍 ×1（2 块木板换 4 根，只用 2 根）
 *                        → 工作台 ×1（4 块木板）
 *                        → 工作台合成木镐（3 木板 + 2 木棍）
 * ```
 *
 * 模型做这件事时每次都要自己算"还差几块木板、够不够做工作台" —— 真机上它算不明白
 * （会连做 3 次木板才发现木棍不够，或者把木板全用去做工作台）。
 * 这跟"够不够得着""目标在哪"是同一类问题：**可算的，就不该问模型**。
 *
 * ## 边界（别越）
 *
 * - **纯函数**：给同样的背包/目标必须给同样的下一步 —— 能单测，不读盘不发命令。
 * - **一次只推一步**：动作层一条命令只做一件事，做完重新算（背包是唯一真相）。
 * - **算不出来就返回 `null`**：材料不够、目标不认识 ⇒ 交回模型，**不许硬凑**。
 * - 只覆盖**木头三件**（木镐/木斧/木剑）。石制要先去挖石头、铁制要先熔炼 ——
 *   那是"去哪挖/怎么烧"的问题，不属于这一层。
 */

import { HAND_RECIPES, TABLE_RECIPES } from './skills.js';

/** 这一层认的目标（掉落物 → 成品，都从 `TABLE_RECIPES` 里查，不另写一份配方） */
export const CRAFT_TARGETS = Object.freeze(['wooden_pickaxe', 'wooden_axe', 'wooden_sword']);

/**
 * 目标 → 配方。两套表（手搓 2×2 / 工作台 3×3）都查一遍，**按产出名匹配**。
 * @returns {{kind:'hand'|'table', key:string, recipe:object}|null}
 */
export function recipeOf(target, wood = 'oak') {
  for (const [key, recipe] of Object.entries(HAND_RECIPES)) {
    if (recipe.out(wood) === target) return { kind: 'hand', key, recipe };
  }
  for (const [key, recipe] of Object.entries(TABLE_RECIPES)) {
    if (recipe.out(wood) === target) return { kind: 'table', key, recipe };
  }
  return null;
}

/** 背包里某样东西有几个（读不到当 0） */
const n = (inv, item) => {
  const v = Number(inv?.[item]);
  return Number.isFinite(v) ? v : 0;
};

/**
 * **下一步做什么**。
 *
 * @param {object} o
 * @param {Record<string, number>} o.inv 背包计数（`state.inv`，键是不带 `minecraft:` 的名字）
 * @param {string} o.target 目标物品，例如 `wooden_pickaxe`
 * @param {string} [o.wood='oak']
 * @returns {{actionId:string, args:object, why:string, step:number, steps:number}|null}
 *   `null` = 做完了 / 做不了（材料不够或目标不认识）—— 交回模型
 */
export function nextCraftStep({ inv = {}, target, wood = 'oak' } = {}) {
  /**
   * 🔴 **只规划木头三件**。石制也是"工作台成品"，光判 `kind === 'table'` 会漏进来：
   * `stone_pickaxe` 的第一行是 `cobblestone`，而这条链只会去换木板 —— 于是它会
   * 一份圆石不动、先做 2 次木板（自测当场抓到）。石/铁要先去挖、去烧，不归这层管。
   */
  if (!CRAFT_TARGETS.includes(target)) return null;
  const rec = recipeOf(target, wood);
  if (!rec || rec.kind !== 'table') return null; // 只规划"工作台成品"这条链
  if (n(inv, target) >= 1) return null;          // 已经有了

  const planks = `${wood}_planks`;
  const logs = `${wood}_log`;

  /** 成品需要的木板/木棍数（从配方表读，不硬编码数字） */
  const needPlanks = (rec.recipe.need.find((x) => x.item(wood) === planks)?.n) ?? 0;
  const needSticks = (rec.recipe.need.find((x) => x.item() === 'stick')?.n) ?? 0;

  const havePlanks = n(inv, planks);
  const haveSticks = n(inv, 'stick');
  const haveTable = n(inv, 'crafting_table');
  const haveLogs = n(inv, logs);

  /**
   * 木板的**总需求**要算上"做木棍用掉的"和"做工作台用掉的" —— 这一步最容易漏：
   * 只算成品那 3 块，做到一半就发现木棍没料了（真机就是这么卡住的）。
   * 木棍一次出 4 根，所以按 `ceil(需/4)` 次算原料。
   *
   * 🔴 必须**先加总再减持有量**。第一版写成 `max(0, 3 - 持有) + 木棍用 + 工作台用`，
   * 于是持有 12 块木板时还判"差 6 块"，一直做木板做不完（自测当场抓到）。
   */
  const stickBatches = Math.max(0, Math.ceil((needSticks - haveSticks) / HAND_RECIPES.stick.outN));
  const planksForSticks = stickBatches * 2;           // 木棍：2 块木板 → 4 根
  const planksForTable = haveTable >= 1 ? 0 : 4;      // 工作台：4 块木板
  const planksNeeded = Math.max(0, needPlanks + planksForSticks + planksForTable - havePlanks);

  /** 1) 木板不够：先拿原木换（一次 1 原木 → 4 木板），有多少原木做多少次，别硬凑 */
  if (planksNeeded > 0) {
    const batches = Math.min(Math.ceil(planksNeeded / 4), haveLogs);
    if (batches < 1) return null; // 没原木可用 ⇒ 不是这一层能解决的（得去砍/去捡）
    return {
      actionId: 'craft',
      args: { what: 'planks', wood, times: batches },
      why: `差 ${planksNeeded} 块 ${planks}，用 ${batches} 个 ${logs} 换 ${batches * 4} 块`,
      step: 1, steps: 4,
    };
  }

  /** 2) 木棍不够 */
  if (haveSticks < needSticks) {
    if (havePlanks < stickBatches * 2) return null;
    return {
      actionId: 'craft',
      args: { what: 'stick', wood, times: stickBatches },
      why: `差 ${needSticks - haveSticks} 根木棍，用 ${stickBatches * 2} 块 ${planks} 换 ${stickBatches * 4} 根`,
      step: 2, steps: 4,
    };
  }

  /** 3) 工作台不够 */
  if (haveTable < 1) {
    if (havePlanks < 4) return null;
    return {
      actionId: 'craft',
      args: { what: 'crafting_table', wood, times: 1 },
      why: `做一个工作台（4 块 ${planks}）—— 3×3 的配方只能在工作台上做`,
      step: 3, steps: 4,
    };
  }

  /** 4) 料齐了：上工作台做成品（它会自己把工作台放到脚前、右键打开、摆料、取产物、关界面） */
  if (havePlanks < needPlanks || haveSticks < needSticks) return null;
  return {
    actionId: 'craftAtTable',
    args: { what: rec.key, wood },
    why: `料齐了（${needPlanks} ${planks} + ${needSticks} 木棍）⇒ 上工作台做 ${target}`,
    step: 4, steps: 4,
  };
}
