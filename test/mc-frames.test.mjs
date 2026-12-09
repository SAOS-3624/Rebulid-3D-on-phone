/**
 * 真帧进链子的关卡：PNG 解码 + 帧→scene 适配。
 *
 * 这一层错了会**静默**错：灰度偏一点覆盖率掉、yaw 单位错基线符号翻、
 * 尺寸不一致直接采样歪。所以测试写得比实现还长。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { encodePNG } from '../packages/visual/png.mjs';
import { decodePNG, lumaOf } from '../packages/visual/pngread.mjs';
import { sceneFromFrames, focalFromVfov, degFromRad } from '../apps/mc-now/arena/frames.mjs';
import { sgmDepth } from '../packages/visual/depthsrc.mjs';

/** 手搓一张任意行滤波的 PNG（encodePNG 只会写 filter 0，测不到 1~4）。 */
function pngWithFilter(w, h, ch, filter, fill) {
  const stride = w * ch;
  const px = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < ch; c++) {
    px[y * stride + x * ch + c] = fill(x, y, c) & 255;
  }
  const raw = Buffer.alloc((stride + 1) * h);
  const P = (yy, i) => (yy < 0 ? 0 : px[yy * stride + i]);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = filter;
    for (let i = 0; i < stride; i++) {
      const v = P(y, i);
      const a = i >= ch ? P(y, i - ch) : 0;
      const b = P(y - 1, i);
      const c = i >= ch ? P(y - 1, i - ch) : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      raw[y * (stride + 1) + 1 + i] = (v - pred) & 255;
    }
  }
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    zlib.crc32 ? out.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])) >>> 0, 8 + data.length) : 0;
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = ch === 1 ? 0 : ch === 3 ? 2 : ch === 4 ? 6 : 4;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('PNG 往返：encodePNG → decodePNG 像素一致', () => {
  const w = 17, h = 11;
  const px = new Uint8Array(w * h * 3);
  for (let i = 0; i < px.length; i++) px[i] = (i * 37 + 11) & 255;
  const img = decodePNG(encodePNG(px, w, h, 'rgb'));
  assert.equal(img.w, w);
  assert.equal(img.h, h);
  assert.equal(img.channels, 3);
  assert.deepEqual([...img.data], [...px]);
});

test('五种行滤波（0~4）都能正确还原', () => {
  const fill = (x, y, c) => (x * 13 + y * 29 + c * 7);
  const ref = decodePNG(pngWithFilter(9, 7, 3, 0, fill));
  const truth = [...ref.data];
  for (const f of [1, 2, 3, 4]) {
    const got = decodePNG(pngWithFilter(9, 7, 3, f, fill));
    assert.deepEqual([...got.data], truth, `filter ${f} 和 filter 0 应还原成同一张图`);
  }
});

test('灰度公式和生成器一致（(77R+150G+29B)>>8）', () => {
  const w = 4, h = 1;
  const px = new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 200, 100, 50]);
  const g = lumaOf(decodePNG(encodePNG(px, w, h, 'rgb')));
  // 注意 >>8 是除 256（不是除 255）：纯红 77*255>>8 = 76，不是 77
  assert.deepEqual([...g], [76, 149, 28, (77 * 200 + 150 * 100 + 29 * 50) >> 8]);
});

test('focalFromVfov：70° @360p = 257.07，和合成数据集 meta.f 一致', () => {
  assert.ok(Math.abs(focalFromVfov(70, 360) - 257.0666) < 0.01);
  assert.ok(Math.abs(focalFromVfov(70, 180) - 128.5333) < 0.01, '降到 320×180 焦距也要减半');
});

test('degFromRad：mineflayer 的弧度不能直接当 yaw 用', () => {
  assert.ok(Math.abs(degFromRad(Math.PI / 2) - 90) < 1e-9);
  assert.ok(Math.abs(degFromRad(-Math.PI) + 180) < 1e-9);
});

test('帧→scene→SGM：已知视差能反解出正确深度', () => {
  // 造一对"纹理横移 d 像素"的图：Z = f·b/d，答案可以闭式算出来
  const w = 640, h = 360, d = 16, B = 1.0;
  const f = focalFromVfov(70, h);
  const stripe = (x) => ((x * 2654435761) >>> 16) & 255;    // 左边图：逐列伪随机（列间不重复）
  const mk = (shift) => {
    const px = new Uint8Array(w * h * 3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const v = stripe(x - shift);
      const k = (y * w + x) * 3;
      px[k] = v; px[k + 1] = v; px[k + 2] = v;
    }
    return encodePNG(px, w, h, 'rgb');
  };
  // 右相机在 +x（右）一侧：它看到的物体偏左 d 像素 ⇒ 右图 = 左图左移 d
  const scene = sceneFromFrames([
    { id: 'L', png: mk(0), pos: [0, 65, 0], yaw: 0, pitch: 0, offset: 0 },
    { id: 'R', png: mk(d), pos: [1, 65, 0], yaw: 0, pitch: 0, offset: 1 },
  ], { vfov: 70 });
  assert.ok(Math.abs(scene.f - f) < 1e-9);

  const out = sgmDepth(scene, scene.view('L', 'R'), { res: 640, minZ: 5, fill: false, median: false });
  const Z = (f * Math.abs(out.baseline)) / d;
  assert.ok(Math.abs(out.baseline - 1) < 1e-6, `基线应还原成 1 m，实际 ${out.baseline}`);

  // 只信中间那块（边上没有配对的像素，SGM 本来就该判无效）
  const mid = [];
  for (let y = 100; y < 260; y++) for (let x = 120; x < 520; x++) {
    const v = out.depth[y * out.w + x];
    if (v === v) mid.push(v);
  }
  mid.sort((a, b) => a - b);
  assert.ok(mid.length > 0.5 * 160 * 400, `有效像素太少：${mid.length}`);
  const p50 = mid[Math.floor(mid.length / 2)];
  assert.ok(Math.abs(p50 - Z) / Z < 0.02, `中位深度 ${p50.toFixed(3)} 应≈${Z.toFixed(3)}`);
});

test('尺寸不一致 / 缺位姿要**报错**，不许静默将就', () => {
  const a = encodePNG(new Uint8Array(4 * 4 * 3), 4, 4, 'rgb');
  const b = encodePNG(new Uint8Array(4 * 8 * 3), 4, 8, 'rgb');
  assert.throws(() => sceneFromFrames([
    { id: 'a', png: a, pos: [0, 0, 0], yaw: 0 },
    { id: 'b', png: b, pos: [1, 0, 0], yaw: 0 },
  ]), /不一致/);
  assert.throws(() => sceneFromFrames([
    { id: 'a', png: a, pos: [0, 0, 0] },
    { id: 'b', png: a, pos: [1, 0, 0], yaw: 0 },
  ]), /缺 yaw/);
  assert.throws(() => sceneFromFrames([{ id: 'a', png: a, pos: [0, 0, 0], yaw: 0 }]), /两帧/);
});
