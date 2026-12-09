/**
 * overlay.test.mjs — 参考线的**几何黄金值**（方案 §7.2 / §14.8 第 4 条）。
 *
 * 只测几何、不测"好不好看"：公式是照抄的，所以可以钉死数值。
 * 一旦有人把 `f = (w/2)/tan(fovH/2)` 写成 `w/2 * tan(...)`，这里立刻红。
 *
 * 另外测三条**画的时候**的硬规矩：
 * - 中心 `safeCenter × safeCenter` 一个像素都不许动；
 * - `y > hudBottom*h` 一个像素都不许动；
 * - 档位 0.20 时网格真的是 18% 白（§7.3 表里的数）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { refLines, drawRefLines, OVERLAY_DEFAULTS } from '../packages/core/overlay.js';

const W = 320;
const H = 180;
const TAN35 = Math.tan((35 * Math.PI) / 180);
const F = (W / 2) / TAN35;               // ≈ 228.50

const near = (a, b, tol = 0.05) => Math.abs(a - b) <= tol;

test('overlay：320×180 的焦距 / 地平线 / 安全区（黄金值）', () => {
  const r = refLines({ width: W, height: H });
  assert.ok(near(r.f, F), `f=${r.f} 期望 ${F}`);
  assert.ok(near(r.f, 228.5, 0.1));
  assert.equal(r.horizon, 90, '地平线在 0.5 → 90');
  assert.equal(r.cx, 160);
  assert.equal(r.cy, 90);
  // 安全区 = 短边(180) × 0.40 = 72，居中
  assert.equal(r.safe.x0, 124);
  assert.equal(r.safe.x1, 196);
  assert.equal(r.safe.y0, 54);
  assert.equal(r.safe.y1, 126);
  assert.equal(r.hudY, 153, '0.85 × 180');
});

test('overlay：水平角度刻度 x = w/2 + f·tan(θ)，只有 ±10/20/30', () => {
  const r = refLines({ width: W, height: H });
  assert.deepEqual(r.hTicks.map((t) => t.deg), [-30, -20, -10, 0, 10, 20, 30]);
  const at = (deg) => r.hTicks.find((t) => t.deg === deg).x;
  for (const deg of [-30, -20, -10, 10, 20, 30]) {
    const want = W / 2 + F * Math.tan((deg * Math.PI) / 180);
    assert.ok(near(at(deg), want), `${deg}° → ${at(deg)} 期望 ${want}`);
  }
  assert.ok(near(at(-30), 28.12, 0.1));
  assert.ok(near(at(30), 291.88, 0.1));
  assert.equal(at(0), 160);
});

test('overlay：垂直角度刻度 y = h/2 + f·tan(φ)，只有 ±10/20', () => {
  const r = refLines({ width: W, height: H });
  assert.deepEqual(r.vTicks.map((t) => t.deg), [-20, -10, 0, 10, 20]);
  const at = (deg) => r.vTicks.find((t) => t.deg === deg).y;
  assert.ok(near(at(-20), 6.87, 0.1), `-20° → ${at(-20)}`);
  assert.ok(near(at(20), 173.13, 0.1), `+20° → ${at(20)}`);
  assert.equal(at(0), 90);
});

test('overlay：地面距离线 y = y0 + f·camH/d，d = 2h/4h/8h/16h，远的点线', () => {
  const r = refLines({ width: W, height: H });
  assert.deepEqual(r.ground.map((g) => g.d), [3.2, 6.4, 12.8, 25.6]);
  assert.deepEqual(r.ground.map((g) => g.dotted), [false, false, true, true]);
  const want = (d) => 90 + (F * 1.6) / d;
  for (const g of r.ground) {
    assert.ok(near(g.y, want(g.d), 0.1), `d=${g.d} → ${g.y} 期望 ${want(g.d)}`);
  }
  assert.ok(near(r.ground[0].y, 204.25, 0.1));
});

test('overlay：透视竖线从灭点放射到左右底边（各 4 条）', () => {
  const r = refLines({ width: W, height: H });
  assert.equal(r.radials.length, 8);
  const right = r.radials.filter((x) => x.x1 > 160).map((x) => x.x1).sort((a, b) => a - b);
  assert.deepEqual(right, [240, 320, 400, 480]);
  for (const x of r.radials) {
    assert.ok(near(x.y0, 90, 1e-9), '全部从灭点的地平线高度出发');
    assert.equal(x.y1, H, '全部落到底边');
  }
});

test('overlay：fovH 改大 → 焦距变短（同一个角度落在更靠外的位置）', () => {
  const a = refLines({ width: W, height: H, fovH: 70 });
  const b = refLines({ width: W, height: H, fovH: 90 });
  assert.ok(b.f < a.f, '视场角越大焦距越短');
  const xa = a.hTicks.find((t) => t.deg === 30).x;
  const xb = b.hTicks.find((t) => t.deg === 30).x;
  assert.ok(xb < xa, '同样的 30°，宽视场下更靠里（因为 tan 的尺度变了）');
});

test('overlay：绘制时中心安全区一个像素都不许动', () => {
  const buf = Buffer.alloc(W * H * 3);      // 全黑
  const cell = { px: 0, py: 0, pw: W, ph: H };
  const r = drawRefLines(buf, W, H, cell, { opacity: OVERLAY_DEFAULTS.opacity });
  assert.equal(r.drawn, true);
  const refs = refLines({ width: W, height: H });
  for (let y = refs.safe.y0; y <= refs.safe.y1; y += 1) {
    for (let x = refs.safe.x0; x <= refs.safe.x1; x += 1) {
      const i = (y * W + x) * 3;
      assert.equal(buf[i], 0, `安全区 (${x},${y}) 被画到了 —— 那正好是模型的视线落点`);
    }
  }
});

test('overlay：HUD 区（y > 0.85h）一个像素都不许动', () => {
  const buf = Buffer.alloc(W * H * 3);
  drawRefLines(buf, W, H, { px: 0, py: 0, pw: W, ph: H }, {});
  const hudY = Math.round(0.85 * H);
  for (let y = hudY + 1; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 3;
      assert.equal(buf[i], 0, `HUD 区 (${x},${y}) 被盖住了`);
    }
  }
});

test('overlay：默认 0.20 时网格就是 18% 白（不是 3.6%）', () => {
  const buf = Buffer.alloc(W * H * 3);
  drawRefLines(buf, W, H, { px: 0, py: 0, pw: W, ph: H }, { opacity: 0.2 });
  // 三分网格的竖线在 x=107（w/3），取一行不在安全区、不在 HUD 的像素
  const y = 20;
  const i = (y * W + Math.round(W / 3)) * 3;
  const v = buf[i];
  assert.ok(v >= 40 && v <= 52, `18% 白在 0 上应该是 ~46，实测 ${v}`);
});

test('overlay：opacity 0 等于不画', () => {
  const buf = Buffer.alloc(W * H * 3);
  drawRefLines(buf, W, H, { px: 0, py: 0, pw: W, ph: H }, { opacity: 0 });
  assert.equal(buf.some((b) => b !== 0), false);
});

test('overlay：画在格子里的时候偏移是对的（px/py 生效）', () => {
  const BW = 640;
  const BH = 180;
  const buf = Buffer.alloc(BW * BH * 3);
  const cell = { px: 320, py: 0, pw: W, ph: H };
  drawRefLines(buf, BW, BH, cell, {});
  // 左半张一格都没画
  for (let y = 0; y < BH; y += 1) {
    for (let x = 0; x < 320; x += 1) {
      assert.equal(buf[(y * BW + x) * 3], 0, `格外的 (${x},${y}) 被画到了`);
    }
  }
  // 右半张画到了（网格线）
  let painted = 0;
  for (let y = 0; y < BH; y += 1) {
    for (let x = 320; x < BW; x += 1) if (buf[(y * BW + x) * 3] > 0) painted += 1;
  }
  assert.ok(painted > 100, `格内应该有线，实测 ${painted}`);
});

test('overlay：默认按底色选自黑或白 —— 暗底画白线', () => {
  const buf = Buffer.alloc(W * H * 3);        // 全黑
  drawRefLines(buf, W, H, { px: 0, py: 0, pw: W, ph: H }, {});
  const i = (20 * W + Math.round(W / 3)) * 3;
  assert.ok(buf[i] > 30, `暗底应该画白线，实测 ${buf[i]}`);
});

test('overlay：亮底画黑线（白线在白墙上等于没画）', () => {
  const buf = Buffer.alloc(W * H * 3, 235);   // 接近白墙
  drawRefLines(buf, W, H, { px: 0, py: 0, pw: W, ph: H }, {});
  const i = (20 * W + Math.round(W / 3)) * 3;
  assert.ok(buf[i] < 220, `亮底应该画黑线，实测 ${buf[i]}（原 235）`);
});

test('overlay：adaptiveColor:false 退回纯白（A/B 用）', () => {
  const buf = Buffer.alloc(W * H * 3, 235);
  drawRefLines(buf, W, H, { px: 0, py: 0, pw: W, ph: H }, { adaptiveColor: false });
  const i = (20 * W + Math.round(W / 3)) * 3;
  assert.ok(buf[i] >= 235, `关掉自适应就该还是白线，实测 ${buf[i]}`);
});

test('overlay：同一张图里暗处白、亮处黑（线跟着底色走）', () => {
  // 上半黑、下半白
  const buf = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y += 1) {
    const v = y < H / 2 ? 0 : 235;
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 3;
      buf[i] = v; buf[i + 1] = v; buf[i + 2] = v;
    }
  }
  drawRefLines(buf, W, H, { px: 0, py: 0, pw: W, ph: H }, {});
  const x = Math.round(W / 3);
  const top = buf[(20 * W + x) * 3];        // 竖网格线穿过上半（暗）
  const bottom = buf[(147 * W + x) * 3];    // 地面线 d=6.4m 恰好落在下半（亮）
  assert.ok(top > 30, `暗处该是白线（实测 ${top}）`);
  assert.ok(bottom < 220, `亮处该是黑线（实测 ${bottom}）`);
});
