/**
 * sense-note.test.mjs — 「身体感觉」那段的边界。
 *
 * 这段逻辑最容易犯的错**不是写不出来，是写得太吵**：
 * 每轮都报"你有 20 点血"会让提示词里全是废话，模型反而看不见真正要紧的那条。
 * 所以这里的断言一半是"该说的说了"，另一半是"不该说的别说"。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { senseNoteOf } from '../apps/mc-now/server/session.js';

/** 一个"什么都没发生"的基线：满氧、满血、不饿、空手、踩实、没着火。 */
const BASE = Object.freeze({
  air: 300, hp: 20, food: 20, item: null, onGround: true, fall: 0, fire: -20,
});

const at = (patch = {}) => ({ ...BASE, ...patch });

test('满状态且没变化 → 一个字都不说', () => {
  assert.equal(senseNoteOf(BASE, BASE), '');
});

test('第一次调用（没有上一轮）也不说 —— 只报"变化"，不报"现状"', () => {
  // 第一条 text 里堆一堆"你有 20 点血"就是噪声
  assert.equal(senseNoteOf(null, BASE), '');
  assert.equal(senseNoteOf(null, at({ air: 300 })), '');
});

test('沉进水里 → 提示开始憋气（带百分比）', () => {
  const t = senseNoteOf(at({ air: 300 }), at({ air: 240 }));
  assert.match(t, /沉进水里/);
  assert.match(t, /80%/);
});

test('水下憋气分三档：70% 沉默、40% 提醒、15% 喊救命', () => {
  // 70%（210/300）只是刚下水，别每轮都念叨
  assert.equal(senseNoteOf(at({ air: 240 }), at({ air: 210 })), '');
  assert.match(senseNoteOf(at({ air: 210 }), at({ air: 120 })), /先浮上去/);
  const dying = senseNoteOf(at({ air: 120 }), at({ air: 45 }));
  assert.match(dying, /快憋死了/);
  assert.match(dying, /swim/, '必须给出"该做什么"，不能只说"你快死了"');
});

test('浮出水面 → 说一句"能喘气了"（正反馈只给一次）', () => {
  assert.match(senseNoteOf(at({ air: 100 }), at({ air: 300 })), /能喘气了/);
  // 一直在水面上就不要再说了
  assert.equal(senseNoteOf(at({ air: 300 }), at({ air: 300 })), '');
});

test('掉血 → 报掉了几点、剩多少', () => {
  const t = senseNoteOf(at({ hp: 20 }), at({ hp: 14 }));
  assert.match(t, /掉了 6 点血/);
  assert.match(t, /现在 14\/20/);
});

test('血多的时候不许喊危险，血低的时候必须喊', () => {
  // 20 → 18，掉了 2 点，但不该说"很危险"
  assert.doesNotMatch(senseNoteOf(at({ hp: 20 }), at({ hp: 18 })), /危险/);
  // 7 → 5，穿过 6 的线
  assert.match(senseNoteOf(at({ hp: 7 }), at({ hp: 5 })), /很危险/);
});

test('血量没变就不说话（HUD 上一直有，不用每轮念）', () => {
  assert.equal(senseNoteOf(at({ hp: 20 }), at({ hp: 20 })), '');
});

test('着火 → 说，而且要说怎么办', () => {
  const t = senseNoteOf(at({ fire: -20 }), at({ fire: 160 }));
  assert.match(t, /着火了/);
  assert.match(t, /跳进水里|离开火源/);
  // 一直在烧就不要每轮重复
  assert.equal(senseNoteOf(at({ fire: 160 }), at({ fire: 120 })), '');
});

test('饿了 → 只在跨过阈值那一下说', () => {
  assert.equal(senseNoteOf(at({ food: 10 }), at({ food: 9 })), '');
  assert.match(senseNoteOf(at({ food: 8 }), at({ food: 5 })), /饿了/);
});

test('脚下悬空且掉了一段 → 说；只是从台阶上下来（<1.5 格）就不说', () => {
  assert.match(senseNoteOf(at(), at({ onGround: false, fall: 3.2 })), /悬空/);
  assert.equal(senseNoteOf(at(), at({ onGround: false, fall: 0.8 })), '');
});

test('手上换东西 → 说，并翻成中文（认识的）', () => {
  assert.match(senseNoteOf(at(), at({ item: { id: 'iron_pickaxe', count: 1 } })), /铁镐/);
  assert.match(senseNoteOf(at({ item: { id: 'torch', count: 12 } }), at()), /空手/);
});

test('不认识的物品 → 用 id 兜底，不要显示 minecraft: 前缀', () => {
  const t = senseNoteOf(at(), at({ item: { id: 'polished_deepslate', count: 3 } }));
  assert.match(t, /polished_deepslate/);
  assert.doesNotMatch(t, /minecraft:/);
});

test('多件事同时发生 → 每条各占一行（模型按行读）', () => {
  const t = senseNoteOf(at({ air: 300, hp: 20 }), at({ air: 60, hp: 12 }));
  assert.match(t, /快憋死了/);
  assert.match(t, /掉了 8 点血/);
  assert.equal(t.split('\n').filter(Boolean).length, 2);
});

test('没探针（全是 null）→ 静默，不许抛错、不许报"0 血"', () => {
  const blank = { air: null, hp: null, food: null, item: null, onGround: null, fall: 0, fire: null };
  assert.equal(senseNoteOf(blank, blank), '');
  assert.equal(senseNoteOf(BASE, blank), '');
  assert.equal(senseNoteOf(blank, BASE), '');
});
