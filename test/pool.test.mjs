/**
 * pool.test.mjs — 动作池的硬约束（方案 §3.5 / §14.8 第 1 条）。
 *
 * 这几条不是在测"功能对不对"，是在测**它会不会把闭环做坏**：
 * busy 排队 → 因果混在一起；pending 不恒为 0 → 上面那条必然破了；
 * say/stop 出图 → 自己喂自己；stop 之后接不了 → 模型被锁死。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createPool } from '../apps/mc-now/actions/pool.js';
import { createQueue } from '../apps/mc-now/actions/queue.js';
import { createSafety } from '../apps/mc-now/actions/safety.js';
import { createCatalog } from '../apps/mc-now/actions/catalog.js';
import { createDriver as createDryrun } from '../apps/mc-now/drivers/dryrun.js';
import { resolveParams } from '../packages/core/params.js';

const P = resolveParams({}).values.action;
const FAST = { ...P, retryBackoffMs: 5, cancelGraceMs: 150, queueMaxDepth: 16 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mk(opts = {}) {
  const out = [];
  const driver = createDryrun({
    out: (l) => out.push(l),
    // say 不占延迟：它是在动作还在跑的时候直发的，测的是"能不能发出去"
    latencyMs: (id) => (id === 'say' ? 0 : (opts.latencyMs ?? 0)),
    actions: null,
  });
  const safety = createSafety({ live: false, params: FAST });
  const queue = createQueue({ driver, safety, params: FAST });
  const catalog = createCatalog({ capabilities: ['input'], allowRisks: ['read', 'move', 'destroy'] });
  const frames = [];
  const pool = createPool({
    queue, driver, safety, catalog,
    params: FAST,
    onStart: (info) => { frames.push(`start:${info.id}`); },
    onEnd: (info) => { frames.push(`end:${info.id}`); return { png: Buffer.from([1]), id: info.id }; },
  });
  return { driver, safety, queue, catalog, pool, frames, out };
}

test('pool：idle 时收动作，并给出首帧/末帧钩子', async () => {
  const { pool, frames } = mk();
  assert.equal(pool.busy(), false);
  const r = await pool.submit('turn', { deg: 45 });
  assert.equal(r.ok, true);
  assert.deepEqual(frames, ['start:turn', 'end:turn']);
  assert.ok(r.sheet?.png, '动作结束必须带一张图');
  assert.equal(pool.pending, 0, 'pending 必须恒为 0');
});

test('pool：busy 时拒掉其它动作（100% 拒，不排队），pending 恒 0', async () => {
  const { pool, queue } = mk({ latencyMs: 120 });
  const p = pool.submit('walk', { m: 3 });
  await sleep(20);
  assert.equal(pool.busy(), true);

  const rejects = [];
  for (let i = 0; i < 5; i += 1) rejects.push(await pool.submit('turn', { deg: 10 }));
  assert.deepEqual(rejects.map((r) => r.reason), Array(5).fill('busy'), 'busy 时必须全部 busy');
  assert.equal(pool.stats().rejected_by_busy, 5);
  assert.equal(queue.pendingCount, 0, '被拒的动作不许进队列');
  assert.equal(pool.stats().pendingBug, 0, 'pending 恒 0 —— 出现就是 bug');

  const done = await p;
  assert.equal(done.ok, true);
  assert.equal(pool.busy(), false);
});

test('pool：busy 时 say 仍能直发（不打断动作、不出图）', async () => {
  const { pool, frames, driver } = mk({ latencyMs: 500 });
  const p = pool.submit('walk', { m: 2 });
  await sleep(20);
  const s = await pool.say('我走两步');
  assert.equal(s.ok, true, 'busy 时 say 必须能发出去（否则死锁）');
  assert.equal(driver.runs.filter((r) => r.actionId === 'say').length, 1);
  // say 不产生 start/end 钩子 —— 它不出图
  assert.deepEqual(frames, ['start:walk']);
  const done = await p;
  assert.equal(done.ok, true, 'say 不许打断正在跑的动作');
  assert.deepEqual(frames, ['start:walk', 'end:walk']);
});

test('pool：stop 清空队列，并且**立刻**能接新动作', async () => {
  const { pool, queue } = mk({ latencyMs: 400 });
  const p = pool.submit('dig', { n: 1 });
  await sleep(30);
  assert.equal(pool.busy(), true);

  const st = await pool.stop();
  assert.equal(st.ok, true);
  assert.equal(pool.busy(), false, 'stop 之后必须立刻 idle');
  assert.equal(queue.pendingCount, 0);
  assert.equal(queue.closed, false, 'stop 不许把队列关掉（关了再也接不了）');

  const r = await pool.submit('turn', { deg: 10 });
  assert.equal(r.ok, true, 'stop 之后立刻能接新动作');

  const cancelled = await p;
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.reason, 'cancelled');
});

test('pool：wait 不经过 pool（它是阻塞，不是动作）', async () => {
  const { pool, driver } = mk();
  const r = await pool.submit('wait', { sec: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'wait_is_hub');
  assert.equal(driver.runs.length, 0, 'wait 永远不许发给 driver');
});

test('pool：unknown action 直接拒，不进队列', async () => {
  const { pool, queue } = mk();
  const r = await pool.submit('fly_to_moon', {});
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unknown_action');
  assert.equal(queue.pendingCount, 0);
});

test('pool：动作失败也要出图（reason=action_failed 的那张）', async () => {
  const out = [];
  const driver = createDryrun({ out: (l) => out.push(l), failOn: ['dig'] });
  const safety = createSafety({ live: false, params: FAST });
  const queue = createQueue({ driver, safety, params: FAST });
  const catalog = createCatalog({ capabilities: ['input'], allowRisks: ['read', 'move', 'destroy'] });
  let ended = null;
  const pool = createPool({
    queue, driver, safety, catalog, params: { ...FAST, retryMax: 0 },
    onEnd: (info) => { ended = info; return { png: Buffer.from([2]) }; },
  });
  const r = await pool.submit('dig', { n: 1 });
  assert.equal(r.ok, false);
  assert.equal(ended.ok, false);
  assert.ok(r.sheet?.png, '失败也要给图 —— 否则 AI 不知道失败成什么样');
});

// ─────────────────────────── scan：独占、不走 driver、不排队

/** 把 scan 装进池子（`run` 自己记录调用次数）。 */
function mkScan(opts = {}) {
  const calls = [];
  const scan = {
    radar: { line: () => '', report: () => ({ text: '【周边】前 5.0', unknown: 0 }), size: 0 },
    run: async (args) => {
      calls.push(args ?? null);
      if (opts.delayMs) await sleep(opts.delayMs);
      if (opts.fail) return { ok: false, reason: 'blocked', detail: '两边都挪不动', ms: 3 };
      return {
        ok: true, ms: 7, points: 812, total: 812, baseline: 0.78, unknown: 5,
        detail: '往右挪了 0.78 格，640×360 上测到 812 个点（图里共 812 个）',
        text: '【周边】前 4.5',
      };
    },
  };
  const base = mk(opts);
  const driverCalls = [];
  const spy = {
    ...base.driver,
    run: (id, a, c) => { driverCalls.push(id); return base.driver.run(id, a, c); },
  };
  // scan 要真的跑起来就得是 execute 模式（simulate 下它只会回一句 dry-run）
  const safety = createSafety({ live: true, capabilities: { injectInput: true }, params: FAST });
  const queue = createQueue({ driver: spy, safety, params: FAST });
  const pool = createPool({
    queue,
    driver: spy,
    safety,
    catalog: base.catalog,
    params: FAST,
    scan,
    onStart: () => {},
    onEnd: () => ({ png: Buffer.from([1]) }),
  });
  return { ...base, pool, calls, driverCalls, queue };
}

test('pool：scan 由池自己跑，不发给 driver、不进队列、照样出图', async () => {
  const { pool, calls, driverCalls } = mkScan();
  const r = await pool.submit('scan', {});
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1, 'scan.run 被调了一次');
  assert.deepEqual(driverCalls, [], 'scan 不许发给 driver（driver 没有这个动作）');
  assert.ok(r.sheet?.png, 'scan 和别的动作一样要出图');
  assert.equal(r.scan?.points, 812, '原始结果要透传出来给 session 用');
});

test('pool：scan 也吃 busy 闸门（不许和别的动作叠在一起）', async () => {
  const { pool } = mkScan({ latencyMs: 80 });
  const p = pool.submit('walk', { m: 2 });
  await sleep(10);
  const r = await pool.submit('scan', {});
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'busy');
  await p;
});

test('pool：scan 失败时 reason 原样透传，不是笼统的 failed', async () => {
  const { pool } = mkScan({ fail: true });
  const r = await pool.submit('scan', {});
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'blocked');
  assert.match(r.detail, /挪不动/);
});

test('pool：没接 scan 就明说 unavailable（不是静默 ok）', async () => {
  const { pool } = mk();
  const r = await pool.submit('scan', {});
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unavailable');
});
