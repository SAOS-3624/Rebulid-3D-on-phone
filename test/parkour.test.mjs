/**
 * parkour.test.mjs — 把 T0 的验收钉死：三条测试道的"只有某一级腿脚能过"是真的。
 *
 * 为什么要单测：这些场景是 T3/T4 的**唯一裁判**。以后谁改了 `mcroom.mjs` 的方块、
 * 或者改了普查的动作条件，"陡坡只有挖能上"这件事会**静默失效**——
 * 到时候 T4 在真服上测试通过，其实什么都没测到。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { layout, TRACKS, expandFills } from '../apps/mc-now/world/mcroom.mjs';
// 🔴 别从 `tools/` 里 import：工具文件顶层就是 CLI，import 会顺手跑一遍普查、写 out/*.json
//    （测试里混进副作用，还没法只跑你点的那一条）。库都在 `mc/` 下。
import { makeWorld, standableCells } from '../apps/mc-now/world/blockworld.mjs';
import { reach, CAPS } from '../apps/robot/reach.mjs';

const K = (x, y, z) => `${x},${y},${z}`;
const track = (name) => makeWorld(layout(name));

test('三条道的起点与里程碑都可站', () => {
  for (const name of ['mcslope', 'mcgap', 'mcpillar']) {
    const W = track(name);
    const { start, marks } = TRACKS[name];
    assert.ok(W.standable(...start), `${name} 起点不可站：${start}`);
    for (const m of marks) assert.ok(W.standable(...m.at), `${name} 里程碑「${m.name}」不可站：${m.at}`);
  }
});

test('场景是确定性的（同一个种子 → 同一张图）', () => {
  for (const name of ['mcslope', 'mcgap', 'mcpillar']) {
    const a = expandFills(layout(name), 20261201).blocks;
    const b = expandFills(layout(name), 20261201).blocks;
    assert.equal(a.size, b.size, `${name} 方块数不一致`);
    for (const [k, v] of a) assert.equal(b.get(k), v, `${name} 方块 ${k} 不一致`);
  }
});

test('mcslope：缓坡 L0 能上，陡坡 L0/L1/L4 都上不去、只有挖能上', () => {
  const W = track('mcslope');
  const { start, marks } = TRACKS.mcslope;
  const gentle = K(...marks.find((m) => m.name === '缓坡顶').at);
  const steep = K(...marks.find((m) => m.name === '陡坡顶').at);

  assert.ok(reach(W, start, CAPS.L0).seen.has(gentle), '缓坡顶 L0 应该能到（dh=1 是自动上台阶）');
  for (const col of ['L0', 'L1', 'L4']) {
    assert.ok(!reach(W, start, CAPS[col]).seen.has(steep), `陡坡顶不应该被 ${col} 到（跳跃高度 1.252 < 2）`);
  }
  assert.ok(reach(W, start, CAPS.L2).seen.has(steep), '陡坡顶必须能被"挖台阶"（L2）到');
});

test('mcgap：3 格沟要冲刺跳，4/5 格沟只能搭桥', () => {
  const W = track('mcgap');
  const { start, marks } = TRACKS.mcgap;
  const at = (n) => K(...marks.find((m) => m.name === n).at);
  const gap3 = at('3格沟对岸');
  const gap4 = at('4格沟对岸');
  const gap5 = at('5格沟对岸');

  assert.ok(!reach(W, start, CAPS.L0).seen.has(gap3), '3 格沟不应该走得过去');
  assert.ok(reach(W, start, CAPS.L1).seen.has(gap3), '3 格沟必须能冲刺跳过去');
  assert.ok(!reach(W, start, CAPS.L1).seen.has(gap4), '4 格沟不冲刺跳（物理上限 3 格空）');
  assert.ok(!reach(W, start, CAPS.L2).seen.has(gap4), '4 格沟挖也没用（对面没有可挖的坎）');
  assert.ok(reach(W, start, CAPS.L3).seen.has(gap4), '4 格沟必须能搭桥过去');
  assert.ok(reach(W, start, CAPS.L3).seen.has(gap5), '5 格沟必须能搭桥过去');
});

test('mcpillar：柱列只有斜跳能过（不含放块时）', () => {
  const W = track('mcpillar');
  const { start, marks } = TRACKS.mcpillar;
  const end = K(...marks.find((m) => m.name === '柱列末').at);
  for (const col of ['L0', 'L1', 'L2']) {
    assert.ok(!reach(W, start, CAPS[col]).seen.has(end), `柱列末不应该被 ${col} 到`);
  }
  assert.ok(reach(W, start, CAPS.L4).seen.has(end), '柱列末必须能被斜跳（L4）到');
});

test('普查的可站格分母不含墙顶（否则覆盖率永远难看）', () => {
  const W = track('mcgap');
  const { zone } = TRACKS.mcgap;
  const cells = standableCells(W, zone);
  const wallTops = cells.filter(([x, y]) => W.blocks.get(K(x, y - 1, 0)) === 'stone_bricks');
  assert.equal(wallTops.length, 0, '墙顶被算进可站格了');
  assert.ok(cells.length > 50, `可站格太少：${cells.length}`);
});
