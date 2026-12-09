/**
 * act-parse.test.mjs — `--do` 那串指令的解析。
 *
 * 这一层是 AI 和驱动器之间唯一的"语言"，解析错了就是**转错方向**或者**走错距离**，
 * 比崩了更难发现。所以边界（负数、中文分号、缺参数、乱造的动词）都要钉住。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseScript } from '../apps/mc-now/act.mjs';

test('两条用分号隔开', () => {
  assert.deepEqual(parseScript('turn 60; walk 3'), [
    { action: 'turn', args: { deg: 60 }, raw: 'turn 60' },
    { action: 'walk', args: { m: 3 }, raw: 'walk 3' },
  ]);
});

test('中文分号和换行也认（AI 写哪种都能跑）', () => {
  const got = parseScript('turn 90；jump\nstrafe -2');
  assert.deepEqual(got.map((s) => s.action), ['turn', 'jump', 'strafe']);
  assert.deepEqual(got[2].args, { m: -2 });
});

test('负数保留符号', () => {
  assert.deepEqual(parseScript('turn -90')[0].args, { deg: -90 });
  assert.deepEqual(parseScript('look -15')[0].args, { deg: -15 });
});

test('walk 的 sprint 开关', () => {
  assert.deepEqual(parseScript('walk 3 sprint')[0].args, { m: 3, sprint: true });
});

test('say 整行都是文本，不按空格切', () => {
  const got = parseScript('say 你好，我来了 别开枪');
  assert.equal(got[0].action, 'say');
  assert.equal(got[0].args.text, '你好，我来了 别开枪');
});

test('goto 三个数字（也认逗号）', () => {
  assert.deepEqual(parseScript('goto 100 64 -20')[0].args, { x: 100, y: 64, z: -20 });
  assert.deepEqual(parseScript('goto 1,2,3')[0].args, { x: 1, y: 2, z: 3 });
});

test('不带参数的动词', () => {
  for (const v of ['stop', 'jump', 'dig', 'attack', 'use']) {
    const got = parseScript(v);
    assert.deepEqual(got[0].args, {}, `${v} 应该允许空参数`);
  }
});

test('带次数的动词', () => {
  assert.deepEqual(parseScript('jump 3')[0].args, { n: 3 });
  assert.deepEqual(parseScript('dig 5')[0].args, { n: 5 });
});

test('缺数字要报错，不能静默当 0', () => {
  // 0 度和"没说"是两件事：静默按 0 处理，AI 会以为转了
  assert.match(parseScript('turn')[0].error, /需要.*数字/);
  assert.match(parseScript('walk')[0].error, /需要.*数字/);
});

test('第一个参数不是数字要报错', () => {
  assert.match(parseScript('walk 三米')[0].error, /必须是数字/);
});

test('不认识的动词要报错（别悄悄忽略）', () => {
  assert.match(parseScript('fly 10')[0].error, /不认识的动词/);
});

test('空串和纯分隔符返回空数组', () => {
  assert.deepEqual(parseScript(''), []);
  assert.deepEqual(parseScript(' ;  ；\n '), []);
});
