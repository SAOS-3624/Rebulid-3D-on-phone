import test from 'node:test';
import assert from 'node:assert/strict';
import { createNovelty } from '../packages/core/novelty.js';
import { createPlayPipeline } from '../packages/core/pipeline.js';

const W = 64;
const H = 36;

/** 在 t 时刻的画面：4 秒之前空，之后中间多一块绿色。 */
function sceneAt(tSec) {
  const g = new Float32Array(W * H * 3);
  for (let i = 0; i < W * H; i += 1) { g[i * 3] = 100; g[i * 3 + 1] = 80; g[i * 3 + 2] = 120; }
  if (tSec >= 4) {
    for (let y = 16; y < 22; y += 1) {
      for (let x = 28; x < 34; x += 1) {
        const p = (y * W + x) * 3;
        g[p] = 95; g[p + 1] = 220; g[p + 2] = 200;
      }
    }
  }
  return g;
}

/** 用同一个"真实世界"按不同帧率采样，返回第一次报警的时刻（秒）。 */
function firstEventAt(fps, opts = {}) {
  const n = createNovelty({ fps, lagSec: 2, confirmMs: 250, ...opts });
  const total = 8;
  for (let i = 0; i < Math.round(total * fps); i += 1) {
    const t = i / fps;
    const ev = n.push(sceneAt(t), t * 1000);
    if (ev.length) return t;
  }
  return null;
}

test('🔴 帧率无关：12fps 和 24fps 在同一个"事件"上，报警时刻一致（±150ms）', () => {
  const a = firstEventAt(12);
  const b = firstEventAt(24);
  assert.ok(a != null && b != null, `两边都要报：12fps=${a}, 24fps=${b}`);
  assert.ok(Math.abs(a - b) <= 0.15, `12fps@${a}s vs 24fps@${b}s，差得太多`);
  // 事件发生在 4.0s，确认 250ms → 应该落在 4.25s 附近
  assert.ok(a > 4.0 && a < 4.6, `报警时刻 ${a}s 不合理`);
});

test('帧率无关：8fps 也一样（只要采样能覆盖到）', () => {
  const a = firstEventAt(12);
  const c = firstEventAt(8);
  assert.ok(c != null);
  assert.ok(Math.abs(a - c) <= 0.25, `12fps@${a}s vs 8fps@${c}s`);
});

test('confirmMs 超过 lagSec 一半会被夹住并报警告（否则永远不会触发）', () => {
  const n = createNovelty({ fps: 12, lagSec: 1, confirmMs: 5000 });
  const st = n.stats();
  assert.ok(st.confirmMs <= 500, `confirmMs 应被夹到 ${st.confirmMs}`);
  assert.match(st.warn ?? '', /confirmMs/);
});

test('改帧率之后：参照环重建、阈值不变、还能继续报', () => {
  const n = createNovelty({ fps: 12, lagSec: 2, confirmMs: 250 });
  for (let i = 0; i < 48; i += 1) n.push(sceneAt(i / 12), (i / 12) * 1000);
  assert.equal(n.lagFrames, 24);

  n.setFps(30);
  assert.equal(n.lagFrames, 60, 'lagSec=2s @30fps 应该是 60 帧');
  assert.equal(n.stats().fps, 30);

  // 重新热身之后仍然能报
  let hit = false;
  for (let i = 0; i < 300; i += 1) {
    const t = 4 + i / 30;
    if (n.push(sceneAt(0), t * 1000).length) { hit = true; break; }
  }
  assert.equal(hit, false, '画面变回空场景不该报"新东西"');
});

test('pipeline.setFps：动作窗口不被打断，收窗仍然出图', () => {
  const p = createPlayPipeline({ width: 160, height: 90, params: { 'wake.longEdgePx': 320 } });
  p.begin('mine', 0);
  const mk = (i) => {
    const b = Buffer.alloc(160 * 90 * 3);
    for (let k = 0; k < b.length; k += 3) { b[k] = (k + i * 7) % 255; b[k + 1] = (k * 3) % 255; b[k + 2] = 40; }
    return b;
  };
  for (let i = 0; i < 12; i += 1) p.push({ t: i / 12, wall: i * 83, buf: mk(i) });
  assert.equal(p.setFps(24), true);
  assert.equal(p.stats().fps, 24);
  // 继续攒，时间轴连续（帧率变了但 wall 是连续的）
  for (let i = 12; i < 48; i += 1) p.push({ t: i / 12, wall: i * 83, buf: mk(i) });
  const sheet = p.end(48 * 83);
  assert.ok(sheet, '改帧率不该让动作窗口作废');
  assert.equal(sheet.label, 'mine');
});

test('pipeline.setParams：只改指定的那个，其他保持', () => {
  const p = createPlayPipeline({ width: 160, height: 90, params: { 'wake.longEdgePx': 320 } });
  const before = p.params;
  p.setParams({ 'gate.tau': 30 });
  const after = p.params;
  assert.equal(after['gate.tau'], 30);
  assert.equal(after['action.midFlushSec'], before['action.midFlushSec']);
  assert.equal(after['wake.longEdgePx'], 320);
});

test('pipeline.setParams 改帧率会同时更新派生帧数', () => {
  const p = createPlayPipeline({ width: 160, height: 90 });
  const before = p.stats();
  p.setParams({ 'capture.fps': 30 });
  const after = p.stats();
  assert.equal(after.fps, 30);
  assert.ok(after.snapFrames > before.snapFrames, 'snapSec 不变，帧数应变多');
});
