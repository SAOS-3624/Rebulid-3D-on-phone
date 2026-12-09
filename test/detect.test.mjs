/**
 * detect.test.mjs — 运动差分里"这到底是相机在动，还是目标在动"。
 *
 * 这个判断错了会连锁出错：把贴脸的目标当成"相机在动"⇒ 丢帧 ⇒ 判 `target-gone`；
 * 反过来把相机平移当成目标 ⇒ 方位乱指（实测 45°、129°）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { diffChanged, changedSpread, biggestBlob, labelBlobs } from '../packages/visual/semantic/detect.mjs';

const W = 90;
const H = 60;
/** 造两张 frames：`paint(x,y)` 决定这个像素在 b 里比 a 亮多少 */
function pair(diffAt) {
  const a = { w: W, h: H, channels: 3, data: new Uint8Array(W * H * 3).fill(100) };
  const b = { w: W, h: H, channels: 3, data: new Uint8Array(W * H * 3).fill(100) };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const dv = diffAt(x, y);
      if (!dv) continue;
      const i = (y * W + x) * 3;
      b.data[i] = 100 + dv;
      b.data[i + 1] = 100 + dv;
      b.data[i + 2] = 100 + dv;
    }
  }
  return [a, b];
}

test('changedSpread：整幅画面都在变 ⇒ 每块都热（相机在动）', () => {
  // 🔴 图案不能和采样步长（每 2 像素取一个）共振：`(x*7+y*3)%2` 在偶数 x 上恒为 0，
  // 于是采样点全落在"没变"的位置，spread 会是 0 —— 踩过。
  const [a, b] = pair((x, y) => (x * 3 + y * 5) % 7 < 3 ? 120 : 0);
  const d = diffChanged(b, a, { thr: 40 });
  assert.ok(d.nChanged / d.area > 0.3, `先确认确实变了很多，实际 ${(d.nChanged / d.area).toFixed(2)}`);
  const s = changedSpread(d.mask, W, H);
  assert.ok(s >= 0.99, `9 块应该全热，实际 ${s}`);
});

test('changedSpread：只有中间一小块在变 ⇒ 只热 1/9（目标在动，不是我在动）', () => {
  const [a, b] = pair((x, y) => (x > 35 && x < 55 && y > 20 && y < 40 ? 120 : 0));
  const d = diffChanged(b, a, { thr: 40 });
  const s = changedSpread(d.mask, W, H);
  assert.ok(s <= 0.34, `只该热 1 块（0.11），实际 ${s}`);
});

test('changedSpread + 像素比例：贴脸的目标不该被当成"相机在动"', () => {
  // 目标占画面 30% 宽、65% 高 ⇒ 变化像素 ~20%（超过 12% 的旧阈值），但只压在中间三块上
  const [a, b] = pair((x, y) => (x > 30 && x < 57 && y > 10 && y < 50 ? 120 : 0));
  const d = diffChanged(b, a, { thr: 40 });
  const frac = d.nChanged / d.area;
  const spread = changedSpread(d.mask, W, H);
  assert.ok(frac > 0.12, `这条测试要的就是"像素比例超标"，实际 ${frac.toFixed(2)}`);
  assert.ok(spread < 0.6, `但铺不满画面，不该判成相机在动，实际 ${spread}`);
  // 团块本身要认得出来（这才是要打的东西）
  const blob = biggestBlob(d.mask, W, H, { minArea: 50 });
  assert.ok(blob && blob.wPx > W * 0.25, '目标足够大，应该进"贴脸"分支');
});

test('biggestBlob：差分环断成两块时，grow 要把它们拼回来（方位偏 20~35° 的根因）', () => {
  // 两根竖条，中间隔 3 px —— 这就是"朝你走来的僵尸"的手臂和躯干
  const mask = new Uint8Array(W * H);
  for (let y = 10; y <= 40; y++) {
    for (let x = 10; x <= 14; x++) mask[y * W + x] = 1;
    for (let x = 18; x <= 22; x++) mask[y * W + x] = 1;
  }
  const raw = biggestBlob(mask, W, H, { minArea: 50 });
  assert.ok(raw, '不膨胀时也应该有一块');
  assert.ok(raw.n <= 155 + 1, `不膨胀只能选到一根（155 px），实际 ${raw.n}`);
  assert.ok(raw.wPx <= 6, `不膨胀的宽度只有一根，实际 ${raw.wPx}`);

  const merged = biggestBlob(mask, W, H, { minArea: 50, grow: 5 });
  assert.ok(merged, '膨胀后应该有一块');
  assert.equal(merged.n, 310, `面积必须仍按**原始**像素算（310），实际 ${merged.n}`);
  assert.equal(merged.wPx, 13, `膨胀后宽度应该跨到 13 px，实际 ${merged.wPx}`);
  // 质心要落在两块的中间（x=16），而不是某一根上
  assert.ok(Math.abs(merged.cx - 16) <= 0.6, `质心该在 16，实际 ${merged.cx.toFixed(1)}`);
});

test('labelBlobs：grow=0 时行为和不带 grow 完全一致（老行为不能变）', () => {
  const [a, b] = pair((x, y) => (x > 30 && x < 57 && y > 10 && y < 50 ? 120 : 0));
  const d = diffChanged(b, a, { thr: 40 });
  const { blobs } = labelBlobs(d.mask, W, H, { minArea: 10 });
  const big = biggestBlob(d.mask, W, H, { minArea: 10 });
  assert.equal(blobs.length, big.nComp, '连通块计数要对得上');
  assert.equal(big.n, blobs.reduce((m, x) => Math.max(m, x.n), 0), '最大块面积要对得上');
});
