import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDriver } from '../apps/mc-now/drivers/mineflayer/index.js';

const STUB = fileURLToPath(new URL('./fixtures/mineflayer-stub.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readOps(logPath) {
  try {
    return readFileSync(logPath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function waitFor(fn, ms = 3000, step = 15) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(step);
  }
  return false;
}

/**
 * 每个测试一个新 stub + 新 driver。spawnFn 是注入点：这里忽略命令/路径，
 * 固定起 stub 脚本，所以测试不会碰真 node 子进程参数、更不会碰网络。
 */
function makeHarness(mode, { extraArgs = [], overrides = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mf-'));
  const logPath = join(dir, 'ops.jsonl');
  const spawnFn = (_cmd, _args, spawnOpts) => spawn(
    process.execPath,
    [STUB, `--mode=${mode}`, `--log=${logPath}`, ...extraArgs],
    spawnOpts,
  );
  const driver = createDriver({
    spawnFn,
    childPath: 'stub-not-used.mjs',
    host: '127.0.0.1',
    port: 25565,
    username: 'dsh-stub',
    auth: 'offline',
    version: false,
    reconnectMax: 3,
    backoffMs: [5, 10, 20],
    timeoutGraceMs: 60,
    connectTimeoutMs: 1500,
    readyTimeoutMs: 3000,
    controlTimeoutMs: 1000,
    stableMs: 10000,
    ...overrides,
  });
  return {
    driver,
    ops: () => readOps(logPath),
    logPath,
  };
}

async function withDriver(mode, options, fn) {
  const h = makeHarness(mode, options);
  try {
    await h.driver.init();
    await fn(h);
  } finally {
    await h.driver.dispose().catch(() => {});
  }
}

test('init + run(say) 成功，协议里 hello/connect/run 都走到了', async () => {
  await withDriver('normal', {}, async ({ driver, ops }) => {
    assert.equal(driver.id, 'mineflayer');
    assert.deepEqual(driver.capabilities, ['world', 'input']);
    // 顺序有意义：前九个是给 AI 的运动原语，接着五个是场景化动作，
    // 然后是 T4 执行器原语，最后两个是姿势读写（skills 的 syncPose/aimAt 靠它）
    assert.deepEqual(driver.list(), [
      'turn', 'look', 'walk', 'strafe', 'jump', 'dig', 'attack', 'use', 'wait',
      'follow', 'come', 'say', 'goto', 'stop',
      'followPath', 'digAt', 'placeAt',
      'pose', 'face',
    ]);
    assert.equal(driver.connected, true);

    const r = await driver.run('say', { text: 'hi' }, { timeoutMs: 1000 });
    assert.equal(r.ok, true);
    assert.match(r.detail, /stub said: hi/);
    assert.ok(Number.isFinite(r.elapsedMs));

    const got = ops();
    assert.ok(got.some((m) => m.op === 'hello'), '应收到 hello');
    assert.ok(got.some((m) => m.op === 'connect'), '应收到 connect');
    assert.ok(got.some((m) => m.op === 'run' && m.action === 'say'), '应收到 run(say)');
  });
});

test('run 超时 → 返回 timeout，并且先给 stub 发过 cancel', async () => {
  await withDriver('slow', {}, async ({ driver, ops }) => {
    const t0 = Date.now();
    const r = await driver.run('say', { text: '卡住' }, { timeoutMs: 60 });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'timeout');
    assert.ok(Date.now() - t0 < 1500, `应在宽限后尽快返回，实际 ${Date.now() - t0}ms`);

    assert.ok(
      await waitFor(() => ops().some((m) => m.op === 'cancel'), 1000),
      '超时后必须先发 cancel（否则 W 还按着）',
    );
  });
});

test('cancel() 让阻塞的 run 尽快返回 cancelled', async () => {
  await withDriver('slow', {}, async ({ driver, ops }) => {
    const p = driver.run('say', { text: '挂着' }, { timeoutMs: 5000 });
    await sleep(80);
    const t0 = Date.now();
    driver.cancel();
    const r = await p;

    assert.equal(r.ok, false);
    assert.equal(r.reason, 'cancelled');
    assert.ok(Date.now() - t0 < 500, `cancel 后应尽快返回，实际 ${Date.now() - t0}ms`);
    assert.ok(await waitFor(() => ops().some((m) => m.op === 'cancel'), 1000));
  });
});

test('任意状态下 stop 都能成功', async () => {
  await withDriver('normal', {}, async ({ driver, ops }) => {
    const r = await driver.run('stop', {}, { timeoutMs: 1000 });
    assert.equal(r.ok, true);
    assert.ok(ops().some((m) => m.op === 'run' && m.action === 'stop'));
  });
});

test('未知动作 mine → unsupported；子进程返回的 unsupported 也原样透传', async () => {
  await withDriver('nosupport', {}, async ({ driver, ops }) => {
    const local = await driver.run('mine', { block: 'stone' });
    assert.equal(local.ok, false);
    assert.equal(local.reason, 'unsupported');

    // say 是适配器认识的动作，会被真的发给 stub；由 stub 回 unsupported，
    // 验证 reason 没有被适配器吞掉/改写。
    const passed = await driver.run('say', { text: 'x' }, { timeoutMs: 1000 });
    assert.equal(passed.ok, false);
    assert.equal(passed.reason, 'unsupported');
    assert.ok(ops().some((m) => m.op === 'run' && m.action === 'say'));
  });
});

test('disconnect 事件 → 自动重连，重连后 run 能成功', async () => {
  await withDriver('drop', {}, async ({ driver, ops }) => {
    assert.equal(driver.connected, true);
    // stub 第一次连上 20ms 后主动断开；父进程应在 5ms 退避后重连。
    assert.ok(
      await waitFor(() => {
        const connects = ops().filter((m) => m.op === 'connect').length;
        return connects >= 2 && driver.connected;
      }, 3000),
      '应自动完成第二次连接',
    );

    const r = await driver.run('say', { text: 'after-reconnect' }, { timeoutMs: 1000 });
    assert.equal(r.ok, true);
    assert.match(r.detail, /after-reconnect/);
    assert.ok(ops().filter((m) => m.op === 'connect').length >= 2);
  });
});

test('重连超限 → 后续 run 返回 disconnected', async () => {
  await withDriver(
    'drop',
    { extraArgs: ['--reject-reconnect'], overrides: { reconnectMax: 2, backoffMs: [10, 20] } },
    async ({ driver, ops }) => {
      assert.ok(
        await waitFor(() => ops().filter((m) => m.op === 'connect').length >= 3, 3000),
        '应该尝试过 1 次初连 + 2 次重连',
      );
      assert.ok(await waitFor(() => driver.connectionFailed, 3000), '重连超限后应进入 connectionFailed');

      const r = await driver.run('say', { text: 'x' }, { timeoutMs: 1000 });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'disconnected');
    },
  );
});

test('dispose 之后子进程真的退出', async () => {
  const h = makeHarness('normal');
  await h.driver.init();
  const child = h.driver.child;
  assert.ok(child, 'driver 应暴露 child 供测试确认进程状态');

  await h.driver.dispose();
  assert.ok(
    child.exitCode !== null || child.killed === true || child.signalCode !== null,
    `子进程应已退出，exitCode=${child.exitCode} killed=${child.killed} signal=${child.signalCode}`,
  );

  const r = await h.driver.run('say', { text: 'x' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'disposed');
});

test('协议健壮性：stub 输出坏 JSON 时跳过该行，不崩', async () => {
  await withDriver('normal', { extraArgs: ['--badline'] }, async ({ driver }) => {
    assert.ok(await waitFor(() => driver.badLines.length >= 1, 1000), '应记录到坏行');
    assert.equal(driver.badLines[0], '{this is not json');

    const r = await driver.run('say', { text: 'still-alive' }, { timeoutMs: 1000 });
    assert.equal(r.ok, true);
    assert.match(r.detail, /still-alive/);
  });
});
