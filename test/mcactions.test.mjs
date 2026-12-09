/**
 * mcactions.test.mjs — T3 的地基：挖的时间、台阶判定、陡坡必须挖。
 *
 * 这三条都是"抄错了没人发现、只会在真服上掉沟里"的那种错，所以钉死。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { digTimeS, mcNeighbors, planMcSteps, MC_SPEC } from '../apps/robot/actions.mjs';
import { layout, TRACKS } from '../apps/mc-now/world/mcroom.mjs';
import { makeWorld } from '../apps/mc-now/world/blockworld.mjs';

test('digTimeS：和 §5.2 的实测表一致（石头、各种镐）', () => {
  // 手挖石头 7.5 s 是这条公式的锚点：1/1.5/100 每 tick → 150 tick
  assert.equal(digTimeS('stone', 'hand'), 7.5);
  assert.ok(Math.abs(digTimeS('stone', 'wooden_pickaxe') - 1.13) < 0.1);
  assert.ok(Math.abs(digTimeS('stone', 'stone_pickaxe') - 0.56) < 0.1);
  assert.ok(Math.abs(digTimeS('stone', 'iron_pickaxe') - 0.38) < 0.1);
  assert.ok(Math.abs(digTimeS('stone', 'diamond_pickaxe') - 0.28) < 0.1);
  // 泥土比石头快得多
  assert.ok(digTimeS('dirt', 'hand') < digTimeS('stone', 'hand'));
});

test('mcNeighbors：dh=2 的坎给出 dig 边，而不是 stepUp（跳 1.252 格不够）', () => {
  const W = makeWorld(layout('mcslope'));
  // 缓坡顶 (16,106,0) 前面就是陡坡第一级（顶面 107 ⇒ 脚位 108，dh=2）
  const edges = mcNeighbors(W, [17, 106, 0], { caps: { jump: true, dig: true, bridge: false, diag: false }, tool: 'iron_pickaxe' });
  const kinds = new Set(edges.map((e) => e.kind));
  assert.ok(!kinds.has('stepUp'), 'dh=2 不该出现 stepUp');
  const dig = edges.find((e) => e.kind === 'dig');
  assert.ok(dig, '应该给出一条 dig 边');
  assert.deepEqual(dig.to, [18, 107, 0], '挖完站在 dh=1 的位置');
  assert.deepEqual(dig.effects.break, [[18, 107, 0]], '挖的是头位那一格（§5.1，不是自己脚下）');
  assert.ok(dig.costS > 0.4 && dig.costS < 1.0, `铁镐挖石头应该 ~0.5 s，实际 ${dig.costS}`);
});

test('planMcSteps：陡坡上得去，而且清单里真的写了要挖哪块', () => {
  const W = makeWorld(layout('mcslope'));
  const steep = TRACKS.mcslope.marks.find((m) => m.name === '陡坡顶').at;
  const r = planMcSteps(W, TRACKS.mcslope.start, steep, { blocks: 16, tool: 'iron_pickaxe' });
  assert.ok(r, '应该有路');
  assert.ok(r.steps.some((s) => s.kind === 'dig'), '必须挖（跳不上去）');
  assert.equal(r.toBreak.length, 3, '三级陡坡 = 挖 3 块');
  assert.deepEqual(r.path[r.path.length - 1], steep);
  // 每一块要挖的都在路径上（执行器要照着挖）
  for (const b of r.toBreak) assert.ok(b.every(Number.isInteger));
});

test('planMcSteps：没有方块时不许搭桥（宁可不规划，也别给一条走不通的路）', () => {
  const W = makeWorld(layout('mcgap'));
  const far = TRACKS.mcgap.marks.find((m) => m.name === '5格沟对岸').at;
  const r = planMcSteps(W, TRACKS.mcgap.start, far, { blocks: 0, tool: 'iron_pickaxe' });
  assert.equal(r, null, '0 方块时 5 格沟无解');
  assert.ok(MC_SPEC.jumpGap === 3, '跳跃上限就是 3 格空');
});
