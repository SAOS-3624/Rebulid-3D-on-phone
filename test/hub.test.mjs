/**
 * hub.test.mjs — 阻塞/早退/推送（方案 §3.4 / §14.8 第 2 条）。
 *
 * 这一层最容易做错的两件事，测试专门盯着：
 * 1. **正常路径不许推送**（推送只在早退之后）—— 多推一条 AI 会去解释一个不存在的动作；
 * 2. **stop 之后不许再推**（否则停完还会收到一条旧动作的 action_done）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createHub } from '../packages/core/hub.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 一个可以手动 resolve / reject 的 promise。 */
function defer() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('hub：待机阻塞被 frame_changed 放掉', async () => {
  const hub = createHub({ idleWakeMs: 500 });
  const p = hub.waitIdle(500);
  await sleep(10);
  const sheet = { png: Buffer.from([1]), cells: [] };
  hub.emit({ reason: 'frame_changed', sheet });
  const { evt } = await p;
  assert.equal(evt.reason, 'frame_changed');
  assert.equal(evt.sheet, sheet);
});

test('hub：user_text 优先 —— 并存时先给玩家的话', async () => {
  const hub = createHub({ idleWakeMs: 500 });
  hub.emit({ reason: 'frame_changed', sheet: { png: Buffer.from([0]) } }); // 没 waiter → 丢掉并计数
  hub.emit({ reason: 'action_done', sheet: { png: Buffer.from([2]) } });  // 存进单槽
  hub.emit({ reason: 'user_text', text: '你在哪' });                      // 也存
  const { evt } = await hub.waitIdle(500);
  assert.equal(evt.reason, 'action_done', 'pendingActionDone 必须先返回（一个动作对应一张图）');
  const second = await hub.waitIdle(500);
  assert.equal(second.evt.reason, 'user_text', '然后才是玩家的话');
  assert.equal(second.evt.text, '你在哪');
});

test('hub：没 waiter 的 frame_changed 记 dropped，不会攒起来', async () => {
  const hub = createHub({ idleWakeMs: 200 });
  for (let i = 0; i < 3; i += 1) hub.emit({ reason: 'frame_changed', sheet: { png: Buffer.from([i]) } });
  assert.equal(hub.state().dropped, 3);
  assert.equal(hub.pendingUser, null);
  assert.equal(hub.pendingActionDone, null);
});

test('hub：动作正常结束 → 由这次调用返回，**不推送**', async () => {
  const hub = createHub({ idleWakeMs: 500 });
  const d = defer();
  const p = hub.waitAction({ actionPromise: d.promise, budgetMs: 500 });
  await sleep(10);
  d.resolve({ ok: true, sheet: { png: Buffer.from([9]) } });
  const { evt, earlyExit } = await p;
  assert.equal(earlyExit, false);
  assert.equal(evt.reason, 'action_done');
  await sleep(30);
  assert.equal(hub.pendingActionDone, null, '正常路径不许留待推送');
});

test('hub：早退（user_text）之后，动作完成时推一条 action_done', async () => {
  const hub = createHub({ idleWakeMs: 500 });
  const d = defer();
  const p = hub.waitAction({ actionPromise: d.promise, budgetMs: 500 });
  await sleep(10);
  hub.emit({ reason: 'user_text', text: '停一下' });
  const { evt, earlyExit } = await p;
  assert.equal(earlyExit, true);
  assert.equal(evt.reason, 'user_text');
  assert.equal(hub.pendingActionDone, null, '早退当下还没有结果');

  d.resolve({ ok: true, sheet: { png: Buffer.from([7]) } });
  await sleep(30);
  const pushed = hub.takeActionDone();
  assert.ok(pushed, '早退之后必须推一条 action_done');
  assert.equal(pushed.reason, 'action_done');
  assert.equal(pushed.pushed, true);
});

test('hub：早退（action_mid）也推，且带 running 用的 sheet', async () => {
  const hub = createHub({ idleWakeMs: 500 });
  const d = defer();
  const p = hub.waitAction({ actionPromise: d.promise, budgetMs: 500 });
  await sleep(10);
  hub.emit({ reason: 'action_mid', sheet: { png: Buffer.from([5]) } });
  const { evt, earlyExit } = await p;
  assert.equal(earlyExit, true);
  assert.equal(evt.reason, 'action_mid');
  assert.ok(evt.sheet);
  d.resolve({ ok: false, sheet: { png: Buffer.from([6]) } });
  await sleep(30);
  const pushed = hub.takeActionDone();
  assert.equal(pushed.reason, 'action_failed', '失败也要推，否则 AI 永远不知道它做完了');
});

test('hub：stop（cancelPending）之后，在飞的推送不许发', async () => {
  const hub = createHub({ idleWakeMs: 500 });
  const d = defer();
  const p = hub.waitAction({ actionPromise: d.promise, budgetMs: 500 });
  await sleep(10);
  hub.emit({ reason: 'user_text', text: '停' });
  await p;                       // 早退，挂上待推送
  hub.cancelPending();           // == stop
  d.resolve({ ok: true, sheet: { png: Buffer.from([8]) } });
  await sleep(40);
  assert.equal(hub.pendingActionDone, null, 'stop 之后还会收到旧动作 = 用户最烦的那个 bug');
});

test('hub：stop 也把已存的 pendingActionDone 清掉', async () => {
  const hub = createHub({ idleWakeMs: 200 });
  hub.emit({ reason: 'action_done', sheet: { png: Buffer.from([1]) } });
  assert.ok(hub.takeActionDone(), '先确认能存进去');
  hub.emit({ reason: 'action_done', sheet: { png: Buffer.from([2]) } });
  hub.cancelPending();
  assert.equal(hub.pendingActionDone, null);
});

test('hub：cancelWait 把正在阻塞的待机放掉（reason=stopped，没有图）', async () => {
  const hub = createHub({ idleWakeMs: 5000 });
  const p = hub.waitIdle(5000);
  await sleep(10);
  hub.cancelWait('stopped');
  const { evt } = await p;
  assert.equal(evt.reason, 'stopped');
  assert.equal(evt.sheet, null);
});

test('hub：预算到点自己返回（没有图，由调用方补一张"现在"）', async () => {
  const hub = createHub({ idleWakeMs: 60 });
  const t0 = Date.now();
  const { evt } = await hub.waitIdle(60);
  assert.equal(evt.reason, 'timeout');
  assert.equal(evt.budgetExpired, true);
  assert.ok(Date.now() - t0 >= 50);
});

test('hub：连续 wait 计数 —— 第 3 次 must_act、第 4 次 limited，动作清零', () => {
  const hub = createHub({ maxConsecutiveWait: 2 });
  assert.equal(hub.guardWait(), 'block');
  assert.equal(hub.guardWait(), 'block');
  assert.equal(hub.guardWait(), 'must_act');
  assert.equal(hub.guardWait(), 'limited');
  hub.noteActed();
  assert.equal(hub.guardWait(), 'block', '做过一件事之后重新允许等');
});

test('hub：动作在跑时来的 frame_changed 不许抢走动作的 waiter', async () => {
  const hub = createHub({ idleWakeMs: 500 });
  const d = defer();
  const p = hub.waitAction({ actionPromise: d.promise, budgetMs: 500 });
  await sleep(10);
  hub.emit({ reason: 'frame_changed', sheet: { png: Buffer.from([3]) } });
  assert.equal(hub.state().waiting, 'action', 'frame_changed 不该放掉动作的 waiter');
  d.resolve({ ok: true, sheet: { png: Buffer.from([4]) } });
  const { evt } = await p;
  assert.equal(evt.reason, 'action_done');
});

test('hub：owner 锁定 + 5 分钟自动释放', () => {
  let t = 1_000_000;
  const hub = createHub({ ownerTtlMs: 1000, now: () => t });
  assert.equal(hub.setOwner('s1'), true);
  assert.equal(hub.setOwner('s2'), false, '别人抢不走');
  assert.equal(hub.owner(), 's1');
  t += 1500;                       // 超时
  assert.equal(hub.owner(), null);
  assert.equal(hub.setOwner('s2'), true, '过期的 owner 要能被接管');
});
