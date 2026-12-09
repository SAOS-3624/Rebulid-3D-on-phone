import test from 'node:test';
import assert from 'node:assert/strict';

import { sgm, pathLines, disparityToDepth, depthSigma, census } from '../packages/visual/scene/sgm.js';

/**
 * 造一张"方块状纹理"的灰度图：周期 4 像素的随机方块。
 * 比纯逐像素噪声更适合测立体匹配（有可匹配的局部结构，又不是完全周期）。
 */
function makeImage(w, h, seed = 1) {
  let s = seed >>> 0;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const bw = 4;
  const gw = Math.ceil(w / bw), gh = Math.ceil(h / bw);
  const cells = new Uint8Array(gw * gh);
  for (let i = 0; i < cells.length; i++) cells[i] = 30 + Math.floor(rnd() * 200);
  const img = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      img[y * w + x] = cells[Math.floor(y / bw) * gw + Math.floor(x / bw)];
    }
  }
  return img;
}

/** 把左图按可分离的位移生成右图：right(x) = left(x + d) 的双线性采样。 */
function shiftLeft(img, w, h, d) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const fx = x + d;
      const x0 = Math.floor(fx);
      const a = fx - x0;
      const v0 = img[y * w + Math.min(Math.max(x0, 0), w - 1)];
      const v1 = img[y * w + Math.min(Math.max(x0 + 1, 0), w - 1)];
      out[y * w + x] = Math.round(v0 * (1 - a) + v1 * a);
    }
  }
  return out;
}

test('census 位宽符合窗口大小（5x5 -> 24 位）', () => {
  const w = 9, h = 9;
  const img = makeImage(w, h, 7);
  const c = census(img, w, h, 5);
  let maxBits = 0;
  for (const v of c) maxBits = Math.max(maxBits, v >>> 0);
  assert.ok(maxBits < 2 ** 24, '5x5 窗口应只用到 24 位');
});

test('整数视差：恢复出 d=10', () => {
  const w = 160, h = 60, d = 10, dmax = 32;
  const L = makeImage(w, h, 11);
  const R = shiftLeft(L, w, h, d);
  const disp = sgm(L, R, w, h, { dmax });

  let n = 0, ok = 0;
  for (let y = 4; y < h - 4; y++) {
    for (let x = 32; x < w - 4; x++) {
      const v = disp[y * w + x];
      if (v < 0) continue;
      n++;
      if (Math.abs(v - d) < 0.5) ok++;
    }
  }
  assert.ok(n > 0.5 * w * h, `有效像素太少：${n}`);
  const rate = ok / n;
  assert.ok(rate > 0.9, `整数视差命中率 ${(rate * 100).toFixed(1)}% 应 > 90%`);
});

test('亚像素：恢复出 d=10.4（误差 < 0.35）', () => {
  const w = 160, h = 60, d = 10.4, dmax = 32;
  const L = makeImage(w, h, 23);
  const R = shiftLeft(L, w, h, d);
  const disp = sgm(L, R, w, h, { dmax });

  const vals = [];
  for (let y = 6; y < h - 6; y++) {
    for (let x = 32; x < w - 6; x++) {
      const v = disp[y * w + x];
      if (v >= 0) vals.push(v);
    }
  }
  vals.sort((a, b) => a - b);
  const med = vals[Math.floor(vals.length / 2)];
  assert.ok(Math.abs(med - d) < 0.35, `亚像素中位 ${med.toFixed(2)} 应接近 ${d}`);
});

test('视差 -> 深度 与 σ 闭式对得上', () => {
  const f = 257.05, B = 1.0;
  const disp = Float32Array.from([25.7, 51.4, 0, -1]);
  const Z = disparityToDepth(disp, f, B);
  assert.ok(Math.abs(Z[0] - 10) < 1e-2, 'Z(25.7) 应约为 10');
  assert.ok(Math.abs(Z[1] - 5) < 1e-2);
  assert.ok(Number.isNaN(Z[2]), '零视差应为 NaN');
  assert.ok(Number.isNaN(Z[3]), '负视差应为 NaN');

  // σ_Z = Z²σ_d/(f·B)：10 格外、σ_d=0.2px -> 约 0.078
  const s = depthSigma(10, f, B, 0.2);
  assert.ok(Math.abs(s - (100 * 0.2) / (f * 1)) < 1e-9);
  assert.ok(s > 0.05 && s < 0.1, `σ(10格) 应在 0.05~0.1，实得 ${s.toFixed(3)}`);
});

// ─────────────────────── 路径遍历（2026-11-29 修的那个 bug 的回归用例）

/**
 * 旧版按"行优先、行内按方向"遍历，于是垂直/对角路径的"上一个像素"
 * 其实是隔了一整行的另一个位置 —— 四条路径实际退化成四条水平路径。
 * 这个测试直接钉住遍历：每一条线上的相邻两点，必须正好差 (dx, dy)；
 * 并且一个方向的所有线必须把每个像素**不重不漏**地走一遍。
 */
test('路径遍历：每条线真的沿 (dx,dy) 走，且不重不漏', () => {
  const W = 13, H = 9;                    // 故意用奇数，逼出边界处理
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];

  for (const [dx, dy] of DIRS) {
    const seen = new Uint8Array(W * H);
    for (const [p0, step, n] of pathLines(W, H, dx, dy)) {
      assert.ok(n >= 1, `${dx},${dy} 有空线`);
      for (let i = 0; i < n; i++) {
        const p = p0 + i * step;
        assert.ok(p >= 0 && p < W * H, `${dx},${dy} 越界：p=${p}`);
        if (i > 0) {
          const q = p - step;
          assert.equal(p % W - q % W, dx, `${dx},${dy} 横向没走对`);
          assert.equal(Math.floor(p / W) - Math.floor(q / W), dy, `${dx},${dy} 纵向没走对`);
        }
        assert.equal(seen[p], 0, `${dx},${dy} 同一个像素走了两次（p=${p}）`);
        seen[p] = 1;
      }
    }
    const total = seen.reduce((a, b) => a + b, 0);
    assert.equal(total, W * H, `${dx},${dy} 漏了像素：${total}/${W * H}`);
  }
});

test('路径遍历：8 条路覆盖的像素数正好是 4 条路的 2 倍（没有白跑的路径）', () => {
  const W = 16, H = 12;
  const count = (dx, dy) => pathLines(W, H, dx, dy).reduce((a, [, , n]) => a + n, 0);
  assert.equal(count(1, 0) + count(-1, 0) + count(0, 1) + count(0, -1), 4 * W * H);
  assert.equal(count(1, 1) + count(-1, 1) + count(1, -1) + count(-1, -1), 4 * W * H);
});
