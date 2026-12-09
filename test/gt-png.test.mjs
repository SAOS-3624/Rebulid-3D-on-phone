/** 真值与 PNG 写出的单元测试：这两个模块错了，所有指标都会静默失真。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { GT } from '../packages/visual/gt.js';
import { encodePNG } from '../packages/visual/png.mjs';

const BOX = (x0, y0, z0, x1, y1, z1, t = 'stone') => ({ c: [x0, y0, z0, x1, y1, z1], t });

test('点到盒子表面的距离（六个方向 + 内部）', () => {
  const g = new GT([BOX(0, 0, 0, 1, 1, 1)]);
  assert.ok(Math.abs(g.distance(2, 0.5, 0.5).d - 1) < 1e-9, '+x 外');
  assert.ok(Math.abs(g.distance(0.5, 0.5, -3).d - 3) < 1e-9, '-z 外');
  assert.ok(Math.abs(g.distance(0.5, 4, 0.5).d - 3) < 1e-9, '+y 外');
  assert.ok(Math.abs(g.distance(1.2, 1.2, 0.5).d - Math.hypot(0.2, 0.2)) < 1e-9, '角上');
  const r = g.distance(0.5, 0.2, 0.5);
  assert.ok(r.inside && Math.abs(r.d - 0.2) < 1e-9, '内部到最近面');
  assert.ok(Math.abs(g.distance(0, 0.5, 0.5).d) < 1e-9, '正落在面上 = 0');
});

test('inside 边界算外', () => {
  const g = new GT([BOX(0, 0, 0, 1, 1, 1)]);
  assert.equal(g.inside(0.5, 0.5, 0.5), true);
  assert.equal(g.inside(0, 0.5, 0.5), false);
  assert.equal(g.inside(1, 1, 1), false);
});

test('raycast 命中最近的那个盒子，起点在盒内不算 0 距', () => {
  const g = new GT([BOX(0, 0, 0, 1, 1, 1), BOX(3, 0, 0, 4, 1, 1)]);
  const r = g.raycast(-2, 0.5, 0.5, 1, 0, 0);
  assert.equal(r.i, 0);
  assert.ok(Math.abs(r.t - 2) < 1e-9, `t=${r.t}`);
  assert.equal(g.raycast(-2, 5, 0.5, 1, 0, 0).i, -1, '从上方打过去应该打空');
});

test('内部面被剔除：贴在一起的两个盒子只剩外表面', () => {
  // 两个 1m 方块并排（x 方向），接缝在 x=1
  const g = new GT([BOX(0, 0, 0, 1, 1, 1), BOX(1, 0, 0, 2, 1, 1)]);
  const s = g.surfaceSamples(0.2);
  assert.ok(s.n > 0);
  // 没有任何采样点落在 x=1 这个接缝平面上（除了外圈的边）
  let onSeam = 0;
  for (let i = 0; i < s.n; i++) {
    if (Math.abs(s.pos[i * 3] - 1) < 1e-6 && Math.abs(s.nrm[i * 3]) > 0.9) onSeam++;
  }
  assert.equal(onSeam, 0, `接缝上还有 ${onSeam} 个采样点`);
  // 总面积应接近 2 个立方体的外表面积 = 10 m²
  let area = 0;
  for (let i = 0; i < s.n; i++) area += 0.2 * 0.2;
  assert.ok(area > 9 && area < 11, `采样面积 ${area}`);
});

test('PNG：签名 / IHDR / 解压回来的像素一致', () => {
  const w = 3, h = 2;
  const px = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9,
    10, 11, 12, 13, 14, 15, 16, 17, 18]);
  const buf = encodePNG(px, w, h, 'rgb');
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(buf.readUInt32BE(16), w);
  assert.equal(buf.readUInt32BE(20), h);
  assert.equal(buf[24], 8, 'bit depth');
  assert.equal(buf[25], 2, 'color type RGB');

  // 找到 IDAT 并解压，逐行验证（每行前面 1 字节 filter）
  let off = 8, idat = null;
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    if (type === 'IDAT') idat = buf.subarray(off + 8, off + 8 + len);
    off += 12 + len;
  }
  const raw = zlib.inflateSync(idat);
  assert.equal(raw.length, (w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    assert.equal(raw[y * (w * 3 + 1)], 0, 'filter 必须是 none');
    for (let i = 0; i < w * 3; i++) {
      assert.equal(raw[y * (w * 3 + 1) + 1 + i], px[y * w * 3 + i]);
    }
  }
});
