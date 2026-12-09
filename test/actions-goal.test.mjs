import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parsePostcondition, evaluatePostcondition, createWorldView, runGoal, GOAL_IMPLS,
} from '../apps/mc-now/actions/goal.js';
import { createCatalog, DEFAULT_DIR } from '../apps/mc-now/actions/catalog.js';
import { createQueue } from '../apps/mc-now/actions/queue.js';
import { createSafety } from '../apps/mc-now/actions/safety.js';
import { createDriver as createDryrun } from '../apps/mc-now/drivers/dryrun.js';
import { resolveParams } from '../packages/core/params.js';

const P = resolveParams({}).values.action;
const FAST = { ...P, retryBackoffMs: 5, cancelGraceMs: 120 };
const catalog = createCatalog({ dir: DEFAULT_DIR, capabilities: ['world', 'input'] });
const acquire = catalog.get('acquire', { kind: 'goal' });

function mkQueue(driver, safetyOpts = {}) {
  const safety = createSafety({ live: false, params: FAST, ...safetyOpts });
  return { queue: createQueue({ driver, safety, params: FAST }), safety };
}

/** 会真的改世界的假 driver：验证"后置条件成立 → ok:true"这条路。 */
function gainDriver(world) {
  return {
    id: 'gain',
    capabilities: ['world', 'input'],
    list: () => null,
    async run(id, args) {
      if (id === 'mine') world.inventory.add(args.block, args.count);
      return { ok: true, detail: 'mined' };
    },
    cancel() {}, pause() {}, resume() {}, dispose() {},
  };
}

test('goal：后置条件解析 —— 五种谓词都认，坏语法报错不抛', () => {
  for (const expr of [
    'inventory.count(item) >= count',
    'distance(player) <= radius',
    'health() >= 6',
    'hunger() >= 4',
    "block_at(1,2,3) == 'stone'",
    'entity_near(zombie, 8) >= 1',
  ]) {
    assert.equal(parsePostcondition(expr).ok, true, expr);
  }
  assert.equal(parsePostcondition('inventory.count(item) = 3').ok, false);
  assert.equal(parsePostcondition('frobnicate(x) > 1').ok, true, '语法合法但谓词未实现，由求值层拒绝');
  assert.equal(parsePostcondition(null).ok, false);
});

test('goal：后置条件求值 —— 参数替换、字符串比较、NaN 不当真', () => {
  const world = createWorldView({
    inventory: { stone: 5 },
    health: 14,
    hunger: 8,
    position: { x: 0, y: 64, z: 0 },
    playerPosition: { x: 3, y: 64, z: 4 },
    blocks: { '1,2,3': 'stone' },
    entities: [{ type: 'zombie', dist: 5 }, { type: 'zombie', dist: 20 }],
  });

  const ok = evaluatePostcondition('inventory.count(item) >= count', { world, args: { item: 'stone', count: 5 } });
  assert.equal(ok.ok, true);
  assert.equal(ok.left, 5);

  const short = evaluatePostcondition('inventory.count(item) >= count', { world, args: { item: 'stone', count: 16 } });
  assert.equal(short.ok, false);
  assert.match(short.detail, /stone.*5.*16/);

  assert.equal(evaluatePostcondition('distance(player) <= radius', { world, args: { radius: 5 } }).ok, true);
  assert.equal(evaluatePostcondition('distance(player) <= radius', { world, args: { radius: 4 } }).ok, false);
  assert.equal(evaluatePostcondition('health() >= 6', { world }).ok, true);
  assert.equal(evaluatePostcondition('hunger() >= 10', { world }).ok, false);
  assert.equal(evaluatePostcondition("block_at(1,2,3) == 'stone'", { world }).ok, true);
  assert.equal(evaluatePostcondition("block_at(1,2,4) == 'stone'", { world }).ok, false);
  assert.equal(evaluatePostcondition('entity_near(zombie, 8) >= 1', { world }).ok, true);
  assert.equal(evaluatePostcondition('entity_near(zombie, 8) >= 2', { world }).ok, false);

  // 没实现的谓词 / 没有世界 → 一律 false（fail closed）
  assert.equal(evaluatePostcondition('frobnicate(x) > 1', { world }).ok, false);
  assert.equal(evaluatePostcondition('inventory.count(item) >= count', { args: { item: 'x', count: 1 } }).ok, false);
});

test('goal：acquire 拿到东西才算成功（后置条件成立）', async () => {
  const world = createWorldView({});
  const { queue } = mkQueue(gainDriver(world));
  const r = await runGoal({ goal: acquire, args: { item: 'stone', count: 16 }, queue, world, catalog });
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'satisfied');
  assert.equal(world.inventory.count('stone'), 16);
  assert.equal(r.steps.length, 1);
  assert.equal(r.steps[0].actionId, 'mine');
});

test('goal：指令发完了但东西没拿到 → postcondition_failed（不谎报成功）', async () => {
  const world = createWorldView({});
  // dryrun 不会改变世界：动作"成功"，但背包还是空的 —— 正是坑 11 的场景
  const { queue } = mkQueue(createDryrun({ out: () => {} }));
  const r = await runGoal({ goal: acquire, args: { item: 'diamond', count: 3 }, queue, world, catalog });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'postcondition_failed');
  assert.match(r.detail, /没做到/);
  assert.equal(r.postcondition.ok, false);
  assert.deepEqual(r.deficit, { item: 'diamond', want: 3, have: 0 });
  assert.equal(r.steps[0].ok, true, '这一步确实"发出去了"');
});

test('goal：一开始就满足 → already_satisfied，一步都不跑', async () => {
  const world = createWorldView({ inventory: { stone: 20 } });
  const { queue } = mkQueue(createDryrun({ out: () => {} }));
  const r = await runGoal({ goal: acquire, args: { item: 'stone', count: 16 }, queue, world, catalog });
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'already_satisfied');
  assert.equal(queue.stats().pushed, 0);
});

test('goal：driver 没有 world 能力 → no_plan，不发注定失败的指令', async () => {
  const world = createWorldView({});
  const inputOnly = createCatalog({ dir: DEFAULT_DIR, capabilities: ['input'] });
  const { queue } = mkQueue(createDryrun({ out: () => {} }));
  const r = await runGoal({
    goal: inputOnly.get('acquire', { kind: 'goal' }),
    args: { item: 'stone', count: 1 },
    queue, world, catalog: inputOnly,
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_plan');
  assert.equal(queue.stats().pushed, 0);
});

test('goal：真实模式下被安全闸拦 → denied（不是 postcondition_failed）', async () => {
  const world = createWorldView({});
  const { queue } = mkQueue(gainDriver(world), { live: true });
  const r = await runGoal({ goal: acquire, args: { item: 'stone', count: 16 }, queue, world, catalog });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'denied');
  assert.equal(world.inventory.count('stone'), 0);
});

test('goal：没有世界视图 → no_world（不假装成功）', async () => {
  const { queue } = mkQueue(createDryrun({ out: () => {} }));
  const r = await runGoal({ goal: acquire, args: { item: 'stone', count: 1 }, queue, catalog });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_world');
});

test('goal：P0 只声明实现了 acquire', () => {
  assert.deepEqual([...GOAL_IMPLS], ['acquire']);
});
