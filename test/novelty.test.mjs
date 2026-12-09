import test from 'node:test';
import assert from 'node:assert/strict';
import { createNovelty } from '../packages/core/novelty.js';

const W = 64;
const H = 36;
const N = W * H;

const blank = (h = 100, s = 100, v = 60) => {
  const g = new Float32Array(N * 3);
  for (let i = 0; i < N; i += 1) {
    g[i * 3] = h;
    g[i * 3 + 1] = s;
    g[i * 3 + 2] = v;
  }
  return g;
};

/** 在 grid 上画一个矩形块。 */
function blob(g, x0, y0, w, h, hsv) {
  const out = Float32Array.from(g);
  for (let y = y0; y < y0 + h; y += 1) {
    for (let x = x0; x < x0 + w; x += 1) {
      const j = (y * W + x) * 3;
      out[j] = hsv[0];
      out[j + 1] = hsv[1];
      out[j + 2] = hsv[2];
    }
  }
  return out;
}

test('完全静止：不出事件', () => {
  const n = createNovelty({ lagSec: 4 / 12 });
  let events = 0;
  for (let i = 0; i < 40; i += 1) events += n.push(blank(), i * 83).length;
  assert.equal(events, 0);
});

test('画面里冒出一只"苦力怕"（荧光绿块）：确认三帧后报一次', () => {
  const n = createNovelty({ lagSec: 4 / 12, confirmMs: 250, trackTtlSec: 1 });
  const base = blank();
  for (let i = 0; i < 6; i += 1) n.push(base, i * 83);

  let events = [];
  const green = blob(base, 28, 18, 5, 5, [95, 220, 200]);
  for (let i = 6; i < 14; i += 1) {
    const e = n.push(green, i * 83);
    if (e.length) events = e;
  }
  assert.equal(events.length, 1, `应该报一次，实际 ${events.length}`);
  const b = events[0];
  assert.ok(b.x > 0.3 && b.x < 0.6, `横向位置应在中间，实际 ${b.x}`);
  assert.ok(b.cells >= 20 && b.cells <= 30, `面积约 25 格，实际 ${b.cells}`);
});

test('冷却：同一位置的僵尸不会每帧报一次', () => {
  const n = createNovelty({ lagSec: 4 / 12, confirmMs: 250, trackTtlSec: 1 });
  const base = blank();
  for (let i = 0; i < 6; i += 1) n.push(base, i * 83);
  const green = blob(base, 28, 18, 5, 5, [95, 220, 200]);
  let count = 0;
  for (let i = 6; i < 60; i += 1) count += n.push(green, i * 83).length;
  assert.ok(count <= 1, `4 秒冷却内不该重复报，实际 ${count} 次`);
});

test('镜头猛转（整屏非均匀地变）：被全局运动闸吃掉', () => {
  const n = createNovelty({ lagSec: 4 / 12 });
  // 棋盘互换：每一格都变了，但整帧均值几乎不动 —— 只有运动闸能挡住它
  const make = (flip) => {
    const g = new Float32Array(N * 3);
    for (let i = 0; i < N; i += 1) {
      const x = i % W;
      const y = (i - x) / W;
      const on = ((x + y) % 2 === 0) !== flip;
      const j = i * 3;
      g[j] = on ? 0 : 140;
      g[j + 1] = 200;
      g[j + 2] = on ? 220 : 60;
    }
    return g;
  };
  const a = make(false);
  const b = make(true);
  for (let i = 0; i < 6; i += 1) n.push(a, i * 83);
  let events = 0;
  for (let i = 6; i < 20; i += 1) events += n.push(b, i * 83).length;
  assert.equal(events, 0, '整屏变化不该被当成"冒出新东西"');
  assert.ok(n.stats().suppressed > 0);
});

test('缓慢的整体变亮/变暗（日落）：被亮度归一化吃掉，不报警', () => {
  const n = createNovelty({ lagSec: 4 / 12, lightNormPct: 1, noiseZ: 0 });
  // 每秒整屏亮 3 个单位 —— 2 秒差分下每格差 6，低于 tau，但会一路累积
  for (let i = 0; i < 60; i += 1) n.push(blank(100, 100, 40 + i * 3), i * 83);
  assert.equal(n.stats().fired, 0, '整屏均匀变亮不该被当成新东西');
});

test('整屏均匀变亮但局部多了一块：那块照样要报', () => {
  const n = createNovelty({ lagSec: 4 / 12, lightNormPct: 1, noiseZ: 0, confirmMs: 250 });
  for (let i = 0; i < 8; i += 1) n.push(blank(100, 100, 40 + i * 3), i * 83);
  let ev = 0;
  for (let i = 8; i < 16; i += 1) {
    // 背景继续慢慢变亮，同时中间冒出一块饱和的绿
    const g = blob(blank(100, 100, 40 + i * 3), 28, 18, 5, 5, [95, 220, 200]);
    ev += n.push(g, i * 83).length;
  }
  assert.ok(ev > 0, '整体变亮的同时冒出的东西不该被一起抹掉');
});

test('太小（一个格子）和太大（半个屏）都不算', () => {
  const n = createNovelty({ lagSec: 4 / 12, minCells: 3, maxCells: 60 });
  const base = blank();
  for (let i = 0; i < 6; i += 1) n.push(base, i * 83);

  const tiny = blob(base, 30, 20, 1, 1, [95, 220, 200]);
  let e1 = 0;
  for (let i = 6; i < 14; i += 1) e1 += n.push(tiny, i * 83).length;
  assert.equal(e1, 0, '单格噪声不该报');

  const huge = blob(base, 10, 5, 30, 20, [95, 220, 200]);
  let e2 = 0;
  for (let i = 14; i < 24; i += 1) e2 += n.push(huge, i * 83).length;
  assert.equal(e2, 0, '太大的一块不该报');
});

test('热身期（不足 lag 帧）不误报', () => {
  const n = createNovelty({ lagSec: 10 / 12 });
  const base = blank();
  const red = blob(base, 20, 20, 6, 6, [0, 220, 220]);
  for (let i = 0; i < 5; i += 1) assert.deepEqual(n.push(red, i * 83), []);
});

test('色签：绿色块的平均色相落在绿区', () => {
  const n = createNovelty({ lagSec: 4 / 12, confirmMs: 160 });
  const base = blank();
  for (let i = 0; i < 6; i += 1) n.push(base, i * 83);
  const green = blob(base, 28, 18, 5, 5, [95, 220, 200]);
  let ev = null;
  for (let i = 6; i < 12; i += 1) {
    const r = n.push(green, i * 83);
    if (r.length) ev = r[0];
  }
  assert.ok(ev);
  // MC 的 H 是 0–255 归一化，绿色大约在 85–110
  assert.ok(ev.hsv[0] > 60 && ev.hsv[0] < 130, `绿色相 ${ev.hsv[0]}`);
});

/**
 * 吵的场景：每 500ms 换一个位置冒出一块 5×5 的荧光绿（比 confirmMs 慢，才确认得了），
 * 位置不重叠，所以冷却不会替我们压频率。颜色带一点抖动，让强度分布不是一根针。
 */
function noisyScene(n, seconds, fps) {
  const base = blank();
  const frames = Math.round(seconds * fps);
  // 每个位置要停够 confirmMs(250ms) 才确认，所以挪位置必须比它慢
  const step = Math.max(1, Math.round(0.5 * fps));
  let events = 0;
  for (let i = 0; i < frames; i += 1) {
    const k = Math.floor(i / step);
    const x = (k * 7) % (W - 6);
    const y = (k * 5) % (H - 6);
    const f = blob(base, x, y, 5, 5, [95 + (k % 17), 220, 195 + (k % 11)]);
    events += n.push(f, (i * 1000) / fps).length;
  }
  return events;
}

test('速率预算：同样吵的场景，开了预算之后报警数被压下来（不是压死）', () => {
  const off = createNovelty({ lagSec: 4 / 12, confirmMs: 250, trackTtlSec: 1 });
  const offCount = noisyScene(off, 120, 12);
  assert.ok(offCount > 30, `不设预算时应该很吵，实际 ${offCount}`);

  const on = createNovelty({
    lagSec: 4 / 12, confirmMs: 250, trackTtlSec: 1,
    rateBudgetPerHour: 60, rateWindowSec: 60, rateWarmupSec: 20,
  });
  const onCount = noisyScene(on, 120, 12);

  assert.ok(onCount > 0, `不能压死（预算开着也要能报），实际 ${onCount}`);
  assert.ok(onCount < offCount / 3, `应显著低于不设预算的 ${offCount}，实际 ${onCount}`);
  assert.ok(on.stats().rate.thr > 0, '门限应该被抬起来了');
});

test('速率预算：帧率翻倍不该让报警数翻几倍（口径按秒，不按帧）', () => {
  const make = (fps) => createNovelty({
    fps, lagSec: 2, confirmMs: 250, trackTtlSec: 1,
    rateBudgetPerHour: 60, rateWindowSec: 60, rateWarmupSec: 20,
  });
  const a = make(12);
  const b = make(24);
  const ca = noisyScene(a, 120, 12);
  const cb = noisyScene(b, 120, 24);
  assert.ok(cb > 0 && ca > 0, `两边都要有报警，实际 12fps=${ca} 24fps=${cb}`);
  assert.ok(cb <= ca * 3, `24fps 不该比 12fps 吵 3 倍以上：${ca} vs ${cb}`);
});
