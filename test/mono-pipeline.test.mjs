/**
 * mono-pipeline.test.mjs — 单目深度的**尺度反解**与深度折算。
 *
 * 这两个函数是整条「单目 + 地图定尺度 + 拼接」的地基：解错了后面全废，
 * 而且它是**纯数学**，可以用解析值直接钉住。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { solveScale, invToDepth } from '../packages/visual/mono-pipeline.mjs';

test('solveScale：数据自洽时解出真实尺度', () => {
  // 造 inv 与深度严格成 Z = 1/(s·inv)，s=7.5
  const n = 500;
  const inv = new Float32Array(n);
  const dPred = new Float32Array(n);
  const sTrue = 7.5;
  for (let i = 0; i < n; i++) {
    const z = 1.0 + (i / n) * 5;          // 1~6 m
    dPred[i] = z;
    inv[i] = 1 / (sTrue * z);
  }
  const r = solveScale(inv, dPred, { minN: 100 });
  assert.ok(r, '应能解出');
  assert.ok(Math.abs(r.s - sTrue) < 1e-4, `应 ≈7.5，实测 ${r.s}`);
  assert.ok(r.rms < 1e-6, `残差应≈0，实测 ${r.rms}`);
});

test('solveScale：地图没覆盖（全 NaN）⇒ 返回 null，不硬算', () => {
  const n = 500;
  const inv = new Float32Array(n).fill(1);
  const dPred = new Float32Array(n).fill(NaN);
  assert.equal(solveScale(inv, dPred), null);
});

test('solveScale：有效像素太少 ⇒ 返回 null（minN 守卫）', () => {
  const n = 500;
  const inv = new Float32Array(n).fill(1);
  const dPred = new Float32Array(n).fill(NaN);
  for (let i = 0; i < 10; i++) dPred[i] = 2;   // 只有 10 个有效
  assert.equal(solveScale(inv, dPred, { minN: 200 }), null, '不足 minN 应拒绝');
  assert.ok(solveScale(inv, dPred, { minN: 5 }), 'minN 放到 5 就该能解');
});

test('🔴 solveScale：远处噪声不该主导拟合（1/Z² 权重）', () => {
  /**
   * 近处 480 个像素准确（s=7.5），远处 20 个像素的 inv 被放大 3 倍（模拟远处估歪）。
   * 不加权时那 20 个离群点会把 s 拉偏；按 1/Z² 降权后应基本还原。
   */
  const n = 500;
  const inv = new Float32Array(n);
  const dPred = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const far = i >= 480;
    const z = far ? 30 : 1.5;
    dPred[i] = z;
    inv[i] = (1 / (7.5 * z)) * (far ? 3 : 1);
  }
  const r = solveScale(inv, dPred, { minN: 100, zMax: 50 });
  assert.ok(r);
  // 30 m 处的权重是 1.5 m 处的 1/400，所以结果应非常接近 7.5
  assert.ok(Math.abs(r.s - 7.5) < 0.05, `应向近处收敛 ≈7.5，实测 ${r.s.toFixed(3)}`);
});

test('invToDepth：Z = 1/(s·inv)，并把超量程的剔成 NaN', () => {
  const w = 4, h = 2;
  const inv = new Float32Array([0.1, 0.2, 0, 0.5, 1e6, 0.05, 0.15, 0.3]);
  const s = 2;
  const d = invToDepth(inv, s, w, h, { zMin: 0.3, zMax: 16 });
  assert.ok(Math.abs(d[0] - 1 / (2 * 0.1)) < 1e-5, `d[0]=${d[0]}`);
  assert.ok(Math.abs(d[1] - 1 / (2 * 0.2)) < 1e-5);
  assert.ok(Number.isNaN(d[2]), 'inv=0 ⇒ NaN（不能留 0，0 会被当"贴脸"）');
  // inv=1e6 ⇒ Z≈5e-7 m，太近 ⇒ NaN
  assert.ok(Number.isNaN(d[4]), '太近应剔除');
  // inv=0.05 ⇒ Z=10 m，在量程内
  assert.ok(Math.abs(d[5] - 10) < 1e-5);
  // 不该出现 0 或 Infinity
  for (let i = 0; i < d.length; i++) {
    assert.ok(Number.isNaN(d[i]) || (d[i] > 0 && Number.isFinite(d[i])),
      `d[${i}]=${d[i]} 只能是 NaN 或正有限数`);
  }
});

test('invToDepth 与 solveScale 互逆：解出尺度再折回应当还原深度', () => {
  const n = 300;
  const sTrue = 6.0;
  const inv = new Float32Array(n);
  const dPred = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const z = 0.8 + (i / n) * 7;
    dPred[i] = z;
    inv[i] = 1 / (sTrue * z);
  }
  const r = solveScale(inv, dPred, { minN: 100 });
  const back = invToDepth(inv, r.s, n, 1, { zMin: 0.1, zMax: 50 });
  for (let i = 0; i < n; i++) {
    assert.ok(Math.abs(back[i] - dPred[i]) < 1e-4, `第 ${i} 点还原 ${back[i]} vs ${dPred[i]}`);
  }
});
