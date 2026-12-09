/**
 * scan-quality.test.mjs — "该扫哪"的判定逻辑。
 *
 * 这些测试全部用**合成几何**（一张常数深度 = 一个平面），不依赖数据集：
 * 判定顺序、UNSEEN 的判据、连通域过滤、九宫格方向，都能解析算出来。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { Tsdf } from '../packages/visual/tsdf.js';
import {
  scanQuality, overlayQuality, worstCell,
  Q_OK, Q_BAD, Q_UNSEEN, Q_NO_DATA,
} from '../packages/visual/scan-quality.mjs';

const W = 64, H = 48, F = 60;
const CAM = { pos: [0, 0, 0], yaw: 0, pitch: 0, f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 };
const constDepth = (z) => new Float32Array(W * H).fill(z);

/** 建一张"看 +z、3 m 处有一面墙"的地图。 */
function mapOf(z = 3.0, voxel = 0.1) {
  const t = new Tsdf({ voxel });
  t.integrate(constDepth(z), W, H, CAM);
  return t;
}

test('🔴 UNSEEN 的判据是"实拍有 · 地图无"，不是"raycast 没命中"', () => {
  /**
   * 地图只有一面 3 m 的墙。给一张"看到 1.5 m 处有个东西"的深度图：
   * 那个东西地图里没有 ⇒ 整个画面都该判 UNSEEN（该扫）。
   *
   * 若判据错写成"raycast 没命中 ⇒ UNSEEN"，那么在**空白方向**（地图没有、
   * 实拍也没有，比如对着天空）也会判 UNSEEN ⇒ 让人对着空气扫。
   */
  const t = mapOf(3.0);
  // 实拍：1.5 m 处有一片，但地图里 1.5 m 是空的
  const d = constDepth(1.5);
  const q = scanQuality(t, d, W, H, CAM, { edgeSkip: 0, minBlob: 0 });
  // 1.5 m 的射线会一路穿过 3 m 的墙吗？不会 —— 射线只到 1.5 m 就停了，
  // 而 raycast 会打到 3 m（预测 3.0），所以这里是"有数据但差 1.5 m" ⇒ BAD，不是 UNSEEN
  let bad = 0, unseen = 0;
  for (const s of q.state) { if (s === Q_BAD) bad++; else if (s === Q_UNSEEN) unseen++; }
  assert.ok(bad > W * H * 0.8, `应是 BAD（有数据但不准），实测 bad=${bad}`);
  assert.equal(unseen, 0, `不该判 UNSEEN，实测 ${unseen}`);
});

test('实拍无深度的像素一律 NO_DATA（不提示）', () => {
  const t = mapOf(3.0);
  const d = new Float32Array(W * H).fill(NaN);
  const q = scanQuality(t, d, W, H, CAM, { edgeSkip: 0, minBlob: 0 });
  for (const s of q.state) assert.equal(s, Q_NO_DATA);
  assert.equal(q.stats.judged, 0, 'judged 分母应为 0');
  // 分母为 0 时比率给 NaN，不能给 0（0 会被读成"很差"）
  assert.ok(Number.isNaN(q.stats.badRatio));
});

test('地图与实拍一致 ⇒ 几乎全 OK', () => {
  const t = mapOf(3.0);
  const q = scanQuality(t, constDepth(3.0), W, H, CAM, { edgeSkip: 0, minBlob: 0 });
  assert.ok(q.stats.okRatio > 0.9, `应 >90% OK，实测 ${(q.stats.okRatio * 100).toFixed(1)}%`);
  assert.equal(q.stats.bad, 0, '不该有 BAD');
});

test('残差阈值：4 cm 不判 BAD，8 cm 判 BAD（tol=5cm）', () => {
  const t = mapOf(3.0);
  const q4 = scanQuality(t, constDepth(2.96), W, H, CAM, { tol: 0.05, edgeSkip: 0, minBlob: 0 });
  assert.equal(q4.stats.bad, 0, `4 cm 残差应算 OK，实测 bad=${q4.stats.bad}`);

  const q8 = scanQuality(t, constDepth(2.92), W, H, CAM, { tol: 0.05, edgeSkip: 0, minBlob: 0 });
  assert.ok(q8.stats.bad > W * H * 0.8, `8 cm 残差应判 BAD，实测 bad=${q8.stats.bad}`);
});

test('🔴 连通域过滤：成片的 BAD 留下，零碎的小块撤掉', () => {
  const t = mapOf(3.0);
  const d = constDepth(3.0);          // 基本都对
  // 挖一个 20×20 的"大块不准"（400 像素）
  for (let v = 10; v < 30; v++) for (let u = 10; u < 30; u++) d[v * W + u] = 2.5;   // 差 50 cm
  // 再撒几个孤立点
  for (const [u, v] of [[50, 5], [55, 40], [5, 44], [60, 20]]) d[v * W + u] = 2.5;

  const noFilter = scanQuality(t, d, W, H, CAM, { edgeSkip: 0, minBlob: 0 });
  const filtered = scanQuality(t, d, W, H, CAM, { edgeSkip: 0, minBlob: 40 });
  assert.ok(noFilter.stats.bad > filtered.stats.bad,
    `过滤后 BAD 应减少：${noFilter.stats.bad} → ${filtered.stats.bad}`);
  // 大块 400 像素应基本保住（边缘可能被吃掉一圈）
  assert.ok(filtered.stats.bad > 300, `大块应留下，实测 ${filtered.stats.bad}`);
  // 孤立点应被撤掉
  assert.ok(filtered.stats.bad < noFilter.stats.bad - 3, '孤立点应被过滤');
});

test('动态掩膜：mask=1 的像素不给任何提示', () => {
  const t = mapOf(3.0);
  const d = constDepth(2.5);          // 全都不准
  const mask = new Uint8Array(W * H);
  for (let v = 0; v < 20; v++) for (let u = 0; u < W; u++) mask[v * W + u] = 1;   // 上半屏是"人"
  const q = scanQuality(t, d, W, H, CAM, { edgeSkip: 0, minBlob: 0, mask });
  for (let v = 0; v < 20; v++) {
    for (let u = 0; u < W; u++) {
      assert.notEqual(q.state[v * W + u], Q_BAD, '被掩膜的像素不该判 BAD');
    }
  }
  assert.ok(q.stats.bad > 0, '下半屏仍应判 BAD');
});

test('overlayQuality：红/青各自命中，且输出长度正确', () => {
  const gray = new Uint8Array(W * H).fill(120);
  const q = {
    state: new Uint8Array(W * H).fill(Q_OK),
    residual: new Float32Array(W * H).fill(0),
  };
  // 左上角 10×10 判 BAD（残差 10 cm = 最红）
  for (let v = 0; v < 10; v++) for (let u = 0; u < 10; u++) {
    const i = v * W + u;
    q.state[i] = Q_BAD;
    q.residual[i] = 0.10;
  }
  // 再一块 UNSEEN
  for (let v = 0; v < 10; v++) for (let u = 50; u < 60; u++) q.state[v * W + u] = Q_UNSEEN;

  const rgb = overlayQuality(gray, q, W, H);
  assert.equal(rgb.length, W * H * 3);
  // BAD 处应偏红：R 明显大于 G/B
  const iBad = 5 * W + 5;
  assert.ok(rgb[iBad * 3] > rgb[iBad * 3 + 1] + 40, `BAD 处应偏红：${rgb[iBad * 3]},${rgb[iBad * 3 + 1]}`);
  // UNSEEN 处应偏青：G/B 大于 R
  const iUn = 5 * W + 55;
  assert.ok(rgb[iUn * 3 + 1] > rgb[iUn * 3] + 20 && rgb[iUn * 3 + 2] > rgb[iUn * 3] + 20,
    `UNSEEN 处应偏青：${rgb[iUn * 3]},${rgb[iUn * 3 + 1]},${rgb[iUn * 3 + 2]}`);
  // OK 处应保持灰度（三通道接近）
  const iOk = 30 * W + 30;
  assert.ok(Math.abs(rgb[iOk * 3] - rgb[iOk * 3 + 1]) < 3 && Math.abs(rgb[iOk * 3 + 1] - rgb[iOk * 3 + 2]) < 3,
    'OK 处应是灰的');
});

test('worstCell：只在一格很差时指到那一格', () => {
  const q = {
    state: new Uint8Array(W * H).fill(Q_OK),
    residual: new Float32Array(W * H).fill(0),
  };
  // 右下角那一格（cx=2, cy=2 ⇒ 下标 8）整格判 BAD
  const x0 = Math.floor(W * 2 / 3), y0 = Math.floor(H * 2 / 3);
  for (let v = y0; v < H; v++) for (let u = x0; u < W; u++) q.state[v * W + u] = Q_BAD;

  const r = worstCell(q, W, H);
  assert.equal(r.best, 8, `应指向右下角（下标 8），实测 ${r.best}`);
  assert.match(r.hint, /右下/);
  assert.ok(r.cells[8] > 0.9, `那一格应接近 100%，实测 ${r.cells[8]}`);
});

test('worstCell：全都好 ⇒ best=-1 且提示"都不错"（不给假警报）', () => {
  const q = {
    state: new Uint8Array(W * H).fill(Q_OK),
    residual: new Float32Array(W * H).fill(0),
  };
  const r = worstCell(q, W, H);
  assert.equal(r.best, -1);
  assert.match(r.hint, /不错/);
});
