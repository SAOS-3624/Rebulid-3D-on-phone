import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlayPipeline } from '../packages/core/pipeline.js';

const W = 160;
const H = 90;

/** 合成一帧：底色 + 一个跟着帧号走的竖条（保证每帧都不一样）。 */
function frame(i, { bar = true, green = false } = {}) {
  const buf = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const j = (y * W + x) * 3;
      const v = 40 + ((x + y + i * 3) % 60);
      buf[j] = v;
      buf[j + 1] = v + 10;
      buf[j + 2] = v + 20;
    }
  }
  if (bar) {
    const x0 = 20 + ((i * 2) % 80);
    for (let y = 30; y < 60; y += 1) {
      for (let x = x0; x < x0 + 12; x += 1) {
        const j = (y * W + x) * 3;
        buf[j] = 200; buf[j + 1] = 200; buf[j + 2] = 200;
      }
    }
  }
  if (green) {
    for (let y = 40; y < 52; y += 1) {
      for (let x = 90; x < 102; x += 1) {
        const j = (y * W + x) * 3;
        buf[j] = 60; buf[j + 1] = 200; buf[j + 2] = 70;
      }
    }
  }
  return buf;
}

const png = (b) => b && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;

test('一个动作：begin → 40 帧 → end，出一张真 PNG', () => {
  const p = createPlayPipeline({ width: W, height: H, params: { 'wake.longEdgePx': 400 } });
  p.begin('mine', 0);
  for (let i = 0; i < 40; i += 1) p.push({ t: i / 12, wall: i * 83, buf: frame(i) });
  const sheet = p.end(40 * 83);

  assert.ok(sheet, '应该出图');
  assert.ok(png(sheet.png), 'PNG 头不对');
  assert.equal(sheet.label, 'mine');
  assert.equal(sheet.outcome, 'ok');
  assert.ok(sheet.cells >= 2, `至少首尾两格，实际 ${sheet.cells}`);
  assert.ok(sheet.frames >= 2);
  assert.ok(sheet.width >= 400);
});

test('首帧和末帧真的进来了（对应 t≈0 和 t≈39/12）', () => {
  const p = createPlayPipeline({ width: W, height: H, params: { 'wake.longEdgePx': 400 } });
  p.begin('walk', 0);
  for (let i = 0; i < 40; i += 1) p.push({ t: i / 12, wall: i * 83, buf: frame(i) });
  const sheet = p.end(40 * 83);
  const picks = sheet.picks;
  assert.ok(picks.some((x) => x.role === 'first'), '缺首帧');
  assert.ok(picks.some((x) => x.role === 'last'), '缺末帧');
  assert.ok(Math.abs(picks[0].t) < 0.2, `首帧 t=${picks[0].t}`);
  assert.ok(Math.abs(picks[picks.length - 1].t - 39 / 12) < 0.2, `末帧 t=${picks[picks.length - 1].t}`);
});

test('abort 也出图，标 aborted', () => {
  const p = createPlayPipeline({ width: W, height: H, params: { 'wake.longEdgePx': 400 } });
  p.begin('fight', 0);
  for (let i = 0; i < 20; i += 1) p.push({ t: i / 12, wall: i * 83, buf: frame(i) });
  const sheet = p.abort('interrupted', 20 * 83);
  assert.ok(sheet);
  assert.equal(sheet.outcome, 'aborted');
});

test('太短的动作不出图，帧 carry 到下一个动作', () => {
  const p = createPlayPipeline({ width: W, height: H, params: { 'wake.longEdgePx': 400 } });
  p.begin('step', 0);
  p.push({ t: 0, wall: 0, buf: frame(0) });
  p.push({ t: 0.08, wall: 80, buf: frame(1) });
  assert.equal(p.end(120), null, '两帧不该单独出图');

  p.begin('next', 200);
  for (let i = 2; i < 30; i += 1) p.push({ t: i / 12, wall: i * 83, buf: frame(i) });
  const sheet = p.end(30 * 83);
  assert.ok(sheet);
  assert.equal(sheet.label, 'next');
});

test('待机时冒出"新东西"：立刻给一张 watch 小图', () => {
  const p = createPlayPipeline({ width: W, height: H, params: { 'wake.longEdgePx': 400 }, noveltyOpts: { lagSec: 4 / 12, confirmMs: 160 } });
  // 先静止 6 帧当背景
  for (let i = 0; i < 6; i += 1) {
    const r = p.push({ t: i / 12, wall: i * 83, buf: frame(0, { bar: false }) });
    assert.equal(r.sheet, null);
  }
  // 然后中间一直挂一块绿色
  let got = null;
  for (let i = 6; i < 16; i += 1) {
    const r = p.push({ t: i / 12, wall: i * 83, buf: frame(0, { bar: false, green: true }) });
    if (r.sheet) got = r.sheet;
  }
  assert.ok(got, '应该因为"新东西"出图');
  assert.equal(got.label, 'watch');
  assert.equal(got.outcome, 'event');
  assert.ok(png(got.png));
});

test('事件回调：确认新东西的那一刻就同步通知（给语义编码并行用）', () => {
  const seen = [];
  const p = createPlayPipeline({
    width: W, height: H, params: { 'wake.longEdgePx': 400 },
    noveltyOpts: { lagSec: 4 / 12, confirmMs: 160, cooldownMs: 60000 },
    onEvent: (events, frame) => seen.push({ n: events.length, hasHsv: !!frame.hsv, t: frame.t }),
  });
  for (let i = 0; i < 6; i += 1) p.push({ t: i / 12, wall: i * 83, buf: frame(0, { bar: false }) });
  for (let i = 6; i < 16; i += 1) p.push({ t: i / 12, wall: i * 83, buf: frame(0, { bar: false, green: true }) });
  assert.ok(seen.length >= 1, '应该至少回调一次');
  assert.ok(seen[0].n >= 1);
  assert.equal(seen[0].hasHsv, true, '回调要给 hsv，否则调用方还得自己再算一遍');
});

test('事件回调抛异常不能弄挂管线', () => {
  const p = createPlayPipeline({
    width: W, height: H, params: { 'wake.longEdgePx': 400 },
    noveltyOpts: { lagSec: 4 / 12, confirmMs: 160 },
    onEvent: () => { throw new Error('boom'); },
  });
  for (let i = 0; i < 16; i += 1) {
    assert.doesNotThrow(() => p.push({ t: i / 12, wall: i * 83, buf: frame(0, { bar: false, green: i > 5 }) }));
  }
});

test('reset 后不会把上一局的帧带进新窗口', () => {
  const p = createPlayPipeline({ width: W, height: H, params: { 'wake.longEdgePx': 400 } });
  p.begin('a', 0);
  for (let i = 0; i < 20; i += 1) p.push({ t: i / 12, wall: i * 83, buf: frame(i) });
  p.reset();
  p.begin('b', 5000);
  for (let i = 0; i < 20; i += 1) p.push({ t: 5 + i / 12, wall: 5000 + i * 83, buf: frame(i) });
  const sheet = p.end(5000 + 20 * 83);
  assert.ok(sheet);
  assert.ok(sheet.picks.every((x) => x.t > 4.5), '不该有上一局的时间戳');
});
