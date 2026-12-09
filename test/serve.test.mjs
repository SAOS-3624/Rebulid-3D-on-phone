/**
 * serve.test.mjs — 本地服务的契约（方案 §14.5 / §14.8 第 5 条）。
 *
 * 只测四件事，都是"破了就返工"的那种：
 * 1. `/play` 在忙时返回 `busy`（不是 `action_failed`，更不是排队）；
 * 2. `owner` 锁：另一个会话拿到 `owned`；
 * 3. `/next` 长轮询：有待取事件立刻给，没有就等到超时；
 * 4. `budgetMs` 有硬上限（模型给 10 分钟也不许真阻塞 10 分钟）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createServe } from '../apps/mc-now/server/serve.js';
import { createDriver as createDryrun } from '../apps/mc-now/drivers/dryrun.js';
import { createSafety } from '../apps/mc-now/actions/safety.js';
import { resolveParams } from '../packages/core/params.js';

const W = 320;
const H = 180;
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

function frame(n) {
  const buf = Buffer.allocUnsafe(W * H * 3);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 3;
      buf[i] = 30 + ((x + n * 5) % 30); buf[i + 1] = 60; buf[i + 2] = 90;
    }
  }
  const bx = 10 + (n * 17) % (W - 40);
  for (let y = 40; y < 90; y += 1) for (let x = bx; x < bx + 30; x += 1) {
    const i = (y * W + x) * 3; buf[i] = 240; buf[i + 1] = 60; buf[i + 2] = 40;
  }
  return buf;
}

const BASE_PARAMS = resolveParams({}).values;

/** 让单个测试改一组参数（比如把 maxBlockSec 压到 3 秒，省掉 45 秒的等待）。 */
function withPlay(patch) {
  return { ...BASE_PARAMS, play: { ...BASE_PARAMS.play, ...patch } };
}

async function mkServe(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pn-serve-'));
  const serve = createServe({
    outDir: dir,
    port: 0,
    width: W,
    height: H,
    fps: 12,
    driver: createDryrun({ out: () => {}, latencyMs: () => (opts.latencyMs ?? 0) }),
    safety: createSafety({ live: false, params: (opts.params ?? BASE_PARAMS).action }),
    params: opts.params,
    frames: { kind: 'none' },
    overlay: null,
    ...opts,
  });
  const port = await serve.listen();
  const base = `http://127.0.0.1:${port}`;
  const call = async (path, body, headers = {}) => {
    const r = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body ?? {}),
    });
    return { status: r.status, body: await r.json() };
  };
  const get = async (path) => (await fetch(base + path)).json();
  // 预喂几帧，保证 window 手上有"现在"
  let t = 0;
  for (let i = 0; i < 30; i += 1) { serve.feed({ t, wall: Date.now(), buf: frame(i) }); t += 1 / 12; }
  return { serve, base, call, get, dir, port };
}

async function close(all) {
  await all.serve.close();
  try { rmSync(all.dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

test('serve：/health 与 /status 有该有的字段', async () => {
  const all = await mkServe();
  const health = await all.get('/health');
  assert.equal(health.ok, true);
  assert.equal(health.fps, 12);
  assert.ok(health.frames > 0, '直喂的帧也要算进 frames');
  const st = await all.get('/status');
  for (const k of ['frames', 'sheets', 'pool', 'hub', 'dropped', 'rejected_by_busy', 'pendingBug', 'blind', 'lastToolCallAt']) {
    assert.ok(k in st, `status 缺 ${k}`);
  }
  await close(all);
});

test('serve：/play 正常动作 → action_done + 图片落盘', async () => {
  const all = await mkServe({ latencyMs: 40 });
  const r = await all.call('/play', { action: 'walk', args: { m: 2 } });
  assert.equal(r.body.reason, 'action_done');
  assert.ok(r.body.imagePath, '必须给一张图');
  assert.ok(r.body.imagePath.endsWith('.png'));
  assert.ok(r.body.meta.sheet.cells >= 1);
  await close(all);
});

test('serve：动作在跑时 /play 别的动作 → busy（不排队、不发图）', async () => {
  const all = await mkServe({ latencyMs: 400 });
  const running = all.call('/play', { action: 'walk', args: { m: 3 } });
  await sleep(60);
  const r = await all.call('/play', { action: 'turn', args: { deg: 10 } });
  assert.equal(r.body.reason, 'busy');
  assert.equal(r.body.imagePath, null);
  const done = await running;
  assert.equal(done.body.reason, 'action_done');
  const st = await all.get('/status');
  assert.equal(st.pool.pending, 0, 'pending 恒 0');
  assert.equal(st.pendingBug, 0);
  assert.ok(st.rejected_by_busy >= 1, 'rejected_by_busy 要能看见');
  await close(all);
});

test('serve：动作在跑时 /play say → said（不打断动作）', async () => {
  const all = await mkServe({ latencyMs: 300 });
  const running = all.call('/play', { action: 'walk', args: { m: 2 } });
  await sleep(50);
  const r = await all.call('/play', { action: 'say', args: { text: '边走边说' } });
  assert.equal(r.body.reason, 'said');
  const done = await running;
  assert.equal(done.body.reason, 'action_done');
  await close(all);
});

test('serve：/stop 之后立刻能接新动作', async () => {
  const all = await mkServe({ latencyMs: 500 });
  const running = all.call('/play', { action: 'dig', args: { n: 1 } });
  await sleep(60);
  const st = await all.call('/stop', {});
  assert.equal(st.body.reason, 'stopped');
  const after = await all.call('/play', { action: 'turn', args: { deg: 10 } });
  assert.equal(after.body.reason, 'action_done', 'stop 之后必须能立刻做下一件事');
  const cancelled = await running;
  // 被 stop 放掉的那次调用可以是 action_failed（驱动报 cancelled）或 stopped（hub 直接放掉），
  // 两个都不许"什么都不回"或者回 action_done。
  assert.ok(['stopped', 'action_failed'].includes(cancelled.body.reason), cancelled.body.reason);
  await close(all);
});

test('serve：owner 锁 —— 另一个会话拿 409 owned', async () => {
  const all = await mkServe({ latencyMs: 10 });
  const a = await all.call('/play', { action: 'wait', budgetMs: 0 }, { 'x-play-owner': 'sess-A' });
  assert.notEqual(a.status, 409);
  const b = await all.call('/play', { action: 'wait', budgetMs: 0 }, { 'x-play-owner': 'sess-B' });
  assert.equal(b.status, 409);
  assert.equal(b.body.reason, 'owned');
  const a2 = await all.call('/play', { action: 'wait', budgetMs: 0 }, { 'x-play-owner': 'sess-A' });
  assert.notEqual(a2.status, 409, '同一个 owner 可以继续调');
  await close(all);
});

test('serve：/next 长轮询 —— 有待取事件立刻返回，没有就等到超时', async () => {
  const all = await mkServe();
  const empty = await all.get('/next?wait=0');
  assert.equal(empty.reason, 'empty');

  // 塞一条玩家消息（回合之间没有 waiter → 存进单槽）
  all.serve.session.hub.emit({ reason: 'user_text', text: '你在哪' });
  const got = await all.get('/next?wait=100');
  assert.equal(got.reason, 'user_text');
  assert.equal(got.meta.userText, '你在哪');

  const t0 = Date.now();
  const waited = await all.get('/next?wait=300');
  assert.equal(waited.reason, 'timeout', '没有事件就等到超时（reason=timeout）');
  assert.ok(Date.now() - t0 >= 200, `/next 没有真的等（${Date.now() - t0}ms）`);
  await close(all);
});

test('serve：wait 阻塞被 7 秒兜底之外的事件放掉（用户插话优先）', async () => {
  const all = await mkServe();
  const p = all.call('/play', { action: 'wait', budgetMs: 3000 });
  await sleep(80);
  all.serve.session.hub.emit({ reason: 'user_text', text: '别等了' });
  const r = await p;
  assert.equal(r.body.reason, 'user_text');
  assert.equal(r.body.meta.userText, '别等了');
  assert.ok(r.body.imagePath, 'user_text 也要给"现在"这张图');
  await close(all);
});

test('serve：budgetMs 有硬上限（给 10 分钟也不许真阻塞）', async () => {
  // 把上电压到 2 秒来测这条逻辑，不然这个测试自己要跑 45 秒
  const all = await mkServe({ params: withPlay({ maxBlockSec: 2, idleWakeMs: 600000 }) });
  const t0 = Date.now();
  const r = await all.call('/play', { action: 'wait', budgetMs: 600000 });
  const ms = Date.now() - t0;
  assert.ok(ms <= 3000, `阻塞了 ${ms}ms，超过 maxBlockSec（2 秒）`);
  assert.ok(['timeout', 'frame_changed', 'must_act', 'user_text'].includes(r.body.reason), r.body.reason);
  await close(all);
});

test('serve：未知动作 → bad_action，并给出可见清单', async () => {
  const all = await mkServe();
  const r = await all.call('/play', { action: 'fly', args: {} });
  assert.equal(r.body.reason, 'bad_action');
  assert.equal(r.body.imagePath, null);
  assert.ok(String(r.body.text).includes('walk'), '要告诉模型哪些能用');
  await close(all);
});

test('serve：tool.jsonl 每轮一行（能回答"为什么没动"）', async () => {
  const all = await mkServe({ latencyMs: 10 });
  await all.call('/play', { action: 'turn', args: { deg: 10 } });
  const { readFileSync } = await import('node:fs');
  const lines = readFileSync(join(all.dir, 'tool.jsonl'), 'utf8').trim().split('\n');
  const last = JSON.parse(lines.at(-1));
  assert.equal(last.reason, 'action_done');
  assert.equal(last.action, 'turn');
  assert.equal(last.blind, false);
  assert.ok(Number.isFinite(last.waitedMs));
  await close(all);
});

test('serve：say 也出图（和运动一个层级）—— 不然模型下一轮看的是旧图，只会重复同一句', async () => {
  const all = await mkServe();
  const r = await all.call('/play', { action: 'say', args: { text: '我在这儿' } });
  assert.equal(r.body.reason, 'said');
  assert.ok(r.body.imagePath, 'say 必须有图（2026-11-29 改的：原来不出图导致刷屏）');
  assert.ok(r.body.meta.sheet.cells >= 1);
  // 说话不产生 reason 事件、不叫醒 AI —— 这条不变
  const st = await all.get('/status');
  assert.equal(st.hub.pendingActionDone, null);
  await close(all);
});
