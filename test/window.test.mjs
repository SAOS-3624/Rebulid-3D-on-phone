/**
 * window.test.mjs — 出图的四条硬要求（方案 §14.8 第 3 条）。
 *
 * 1. **首帧在**：没有"做之前"那张，模型判不了因果。
 * 2. **末帧 = 最后一帧**：不是"最后留下的那一帧"，是**时间上最后进来**的那一帧。
 * 3. **≤ maxCells**：多出来的只能丢中间帧。
 * 4. 待机事件 ≥2 帧；7 秒兜底**允许 1 帧**（这是 §3.3 唯一的例外）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createWindow } from '../packages/core/window.js';

const W = 320;
const H = 180;
const FPS = 12;

/** 纯色 + 一块会动的东西（背景静止，才有真正的"变化"） */
function frame(n, { block = true, shift = 0 } = {}) {
  const buf = Buffer.allocUnsafe(W * H * 3);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 3;
      buf[i] = 40 + ((x + shift) % 8); buf[i + 1] = 60; buf[i + 2] = 80;
    }
  }
  if (block) {
    const bx = 10 + (n * 37) % (W - 40);
    const by = 20 + (n * 23) % (H - 50);
    for (let y = by; y < by + 30; y += 1) {
      for (let x = bx; x < bx + 30; x += 1) {
        const i = (y * W + x) * 3;
        buf[i] = 250; buf[i + 1] = 240; buf[i + 2] = 200;
      }
    }
  }
  return buf;
}

function mk(opts = {}) {
  return createWindow({
    width: W, height: H, fps: FPS, overlay: null, novelty: false, ...opts,
  });
}

test('window：动作窗口 —— 首帧在、末帧是最后一帧、≤16 格', () => {
  const win = mk();
  let t = 0;
  // 先跑 2 秒待机，让 pipeline / 环形缓冲有底
  for (let i = 0; i < 24; i += 1) { win.push({ t, wall: 1000 + i * 83, buf: frame(i) }); t += 1 / FPS; }

  // 首帧 = 动作开始**前**最后一帧（"做之前"那张），不是 beginAction 传进去的标记时刻
  const firstT = win.last.t;
  win.beginAction(t);
  for (let i = 0; i < 120; i += 1) { win.push({ t, wall: 3000 + i * 83, buf: frame(100 + i, { shift: i * 3 }) }); t += 1 / FPS; }
  const lastArrived = win.last.t;
  const sheet = win.endAction(t, 'action_done');

  assert.ok(sheet, '动作结束必须出一张图');
  assert.ok(sheet.cells.length <= 16, `格数 ${sheet.cells.length} 超过 16`);
  assert.equal(sheet.frames[0].role, 'first', '第一格必须是首帧');
  assert.ok(Math.abs(sheet.frames[0].t - firstT) < 0.05, `首帧时刻 ${sheet.frames[0].t} 不等于动作开始 ${firstT}`);
  const last = sheet.cells.find((c) => c.role === 'last');
  assert.ok(last, '必须有末帧');
  assert.ok(Math.abs(last.t - lastArrived) < 0.02, `末帧 ${last.t} 不是最后一帧 ${lastArrived}`);
  assert.equal(sheet.cells.at(-1).role, 'last', '末帧必须在最后一格（格子按时间排）');
});

test('window：manual 模式不许偷偷自动出图（10 秒动作只出 1 张）', () => {
  const win = mk();
  let t = 0;
  for (let i = 0; i < 12; i += 1) { win.push({ t, wall: i * 83, buf: frame(i) }); t += 1 / FPS; }
  win.beginAction(t);
  const before = win.stats().sheets;
  for (let i = 0; i < 120; i += 1) { win.push({ t, wall: 1000 + i * 83, buf: frame(50 + i, { shift: i * 7 }) }); t += 1 / FPS; }
  assert.equal(win.stats().sheets, before, '动作窗口里 pipeline 一帧都不许自己 flush');
  const sheet = win.endAction(t, 'action_done');
  assert.equal(win.stats().sheets, before + 1, '动作结束才出一张');
  assert.ok(sheet);
});

test('window：动作里一帧都没进来 → 仍然给 1 张（首帧就是末帧）', () => {
  const win = mk();
  win.push({ t: 0, wall: 1, buf: frame(0) });
  win.beginAction(0.08);
  const sheet = win.endAction(0.08, 'action_done');
  assert.ok(sheet, '短动作也必须出图');
  assert.equal(sheet.cells.length, 1);
  assert.equal(sheet.frames[0].role, 'last');
});

test('window：midAction 之后 segFirst 换成当前帧（下一段才有"做之前"）', () => {
  const win = mk();
  let t = 0;
  for (let i = 0; i < 24; i += 1) { win.push({ t, wall: i * 83, buf: frame(i) }); t += 1 / FPS; }
  win.beginAction(t);
  for (let i = 0; i < 24; i += 1) { win.push({ t, wall: 2000 + i * 83, buf: frame(30 + i, { shift: i * 5 }) }); t += 1 / FPS; }
  const mid = win.midAction(t);
  assert.ok(mid, '中途要能开箱');
  const midT = win.last.t;
  for (let i = 0; i < 24; i += 1) { win.push({ t, wall: 4000 + i * 83, buf: frame(80 + i, { shift: i * 9 }) }); t += 1 / FPS; }
  const end = win.endAction(t, 'action_done');
  assert.ok(Math.abs(end.frames[0].t - midT) < 0.02, 'midAction 之后的首帧应该是 mid 那一刻');
});

test('window：待机事件 ≥2 帧（变化前 + 末帧），≤ idleMaxCells', () => {
  const win = mk({ novelty: false, idleMaxCells: 6 });
  let t = 0;
  for (let i = 0; i < 60; i += 1) { win.push({ t, wall: i * 83, buf: frame(i) }); t += 1 / FPS; }
  const sheet = win.idleEvent({ t, refT: t - 2 });
  assert.ok(sheet);
  assert.ok(sheet.cells.length >= 2, '待机事件图最少 2 帧');
  assert.ok(sheet.cells.length <= 6, `待机图 ${sheet.cells.length} 格超过 6`);
  assert.equal(sheet.frames[0].role, 'before');
  assert.equal(sheet.frames.at(-1).role, 'last');
  assert.ok(Math.abs(sheet.frames.at(-1).t - win.last.t) < 0.02, '最后一格必须是现在');
});

test('window：7 秒兜底允许只有 1 帧（唯一例外）', () => {
  const win = mk();
  win.push({ t: 0, wall: 1, buf: frame(0) });
  const sheet = win.idleTimeout(1);
  assert.ok(sheet);
  assert.equal(sheet.cells.length, 1, '兜底图就是 1 帧');
  assert.equal(sheet.frames[0].role, 'last');
});

test('window：待机时重复帧太多就压到 idleMinFrames 以下 → 不出图', () => {
  const win = mk({ idleMinFrames: 2 });
  win.push({ t: 0, wall: 1, buf: frame(0) });
  const sheet = win.idleEvent({ t: 0, refT: -2 });
  assert.equal(sheet, null, '只有"现在"一帧时，待机事件不许出图（那是兜底图的事）');
});

test('window：busy 时不跑 novelty（动作窗口里没有待机事件）', () => {
  let busy = false;
  const win = mk({ isBusy: () => busy, novelty: { tau: 1, minCells: 1 } });
  let t = 0;
  for (let i = 0; i < 40; i += 1) { win.push({ t, wall: i * 83, buf: frame(i) }); t += 1 / FPS; }
  const idleNovelty = win.stats().novelty.frames;
  assert.ok(idleNovelty > 0, '空闲时必须喂 novelty');

  busy = true;
  win.beginAction(t);
  const sigs = [];
  for (let i = 0; i < 40; i += 1) {
    const r = win.push({ t, wall: 5000 + i * 83, buf: frame(60 + i, { shift: i * 9 }) });
    sigs.push(...r.signals);
    t += 1 / FPS;
  }
  assert.equal(sigs.length, 0, '动作窗口里不许产生待机信号');
  assert.equal(win.stats().novelty.frames, idleNovelty, '动作窗口里 novelty 一帧都不许跑');
});

test('window：endAction 之后 novelty 被 reset（否则回待机的第一帧必误报）', () => {
  const win = mk({ novelty: { tau: 1, minCells: 1 } });
  let t = 0;
  for (let i = 0; i < 30; i += 1) { win.push({ t, wall: i * 83, buf: frame(i) }); t += 1 / FPS; }
  win.beginAction(t);
  for (let i = 0; i < 10; i += 1) { win.push({ t, wall: 3000 + i * 83, buf: frame(90 + i) }); t += 1 / FPS; }
  win.endAction(t, 'action_done');
  assert.equal(win.stats().novelty.frames, 0, 'endAction 必须 novelty.reset()');
});

test('window：waitNextFrame 等到"比 t0 新"的帧才放行', async () => {
  const win = mk();
  win.push({ t: 1, wall: 1, buf: frame(0) });
  const p = win.waitNextFrame(win.last.t, 500);
  setTimeout(() => win.push({ t: 1.1, wall: 2, buf: frame(3) }), 20);
  assert.equal(await p, true, '有新帧就该放行');
});

test('window：waitNextFrame 超时返回 false（不许无限等）', async () => {
  const win = mk();
  win.push({ t: 1, wall: 1, buf: frame(0) });
  const t0 = Date.now();
  const ok = await win.waitNextFrame(win.last.t, 80);
  assert.equal(ok, false);
  assert.ok(Date.now() - t0 >= 60, '至少要等满才超时');
});

test('window：已经有更新的帧时 waitNextFrame 立刻返回（不做无谓等待）', async () => {
  const win = mk();
  win.push({ t: 1, wall: 1, buf: frame(0) });
  win.push({ t: 1.1, wall: 2, buf: frame(4) });
  const t0 = Date.now();
  const ok = await win.waitNextFrame(1, 500);
  assert.equal(ok, true);
  assert.ok(Date.now() - t0 < 40, `不该等，实测 ${Date.now() - t0}ms`);
});

test('window：endFrameGraceMs 让短动作也能拿到"之后"那一帧（2 格）', async () => {
  let busy = false;
  const win = mk({ isBusy: () => busy });
  let t = 0;
  for (let i = 0; i < 12; i += 1) { win.push({ t, wall: i * 100, buf: frame(i) }); t += 0.1; }
  busy = true;
  const tBefore = win.last.t;
  win.beginAction(t);
  // 动作只跑了 40ms（比抓帧间隔还短）—— 模拟 turn
  const waiting = win.waitNextFrame(tBefore, 300);
  setTimeout(() => { win.push({ t, wall: 9000, buf: frame(60) }); }, 30);
  assert.equal(await waiting, true);
  const sheet = win.endAction(win.last.t, 'action_done');
  assert.equal(sheet.cells.length, 2, '首帧 + 动作之后那一帧');
  assert.equal(sheet.frames[0].role, 'first');
  assert.equal(sheet.frames.at(-1).role, 'last');
  assert.ok(sheet.frames.at(-1).t > sheet.frames[0].t, '末帧必须比首帧新');
});
