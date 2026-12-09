import test from 'node:test';
import assert from 'node:assert/strict';

import { toGray, half, focalFromFov, basisOf, decompose, framePoints } from '../packages/visual/scene/depth.js';

/** 方块状纹理（周期 3 像素的随机块），比纯噪声更像"有结构的表面"。 */
function blocks(w, h, seed = 1) {
  let s = seed >>> 0;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const bw = 3;
  const gw = Math.ceil(w / bw), gh = Math.ceil(h / bw);
  const cells = new Uint8Array(gw * gh);
  for (let i = 0; i < cells.length; i++) cells[i] = 20 + Math.floor(rnd() * 210);
  const img = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) img[y * w + x] = cells[Math.floor(y / bw) * gw + Math.floor(x / bw)];
  }
  return img;
}

/** 把灰度图按 +d 平移（右图 = 左图往左错开 d），双线性。 */
function shift(img, w, h, d) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const fx = x + d;
      const x0 = Math.floor(fx);
      const a = fx - x0;
      const v0 = img[y * w + Math.min(w - 1, Math.max(0, x0))];
      const v1 = img[y * w + Math.min(w - 1, Math.max(0, x0 + 1))];
      out[y * w + x] = Math.round(v0 * (1 - a) + v1 * a);
    }
  }
  return out;
}

test('toGray：0.299/0.587/0.114 定点版', () => {
  const rgb = Uint8Array.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]);
  const g = toGray(rgb, 4, 1);
  assert.equal(g[0], 76, '纯红约 76（255×0.299）');
  assert.equal(g[1], 149, '纯绿约 150');
  assert.equal(g[2], 28, '纯蓝约 29');
  assert.equal(g[3], 255);
});

test('half：2×2 盒式，奇数边丢最后一行一列', () => {
  // 4 宽 × 7 高；奇数高度最后一行丢掉
  const src = Uint8Array.from([
    0, 0, 0, 0,
    4, 4, 4, 4,
    8, 8, 8, 8,
    0, 2, 4, 6,
    9, 9, 9, 9,
    1, 1, 1, 1,
    7, 7, 7, 7,
  ]);
  const g = half(src, 4, 7);
  assert.equal(g.length, 6, '4×7 -> 2×3');
  assert.deepEqual([...g], [2, 2, 4, 6, 5, 5], '每 2×2 取整平均');
});

test('focalFromFov：MC 的 FOV 是**竖直**视场', () => {
  assert.ok(Math.abs(focalFromFov(70, 720) - 514.1) < 0.2, '1280×720 / 70° -> 514.1');
  assert.ok(Math.abs(focalFromFov(70, 360) - 257.05) < 0.1);
  assert.ok(Math.abs(focalFromFov(70, 180) - 128.5) < 0.1);
  assert.ok(Math.abs(focalFromFov(90, 100) - 50) < 1e-9, '90° 时 f = h/2');
});

test('basisOf：MC 的朝向约定（yaw 0 朝 +Z，90 朝 −X；pitch 正=低头）', () => {
  const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}：${a} vs ${b}`);

  const y0 = basisOf(0, 0);
  near(y0.fwd[2], 1, 'yaw 0 朝 +Z');
  near(y0.right[0], -1, 'yaw 0 右手是 −X（朝南时西在右）');

  const y90 = basisOf(90, 0);
  near(y90.fwd[0], -1, 'yaw 90 朝 −X');

  const p90 = basisOf(0, 90);
  near(p90.fwd[1], -1, 'pitch 90 是低头看脚下');
  near(p90.up[2], 1, '低头 90° 时头顶朝前（+Z）');

  // 三轴必须正交且单位长（任何 yaw/pitch）
  for (const [yw, pt] of [[0, 0], [37, -22], [180, 15], [-123, 61]]) {
    const { fwd, right, up } = basisOf(yw, pt);
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const len = (a) => Math.sqrt(dot(a, a));
    for (const [a, b] of [[fwd, right], [fwd, up], [right, up]]) near(dot(a, b), 0, '正交');
    for (const v of [fwd, right, up]) near(len(v), 1, '单位长');
    // right × fwd = up
    const c = [
      right[1] * fwd[2] - right[2] * fwd[1],
      right[2] * fwd[0] - right[0] * fwd[2],
      right[0] * fwd[1] - right[1] * fwd[0],
    ];
    for (let i = 0; i < 3; i++) near(c[i], up[i], 'right×fwd=up');
  }
});

test('decompose：右移是 +lateral，前移是 +forward', () => {
  // yaw 180 时 right=(+1,0,0)、fwd=(0,0,−1)
  const p = { yaw: 180, pitch: 0 };
  assert.ok(Math.abs(decompose(p, 1, 0, 0).lateral - 1) < 1e-9, '往 +X 走 = 往右挪');
  assert.ok(Math.abs(decompose(p, 0, 0, -1).forward - 1) < 1e-9, '往 −Z 走 = 往前挪');
  assert.ok(Math.abs(decompose(p, 0, 1, 0).vertical - 1) < 1e-9, '上下是单独的轴');
});

test('framePoints：平面场景（d 恒为 8）算出正确的深度和世界坐标', () => {
  const w = 160, h = 90, d = 8;
  const a = blocks(w, h, 7);
  const b = shift(a, w, h, d);
  const f = focalFromFov(70, h);
  // yaw 180：fwd=(0,0,−1)、right=(+1,0,0)；位姿 +X 挪 1 格 = 往右挪
  const poseA = { x: 0, y: 0, z: 0, yaw: 180, pitch: 0 };
  const poseB = { x: 1, y: 0, z: 0, yaw: 180, pitch: 0 };
  const r = framePoints({ a, b, w, h, f, poseA, poseB, opts: { dmax: 24, stride: 4 } });

  assert.equal(r.ok, true, r.why);
  assert.ok(Math.abs(r.baseline - 1) < 1e-9, '基线是实测的 1 格');
  assert.ok(r.n > 500, `点太少：${r.n}`);

  const want = f / d;
  const depths = [];
  for (let i = 0; i < r.n; i++) depths.push(-r.pos[i * 3 + 2]);   // fwd = −Z
  depths.sort((x, y) => x - y);
  const med = depths[depths.length >> 1];
  assert.ok(Math.abs(med - want) < 0.15, `中位深度 ${med.toFixed(2)} 应约等于 ${want.toFixed(2)}`);
});

test('framePoints：往左挪就把两帧对调（视差符号不能反）', () => {
  const w = 160, h = 90, d = 8;
  const left = blocks(w, h, 9);
  const right = shift(left, w, h, d);
  const f = focalFromFov(70, h);
  // 往左挪：**后**抓到的那帧才是左相机，所以 a=right、b=left
  const poseA = { x: 0, y: 0, z: 0, yaw: 180, pitch: 0 };
  const poseB = { x: -1, y: 0, z: 0, yaw: 180, pitch: 0 };
  const r = framePoints({ a: right, b: left, w, h, f, poseA, poseB, opts: { dmax: 24, stride: 4 } });
  assert.equal(r.ok, true, r.why);
  assert.ok(Math.abs(r.baseline - 1) < 1e-9);
  const want = f / d;
  const depths = [];
  for (let i = 0; i < r.n; i++) depths.push(-r.pos[i * 3 + 2]);   // fwd = −Z
  depths.sort((x, y) => x - y);
  assert.ok(Math.abs(depths[depths.length >> 1] - want) < 0.15, '对调之后深度还是对的');
});

test('framePoints：三种不该测的情况都直接拒绝', () => {
  const w = 64, h = 36;
  const a = blocks(w, h, 3);
  const f = focalFromFov(70, h);
  const base = { x: 0, y: 0, z: 0, yaw: 180, pitch: 0 };
  const opts = { dmax: 16, stride: 2 };

  // ① 前后位移太大 → 极点进画面
  const fwd = framePoints({
    a, b: a, w, h, f, poseA: base, poseB: { ...base, z: -1 }, opts,
  });
  assert.equal(fwd.ok, false);
  assert.match(fwd.why, /前后/);

  // ② 上台阶（竖直位移）
  const up = framePoints({
    a, b: a, w, h, f, poseA: base, poseB: { ...base, x: 1, y: 0.6 }, opts,
  });
  assert.equal(up.ok, false);
  assert.match(up.why, /上下/);

  // ③ 基线太短
  const short = framePoints({
    a, b: a, w, h, f, poseA: base, poseB: { ...base, x: 0.2 }, opts,
  });
  assert.equal(short.ok, false);
  assert.match(short.why, /只挪了/);
});
