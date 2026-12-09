/**
 * visible.test.mjs — **「视野内真值」的纪律：不许透视**。
 *
 * 这块代码读的是存档（上帝视角的数据），所以必须用测试把"只用视野内那部分"钉死：
 * 背后、侧面、**墙后面**、超出范围的，一个都不许出现。
 * 一旦漏一条，AI 就变成"隔着山知道哪有矿"，那是作弊，而且迁移到现实时什么都学不到。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  visibleBlocks, clusterVisible, describeVisible, defaultGroup, dirOf,
} from '../apps/mc-now/world/visible.mjs';

const K = (x, y, z) => `${x},${y},${z}`;

/** 手工造一个"表面方块表"（`loadArea` 的 blocks 就是这个形状） */
function world(list) {
  const m = new Map();
  for (const [x, y, z, name] of list) m.set(K(x, y, z), name);
  return m;
}

const EYE = [0.5, 101.62, 0.5];

test('dirOf：MC 口径 —— yaw 0 朝 +z、yaw 90 朝 −x、pitch 正朝下', () => {
  const [x0, y0, z0] = dirOf(0, 0);
  assert.ok(Math.abs(x0) < 1e-9 && Math.abs(y0) < 1e-9 && Math.abs(z0 - 1) < 1e-9, 'yaw0 应朝 +z');

  const [x1, , z1] = dirOf(90, 0);
  assert.ok(Math.abs(x1 + 1) < 1e-9 && Math.abs(z1) < 1e-9, 'yaw90 应朝 −x');

  const [, y2] = dirOf(0, 30);
  assert.ok(y2 < -0.4, 'pitch 30 应朝下（y 为负）');
});

test('正前方的方块看得见，背后/侧面看不见', () => {
  const blocks = world([
    [0, 100, 5, 'oak_log'],     // 正前 5 m
    [0, 100, -5, 'oak_log'],    // 背后
    [10, 100, 0, 'oak_log'],    // 侧面（yaw 0 时在正右，超过 105° 的半视场）
  ]);
  const vis = visibleBlocks({ blocks, eye: EYE, yaw: 0, pitch: 0, maxDist: 32 });
  const keys = vis.map((v) => `${v.x},${v.y},${v.z}`);

  assert.ok(keys.includes('0,100,5'), '正前方 5 m 应该看得见');
  assert.ok(!keys.includes('0,100,-5'), '背后不该看得见');
  assert.ok(!keys.includes('10,100,0'), '侧后方不该看得见（FOV 105°）');
});

/**
 * 🔴 这条是整块代码的**存在理由**：读存档最危险的就是"墙后面也知道"。
 */
test('墙后面的方块看不见（这是"不透视"的底线）', () => {
  const blocks = world([
    // 一堵 4 格宽的墙，在 z=3
    [0, 100, 3, 'stone'], [1, 100, 3, 'stone'], [-1, 100, 3, 'stone'], [0, 101, 3, 'stone'],
    [0, 102, 3, 'stone'], [1, 101, 3, 'stone'], [-1, 101, 3, 'stone'],
    // 墙后面 z=6 的原木（真值知道它在，但眼睛看不见）
    [0, 100, 6, 'oak_log'],
  ]);
  const vis = visibleBlocks({ blocks, eye: EYE, yaw: 0, pitch: 0, maxDist: 32 });
  const keys = vis.map((v) => `${v.x},${v.y},${v.z}`);

  assert.ok(keys.includes('0,100,3'), '墙本身看得见');
  assert.ok(!keys.includes('0,100,6'), '**墙后面的原木必须看不见**');
});

test('墙旁边没被挡住的那一格看得见（别把遮挡做过头）', () => {
  const blocks = world([
    [0, 100, 3, 'stone'], [0, 101, 3, 'stone'],
    // 墙的右边露出一根原木：x=3 处完全错开
    [3, 100, 6, 'oak_log'],
  ]);
  const vis = visibleBlocks({ blocks, eye: EYE, yaw: 0, pitch: 0, maxDist: 32, fovH: 160 });
  const keys = vis.map((v) => `${v.x},${v.y},${v.z}`);
  assert.ok(keys.includes('3,100,6'), '错开的位置不该被墙挡住');
});

test('超出 maxDist 的不报（近处优先）', () => {
  const blocks = world([[0, 100, 40, 'oak_log']]);
  const vis = visibleBlocks({ blocks, eye: EYE, yaw: 0, pitch: 0, maxDist: 20 });
  assert.equal(vis.length, 0);
});

test('低头看得见脚前的方块，抬头看不见（pitch 参与视锥）', () => {
  const blocks = world([
    [0, 99, 2, 'stone'],    // 脚前近处地面：要低头才看得到
    [0, 106, 2, 'oak_log'], // 高处
  ]);
  const down = visibleBlocks({ blocks, eye: EYE, yaw: 0, pitch: 60, maxDist: 20, fovV: 72 });
  const up = visibleBlocks({ blocks, eye: EYE, yaw: 0, pitch: -60, maxDist: 20, fovV: 72 });
  assert.ok(down.some((v) => v.block === 'stone'), '低头应该看到脚前地面');
  assert.ok(!down.some((v) => v.block === 'oak_log'), '低头不该看到高处');
  assert.ok(up.some((v) => v.block === 'oak_log'), '抬头应该看到高处');
  assert.ok(!up.some((v) => v.block === 'stone'), '抬头不该看到脚前');
});

test('clusterVisible：树干和树叶算同一棵树，最近的格子用来报距离', () => {
  const blocks = world([
    [0, 100, 6, 'oak_log'], [0, 101, 6, 'oak_log'], [0, 102, 6, 'oak_log'],
    [0, 103, 6, 'oak_leaves'], [1, 103, 6, 'oak_leaves'],
  ]);
  const vis = visibleBlocks({ blocks, eye: EYE, yaw: 0, pitch: 0, maxDist: 32, fovH: 160 });
  const cl = clusterVisible(vis);
  assert.equal(cl.length, 1, `应该聚成一个物体，实际 ${JSON.stringify(cl.map((c) => [c.group, c.count]))}`);
  assert.equal(cl[0].group, 'oak_tree');
  assert.equal(cl[0].count, 5);
  assert.ok(cl[0].nearest.dist < 7, `最近点距离应约 6 m，实际 ${cl[0].nearest.dist}`);
});

test('clusterVisible：石头挨着树不算一个物体', () => {
  /**
   * 🔴 两块要**并排**，不能一前一后 —— 前后放的话后面那块会被前面的挡住，
   * `visibleBlocks` 直接就不返回它了（那测的是遮挡，不是聚类）。
   */
  const blocks = world([
    [0, 100, 6, 'oak_log'], [2, 100, 6, 'stone'],
  ]);
  const vis = visibleBlocks({ blocks, eye: EYE, yaw: 0, pitch: 0, maxDist: 32, fovH: 160 });
  assert.equal(vis.length, 2, '两块都该看得见');
  const cl = clusterVisible(vis);
  assert.equal(cl.length, 2, `石头和树必须分开，实际 ${cl.length}`);
});

test('defaultGroup：木头/树叶归一棵树，矿石按种类分', () => {
  assert.equal(defaultGroup('oak_log'), 'oak_tree');
  assert.equal(defaultGroup('oak_leaves'), 'oak_tree');
  assert.equal(defaultGroup('birch_log'), 'birch_tree');
  assert.equal(defaultGroup('coal_ore'), 'coal_ore');
  assert.equal(defaultGroup('deepslate_diamond_ore'), 'deepslate_diamond_ore');
  assert.equal(defaultGroup('stone'), 'stone');
});

test('describeVisible：只说视野里有的，没有就直说', () => {
  const empty = describeVisible([]);
  assert.match(empty, /没有值得注意的东西/);

  /** 给一棵像样的树（≥5 格）：`describeVisible` 默认会滤掉 1~4 格的碎片 */
  const blocks = world([
    [0, 100, 6, 'oak_log'], [0, 101, 6, 'oak_log'], [0, 102, 6, 'oak_log'],
    [0, 103, 6, 'oak_leaves'], [1, 103, 6, 'oak_leaves'], [-1, 103, 6, 'oak_leaves'],
  ]);
  const vis = visibleBlocks({ blocks, eye: EYE, yaw: 0, pitch: 0, maxDist: 32, fovH: 160 });
  const line = describeVisible(clusterVisible(vis, undefined, 1, blocks));
  assert.match(line, /正前方/, `应该报"正前方"，实际「${line}」`);
  assert.match(line, /oak tree/, '应该报出树');
  assert.match(line, /6/, '应该带距离');
});
