/**
 * capture.test.mjs — 抓帧两条通道里**不依赖游戏**的那部分。
 *
 * 能测的：PPM 解析、cam 探活（pid 文件）、断线分类。
 * 测不了的：真的去抓一帧 —— 那要开着游戏，属于 `--capture-info` 的事。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { camInfo, parsePpm } from '../packages/core/shot.js';
import { classifyDisconnect } from '../apps/mc-now/drivers/mineflayer/index.js';

// ---------------------------------------------------------------- PPM

test('PPM P6：宽高从 header 里读出来，像素一字节不多一字节不少', () => {
  const rgb = Buffer.from([1, 2, 3, 4, 5, 6]);
  const buf = Buffer.concat([Buffer.from('P6\n2 1\n255\n', 'ascii'), rgb]);
  const { width, height, rgb: got } = parsePpm(buf);
  assert.equal(width, 2);
  assert.equal(height, 1);
  assert.deepEqual([...got], [1, 2, 3, 4, 5, 6]);
});

test('PPM：header 里有注释行也能解析（有些工具会写 # comment）', () => {
  const buf = Buffer.concat([Buffer.from('P6\n# made by capture.py\n1 1\n255\n', 'ascii'), Buffer.from([9, 9, 9])]);
  const { width, height, rgb } = parsePpm(buf);
  assert.equal(width, 1);
  assert.equal(height, 1);
  assert.deepEqual([...rgb], [9, 9, 9]);
});

test('PPM：不是 P6 就抛错，不许当成图往下走', () => {
  assert.throws(() => parsePpm(Buffer.from('P3\n1 1\n255\n', 'ascii')), /不是 PPM P6/);
});

// ---------------------------------------------------------------- cam 探活

test('cam.pid 写着已经退掉的进程 → alive=false（别拿它去抓帧）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pn-cam-'));
  try {
    // 999999 这个 pid 基本不可能存在；真要存在了也无所谓，测试机器上不会
    writeFileSync(join(dir, 'cam.pid'), '999999\n', 'utf8');
    const info = camInfo({ camDir: dir });
    assert.equal(info.pid, 999999);
    assert.equal(info.alive, false);
    assert.equal(info.hasShots, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('没有 cam.pid → 一律 null，不炸', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pn-cam-'));
  try {
    const info = camInfo({ camDir: dir });
    assert.equal(info.pid, null);
    assert.equal(info.alive, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 断线分类

test('同名玩家在别处登录 → 致命，不许重连（重连会把人家挤下线）', () => {
  const c = classifyDisconnect('You logged in from another location');
  assert.equal(c.fatal, true);
  assert.match(c.hint, /挤下线/);
});

test('会话无效 → 致命，提示是 online-mode 的锅', () => {
  const c = classifyDisconnect('Failed to verify username! Invalid session');
  assert.equal(c.fatal, true);
  assert.match(c.hint, /online-mode/);
});

test('协议对不上 → 致命，提示用 --mc-version', () => {
  assert.equal(classifyDisconnect('Outdated client! Please use 1.21.11').fatal, true);
  assert.equal(classifyDisconnect('unsupported protocol version').fatal, true);
});

test('普通断线（服务端关了 / 网络抖）→ 可重连', () => {
  for (const reason of ['Server closed', 'socket closed', 'ECONNRESET', 'multiplayer.disconnect.server_shutdown']) {
    assert.equal(classifyDisconnect(reason).fatal, false, `${reason} 不该判成致命`);
  }
});

test('空原因也不许判成致命（宁可多试两次）', () => {
  assert.equal(classifyDisconnect(undefined).fatal, false);
  assert.equal(classifyDisconnect('').fatal, false);
});
