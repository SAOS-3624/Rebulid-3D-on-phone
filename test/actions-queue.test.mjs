import test from 'node:test';
import assert from 'node:assert/strict';

import { createQueue } from '../apps/mc-now/actions/queue.js';
import { createSafety } from '../apps/mc-now/actions/safety.js';
import { createDriver as createDryrun } from '../apps/mc-now/drivers/dryrun.js';
import { resolveParams } from '../packages/core/params.js';

const P = resolveParams({}).values.action;
const FAST = { ...P, retryBackoffMs: 5, cancelGraceMs: 120, queueMaxDepth: 16 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mk(opts = {}) {
  const out = [];
  const driver = createDryrun({ out: (l) => out.push(l), latencyMs: 0, ...opts.driver });
  const safety = opts.safety ?? createSafety({ live: false, params: FAST });
  const queue = createQueue({ driver, safety, params: { ...FAST, ...opts.params } });
  return { driver, safety, queue, out };
}

test('queue：串行执行，同一时刻只有一个动作在跑', async () => {
  let active = 0;
  let maxActive = 0;
  const order = [];
  const driver = {
    id: 'spy',
    list: () => null,
    async run(id) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(`start:${id}`);
      await sleep(10);
      order.push(`end:${id}`);
      active -= 1;
      return { ok: true, detail: 'ok' };
    },
    cancel() {}, pause() {}, resume() {}, dispose() {},
  };
  const queue = createQueue({ driver, safety: createSafety({ live: false, params: FAST }), params: FAST });

  const all = await Promise.all([
    queue.push({ actionId: 'a', risk: 'read' }),
    queue.push({ actionId: 'b', risk: 'read' }),
    queue.push({ actionId: 'c', risk: 'read' }),
  ]);
  assert.deepEqual(all.map((r) => r.ok), [true, true, true]);
  assert.equal(maxActive, 1, '并发度必须恒为 1');
  assert.deepEqual(order, ['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
  assert.equal(queue.stats().ok, 3);
});

test('queue：超时不重试，直接降级，结果是降级后的动作', async () => {
  const { driver, queue } = mk({ driver: { hangOn: ['mine'] } });
  const r = await queue.push({
    actionId: 'mine',
    args: { block: 'stone', count: 16 },
    risk: 'destroy',
    timeoutMs: 50,
    fallbacks: [{ actionId: 'come', risk: 'move', timeoutMs: 300 }],
  });
  assert.equal(r.ok, true);
  assert.equal(r.actionId, 'come');
  assert.equal(r.fallbackOf, 'mine');
  assert.equal(r.attempts, 2, '主动作 1 次（超时不重试）+ 降级 1 次');
  assert.ok(r.elapsedMs < 1000);
  assert.equal(driver.runs.filter((x) => x.actionId === 'mine').length, 1, '超时不许重试同一个动作');
});

test('queue：失败会重试，重试次数用 retries 控制', async () => {
  const { driver, queue } = mk({ driver: { failOn: ['say'] } });
  const r = await queue.push({ actionId: 'say', args: { text: 'hi' }, risk: 'read', retries: 2 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'failed');
  assert.equal(r.attempts, 3);
  assert.equal(driver.runs.length, 3);
});

test('queue：取消排队中的任务 —— 真摘掉，且后面照常跑', async () => {
  const { driver, queue } = mk({ driver: { latencyMs: 25 } });
  const p1 = queue.push({ actionId: 'say', args: { text: '1' }, risk: 'read' });
  const p2 = queue.push({ actionId: 'say', args: { text: '2' }, risk: 'read' });
  const p3 = queue.push({ actionId: 'say', args: { text: '3' }, risk: 'read' });
  assert.equal(queue.cancel('t2'), true);

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'cancelled');
  assert.equal(r3.ok, true);
  assert.equal(driver.runs.length, 2, '被取消的那个一步都不该跑');
  assert.deepEqual(driver.runs.map((x) => x.args.text), ['1', '3']);
});

test('queue：stop 能插队 —— 立刻取消当前动作，并抢在先入队的动作前面', async () => {
  const { driver, queue } = mk({
    driver: { latencyMs: (id) => (id === 'say' ? 400 : 10) },
  });
  const long = queue.push({ actionId: 'say', args: { text: 'long' }, risk: 'read' });
  const queued = queue.push({ actionId: 'come', risk: 'move', timeoutMs: 200 });
  await sleep(20);
  const stop = queue.push({ actionId: 'stop', risk: 'read', timeoutMs: 200 });

  const [rLong, rStop, rQueued] = await Promise.all([long, stop, queued]);
  assert.equal(rLong.ok, false);
  assert.equal(rLong.reason, 'cancelled', '长任务必须被 cancel 掉');
  assert.ok(rLong.elapsedMs < 300, `cancel 应该很快，实际 ${rLong.elapsedMs}ms`);
  assert.equal(rStop.ok, true);
  assert.equal(rQueued.ok, true);

  const ids = queue.results().map((r) => r.actionId);
  assert.deepEqual(ids, ['say', 'stop', 'come'], 'stop 必须排在先入队的 come 前面');
  assert.equal(driver.runs.filter((x) => x.actionId === 'come').length, 1);
});

test('queue：暂停时超时计时也停，续上接着算剩余时间', async () => {
  const { queue } = mk({ driver: { latencyMs: 100 } });
  const p = queue.push({ actionId: 'say', args: { text: 'x' }, risk: 'read', timeoutMs: 200 });
  let settled = false;
  p.then(() => { settled = true; });

  await sleep(20);
  assert.equal(queue.pause(), true);
  await sleep(250);
  assert.equal(settled, false, '暂停 250ms 不许把 200ms 超时的任务跑挂');

  assert.equal(queue.resume(), true);
  const r = await p;
  assert.equal(r.ok, true, '续上应该正常完成，而不是超时');
});

test('queue：暂停时不再开新动作', async () => {
  const { driver, queue } = mk({ driver: { latencyMs: 30 } });
  queue.pause();
  const p = queue.push({ actionId: 'say', args: { text: 'x' }, risk: 'read' });
  await sleep(80);
  assert.equal(driver.runs.length, 0, '暂停期间不许有动作开跑');
  queue.resume();
  const r = await p;
  assert.equal(r.ok, true);
  assert.equal(driver.runs.length, 1);
});

test('queue：队列满了直接拒绝，不静默丢也不无限涨', async () => {
  const { queue } = mk({ driver: { latencyMs: 30 }, params: { queueMaxDepth: 2 } });
  const p1 = queue.push({ actionId: 'say', args: { text: '1' }, risk: 'read' });
  const p2 = queue.push({ actionId: 'say', args: { text: '2' }, risk: 'read' });
  const r3 = await queue.push({ actionId: 'say', args: { text: '3' }, risk: 'read' });
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, 'queue_full');
  await Promise.all([p1, p2]);
});

test('queue：真实模式下 destroy 被拒（injectInput 开了也还要 destroyBlocks）', async () => {
  const { driver, queue } = mk({
    safety: createSafety({ live: true, capabilities: { injectInput: true }, params: FAST }),
  });
  const r = await queue.push({ actionId: 'mine', args: { block: 'stone' }, risk: 'destroy' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'capability_disabled');
  assert.equal(r.capability, 'destroyBlocks');
  assert.equal(driver.runs.length, 0, '被拒的动作一步都不许跑');
});

test('queue：没有 safety 就不许跑（安全闸不是可选项）', async () => {
  const driver = createDryrun({});
  const queue = createQueue({ driver, params: FAST });
  const r = await queue.push({ actionId: 'say', args: { text: 'x' }, risk: 'read' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_safety');
  assert.equal(driver.runs.length, 0);
});

test('queue：driver 不支持的动作不许执行', async () => {
  const { queue } = mk({ driver: { actions: ['say'] } });
  const r = await queue.push({ actionId: 'mine', args: {}, risk: 'destroy' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unsupported_action');
});

test('queue：取消不存在的 id 返回 false，不抛', () => {
  const { queue } = mk({});
  assert.equal(queue.cancel('t999'), false);
});

// ---------------------------------------------------------------- §14.9 signal

test('queue：把 AbortController 的 signal 传给 driver，cancelAll 时 abort', async () => {
  let seen = null;
  const driver = {
    id: 'spy',
    list: () => null,
    async run(id, args, ctx) {
      seen = ctx.signal;
      if (id !== 'dig') return { ok: true, detail: 'ok' };
      // 听话的驱动：等 signal，然后报 cancelled
      await new Promise((res) => {
        if (ctx.signal?.aborted) { res(); return; }
        ctx.signal?.addEventListener('abort', res, { once: true });
      });
      return { ok: false, reason: 'cancelled', detail: 'cancelled' };
    },
    cancel() {}, pause() {}, resume() {}, dispose() {},
  };
  const queue = createQueue({
    driver, safety: createSafety({ live: false, params: FAST }), params: FAST,
  });
  const p = queue.push({ actionId: 'dig', risk: 'destroy', timeoutMs: 5000 });
  await sleep(30);
  assert.ok(seen, 'driver.run 必须收到 ctx.signal');
  queue.cancelAll('user_stop');
  const r = await p;
  assert.equal(seen.aborted, true, 'cancelAll 之后 signal 必须是 aborted');
  assert.equal(r.reason, 'cancelled');
  // 驱动在宽限期内停下来了 → 队列**不许**被强制关闭（关了就再也接不了新动作）
  await sleep(FAST.cancelGraceMs + 80);
  assert.equal(queue.closed, false, '驱动听话时队列不许被关闭');
  const next = await queue.push({ actionId: 'turn', risk: 'move', args: { deg: 10 } });
  assert.equal(next.ok, true, 'stop 之后必须立刻能接新动作');
});
