/**
 * test/policy.test.mjs — 策略层（`actions/policy.mjs`）的边界。
 *
 * 这一层的错法很难看：它替模型做决定，判错就是"AI 自己跑去砍不该砍的东西"。
 * 所以这里钉的不是"聪明"，是**不越界**：
 * - 没有任务 / 任务读不懂 ⇒ 一律 `null`（回去问模型）
 * - 做完了 ⇒ `null`（收工是 `main.checkTaskDone` 的事，不许在这里抢）
 * - 连续接管 3 次 ⇒ `null`（防止一套死规则把一轮耗死）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { autoPolicy, wantedFromTaskDone, ITEM_TO_GROUP } from '../apps/mc-now/actions/policy.mjs';

const tree = (dist, group = 'oak_tree') => ({ group, count: 4, nearest: { x: 0, y: 100, z: 6, dist } });

test('policy：没有 task-done ⇒ 不接管（连想都不想）', () => {
  assert.equal(autoPolicy({ event: { kind: 'idle' }, state: { inv: {} }, clusters: [tree(2)] }), null);
});

test('policy：task-done 写得看不懂 ⇒ 不接管（fail closed，不许猜）', () => {
  for (const expr of [
    'inventory.count(oak_log) > 1',      // 只认 >=
    'distance(player) <= 4',             // 不是背包
    'inventory.count(diamond) >= 1',     // 打通不了（表里没有）
    'inventory.count(oak_log) >= 0',     // 要 0 个 = 没意义
  ]) {
    const got = autoPolicy({
      event: { kind: 'idle', taskDone: expr },
      state: { inv: {} }, clusters: [tree(2)],
    });
    assert.equal(got, null, `不该接管：${expr}`);
  }
});

test('policy：已经够了 ⇒ 不接管（收工不归它管）', () => {
  const got = autoPolicy({
    event: { kind: 'idle', taskDone: 'inventory.count(oak_log) >= 2' },
    state: { inv: { oak_log: 2 } }, clusters: [tree(1.5)],
  });
  assert.equal(got, null);
});

test('policy R2：目标在 4.5 m 内 ⇒ 直接 chopNearest，blocks 按还差几个算', () => {
  const got = autoPolicy({
    event: { kind: 'action', taskDone: 'inventory.count(oak_log) >= 3' },
    state: { inv: { oak_log: 1 } }, clusters: [tree(3.2)],
  });
  assert.equal(got?.actionId, 'chopNearest');
  assert.equal(got.args.group, 'oak_tree');
  assertEqualsBlocks(got.args.blocks, 2);
  assert.equal(got.by, 'policy');
});

test('policy R2：4.5 m 外不算"够得着"（交互距离是硬线）', () => {
  const got = autoPolicy({
    event: { kind: 'action', taskDone: 'inventory.count(oak_log) >= 1' },
    state: { inv: {} }, clusters: [tree(5.0)],
  });
  // 视野里有但够不着、也没全景 ⇒ 不接管，回去问模型
  assert.equal(got, null);
});

test('policy R3：看不见但有全景方位 ⇒ 仍然交给 chopNearest（它自己会转身）', () => {
  const got = autoPolicy({
    event: { kind: 'action', taskDone: 'inventory.count(birch_log) >= 1' },
    state: { inv: {} },
    clusters: [],
    known: { at: Date.now(), targets: { birch_tree: { yaw: 180, dir: '北', dist: 6 } } },
  });
  assert.equal(got?.actionId, 'chopNearest');
  assert.equal(got.args.group, 'birch_tree');
});

test('policy R4：什么都不知道 + 空闲 ⇒ 转一圈；刚扫过就不扫', () => {
  const idle = { kind: 'idle', action: 'idle_wake', taskDone: 'inventory.count(oak_log) >= 1' };
  const fresh = autoPolicy({ event: idle, state: { inv: {} }, clusters: [] });
  assert.equal(fresh?.actionId, 'panorama');

  const justScanned = autoPolicy({
    event: idle, state: { inv: {} }, clusters: [],
    known: { at: Date.now() - 1000, targets: {} },
  });
  assert.equal(justScanned, null, '8 秒内刚扫过，别再转');
});

test('policy R4 只在空闲时做：动作刚做完不乱转（掉落物还在脚下）', () => {
  const got = autoPolicy({
    event: { kind: 'action', taskDone: 'inventory.count(oak_log) >= 1' },
    state: { inv: {} }, clusters: [],
  });
  assert.equal(got, null);
});

test('policy：连续接管 3 次就交回模型', () => {
  const ctx = {
    event: { kind: 'action', taskDone: 'inventory.count(oak_log) >= 4' },
    state: { inv: {} }, clusters: [tree(2)],
  };
  assert.ok(autoPolicy({ ...ctx, streak: 2 }), '第 3 次还接管');
  assert.equal(autoPolicy({ ...ctx, streak: 3 }), null, '第 4 次交回模型');
});

test('policy：参数缺失/类型不对也不许抛', () => {
  assert.equal(autoPolicy(), null);
  assert.equal(autoPolicy({ event: { taskDone: 'inventory.count(oak_log) >= 1' } }), null);
  assert.equal(autoPolicy({
    event: { taskDone: 'inventory.count(oak_log) >= 1' }, state: null, clusters: 'nope',
  }), null);
});

test('policy：物品→物种表是白的，别拿猜的顶上', () => {
  assert.equal(wantedFromTaskDone('inventory.count(oak_log) >= 2')?.group, 'oak_tree');
  assert.equal(wantedFromTaskDone('inventory.count(cobblestone) >= 3')?.group, 'stone', '挖矿也走同一条策略');
  assert.equal(ITEM_TO_GROUP.diamond, undefined, '没写的物品不许瞎猜（diamond 要先挖 diamond_ore 再合成）');
  /**
   * 表里每一项都得"**掉落物 → 方块**"对得上（不是按名字前缀猜）：
   * 木头 `*_log` → `*_tree`；石头例外 —— `stone` 掉的是 `cobblestone`、
   * `coal_ore` 掉 `coal`。所以这里分两组校验，而不是要求全是 `_log/_tree`。
   */
  const ORES = new Set(['cobblestone', 'coal', 'raw_iron', 'cobbled_deepslate']);
  for (const [item, group] of Object.entries(ITEM_TO_GROUP)) {
    if (ORES.has(item)) {
      assert.ok(!/_tree$/.test(group), `${item} 不该映射到树`);
      continue;
    }
    assert.match(item, /_log$/, `${item} 不是木头`);
    assert.match(group, /_tree$/, `${group} 不是树`);
  }
});

/* ───────────────────────── R1：地上有货就先捡 ───────────────────────── */

const task1 = { kind: 'action', taskDone: 'inventory.count(oak_log) >= 3' };

test('policy R1：地上有任务要的东西 ⇒ 先捡（不看视野里有没有树）', () => {
  const got = autoPolicy({
    event: { ...task1, items: { id: 'oak_log', dist: 5.2 } },
    state: { inv: {} }, clusters: [tree(2)],
  });
  assert.equal(got?.actionId, 'pickupNear', '捡优先于砍');
  assert.equal(got.args.want, 'oak_log');
  assert.equal(got.by, 'policy');
});

test('policy R1：地上是别的东西 ⇒ 不捡（任务要 oak_log，地上是泥土）', () => {
  const got = autoPolicy({
    event: { ...task1, items: { id: 'dirt', dist: 1.2 } },
    state: { inv: {} }, clusters: [tree(2)],
  });
  assert.equal(got?.actionId, 'chopNearest', '还是去砍树，别去捡泥土');
});

test('policy R1：太远（>10 m）就不为它专门跑一趟', () => {
  const got = autoPolicy({
    event: { ...task1, items: { id: 'oak_log', dist: 14 } },
    state: { inv: {} }, clusters: [tree(2)],
  });
  assert.equal(got?.actionId, 'chopNearest');
});

test('policy R1：捡这一手刚连败过 ⇒ 不再出（换别的招）', () => {
  const got = autoPolicy({
    event: { ...task1, items: { id: 'oak_log', dist: 3 } },
    state: { inv: {} }, clusters: [tree(2)],
    isBlocked: (id) => id === 'pickupNear',
  });
  assert.notEqual(got?.actionId, 'pickupNear');
});

test('policy R1：没配任务时只顺手捡 4.5 m 内的', () => {
  const near = autoPolicy({ event: { kind: 'idle', items: { id: 'oak_log', dist: 3 } }, state: { inv: {} } });
  assert.equal(near?.actionId, 'pickupNear', '脚边的顺手捡');
  const far = autoPolicy({ event: { kind: 'idle', items: { id: 'oak_log', dist: 9 } }, state: { inv: {} } });
  assert.equal(far, null, '9 m 外的不为它专门跑');
});

function assertEqualsBlocks(actual, expected) {
  assert.equal(actual, Math.min(Math.max(expected, 1), 4));
}
