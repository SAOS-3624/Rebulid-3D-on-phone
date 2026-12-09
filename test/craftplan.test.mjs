/**
 * test/craftplan.test.mjs — 合成链规划器（`craftplan.nextCraftStep`）的边界。
 *
 * 这一层是纯函数："背包什么样 → 下一步做什么"。它错的方式都很贵：
 * 多推一步 = 多耗 4 秒 + 多烧一份料（真机就这么把料用光，`craftAtTable` 连报 3 次
 * `missing_ingredient`）。所以这里钉的是**账目**：需求要把"木棍用掉的木板"和
 * "工作台用掉的木板"一起算进去，而且要先加总再减持有量。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CRAFT_TARGETS, nextCraftStep, recipeOf } from '../apps/mc-now/actions/craftplan.mjs';

test('craftplan：木镐要 3 木板 + 2 木棍，配方从 TABLE_RECIPES 查（不另写一份）', () => {
  const r = recipeOf('wooden_pickaxe');
  assert.equal(r?.kind, 'table');
  assert.equal(r.key, 'pickaxe');
  assert.deepEqual(CRAFT_TARGETS, ['wooden_pickaxe', 'wooden_axe', 'wooden_sword']);
  assert.ok(r.recipe.need.some((x) => x.item('oak') === 'oak_planks'));
  assert.ok(r.recipe.need.some((x) => x.item() === 'stick'));
});

test('craftplan：只有原木 ⇒ 先做木板（9 块需求 = 3 镐 + 2 棍 + 4 台）', () => {
  const s = nextCraftStep({ inv: { oak_log: 4 }, target: 'wooden_pickaxe' });
  assert.equal(s.actionId, 'craft');
  assert.equal(s.args.what, 'planks');
  assert.equal(s.args.times, 3, '9 块木板 ÷ 4 = 3 次');
});

test('craftplan：木板已经够了 ⇒ **不许再做木板**（先加总再减持有量）', () => {
  for (const planks of [9, 12, 20]) {
    const s = nextCraftStep({ inv: { oak_log: 4, oak_planks: planks }, target: 'wooden_pickaxe' });
    assert.notEqual(s?.actionId === 'craft' && s.args.what === 'planks', true,
      `已经有 ${planks} 块木板，不该再换木板`);
  }
});

test('craftplan：木板够但没木棍 ⇒ 做木棍；木棍够了 ⇒ 做工作台', () => {
  const stick = nextCraftStep({ inv: { oak_planks: 12 }, target: 'wooden_pickaxe' });
  assert.equal(stick.args.what, 'stick');

  const table = nextCraftStep({ inv: { oak_planks: 9, stick: 4 }, target: 'wooden_pickaxe' });
  assert.equal(table.args.what, 'crafting_table');
});

test('craftplan：木棍只缺 1 根也别重做 4 根的那一批以外的东西', () => {
  const s = nextCraftStep({ inv: { oak_planks: 9, stick: 1 }, target: 'wooden_pickaxe' });
  assert.equal(s.args.what, 'stick');
  assert.equal(s.args.times, 1);
});

test('craftplan：料齐了 ⇒ 上工作台（最后一步）', () => {
  const s = nextCraftStep({
    inv: { oak_planks: 3, stick: 2, crafting_table: 1 }, target: 'wooden_pickaxe',
  });
  assert.equal(s.actionId, 'craftAtTable');
  assert.equal(s.args.what, 'pickaxe');
  assert.equal(s.step, 4);
});

test('craftplan：已经有成品 ⇒ null（收工由 checkTaskDone 管）', () => {
  assert.equal(nextCraftStep({ inv: { wooden_pickaxe: 1 }, target: 'wooden_pickaxe' }), null);
});

test('craftplan：材料不够就 null，**不许硬凑**（3 木板 + 4 棍做不出工作台）', () => {
  assert.equal(nextCraftStep({ inv: { oak_planks: 3, stick: 4 }, target: 'wooden_pickaxe' }), null);
  assert.equal(nextCraftStep({ inv: {}, target: 'wooden_pickaxe' }), null);
});

test('craftplan：只有 1 个原木也照做（有进展就行，下一步自然会 null）', () => {
  const s = nextCraftStep({ inv: { oak_log: 1 }, target: 'wooden_pickaxe' });
  assert.equal(s.args.times, 1);
  /**
   * 换完 4 块木板、原木也没了：木板只够做木棍，**做不出工作台**（要 4 块）
   * ⇒ 老实返回 null 交回模型，而不是继续空转。
   */
  assert.equal(nextCraftStep({ inv: { oak_planks: 4, stick: 0, oak_log: 0 }, target: 'wooden_pickaxe' }), null);
});

test('craftplan：木斧/木剑按各自配方算（斧 3 木板、剑 2 木板）', () => {
  const axe = nextCraftStep({ inv: { oak_log: 4 }, target: 'wooden_axe' });
  const sword = nextCraftStep({ inv: { oak_log: 4 }, target: 'wooden_sword' });
  assert.equal(axe.args.times, 3, '斧：3 + 2 + 4 = 9 块 → 3 次');
  assert.equal(sword.args.times, 2, '剑：2 + 2(1 根棍也要 2 块) + 4 = 8 块 → 2 次');
});

test('craftplan：不认识的目标 ⇒ null（石/铁要先去挖、去烧，不归这层管）', () => {
  for (const t of ['diamond', 'stone_pickaxe', 'iron_pickaxe', undefined, null]) {
    assert.equal(nextCraftStep({ inv: { oak_log: 8, cobblestone: 8 }, target: t }), null, `不该规划 ${t}`);
  }
});

test('craftplan：缺参/空背包也不许抛', () => {
  assert.equal(nextCraftStep(), null);
  assert.equal(nextCraftStep({ inv: null, target: 'wooden_pickaxe' }), null);
});
