/**
 * test/threat.test.mjs — 「打还是跑」的规则（纯函数，不碰 MC）。
 *
 * 这些规则**故意写死**：模型看一张静态图判断不了"2.3 m 还是 4.8 m"，
 * 而"血 6 + 三只怪 + 一只苦力怕"这种组合一句话就能定。所以每条都要钉住，
 * 免得以后随手改阈值把"该跑"变成"送死"。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { decideThreat } from '../apps/mc-now/actions/skills.js';

const at = (type, dist) => ({ type, dist, x: 0, y: 100, z: dist });

test('threat：附近没怪 ⇒ ignore', () => {
  assert.equal(decideThreat({ hp: 20, threats: [] }).action, 'ignore');
  assert.equal(decideThreat({ hp: 20, threats: null }).action, 'ignore');
});

test('threat：苦力怕 ≤5 m ⇒ 跑（打赢也是亏）', () => {
  const d = decideThreat({ hp: 20, threats: [at('creeper', 4.2)], hasWeapon: true });
  assert.equal(d.action, 'flee');
  assert.match(d.why, /苦力怕/);
});

test('threat：苦力怕在 8 m 且血满有剑 ⇒ 可以打（还没到爆炸距离）', () => {
  const d = decideThreat({ hp: 20, threats: [at('creeper', 8)], hasWeapon: true });
  assert.equal(d.action, 'fight');
});

test('threat：血 <8 ⇒ 跑，哪怕只有一只', () => {
  const d = decideThreat({ hp: 6, threats: [at('zombie', 4)], hasWeapon: true });
  assert.equal(d.action, 'flee');
  assert.match(d.why, /血/);
});

test('threat：≥3 种不同类型 ⇒ 跑（RCON 数不出只数，只能数种类）', () => {
  const d = decideThreat({ hp: 20, threats: [at('zombie', 3), at('skeleton', 5), at('spider', 6)], hasWeapon: true });
  assert.equal(d.action, 'flee');
  assert.match(d.why, /3 种/);
});

test('threat：手上没武器 ⇒ 跑', () => {
  const d = decideThreat({ hp: 20, threats: [at('zombie', 4)], hasWeapon: false });
  assert.equal(d.action, 'flee');
  assert.match(d.why, /武器/);
});

test('threat：血满 + 有剑 + 一两种 ⇒ 打', () => {
  assert.equal(decideThreat({ hp: 20, threats: [at('zombie', 3)], hasWeapon: true }).action, 'fight');
  assert.equal(decideThreat({ hp: 14, threats: [at('skeleton', 5), at('zombie', 7)], hasWeapon: true }).action, 'fight');
  /** 同一种来三只 —— 观测只能说"有僵尸"，不能凭它判"三只"（所以这里仍判打） */
  assert.equal(decideThreat({ hp: 20, threats: [at('zombie', 3), at('zombie', 4), at('zombie', 5)], hasWeapon: true }).action, 'fight');
});

test('threat：贴脸（≤1.5 m）⇒ 打，别转身（转身就是白挨一下）', () => {
  const d = decideThreat({ hp: 12, threats: [at('zombie', 1.2)], hasWeapon: true });
  assert.equal(d.action, 'fight');
  assert.match(d.why, /贴脸/);
});

test('threat：目标取最近那只，不是列表第一只', () => {
  const d = decideThreat({ hp: 20, threats: [at('zombie', 6), at('spider', 2)], hasWeapon: true });
  assert.equal(d.target.type, 'spider');
});

test('threat：距离读不出来（NaN）的那条不算威胁', () => {
  assert.equal(decideThreat({ hp: 20, threats: [{ type: 'zombie', dist: NaN }] }).action, 'ignore');
});
