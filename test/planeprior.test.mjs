/**
 * 水位估计的单元测试（`visual/planeprior.mjs` 里**能用**的那一半）。
 *
 * 之所以给 attic 里的东西写测试：`estimateLevels` / `estimateLevelsFromTsdf` 是被
 * **实测验证过能工作**的能力（从 TSDF 读水位精确到毫米），只是现在没有调用方。
 * 有一次"它到底还在不在"的回归保护，比重新发明一遍便宜。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateLevels } from '../packages/visual/planeprior.mjs';

/** 确定性的伪随机（不引入随机种子，测试要可复现）。 */
function lcg(seed) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
}

/** 按给定比例造几组高斯 y（σ ≈ 3.5 cm，和 SGM 实测的噪声同量级）。 */
function synth(layers, n = 20000) {
  const rnd = lcg(12345);
  const out = new Float32Array(n);
  // Box-Muller
  const gauss = () => {
    const u = Math.max(1e-9, rnd()), v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  for (let i = 0; i < n; i++) {
    const r = rnd();
    let acc = 0, pick = layers[layers.length - 1];
    for (const [y, w] of layers) { acc += w; if (r <= acc) { pick = [y, w]; break; } }
    out[i] = pick[0] + 0.035 * gauss();
  }
  return out;
}

test('水位：三层 1 m 台阶，噪声 3.5 cm 也能分开并落到 1 cm 内', () => {
  const ys = synth([[65.0, 0.5], [66.0, 0.3], [69.0, 0.2]]);
  const r = estimateLevels(ys);
  assert.equal(r.levels.length, 3, `应该三层，实际 ${r.levels.length}: ${r.levels}`);
  const want = [65, 66, 69];
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(r.levels[i] - want[i]) < 0.01, `第 ${i} 层 ${r.levels[i]} 离 ${want[i]} 太远`);
  }
});

test('水位：只有一片噪声（没有水平面）时不许瞎报', () => {
  const rnd = lcg(7);
  const ys = new Float32Array(20000);
  for (let i = 0; i < ys.length; i++) ys[i] = 60 + 12 * rnd();   // 均匀分布，没有任何峰
  const r = estimateLevels(ys);
  assert.ok(r.levels.length <= 1, `不该报出多个水位：${r.levels}`);
});

test('水位：样本太少时不报（小图保护）', () => {
  const ys = new Float32Array(100).fill(65);
  assert.deepEqual(estimateLevels(ys).levels, []);
});

test('水位：NaN 不参与、也不让范围炸掉', () => {
  const ys = synth([[65.0, 1.0]]);
  for (let i = 0; i < ys.length; i += 3) ys[i] = NaN;
  const r = estimateLevels(ys);
  assert.equal(r.levels.length, 1);
  assert.ok(Math.abs(r.levels[0] - 65) < 0.01);
});
