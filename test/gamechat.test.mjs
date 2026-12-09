/**
 * gamechat.test.mjs — 玩家的"说话"从哪来。
 *
 * 这一层的错法都很安静：正则差一个字符 → 一条消息都收不到，而且不报错。
 * 所以用例全部用**服务器日志的真实格式**。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createGameChat, parseChatLine } from '../apps/mc-now/gamechat.js';

test('parseChatLine：1.19+ 的离线模式格式（[Not Secure] 前缀）', () => {
  const r = parseChatLine('[02:30:00] [Server thread/INFO]: [Not Secure] <dsh> 你好啊');
  assert.deepEqual(r, { name: 'dsh', text: '你好啊' });
});

test('parseChatLine：没有前缀的老格式也认', () => {
  assert.deepEqual(parseChatLine('[02:30:00] [Server thread/INFO]: <dsh> hi'),
    { name: 'dsh', text: 'hi' });
});

test('parseChatLine：系统行/进服提示不算玩家说话', () => {
  for (const line of [
    '[02:15:54] [Server thread/INFO]: ai joined the game',
    '[02:15:54] [Server thread/INFO]: Done (0.779s)! For help, type "help"',
    '[02:16:00] [Server thread/INFO]: Saving the game (this may take a moment!)',
    '[02:16:01] [Server thread/WARN]: Can\'t keep up! Is the server overloaded?',
    '',
    'garbage',
  ]) {
    assert.equal(parseChatLine(line), null, `不该被当成聊天：${line}`);
  }
});

test('parseChatLine：名字里有下划线/数字都行，正文里的 <> 不影响', () => {
  assert.deepEqual(parseChatLine('[t] [Server thread/INFO]: <player_1> a<b>c'),
    { name: 'player_1', text: 'a<b>c' });
});

function mk() {
  const dir = mkdtempSync(join(tmpdir(), 'pn-chat-'));
  const logFile = join(dir, 'latest.log');
  writeFileSync(logFile, '[00:00:00] [Server thread/INFO]: ai joined the game\n');
  const got = [];
  const chat = createGameChat({
    files: [logFile],
    ignore: ['ai'],
    onUser: (m) => got.push(m),
  });
  return { dir, logFile, chat, got, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('gamechat：玩家说了话就回调，且**不重放**启动前的历史', () => {
  const m = mk();
  m.chat.tick();                       // 先跑一次：历史里的东西不该被交出去
  assert.equal(m.got.length, 0, '启动前的历史不该重放');

  appendFileSync(m.logFile, '[02:30:00] [Server thread/INFO]: [Not Secure] <dsh> 一起打怪吗\n');
  m.chat.tick();
  assert.deepEqual(m.got.map((x) => x.text), ['一起打怪吗']);
  assert.equal(m.got[0].name, 'dsh');
  assert.equal(m.got[0].via, 'server-log');
  m.done();
});

test('gamechat：AI 自己说的话不回调（否则它会自己跟自己聊）', () => {
  const m = mk();
  m.chat.tick();
  appendFileSync(m.logFile, '[02:31:00] [Server thread/INFO]: [Not Secure] <ai> 我在挖矿\n');
  m.chat.tick();
  assert.equal(m.got.length, 0, '自己的话不该回来');
  assert.equal(m.chat.stats().dropped, 1);
  m.done();
});

test('gamechat：只交出新增的行（字节偏移继续读，不重复）', () => {
  const m = mk();
  m.chat.tick();
  appendFileSync(m.logFile, '[02:32:00] [Server thread/INFO]: [Not Secure] <dsh> 一\n');
  m.chat.tick();
  appendFileSync(m.logFile, '[02:32:05] [Server thread/INFO]: [Not Secure] <dsh> 二\n');
  m.chat.tick();
  m.chat.tick();
  assert.deepEqual(m.got.map((x) => x.text), ['一', '二'], '不该重复，也不该漏');
  m.done();
});

test('gamechat：半行（还没写完）不算，等下一次读', () => {
  const m = mk();
  m.chat.tick();
  appendFileSync(m.logFile, '[02:33:00] [Server thread/INFO]: [Not Secure] <dsh> 半句话');  // 没有 \n
  m.chat.tick();
  assert.equal(m.got.length, 0, '半行不该交出去');
  appendFileSync(m.logFile, '说完了\n');
  m.chat.tick();
  assert.deepEqual(m.got.map((x) => x.text), ['半句话 说完了'.replace(' ', '')]);
  m.done();
});

test('gamechat：chat.jsonl 那条路也能用（插件模式）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pn-chat2-'));
  const jl = join(dir, 'chat.jsonl');
  writeFileSync(jl, '');
  const got = [];
  const chat = createGameChat({ files: [], chatJsonl: jl, onUser: (m) => got.push(m) });
  chat.tick();
  appendFileSync(jl, `${JSON.stringify({ role: 'user', text: '悬浮窗里说的话' })}\n`);
  appendFileSync(jl, `${JSON.stringify({ role: 'assistant', text: '这条不算' })}\n`);
  chat.tick();
  assert.deepEqual(got.map((x) => x.text), ['悬浮窗里说的话']);
  assert.equal(got[0].via, 'chat.jsonl');
  rmSync(dir, { recursive: true, force: true });
});
