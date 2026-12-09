/**
 * stereo.test.mjs — 双目测距的**数学**：给定已知视差，能不能把它算回来。
 *
 * 场景是合成的：一张纹理图 + 一个已知平移量的"第二视图"，视差是**自己写死的**，
 * 所以"算出来多少"和"应该是多少"可以直接对。接真实帧只换输入，不该动这几个函数。
 *
 * 为什么专门测这几件：
 * - 视差**符号**错了 → 距离是负的（真机上表现为"怪在身后"）
 * - 无纹理区不判失败 → 会给出一个自信的错数（比报错危险得多）
 * - 亚像素不插值 → 8 m 外半像素误差就是 8%
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  toGray, sadAt, subpixelPeak, matchAt, erodeOk, median,
  disparityInMask, rangeFromDisparity, disparityForRange, solveFx, solveFxOffset, point3dFrom,
} from '../packages/visual/semantic/stereo.mjs';
import { diffChanged, biggestBlob, bearingOffsetDeg, fxFromFov, wrap180, asFrame, fillHoles, dilateMask } from '../packages/visual/semantic/detect.mjs';

// ── 合成素材 ─────────────────────────────────────────────────────────
const W = 200;
const H = 120;

/**
 * 确定性纹理：几个不同频率的正弦叠加。
 *
 * **必须是平滑的**（不要锯齿/取模噪声）：亚像素那几条用例靠双线性合成半像素位移，
 * 而双线性对锯齿是无效的 —— 第一版用 `(x*37)%17` 当高频细节，结果半像素误差
 * 直接被混叠吃掉了 30 个灰度级，`meanSad` 超阈值判"配不上"。
 * 真实 MC 纹理是像素画，也确实是锯齿；但那是**数据的性质**，不该混进算法测试里。
 */
function tex(x, y) {
  const s = 30 * Math.sin(x * 0.7 + y * 1.3)
    + 60 * Math.sin(x * 0.11 - y * 0.23)
    + 40 * Math.sin(x * 1.9 + y * 0.7);
  return Math.max(0, Math.min(255, Math.round(128 + s)));
}

/**
 * 造一对立体像对：左边这张是参考帧，右边那张按 `dOf(u)` **逆推**出来。
 *
 * 真实关系是 `u_B = u_A − d`，所以 `right[u] = left[u + d(u)]`。
 * 这里为了构造方便，直接把 d 定义在右图的列上（不影响结论：
 * 只在**目标区域内**d 恒定，那个区域内的对应关系是自洽的）。
 */
function synthPair(dInRight) {
  const L = new Uint8Array(W * H);
  const R = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      L[y * W + x] = tex(x, y);
      const d = dInRight(x);
      const sx = Math.min(W - 1, Math.max(0, x + Math.round(d)));
      R[y * W + x] = tex(sx, y);
    }
  }
  return { L, R };
}

/** 一个矩形 mask */
function rectMask(x0, x1, y0, y1) {
  const m = new Uint8Array(W * H);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) m[y * W + x] = 1;
  return m;
}

// ── 单元 ─────────────────────────────────────────────────────────────

test('median：偶数个取中间两数平均', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), null);
});

test('subpixelPeak：右侧更便宜 ⇒ 峰值向右偏（符号约定）', () => {
  // c(-1)=30, c(0)=10, c(+1)=20 ⇒ 谷底偏右
  const s = subpixelPeak(30, 10, 20);
  assert.ok(s > 0 && s <= 0.5, `应该 >0，实际 ${s}`);
  const l = subpixelPeak(20, 10, 30);
  assert.ok(l < 0 && l >= -0.5, `应该 <0，实际 ${l}`);
  assert.equal(subpixelPeak(10, 10, 10), 0, '三点一样高 ⇒ 不偏');
});

test('sadAt：完全相同的 patch ⇒ 0；越界 ⇒ Infinity', () => {
  const g = new Uint8Array(W * H).fill(77);
  assert.equal(sadAt(g, g, W, H, 50, 50, 0, 3), 0);
  assert.equal(sadAt(g, g, W, H, 1, 50, 0, 3), Infinity, '左边放不下 patch');
});

test('matchAt：已知平移 10 px 能精确找回来', () => {
  const X0 = 80, X1 = 140;
  const { L, R } = synthPair((x) => (x >= X0 - 10 && x <= X1 - 10 ? 10 : 3));
  const m = matchAt(L, R, W, H, 110, 60, { half: 3, dMin: 0, dMax: 40 });
  assert.ok(m, '应该匹配上');
  assert.ok(Math.abs(m.d - 10) < 0.6, `视差应该是 10，实际 ${m.d}`);
  assert.equal(m.ok, true, `应该判有效（meanSad=${(m.cost / 49).toFixed(1)}, ratio=${m.ratio.toFixed(2)}）`);
});

test('matchAt：亚像素平移 7.5 px，插值后误差 < 0.4 px', () => {
  // 用双线性合成半像素位移
  const dTrue = 7.5;
  const L = new Uint8Array(W * H);
  const R = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      L[y * W + x] = tex(x, y);
      const sx = x + dTrue;
      const i0 = Math.floor(sx);
      const fr = sx - i0;
      R[y * W + x] = Math.round(tex(i0, y) * (1 - fr) + tex(i0 + 1, y) * fr);
    }
  }
  const m = matchAt(L, R, W, H, 110, 60, { half: 3, dMin: 0, dMax: 30 });
  assert.ok(m && m.ok, '应该匹配上');
  assert.ok(Math.abs(m.d - dTrue) < 0.4, `应该是 ${dTrue}，实际 ${m.d.toFixed(2)}`);
});

test('matchAt：纯色区（无纹理）判 **无效**，不给自信的错数', () => {
  const flat = new Uint8Array(W * H).fill(120);
  const m = matchAt(flat, flat, W, H, 100, 60, { half: 3, dMin: 0, dMax: 40 });
  // SAD 恒为 0 ⇒ ratio=1 < 1.15 ⇒ 不 ok
  assert.ok(m, '还是会有个"最优解"');
  assert.equal(m.ok, false, '无纹理必须判无效');
});

test('erodeOk：只有内部像素算数', () => {
  const mask = rectMask(10, 20, 10, 20);
  assert.equal(erodeOk(mask, W, H, 15, 15, 3), true);
  assert.equal(erodeOk(mask, W, H, 11, 15, 3), false, '离边界 1 px 不该通过');
  assert.equal(erodeOk(mask, W, H, 0, 0, 3), false, 'mask 外面当然不过');
});

test('disparityInMask：整块 mask 的中位视差 = 真值，且野值被判无效', () => {
  const X0 = 80, X1 = 140, Y0 = 30, Y1 = 100;
  const { L, R } = synthPair((x) => (x >= X0 - 10 && x <= X1 - 10 ? 10 : 3));
  const mask = rectMask(X0, X1, Y0, Y1);
  const r = disparityInMask(L, R, W, H, mask, { stride: 2, erode: 3, match: { half: 3, dMax: 40 } });
  assert.ok(r.medianDisparity !== null, '应该给出中位数');
  assert.ok(Math.abs(r.medianDisparity - 10) < 0.5, `中位数应该是 10，实际 ${r.medianDisparity}`);
  assert.ok(r.n >= 20, `有效样本太少：${r.n}`);
});

test('disparityInMask：mask 太小 ⇒ 返回 null（而不是拿两三个点瞎报）', () => {
  const { L, R } = synthPair(() => 10);
  const mask = rectMask(2, 5, 2, 5);
  const r = disparityInMask(L, R, W, H, mask, { stride: 1, erode: 3 });
  assert.equal(r.medianDisparity, null);
  assert.equal(r.n, 0);
});

test('rangeFromDisparity / disparityForRange 互逆；0 视差给 null', () => {
  const calib = { fx: 514, baseline: 0.5 };
  const z = rangeFromDisparity(disparityForRange(5, calib), calib);
  assert.ok(Math.abs(z - 5) < 1e-9);
  assert.equal(rangeFromDisparity(0, calib), null);
  assert.equal(rangeFromDisparity(10, { fx: 514, baseline: 0 }), null);
});

test('solveFx：已知距离反解焦距，三个距离给同一个 fx', () => {
  const B = 0.5;
  const fx = 514;
  for (const z of [3, 5, 8]) {
    const d = disparityForRange(z, { fx, baseline: B });
    assert.ok(Math.abs(solveFx(d, z, B) - fx) < 1e-6, `${z} m 反解出来的 fx 不对`);
  }
});

test('solveFxOffset：fx 与"表面偏置"能同时解出来（实测那种递减反解就靠它解释）', () => {
  const B = 0.5;
  const fxTrue = 500;
  const offTrue = 0.24;              // 量到的面比 Pos 近 0.24 m
  const measures = [3, 5, 8].map((z) => ({
    d: disparityForRange(z - offTrue, { fx: fxTrue, baseline: B }),
    z,
  }));
  const r = solveFxOffset(measures, B);
  assert.ok(r, '应该解出来');
  assert.ok(Math.abs(r.fx - fxTrue) < 1, `fx 应该 ≈${fxTrue}，实际 ${r.fx.toFixed(1)}`);
  assert.ok(Math.abs(r.offset - offTrue) < 0.01, `偏置应该 ≈${offTrue}，实际 ${r.offset.toFixed(3)}`);
  assert.ok(r.rms < 1e-9, `残差应该 ≈0，实际 ${r.rms}`);
});

test('solveFxOffset：纯标定错误（无偏置）也能识别出来 —— offset≈0', () => {
  const B = 0.5;
  const fxTrue = 620;                // 假设的 500 是错的
  const measures = [3, 5, 8].map((z) => ({ d: disparityForRange(z, { fx: fxTrue, baseline: B }), z }));
  const r = solveFxOffset(measures, B);
  assert.ok(Math.abs(r.fx - fxTrue) < 1);
  assert.ok(Math.abs(r.offset) < 1e-6, `没有偏置就不该编出一个，实际 ${r.offset}`);
});

test('solveFxOffset：数据不够（<2 组）返回 null', () => {
  assert.equal(solveFxOffset([{ d: 10, z: 3 }], 0.5), null);
  assert.equal(solveFxOffset([], 0.5), null);
});

test('point3dFrom：光心正前方 x=0；偏 20° 时欧氏距离 > 前向深度', () => {
  const cam = { fx: 514, fy: 514, cx: 640, cy: 360 };
  const c = point3dFrom(640, 360, 3, cam);
  assert.ok(Math.abs(c.x) < 1e-9 && Math.abs(c.range - 3) < 1e-9);

  const u = 640 + 514 * Math.tan((20 * Math.PI) / 180);
  const p = point3dFrom(u, 360, 3, cam);
  assert.ok(Math.abs(p.horizontal - 3 / Math.cos((20 * Math.PI) / 180)) < 1e-6,
    `水平距离应该是 3/cos20°=3.19，实际 ${p.horizontal}`);
  assert.ok(p.horizontal > p.z, '偏轴时直线距离必须大于前向深度');
});

test('fxFromFov：70° 竖直 fov、720 高 ⇒ 514 px（和交接文档实测一致）', () => {
  assert.ok(Math.abs(fxFromFov(720, 70) - 514.06) < 0.2, `实际 ${fxFromFov(720, 70)}`);
  assert.ok(Math.abs(fxFromFov(720, 30) - 1343.6) < 1, `30° 应该约 1344，实际 ${fxFromFov(720, 30)}`);
});

// ── 差分 / 方位 ───────────────────────────────────────────────────────

/** 造一张 RGB 帧：底色 + 一块亮的矩形（模拟"召唤出来的怪"） */
function rgbFrame({ rect = null, base = 30 } = {}) {
  const data = Buffer.alloc(W * H * 3, base);
  if (rect) {
    const [x0, x1, y0, y1] = rect;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const o = (y * W + x) * 3;
      data[o] = 200; data[o + 1] = 240; data[o + 2] = 180;
    }
  }
  return { w: W, h: H, data, channels: 3 };
}

test('diffChanged + biggestBlob：新出现的一块被框住，位置对得上', () => {
  const a = rgbFrame({});
  const b = rgbFrame({ rect: [100, 130, 40, 100] });
  const { mask, nChanged } = diffChanged(a, b, { thr: 40 });
  assert.equal(nChanged, 31 * 61);
  const blob = biggestBlob(mask, W, H, { minArea: 50 });
  assert.ok(blob, '应该找到团块');
  assert.equal(blob.x0, 100); assert.equal(blob.x1, 130);
  assert.equal(blob.y0, 40); assert.equal(blob.y1, 100);
  assert.ok(Math.abs(blob.cx - 115) < 0.01, `质心 x 应该是 115，实际 ${blob.cx}`);
});

test('fillHoles：一个"圈"填成实心（朝你走来的怪，差分只给轮廓）', () => {
  const mask = rectMask(20, 60, 10, 60);
  // 掏空中间 → 只剩一圈边框
  for (let y = 13; y <= 57; y++) for (let x = 23; x <= 57; x++) mask[y * W + x] = 0;
  const filled = fillHoles(mask, W, H, { x0: 18, x1: 62, y0: 8, y1: 62 });
  assert.equal(filled[35 * W + 40], 1, '圈里面要填上');
  assert.equal(filled[0], 0, '圈外面不许动');
  assert.equal(filled[35 * W + 60], 1, '原来的边框还在');
});

test('fillHoles：敞口的形状不会被填（那是背景，不是洞）', () => {
  const mask = rectMask(20, 60, 10, 60);
  for (let y = 13; y <= 57; y++) for (let x = 23; x <= 57; x++) mask[y * W + x] = 0;
  // 右边开个口（要打通到内腔：内腔是 x 23..57，右边框是 58..60）
  for (let y = 30; y <= 40; y++) for (let x = 58; x <= 60; x++) mask[y * W + x] = 0;
  const filled = fillHoles(mask, W, H, { x0: 18, x1: 62, y0: 8, y1: 62 });
  assert.equal(filled[35 * W + 40], 0, '跟外面连通的空腔是背景，不能填');
});

test('dilateMask：外扩 r 像素', () => {
  const mask = new Uint8Array(W * H);
  mask[30 * W + 30] = 1;
  const d = dilateMask(mask, W, H, 2);
  assert.equal(d[30 * W + 32], 1);
  assert.equal(d[32 * W + 30], 1);
  assert.equal(d[30 * W + 33], 0);
});
test('biggestBlob：取的是**最大**那块，不是最后一个', () => {
  const a = rgbFrame({});
  const b = rgbFrame({ rect: [10, 20, 10, 20] });          // 小：11×11=121
  for (let y = 60; y < 90; y++) for (let x = 100; x < 150; x++) {
    const o = (y * W + x) * 3; b.data[o] = 0; b.data[o + 1] = 0; b.data[o + 2] = 0;
  }
  const { mask } = diffChanged(a, b, { thr: 40 });
  const blob = biggestBlob(mask, W, H, { minArea: 50 });
  assert.equal(blob.n, 50 * 30);
  assert.equal(blob.x0, 100);
});

test('biggestBlob：贴边被切一半的团块也认（HUD/画面边缘）', () => {
  const a = rgbFrame({});
  const b = rgbFrame({ rect: [0, 40, 0, 30] });
  const { mask } = diffChanged(a, b, { thr: 40 });
  const blob = biggestBlob(mask, W, H, { minArea: 50 });
  assert.equal(blob.x0, 0);
});

test('bearingOffsetDeg：右边为正、左边为负、正中为 0', () => {
  const fx = 514, w = 1280;
  assert.equal(bearingOffsetDeg(w / 2, w, fx), 0);
  assert.ok(bearingOffsetDeg(w / 2 + 100, w, fx) > 0, '目标在右 ⇒ 正的方位偏移');
  assert.ok(bearingOffsetDeg(w / 2 - 100, w, fx) < 0, '目标在左 ⇒ 负的');
  // 100 px 在 fx=514 上是 11.0°
  assert.ok(Math.abs(bearingOffsetDeg(w / 2 + 100, w, fx) - 11.0) < 0.05);
});

test('wrap180：跨 0/360 的差值走近路', () => {
  assert.equal(wrap180(350), -10);
  assert.equal(wrap180(-350), 10);
  assert.equal(wrap180(180), 180);
  assert.equal(wrap180(181), -179);
});

test('asFrame：两种返回形状都认（交接文档 §6.6 那个坑）', () => {
  const grab = { buf: Buffer.alloc(12), width: 2, height: 2 };
  const f = asFrame(grab);
  assert.deepEqual({ w: f.w, h: f.h, ch: f.channels }, { w: 2, h: 2, ch: 3 });
  assert.equal(asFrame(null), null);
  const already = { w: 2, h: 2, data: Buffer.alloc(12), channels: 3 };
  const g = asFrame(already);
  assert.deepEqual([g.w, g.h, g.channels], [2, 2, 3]);
  assert.equal(g.data, already.data, '像素缓冲要原样带过去，不许复制');
});

test('toGray：黑白归一，彩色按亮度加权', () => {
  const f = { w: 2, h: 1, channels: 3, data: Buffer.from([255, 255, 255, 0, 0, 0]) };
  const g = toGray(f);
  assert.equal(g[0], 255);
  assert.equal(g[1], 0);
  const green = toGray({ w: 1, h: 1, channels: 3, data: Buffer.from([0, 255, 0]) });
  assert.ok(Math.abs(green[0] - 149) <= 1, `绿色亮度应该 ≈149，实际 ${green[0]}`);
});
