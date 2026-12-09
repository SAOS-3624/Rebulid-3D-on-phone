/**
 * rcon.test.mjs — `/data get` 那几种输出格式的解析。
 *
 * 这一组最贵的一条是**科学计数法**：MC 打印浮点用的是 `Float.toString`，
 * 值接近 0 时会变成 `-6.914139E-6f`。而 yaw 恰好经常接近 0（`level` 放平之后、
 * `turn` 转回正前方之后），解析失败的表现是"读不到朝向"，
 * 而 RCON 明明好好地回了 —— 2026-11-29 真机就是这么卡了两小时。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parsePos, parseRotation, parseHealth, parseScalar, parseItem, tidyDataReply } from '../apps/mc-now/rcon.js';

test('parsePos：普通 + 科学计数法 + 没有字段', () => {
  assert.deepEqual(
    parsePos('ai has the following entity data: [12.5d, 64.0d, -33.25d]'),
    { x: 12.5, y: 64, z: -33.25 },
  );
  // 坐标在原点附近时 MC 会给科学计数法
  assert.deepEqual(
    parsePos('ai has the following entity data: [1.0E-4d, 64.0d, -3.5E-5d]'),
    { x: 1e-4, y: 64, z: -3.5e-5 },
  );
  assert.equal(parsePos('Found no elements matching Pos'), null);
  assert.equal(parsePos(''), null);
});

test('parseRotation：yaw 接近 0 时是科学计数法（真机实测的原样字符串）', () => {
  // -0 和 0 在这里没区别（deepEqual 会较真，所以用容差比）
  const near = (r, yaw, pitch) => {
    assert.ok(r, '应当解析出来');
    assert.ok(Math.abs(r.yaw - yaw) < 1e-9, `yaw ${r.yaw} ≠ ${yaw}`);
    assert.ok(Math.abs(r.pitch - pitch) < 1e-9, `pitch ${r.pitch} ≠ ${pitch}`);
  };
  // 2026-11-29 真机抓到的原文
  near(parseRotation('ai has the following entity data: [-6.914139E-6f, 0.0f]'), -6.914139e-6, 0);
  near(parseRotation('ai has the following entity data: [93.6f, 12.3f]'), 93.6, 12.3);
  near(parseRotation('ai has the following entity data: [-179.99f, -0.0f]'), -179.99, 0);
  assert.equal(parseRotation('Found no elements'), null);
});

test('parseHealth / parseScalar：类型后缀（f/s/d/b）与"压根没有"', () => {
  assert.equal(parseHealth('ai has the following entity data: 20.0f'), 20);
  assert.equal(parseHealth('ai has the following entity data: 0.0f'), 0);
  assert.equal(parseScalar('ai has the following entity data: 300s'), 300);
  assert.equal(parseScalar('ai has the following entity data: 1.0E-4f'), 1e-4);
  assert.equal(parseScalar('ai has the following entity data: 1b'), 1);
  // 空手不是 0，是"没有这件东西"
  assert.equal(parseScalar('Found no elements matching SelectedItem'), null);
});

test('parseItem / tidyDataReply', () => {
  assert.deepEqual(
    parseItem('ai has the following entity data: {count: 3b, id: "minecraft:torch"}'),
    { id: 'torch', count: 3 },
  );
  assert.equal(parseItem('Found no elements matching SelectedItem'), null);
  assert.equal(tidyDataReply('ai has the following entity data: 20.0f'), '20.0f');
  assert.equal(tidyDataReply(''), '');
});
