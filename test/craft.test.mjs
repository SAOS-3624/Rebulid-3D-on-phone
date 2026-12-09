/**
 * test/craft.test.mjs — 合成的**纯逻辑**部分（槽位换算 + 配方表）。
 *
 * 这些是合成链上唯一"错了不会报错、只会静默点错格子"的地方：
 * 两套槽号（背包界面 vs 工作台界面）、以及配方的形状。
 * 真机跑通不等于换算对 —— 9 个槽里放错一格，产物就变成别的东西（或者没产物）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { uiSlotOf, uiSlotAt, HAND_RECIPES, TABLE_RECIPES } from '../apps/mc-now/actions/skills.js';

test('槽号：玩家背包界面 —— NBT 快捷栏 0~8 → 界面 36~44，主背包不变', () => {
  assert.equal(uiSlotOf(0), 36);
  assert.equal(uiSlotOf(8), 44);
  assert.equal(uiSlotOf(9), 9);
  assert.equal(uiSlotOf(35), 35);
  assert.equal(uiSlotAt(0, 'inventory'), 36);
  assert.equal(uiSlotAt(9, 'inventory'), 9);
});

test('槽号：工作台界面整体挪一格 —— 固定槽位从 5~8 起，快捷栏 37~45', () => {
  // 工作台界面：0=结果、1~9=3×3、10~36=主背包、37~45=快捷栏
  assert.equal(uiSlotAt(0, 'crafting'), 37);
  assert.equal(uiSlotAt(8, 'crafting'), 45);
  assert.equal(uiSlotAt(9, 'crafting'), 10, '主背包第一格在工作台界面是 10');
  assert.equal(uiSlotAt(35, 'crafting'), 36);
});

test('槽号：熔炉界面是**第三套** —— 0=原料 1=燃料 2=产物，背包区从 3 起', () => {
  // 熔炉界面：0=原料、1=燃料、2=产物、3~29=主背包、30~38=快捷栏
  assert.equal(uiSlotAt(0, 'furnace'), 30);
  assert.equal(uiSlotAt(8, 'furnace'), 38);
  assert.equal(uiSlotAt(9, 'furnace'), 3, '主背包第一格在熔炉界面是 3（-6）');
  assert.equal(uiSlotAt(35, 'furnace'), 29);
  /** 三套映射必须互不相同，不然就是抄错了 */
  assert.notEqual(uiSlotAt(9, 'inventory'), uiSlotAt(9, 'furnace'));
  assert.notEqual(uiSlotAt(9, 'crafting'), uiSlotAt(9, 'furnace'));
});

test('配方：木板 1 个原木放 1 格，出 4 个', () => {
  const r = HAND_RECIPES.planks;
  assert.equal(r.out('oak'), 'oak_planks');
  assert.equal(r.outN, 4);
  assert.equal(r.need.length, 1);
  assert.equal(r.need[0].item('oak'), 'oak_log');
  assert.equal(r.need[0].n, 1);
  assert.deepEqual(r.need[0].at, [1]);
});

test('配方：木棍 2 个木板**竖着**放（1 和 3），出 4 个', () => {
  const r = HAND_RECIPES.stick;
  assert.equal(r.out('oak'), 'stick');
  assert.equal(r.outN, 4);
  assert.deepEqual(r.need[0].at, [1, 3], '竖排——放 1、2 会变成别的形状');
  assert.equal(r.need[0].n, 2);
});

test('配方：工作台 4 个木板摆满 2×2', () => {
  const r = HAND_RECIPES.crafting_table;
  assert.equal(r.out('oak'), 'crafting_table');
  assert.deepEqual(r.need[0].at, [1, 2, 3, 4]);
  assert.equal(r.need[0].n, 4);
});

test('配方：木镐 = 3 木板第一行 + 2 木棍第 2/3 行中间（1,2,3 + 5,8）', () => {
  const r = TABLE_RECIPES.pickaxe;
  assert.equal(r.out('oak'), 'wooden_pickaxe', '木制工具叫 wooden_*，没有 oak_pickaxe');
  assert.deepEqual(r.need[0].at, [1, 2, 3]);
  assert.deepEqual(r.need[1].at, [5, 8]);
  assert.equal(r.need[1].item('oak'), 'stick');
});

test('配方：木斧 = 1,2,4 + 5,8；木剑 = 2,5 + 8', () => {
  assert.deepEqual(TABLE_RECIPES.axe.need[0].at, [1, 2, 4]);
  assert.deepEqual(TABLE_RECIPES.axe.need[1].at, [5, 8]);
  assert.deepEqual(TABLE_RECIPES.sword.need[0].at, [2, 5]);
  assert.deepEqual(TABLE_RECIPES.sword.need[1].at, [8]);
  assert.equal(TABLE_RECIPES.axe.out('oak'), 'wooden_axe');
  assert.equal(TABLE_RECIPES.sword.out('oak'), 'wooden_sword');
});

test('配方：所有槽位都落在 3×3 的 1~9 里（写错了会点到护甲/背包）', () => {
  for (const [name, r] of Object.entries(TABLE_RECIPES)) {
    for (const n of r.need) {
      for (const at of n.at) {
        assert.ok(at >= 1 && at <= 9, `${name} 的槽位 ${at} 越界（3×3 是 1~9）`);
      }
    }
  }
  for (const [name, r] of Object.entries(HAND_RECIPES)) {
    for (const n of r.need) {
      for (const at of n.at) {
        assert.ok(at >= 1 && at <= 4, `${name} 的槽位 ${at} 越界（2×2 是 1~4）`);
      }
    }
  }
});

test('熔炼配方：生铁 → 铁锭，200 tick（10 秒）；气体/燃料表覆盖常用料', async () => {
  const { SMELT_RECIPES, FUEL_VALUE } = await import('../apps/mc-now/actions/skills.js');
  assert.equal(SMELT_RECIPES.iron_ingot.from, 'raw_iron');
  assert.equal(SMELT_RECIPES.iron_ingot.out, 'iron_ingot');
  assert.equal(SMELT_RECIPES.iron_ingot.ticks, 200, '200 tick = 10 秒，和游戏里一致');
  assert.ok(FUEL_VALUE.coal >= 8, '一块煤能烧 8 个，低于这个数就是记错了');
  assert.ok(FUEL_VALUE.oak_planks < 2, '木板只能烧 1.5 个');
});

test('配方：熔炉要 8 个圆石围一圈（中间是空的）', () => {
  const r = TABLE_RECIPES.furnace;
  assert.equal(r.out(), 'furnace');
  assert.equal(r.need[0].item(), 'cobblestone');
  assert.equal(r.need[0].n, 8);
  assert.deepEqual(r.need[0].at, [1, 2, 3, 4, 6, 7, 8, 9]);
  assert.ok(!r.need[0].at.includes(5), '中间那格必须是空的');
});

test('配方：铁制三件用铁锭（不是生铁），形状和木制/石制一样', () => {
  assert.equal(TABLE_RECIPES.iron_pickaxe.out(), 'iron_pickaxe');
  assert.equal(TABLE_RECIPES.iron_pickaxe.need[0].item(), 'iron_ingot');
  assert.deepEqual(TABLE_RECIPES.iron_pickaxe.need[0].at, [1, 2, 3]);
  assert.equal(TABLE_RECIPES.iron_axe.out(), 'iron_axe');
  assert.equal(TABLE_RECIPES.iron_sword.out(), 'iron_sword');
});
