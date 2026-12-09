import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createActionRunner, wrapDriverWithHooks } from '../apps/mc-now/actions/runner.js';
import { createDriver as createDryrun } from '../apps/mc-now/drivers/dryrun.js';
import { createActionLog, readJsonlWithSeq } from '../apps/mc-now/actions/log.js';
import { createEventLog as createEventsLog } from '../apps/mc-now/events-log.js';
import { resolveParams } from '../packages/core/params.js';

const P = resolveParams({}).values.action;
const FAST = { ...P, retryBackoffMs: 5, cancelGraceMs: 120 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ev = (o = {}) => ({ v: 1, sec: 10, cells: 20, strength: 100, trackId: 1, bbox: { x: 0.85, y: 0.45, w: 0.08, h: 0.2 }, ...o });

function mk(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pn-run-'));
  const driver = opts.driver ?? createDryrun({ out: () => {}, latencyMs: opts.latencyMs ?? 0, capabilities: ['world', 'input'] });
  const runner = createActionRunner({ dir, params: FAST, driver, out: () => {}, ...opts });
  return { dir, runner, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('runner：一条事件 → 排队 → 写 actions.jsonl（带行号）', async () => {
  const t = mk();
  const before = Date.now();
  const r = t.runner.handleEvent(ev({ strength: 90 }), 7);
  assert.equal(r.queued, true);
  assert.equal(r.actionId, 'say');
  await t.runner.drain(1000);

  const rows = createActionLog({ dir: t.dir }).readTail(10);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].triggerEventSeq, 7, '行号必须原样带进日志');
  assert.equal(rows[0].action, 'say');
  assert.equal(rows[0].simulated, true);
  assert.equal(rows[0].driver, 'dryrun');
  assert.ok(Date.now() - before < 1000);

  const s = t.runner.stats();
  assert.equal(s.handled, 1);
  assert.equal(s.queued, 1);
  assert.equal(s.ok, 1);
  assert.equal(s.injected, 0);
  assert.equal(s.live, false);
  t.done();
});

test('runner：handleEvent 同步返回，不等动作跑完（不能卡抓帧循环）', async () => {
  const t = mk({ latencyMs: 150 });
  const t0 = Date.now();
  const r = t.runner.handleEvent(ev(), 1);
  const dt = Date.now() - t0;
  assert.equal(r.queued, true);
  assert.ok(dt < 40, `handleEvent 必须立刻返回，实际 ${dt}ms`);
  // 动作还在跑
  assert.equal(t.runner.stats().ok, 0);
  await t.runner.drain(2000);
  assert.equal(t.runner.stats().ok, 1);
  t.done();
});

test('runner：同一个 trackId 只排一次（下游的第二道去重）', async () => {
  const t = mk();
  assert.equal(t.runner.handleEvent(ev({ trackId: 5 }), 1).queued, true);
  const second = t.runner.handleEvent(ev({ trackId: 5, sec: 11 }), 2);
  assert.equal(second.queued, false);
  assert.equal(second.reason, 'duplicate_track');
  await t.runner.drain(1000);
  assert.equal(t.runner.stats().queued, 1);
  assert.equal(t.runner.stats().skipped, 1);
  t.done();
});

test('runner：坏事件不抛，返回原因（循环里抛一次整个监视器就瞎了）', () => {
  const t = mk();
  assert.doesNotThrow(() => t.runner.handleEvent(null, 1));
  const r = t.runner.handleEvent('不是对象', 2);
  assert.equal(r.queued, false);
  assert.ok(['bad_event', 'runner_error'].includes(r.reason), r.reason);
  assert.equal(t.runner.stats().queued, 0);
  t.done();
});

test('runner：关掉之后不再接活', async () => {
  const t = mk({ latencyMs: 40 });
  t.runner.handleEvent(ev({ trackId: 1 }), 1);
  await sleep(10);
  t.runner.close('test_close');
  const r = t.runner.handleEvent(ev({ trackId: 2 }), 2);
  assert.equal(r.queued, false);
  assert.equal(r.reason, 'runner_closed');
  await t.runner.drain(1000);
  t.done();
});

test('runner：drain 有上限，不会被一个卡住的动作拖死', async () => {
  const t = mk({ driver: createDryrun({ out: () => {}, hangOn: ['say'], capabilities: ['world', 'input'] }) });
  t.runner.handleEvent(ev(), 1);
  const t0 = Date.now();
  await t.runner.drain(200);
  const dt = Date.now() - t0;
  assert.ok(dt < 800, `drain 必须按时返回，实际 ${dt}ms`);
  t.runner.close();
  t.done();
});

test('runner + 大脑：handleEvent 立刻返回，动作在模型回包后才入队', async () => {
  const t = mk();
  const brain = {
    id: 'fake-llm',
    async decide() {
      await sleep(60);
      return { actionId: 'say', args: { text: '模型说的' }, by: 'llm' };
    },
  };
  const runner2 = createActionRunner({
    dir: t.dir, params: FAST, driver: createDryrun({ out: () => {}, capabilities: ['world', 'input'] }), brain,
  });
  const t0 = Date.now();
  const r = runner2.handleEvent(ev(), 5);
  assert.equal(r.queued, false);
  assert.equal(r.reason, 'deciding');
  assert.ok(Date.now() - t0 < 30, '不能等模型');

  await runner2.drain(3000);
  const rows = createActionLog({ dir: t.dir }).readTail(5);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'say');
  assert.equal(rows[0].decidedBy, 'llm');
  assert.equal(rows[0].triggerEventSeq, 5);
  t.done();
});

test('runner + 大脑：上一个没回来就不接新事件（brain_busy）', async () => {
  const t = mk();
  const brain = { id: 'slow', async decide() { await sleep(80); return { skip: true, reason: 'x' }; } };
  const r2 = createActionRunner({ dir: t.dir, params: FAST, driver: createDryrun({ out: () => {} }), brain });
  assert.equal(r2.handleEvent(ev({ trackId: 1 }), 1).reason, 'deciding');
  const second = r2.handleEvent(ev({ trackId: 2 }), 2);
  assert.equal(second.queued, false);
  assert.equal(second.reason, 'brain_busy');
  await r2.drain(3000);
  // 两条：被 brain_busy 挡下的那条 + 慢大脑自己返回 skip 的那条
  assert.equal(r2.stats().skipped, 2);
  assert.equal(r2.stats().queued, 0);
  t.done();
});

test('runner + 大脑：大脑抛异常也不许带崩抓帧循环', async () => {
  const t = mk();
  const brain = { id: 'boom', async decide() { throw new Error('模型炸了'); } };
  const r2 = createActionRunner({ dir: t.dir, params: FAST, driver: createDryrun({ out: () => {} }), brain });
  assert.doesNotThrow(() => r2.handleEvent(ev(), 1));
  await r2.drain(2000);
  assert.equal(r2.stats().queued, 0);
  assert.match(r2.errors().join(), /模型炸了/);
  t.done();
});

test('runner + 大脑：截图在就把路径传过去；截图丢了要留痕（vision:false + blind）', async () => {
  const t = mk();
  const seen = [];
  const brain = {
    id: 'fake-vision',
    async decide(_ev, ctx) {
      seen.push(ctx.image);
      const hasImage = !!ctx.image;
      return { actionId: 'say', args: { text: 'x' }, by: 'llm', vision: hasImage };
    },
  };
  const r = createActionRunner({ dir: t.dir, params: FAST, driver: createDryrun({ out: () => {} }), brain });

  writeFileSync(join(t.dir, 'has.png'), 'png');
  r.handleEvent({ ...ev(), sheet: 'has.png' }, 1);
  await r.drain(3000);
  r.handleEvent({ ...ev({ trackId: 2 }), sheet: '不存在.png' }, 2);
  await r.drain(3000);

  assert.equal(seen.length, 2);
  assert.ok(seen[0] && seen[0].endsWith('has.png'), '有图时要把路径传下去');
  assert.equal(seen[1], null, '图丢了要传 null，不许编一个路径');
  const rows = createActionLog({ dir: t.dir }).readTail(5);
  assert.deepEqual(rows.map((x) => x.vision), [true, false]);
  assert.equal(r.stats().blind, 1);
  t.done();
});

test('事件日志：kind / action / result 要原样落盘（模型靠它区分"为什么叫它"）', () => {
  const t = mk();
  const log = createActionLog({ dir: t.dir });
  const ev = createEventsLog({ dir: t.dir, source: 'test', size: [800, 450] });
  ev.append({ kind: 'action', sec: 3, sheet: 'x.png', action: 'say', result: { ok: true, ms: 210 } });
  ev.append({ kind: 'idle', sec: 4, sheet: 'y.png', cells: 7, strength: 88.8 });
  const rows = readJsonlWithSeq(join(t.dir, 'events.jsonl'), 10).map((r) => r.rec);
  assert.equal(rows[0].kind, 'action');
  assert.equal(rows[0].action, 'say');
  assert.deepEqual(rows[0].result, { ok: true, ms: 210 });
  assert.equal(rows[1].kind, 'idle');
  assert.equal(rows[1].action, null);
  assert.ok(log);
  t.done();
});

test('动作层：宏的开始/结束会通知外面（出图窗口靠它开合）', async () => {
  const t = mk();
  const calls = [];
  const r = createActionRunner({
    dir: t.dir,
    params: FAST,
    driver: createDryrun({ out: () => {}, latencyMs: 30 }),
    onActionStart: (id) => calls.push(['start', id]),
    onActionEnd: (id, res, ms) => calls.push(['end', id, res.ok, ms >= 0]),
  });
  r.handleEvent(ev(), 1);
  await r.drain(3000);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ['start', 'say']);
  assert.equal(calls[1][0], 'end');
  assert.equal(calls[1][1], 'say');
  assert.equal(calls[1][2], true);
  t.done();
});

test('wrapDriverWithHooks：只包 run，getter 和其他方法必须原样活着', async () => {
  const base = {
    id: 'fake',
    _n: 0,
    get injected() { return this._n; },
    list: () => ['say'],
    async run() { this._n += 1; return { ok: true, detail: 'x' }; },
  };
  const calls = [];
  const w = wrapDriverWithHooks(base, {
    onStart: (id) => calls.push(['s', id]),
    onEnd: (id, res, ms) => calls.push(['e', id, res.ok, ms >= 0]),
  });
  assert.notEqual(w, base, '有钩子时要包一层');
  assert.deepEqual(w.list(), ['say'], 'list 必须还在');
  assert.equal(w.id, 'fake');

  const r = await w.run('say', { text: 'a' }, {});
  assert.equal(r.ok, true);
  assert.equal(w.injected, 1, 'getter 不能被拍平成死值');
  assert.deepEqual(calls[0], ['s', 'say']);
  assert.equal(calls[1][0], 'e');
  assert.equal(calls[1][2], true);

  // 没有钩子就返回原对象，别白包一层
  assert.equal(wrapDriverWithHooks(base, {}), base);

  // 抛异常也要先通知 onEnd 再往外抛
  const boom = { async run() { throw new Error('炸了'); } };
  const seen = [];
  const wb = wrapDriverWithHooks(boom, { onEnd: (id, res) => seen.push(res.reason) });
  await assert.rejects(() => wb.run('say', {}, {}), /炸了/);
  assert.deepEqual(seen, ['failed']);
});
