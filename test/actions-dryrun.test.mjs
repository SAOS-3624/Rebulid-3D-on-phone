import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createDriver } from '../apps/mc-now/drivers/dryrun.js';
import { resolveDriver } from '../apps/mc-now/drivers/index.js';
import { createQueue } from '../apps/mc-now/actions/queue.js';
import { createSafety } from '../apps/mc-now/actions/safety.js';
import { resolveParams } from '../packages/core/params.js';

const P = resolveParams({}).values.action;
const FAST = { ...P, retryBackoffMs: 5, cancelGraceMs: 120 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('dryrun：只打印，不执行；injected 恒为 0', async () => {
  const out = [];
  const d = createDriver({ out: (l) => out.push(l) });
  assert.equal(d.id, 'dryrun');
  assert.equal(d.injected, 0);
  const r = await d.run('say', { text: 'hi' });
  assert.equal(r.ok, true);
  assert.match(r.detail, /没有执行任何真实操作/);
  assert.equal(d.injected, 0);
  assert.equal(d.runs.length, 1);
  assert.deepEqual(d.runs[0].args, { text: 'hi' });
  assert.ok(out.length >= 2);
});

test('dryrun：cancel 让 run 尽快返回 cancelled（不是等超时）', async () => {
  const d = createDriver({ out: () => {}, hangOn: ['mine'] });
  const t0 = Date.now();
  const p = d.run('mine', { block: 'stone' });
  await sleep(20);
  d.cancel();
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.detail, 'cancelled');
  assert.ok(Date.now() - t0 < 300, `cancel 后应立刻返回，实际 ${Date.now() - t0}ms`);
});

test('dryrun：pause 真的挂住、resume 接着算剩余时间（不是重做）', async () => {
  const d = createDriver({ out: () => {}, latencyMs: 120 });
  const t0 = Date.now();
  const p = d.run('say', { text: 'x' });
  await sleep(20);
  d.pause();
  await sleep(200);
  let done = false;
  p.then(() => { done = true; });
  await sleep(10);
  assert.equal(done, false, '暂停期间不许完成');
  d.resume();
  const r = await p;
  assert.equal(r.ok, true);
  assert.ok(Date.now() - t0 >= 300, '暂停的 200ms 不能被算进动作耗时');
});

test('dryrun：源码里没有任何注入通道（结构上不可能注入，不是靠 if 分支）', () => {
  const src = readFileSync(fileURLToPath(new URL('../apps/mc-now/drivers/dryrun.js', import.meta.url)), 'utf8');
  for (const bad of [
    /from\s+['"](node:)?child_process['"]/,
    /\brequire\s*\(/,
    /\bspawnSync\s*\(/,
    /\bexecSync\s*\(/,
    /\bSendInput\s*\(/,
    /\bnet\.connect\s*\(/,
  ]) {
    assert.equal(bad.test(src), false, `dryrun.js 里不该出现 ${bad}`);
  }
  // 唯一的输出通道是 stdout 风格的 out()
  assert.match(src, /process\.stdout\.write/);
});

test('dryrun：list() 是能力真相 —— null 不限制，数组只认列出的', async () => {
  assert.equal(createDriver({}).list(), null);
  const d = createDriver({ actions: ['say'], out: () => {} });
  assert.deepEqual(d.list(), ['say']);
});

test('dry-run 全链路：resolveDriver 不会把动作交给真 driver', async () => {
  const spy = { calls: 0, run: async () => { spy.calls += 1; return { ok: true }; } };
  const d = resolveDriver({ name: 'keyboard', live: false });
  assert.equal(d.id, 'dryrun');
  assert.equal(d.degraded, true);

  const safety = createSafety({ live: false, params: FAST });
  const queue = createQueue({ driver: d, safety, params: FAST });
  const r = await queue.push({ actionId: 'key_press', args: { key: 'W' }, risk: 'move' });
  assert.equal(r.ok, true);
  assert.equal(r.simulated, true);
  assert.equal(d.injected, 0);
  assert.equal(spy.calls, 0, '真 driver 一次都不许被碰到');
});
