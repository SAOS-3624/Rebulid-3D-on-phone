/**
 * track.test.mjs — 近身外观跟踪（`mc/track.mjs`）。
 *
 * 这些用例是照着**真实失败模式**写的，不是"能跑就行"：
 * - 挥剑时手/剑的团块**比目标还大**，只按面积选必错 ⇒ 跟踪器必须跟住原目标；
 * - **灰度分不开"纯绿僵尸"和"肤色手"**（第一版就这么连丢 3 帧）⇒ 必须用 RGB；
 * - 僵尸在走近，尺度一直在变 ⇒ 必须能吸收尺度；
 * - 目标真的消失时要**认输**，不能硬跟到背景上。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createTracker, updateTracker } from '../packages/visual/semantic/track.mjs';

const W = 200;
const H = 160;

/** 空白 RGB 帧 */
function blank(r = 120, g = 120, b = 120) {
  const f = new Uint8Array(W * H * 3);
  for (let i = 0; i < W * H; i += 1) { f[i * 3] = r; f[i * 3 + 1] = g; f[i * 3 + 2] = b; }
  return f;
}

/**
 * 一块有结构的矩形（四象限明暗 + 一点噪声）。
 *
 * 🔴 结构要**大块**，不能用高频条纹：高频图案在尺度变化 20% 时就会完全失配，
 * 测出来的不是跟踪器好坏，是采样定理。
 */
function draw(f, x0, y0, x1, y1, [r, g, b], seed = 0) {
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const u = (x - x0) / bw;
      const v = (y - y0) / bh;
      const q = ((u < 0.5 ? 0 : 1) + (v < 0.5 ? 0 : 2) + seed) % 4;
      const k = 1 + (q - 1.5) * 0.18 + ((x * 3 + y * 5) % 5) * 0.004;
      const i = (y * W + x) * 3;
      f[i] = Math.min(255, Math.max(0, r * k));
      f[i + 1] = Math.min(255, Math.max(0, g * k));
      f[i + 2] = Math.min(255, Math.max(0, b * k));
    }
  }
}

function rectMask(x0, y0, x1, y1) {
  const m = new Uint8Array(W * H);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) m[y * W + x] = 1;
  return m;
}

const ZOMBIE = [62, 138, 58];   // 纯绿 —— 灰度上和"手"差不多
const HAND = [205, 152, 122];   // 肤色

test('跟踪器（RGB）：手/剑的团块更大，也不能把目标带跑', () => {
  const g1 = blank();
  draw(g1, 40, 40, 79, 119, ZOMBIE, 0);     // 目标 40×80 = 3200 px
  draw(g1, 120, 110, 199, 159, HAND, 1);    // "手" 80×50 = 4000 px（更大、更靠下）

  const tr = createTracker({
    img: g1, channels: 3, w: W, h: H,
    box: [40, 40, 79, 119],
    mask: rectMask(40, 40, 79, 119),
  });
  assert.ok(tr, '应该能建出跟踪器');

  const g2 = blank();
  draw(g2, 46, 42, 85, 121, ZOMBIE, 0);
  draw(g2, 118, 107, 197, 156, HAND, 1);

  const r = updateTracker(tr, g2, W, H, {});
  assert.ok(r.ok, `应该跟住，实际 score=${r.score.toFixed(2)}`);
  assert.ok(Math.abs(r.cx - 66) <= 3, `cx 该在 66 附近，实际 ${r.cx.toFixed(1)}`);
  assert.ok(Math.abs(r.cy - 82) <= 3, `cy 该在 82 附近，实际 ${r.cy.toFixed(1)}`);
});

test('跟踪器（RGB）：同形状不同颜色 —— 灰度分不开，RGB 能分开', () => {
  // 目标和"手"用**完全相同的结构**（同样的四象限图案），只有颜色不同。
  // 这正是真实场景：形状判据分不开手和僵尸，能分开的只有颜色。
  const g1 = blank();
  draw(g1, 30, 40, 69, 119, ZOMBIE, 0);   // 目标（绿）
  draw(g1, 110, 40, 149, 119, HAND, 0);   // 干扰物（肤色，同形状同大小）

  const tr = createTracker({ img: g1, channels: 3, w: W, h: H, box: [30, 40, 69, 119], mask: rectMask(30, 40, 69, 119) });
  assert.ok(tr);

  // 目标右移 4 px；干扰物左移 4 px（朝目标靠）
  const g2 = blank();
  draw(g2, 34, 40, 73, 119, ZOMBIE, 0);
  draw(g2, 106, 40, 145, 119, HAND, 0);
  const r = updateTracker(tr, g2, W, H, {});
  assert.ok(r.ok, `应该跟住，实际 score=${r.score.toFixed(2)}`);
  assert.ok(Math.abs(r.cx - 53.5) <= 3, `必须留在绿色目标上（53.5），实际 ${r.cx.toFixed(1)}`);
});

test('跟踪器：wide 模式能接住 2 倍的尺度突变（挥一刀僵尸就被打退/走近）', () => {
  const g1 = blank();
  draw(g1, 50, 40, 89, 119, ZOMBIE, 0);
  const tr = createTracker({ img: g1, channels: 3, w: W, h: H, box: [50, 40, 89, 119], mask: rectMask(50, 40, 89, 119) });
  assert.ok(tr);

  // 中心 (69.5,79.5) 不变，尺寸 ×2
  const g2 = blank();
  draw(g2, 30, 20, 109, 139, ZOMBIE, 0);
  const r = updateTracker(tr, g2, W, H, { wide: true });
  assert.ok(r.ok, `wide 搜索应该接住，实际 score=${r.score.toFixed(2)}`);
  assert.ok(Math.abs(r.cx - 69.5) <= 6, `cx 该在 69.5 附近，实际 ${r.cx.toFixed(1)}`);
  assert.ok(Math.abs(r.cy - 79.5) <= 6, `cy 该在 79.5 附近，实际 ${r.cy.toFixed(1)}`);
});

test('跟踪器：目标没了要认输（不能跟到背景上）', () => {
  const g1 = blank();
  draw(g1, 50, 40, 89, 119, ZOMBIE, 0);
  const tr = createTracker({ img: g1, channels: 3, w: W, h: H, box: [50, 40, 89, 119], mask: rectMask(50, 40, 89, 119) });
  assert.ok(tr);

  const bg = blank();
  let r = null;
  for (let i = 0; i < 4; i++) r = updateTracker(tr, bg, W, H, {});
  assert.equal(r.lost, true, `连续 4 帧低分应该判丢，实际 score=${r.score.toFixed(2)} misses=${r.misses}`);
});

test('跟踪器：转向补偿 shiftU 能把目标拉回搜索窗口', () => {
  const g1 = blank();
  draw(g1, 90, 40, 129, 119, ZOMBIE, 0);
  const tr = createTracker({ img: g1, channels: 3, w: W, h: H, box: [90, 40, 129, 119], mask: rectMask(90, 40, 129, 119) });
  assert.ok(tr);

  // 向右转 4° ⇒ 画面里的东西左移 502*tan(4°) ≈ 35 px（转太多目标就出画了）
  const shift = -502 * Math.tan((4 * Math.PI) / 180);
  const g2 = blank();
  draw(g2, 90 + Math.round(shift), 40, 129 + Math.round(shift), 119, ZOMBIE, 0);
  const r = updateTracker(tr, g2, W, H, { shiftU: shift });
  assert.ok(r.ok, `补偿后应该跟住，实际 score=${r.score.toFixed(2)}`);
  assert.ok(Math.abs(r.cx - (109.5 + shift)) <= 4, `cx 该在 ${(109.5 + shift).toFixed(0)} 附近，实际 ${r.cx.toFixed(1)}`);
});
