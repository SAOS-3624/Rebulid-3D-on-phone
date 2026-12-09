/**
 * play-prompt.test.mjs — 提示词能不能**加载**。
 *
 * 这个文件短得可疑，但它值一个文件：
 * `packages/core/brain/play-prompt.js` 整个是一段模板字符串，里面出现一个反引号就是 **SyntaxError**，
 * 而它只被 `bin/fake-host.mjs` 引用 —— 单测不 import 它、`--no-host` 的跑法也不 import 它，
 * 于是"AI 的脑子根本加载不起来"可以一路潜伏到真机上（2026-11-29 就是这样：
 * 宿主每 2 秒崩一次、重启 10 次，而所有单测全绿）。
 *
 * 所以这里只做三件事：能 import、非空、正文里没有反引号。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { PLAY_SYSTEM } from '../packages/core/brain/play-prompt.js';
import { buildPlayMessages } from '../packages/core/brain/play-prompt.js';

test('play-prompt：能加载，且正文里没有反引号（有一个就是语法错）', () => {
  assert.equal(typeof PLAY_SYSTEM, 'string');
  assert.ok(PLAY_SYSTEM.length > 500, `提示词太短：${PLAY_SYSTEM.length}`);
  assert.equal((PLAY_SYSTEM.match(/`/g) ?? []).length, 0, '模板字符串里混进了反引号');
});

test('play-prompt：拼出来的消息里有 system + 一条 user（带动作清单和这一轮的处境）', () => {
  const msgs = buildPlayMessages({
    observation: '第 1 轮：画面里是一片草地',
    actions: [{ id: 'wait', params: { sec: { type: 'number', min: 0, max: 30, default: 1 } }, title: '等一会儿' }],
    hints: '1 格 = 1 米',
  });
  assert.ok(Array.isArray(msgs) && msgs.length === 2, `消息条数不对：${msgs.length}`);
  assert.equal(msgs[0].role, 'system');
  assert.equal(msgs[1].role, 'user');
  const all = JSON.stringify(msgs);
  assert.match(all, /wait\(sec:number/, '动作清单要带参数签名进提示词');
  assert.match(all, /第 1 轮/, '这一轮的处境要进提示词');
  assert.match(all, /1 格 = 1 米/, 'hints 要进提示词');
});
