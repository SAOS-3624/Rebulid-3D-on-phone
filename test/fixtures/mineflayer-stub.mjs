#!/usr/bin/env node
/**
 * test/fixtures/mineflayer-stub.mjs — 只实现协议、不碰 Minecraft 的假 sidecar。
 *
 * 测试绝不能装 mineflayer、连 25565 或碰真网络。这个脚本用同一个 stdio 协议
 * 回答，让主包侧适配器的 spawn/JSON 行/超时/取消/重连全部能被离线验证。
 *
 * 支持 --mode=normal|slow|drop|nosupport，额外开关：
 *   --log=<path>        把收到的每条 op 追加写进文件（测试断言用）
 *   --badline           在 ready 后故意吐一行坏 JSON（测协议健壮性）
 *   --reject-reconnect  drop 模式下：第一次断开后，后续 connect 一律回失败（测重连超限）
 *   --drop-always       drop 模式下：每次连上都主动断开（测连续掉线）
 */

import process from 'node:process';
import readline from 'node:readline';
import { appendFileSync } from 'node:fs';

const argv = process.argv.slice(2);

// Node 的 `node --test` 会把 test/ 下所有 .mjs 都当测试文件跑。这个 stub 无参数
// 被误跑时应该安静退出，否则它会打印 {"event":"ready"} 污染 TAP，还会等着 stdin。
// 真实测试通过 spawnFn 起它时一定带 --mode=...，所以这里不会误伤。
if (argv.length === 0) process.exit(0);

const mode = (argv.find((a) => a.startsWith('--mode='))?.slice('--mode='.length)) || 'normal';
const logPath = argv.find((a) => a.startsWith('--log='))?.slice('--log='.length) || null;
const badline = argv.includes('--badline');
const rejectReconnect = argv.includes('--reject-reconnect');
const dropAlways = argv.includes('--drop-always');

let connected = false;
let connectCount = 0;
let pendingRun = null; // { id, timer }

function send(obj) {
  try {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  } catch {
    process.exit(0);
  }
}

function record(msg) {
  if (!logPath) return;
  try {
    appendFileSync(logPath, `${JSON.stringify(msg)}\n`, 'utf8');
  } catch {
    // 日志写不进去不影响协议本身
  }
}

function ok(id, extra = {}) {
  send({ id, ok: true, ...extra });
}

function fail(id, error) {
  send({ id, ok: false, error: String(error) });
}

function scheduleDisconnect(ms) {
  setTimeout(() => {
    if (!connected) return;
    connected = false;
    send({ event: 'status', connected: false });
    send({ event: 'disconnect', reason: 'stub 主动断开' });
  }, ms);
}

function handleConnect(msg) {
  connectCount += 1;
  if (mode === 'drop' && connectCount >= 2 && rejectReconnect) {
    fail(msg.id, 'stub 拒绝重连');
    return;
  }
  connected = true;
  ok(msg.id);
  send({ event: 'status', connected: true });
  if (mode === 'drop' && (connectCount === 1 || dropAlways)) {
    scheduleDisconnect(20);
  }
}

function answerRun(msg) {
  const { id, action } = msg;
  if (mode === 'nosupport') {
    send({ id, ok: false, reason: 'unsupported', detail: `stub(nosupport) 不执行 ${action}` });
    return;
  }
  if (!['follow', 'come', 'say', 'goto', 'stop'].includes(action)) {
    send({ id, ok: false, reason: 'unsupported', detail: `stub 不认识 ${action}` });
    return;
  }
  if (action === 'stop') {
    send({ id, ok: true, detail: 'stub stopped（已停寻路并松键）' });
    return;
  }
  // slow 模式连 say 也挂住：测试要的是“run 会阻塞”，不关心是哪个动作。
  if (mode === 'slow') {
    pendingRun = {
      id,
      timer: setTimeout(() => {
        pendingRun = null;
        send({ id, ok: true, detail: 'stub slow done' });
      }, 5000),
    };
    return;
  }
  if (action === 'say') {
    send({ id, ok: true, detail: `stub said: ${msg.args?.text ?? ''}` });
    return;
  }
  if (mode === 'drop' && !connected) {
    send({ id, ok: false, reason: 'disconnected', detail: 'stub 当前没有连接' });
    return;
  }
  setTimeout(() => {
    send({ id, ok: true, detail: `stub ${action} done` });
  }, 5);
}

function handle(msg) {
  switch (msg.op) {
    case 'hello':
      ok(msg.id, { version: 1, node: process.version, mineflayer: 'stub' });
      return;
    case 'connect':
      handleConnect(msg);
      return;
    case 'run':
      answerRun(msg);
      return;
    case 'cancel':
      ok(msg.id);
      if (pendingRun) {
        clearTimeout(pendingRun.timer);
        const { id } = pendingRun;
        pendingRun = null;
        send({ id, ok: false, reason: 'cancelled', detail: 'stub 收到 cancel' });
      }
      return;
    case 'pause':
    case 'resume':
      ok(msg.id);
      return;
    case 'status':
      ok(msg.id, {
        connected,
        position: { x: 0, y: 64, z: 0 },
        health: 20,
        food: 20,
        inventory: { stone: 16 },
        players: [{ name: 'Steve', distance: 3.2 }],
      });
      return;
    case 'say':
      ok(msg.id);
      return;
    case 'dispose': {
      if (pendingRun) {
        clearTimeout(pendingRun.timer);
        pendingRun = null;
      }
      const line = `${JSON.stringify({ id: msg.id, ok: true })}\n`;
      process.stdout.write(line, () => {
        setTimeout(() => process.exit(0), 10);
      });
      return;
    }
    default:
      fail(msg.id, `stub 不认识的 op：${msg.op}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  record(msg);
  handle(msg);
});
rl.on('close', () => process.exit(0));

process.stdout.on('error', () => process.exit(0));

send({ event: 'ready' });
if (badline) {
  setTimeout(() => {
    try {
      process.stdout.write('{this is not json\n');
    } catch {
      /* ignore */
    }
  }, 5);
}
