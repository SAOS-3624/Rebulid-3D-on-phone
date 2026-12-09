import test from 'node:test';
import assert from 'node:assert/strict';
import { createTimebase, clampFps } from '../packages/core/timebase.js';
import { PARAMS, resolveParams, validateParam, parseAssignments, describeParams } from '../packages/core/params.js';

test('timebase：秒 ↔ 帧 往返一致', () => {
  const tb = createTimebase({ fps: 12 });
  assert.equal(tb.frames(2), 24);
  assert.equal(tb.sec(24), 2);
  assert.equal(tb.ms(12), 1000);
  assert.equal(tb.framesMs(250), 3);
});

test('timebase：帧率非法值被夹住，不会算出 0 帧', () => {
  assert.equal(clampFps(0), 1);
  assert.equal(clampFps(1000), 60);
  assert.equal(clampFps('abc'), 12);
  const tb = createTimebase({ fps: 0.1 });
  assert.equal(tb.fps, 1);
  assert.ok(tb.frames(0.1) >= 1);
});

test('timebase：改帧率会通知订阅者，并且帧数跟着变', () => {
  const tb = createTimebase({ fps: 12 });
  let got = null;
  const off = tb.onChange((f) => { got = f; });
  assert.equal(tb.setFps(30), true);
  assert.equal(got, 30);
  assert.equal(tb.frames(2), 60);
  assert.equal(tb.setFps(30), false, '同一个值不算变');
  off();
  tb.setFps(8);
  assert.equal(got, 30, '取消订阅后不该再收到');
});

test('params：默认值全部在 [min,max] 内，且**时间类**参数名字带单位', () => {
  for (const [k, s] of Object.entries(PARAMS)) {
    assert.ok(s.def >= s.min && s.def <= s.max, `${k} 默认值越界`);
    // 真正的规则：秒/毫秒/比例必须在名字里写出来。
    // 个数（count）和像素（px）本来就该用裸名，不参与这条。
    const must = { s: /Sec$|Sec[A-Z]/, ms: /Ms$|Ms[A-Z]/, pct: /Pct$|Pct[A-Z]/ }[s.unit];
    if (must) assert.match(k, must, `${k} 的单位是 ${s.unit}，名字里应该带出来`);
  }
});

test('params：越界值夹回去并留 warning，不抛', () => {
  const r = resolveParams({ 'capture.fps': 999, 'gate.tau': -5 });
  assert.equal(r.values.capture.fps, 60);
  assert.equal(r.values.gate.tau, 1);
  assert.equal(r.warnings.length, 2);
});

test('params：未知键只警告，不炸（旧配置文件要能读）', () => {
  const r = resolveParams({ 'old.removedKey': 3 });
  assert.equal(r.warnings.length, 1);
  assert.equal(r.values.capture.fps, 12);
});

test('params：非数字走默认值并警告', () => {
  const r = resolveParams({ 'gate.tau': 'abc' });
  assert.equal(r.values.gate.tau, PARAMS['gate.tau'].def);
  assert.match(r.warnings[0], /不是数字/);
});

test('params：--set 解析支持逗号和多次', () => {
  const o = parseAssignments(['gate.tau=20', 'action.midFlushSec=30,wake.maxFrames=6']);
  assert.deepEqual(o, { 'gate.tau': 20, 'action.midFlushSec': 30, 'wake.maxFrames': 6 });
  assert.throws(() => parseAssignments(['gate.tau']), /key=value/);
});

test('params：单参数校验给出夹取结果', () => {
  assert.equal(validateParam('wake.maxFrames', 99).value, 16);
  assert.equal(validateParam('wake.maxFrames', 99).ok, false);
  assert.equal(validateParam('nope.nope', 1).reason, 'unknown');
});

test('params：describe 能给文档用', () => {
  const d = describeParams();
  assert.ok(d.length > 20);
  assert.ok(d.every((x) => x.key && x.unit && x.doc));
});
