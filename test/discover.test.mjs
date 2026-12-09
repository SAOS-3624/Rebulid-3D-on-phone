/**
 * discover.test.mjs — 找「对局域网开放」的端口。
 *
 * 用真 UDP 自己发自己收：**只测解析那段**，不依赖有游戏在开着。
 * 游戏那边的报文格式是原版写死的（`[MOTD]…[/MOTD][AD]端口[/AD]`），
 * 所以这里照那个格式造包就是有效的回归。
 */

import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import test from 'node:test';

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import net from 'node:net';

import {
  discoverLanPort, flattenMotd, pingServer, portFromLogs, probePort,
} from '../apps/mc-now/discover.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 别用 4445：真游戏开着的时候会和它抢 */
const TEST_PORT = 4447;

test('收到 MC 的广播就解出端口和世界名', async () => {
  const sender = dgram.createSocket('udp4');
  const pending = discoverLanPort({ port: TEST_PORT, timeoutMs: 3000 });
  await sleep(120); // 等它 bind 上
  sender.send('[MOTD]我的世界[/MOTD][AD]52134[/AD]', TEST_PORT, '127.0.0.1');
  const found = await pending;
  sender.close();
  assert.deepEqual(found, [{ port: 52134, motd: '我的世界' }]);
});

test('不是 MC 的包一律忽略（同端口上有别的东西也不能瞎连）', async () => {
  const sender = dgram.createSocket('udp4');
  const pending = discoverLanPort({ port: TEST_PORT, timeoutMs: 700 });
  await sleep(120);
  sender.send('hello i am not minecraft', TEST_PORT, '127.0.0.1');
  sender.send('[AD]not-a-number[/AD]', TEST_PORT, '127.0.0.1');
  const found = await pending;
  sender.close();
  assert.deepEqual(found, [], '没解出端口就不该返回任何东西');
});

test('没人广播 → 到点返回空，不会永远挂着', async () => {
  const t0 = Date.now();
  const found = await discoverLanPort({ port: TEST_PORT, timeoutMs: 250 });
  const ms = Date.now() - t0;
  assert.deepEqual(found, []);
  assert.ok(ms >= 200 && ms < 1500, `应在 250ms 左右返回，实际 ${ms}ms`);
});

// ---------------------------------------------------------------- 日志路径（主路径）

/** 造一个假的 .minecraft：latest.log 里写 MC 那句原文。 */
function fakeGameDir({ isolated = true, log = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pn-log-'));
  const logDir = isolated ? join(dir, 'versions', 'Fabulously Optimized', 'logs') : join(dir, 'logs');
  mkdirSync(logDir, { recursive: true });
  if (log) writeFileSync(join(logDir, 'latest.log'), log, 'utf8');
  return dir;
}

const MC_LOG = `[12:00:00] [Render thread/INFO]: Started serving on 43268
[12:00:00] [Render thread/INFO]: 本地游戏已在端口 43268 上开放
`;

test('从日志里读出端口（版本隔离布局）', () => {
  const dir = fakeGameDir({ isolated: true, log: MC_LOG });
  try {
    const hit = portFromLogs(dir);
    assert.equal(hit.port, 43268);
    assert.match(hit.file, /versions[\\/]Fabulously Optimized[\\/]logs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('不隔离的布局也认（.minecraft/logs/latest.log）', () => {
  const dir = fakeGameDir({ isolated: false, log: MC_LOG });
  try {
    assert.equal(portFromLogs(dir).port, 43268);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('开过多次 LAN → 取最后一条（不是第一条）', () => {
  const log = 'Started serving on 40001\nStarted serving on 50002\nStarted serving on 50003\n';
  const dir = fakeGameDir({ log });
  try {
    assert.equal(portFromLogs(dir).port, 50003);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('老版本的写法 Local game hosted on port 也认', () => {
  const dir = fakeGameDir({ log: 'Local game hosted on port 51234\n' });
  try {
    assert.equal(portFromLogs(dir).port, 51234);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('日志里没这句话 → null，不许瞎猜', () => {
  const dir = fakeGameDir({ log: '[12:00:00] 玩家加入了游戏\n' });
  try {
    assert.equal(portFromLogs(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('没有日志目录 → null（换过盘的安装不能崩）', () => {
  assert.equal(portFromLogs(join(tmpdir(), 'pn-绝对不存在-12345')), null);
});

test('probePort：没人听就是 false，别挂住', async () => {
  const t0 = Date.now();
  assert.equal(await probePort(59998, { timeoutMs: 300 }), false);
  assert.ok(Date.now() - t0 < 2000);
});


// ---------------------------------------------------------------- 状态查询（真的讲 MC 协议）

/** MC 的 VarInt / 字符串编码，只够造一个状态回包。 */
function varint(n) {
  const out = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return Buffer.from(out);
}

function mcString(str) {
  const b = Buffer.from(str, 'utf8');
  return Buffer.concat([varint(b.length), b]);
}

/** 起一个只会回状态包的假服务端。 */
function fakeMcServer({ version = '1.21.11', protocol = 774, online = 2, motd = 'AI playground' } = {}) {
  const json = JSON.stringify({
    version: { name: version, protocol },
    players: { online, max: 8 },
    description: { text: motd },
  });
  const payload = Buffer.concat([varint(0), mcString(json)]);
  const packet = Buffer.concat([varint(payload.length), payload]);
  const srv = net.createServer((sock) => {
    sock.once('data', () => sock.write(packet));
    sock.on('error', () => {});
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

test('状态查询：拿得到版本 / 协议号 / MOTD / 在线人数', async () => {
  const { srv, port } = await fakeMcServer();
  try {
    const r = await pingServer('127.0.0.1', port, { timeoutMs: 2000 });
    assert.equal(r.ok, true, r.note);
    assert.equal(r.version, '1.21.11');
    assert.equal(r.protocol, 774);
    assert.equal(r.motd, 'AI playground');
    assert.deepEqual(r.players, { online: 2, max: 8 });
    assert.ok(r.latencyMs >= 0);
  } finally {
    srv.close();
  }
});

test('状态查询：端口上是个不认识的东西 → ok=false（别把别人的服务当服务器）', async () => {
  const srv = net.createServer((sock) => sock.once('data', () => sock.write('HTTP/1.1 400 Bad Request\r\n\r\n')));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const r = await pingServer('127.0.0.1', port, { timeoutMs: 1500 });
    assert.equal(r.ok, false);
    assert.ok(r.note);
  } finally {
    srv.close();
  }
});

test('状态查询：没人听 → 快速失败，不挂住', async () => {
  const t0 = Date.now();
  const r = await pingServer('127.0.0.1', 59997, { timeoutMs: 800 });
  assert.equal(r.ok, false);
  assert.ok(Date.now() - t0 < 2000);
});

test('MOTD 组件树（text + extra）能拍平成一行', () => {
  assert.equal(flattenMotd({ text: 'A', extra: [{ text: ' B' }, { text: ' C' }] }), 'A B C');
  assert.equal(flattenMotd('纯字符串'), '纯字符串');
  assert.equal(flattenMotd(undefined), '');
});
