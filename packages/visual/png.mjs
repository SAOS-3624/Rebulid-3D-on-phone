/**
 * png.mjs — 零依赖 PNG 写出（只用 node:zlib）。
 *
 * 支持 8 位灰度 / 8 位 RGB / 16 位灰度。够我们出切片图、深度图、对比图。
 * 不读 PNG（真值一律走 .bin/.u16.z，比 PNG 解码省事且无损）。
 */
import zlib from 'node:zlib';

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  const body = out.subarray(4, 8 + data.length);
  out.writeUInt32BE(crc32(body), 8 + data.length);
  return out;
}

/** @param {'gray'|'rgb'|'gray16'} mode */
export function encodePNG(px, w, h, mode = 'rgb') {
  const ch = mode === 'rgb' ? 3 : 1;
  const bpc = mode === 'gray16' ? 16 : 8;
  const colorType = mode === 'rgb' ? 2 : 0;
  const stride = w * ch * (bpc / 8);
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;                                  // filter: none
    const src = px.subarray(y * w * ch, (y + 1) * w * ch);
    if (bpc === 8) {
      Buffer.from(src.buffer, src.byteOffset, src.length).copy(raw, y * (stride + 1) + 1);
    } else {                                                    // 16 位大端
      for (let i = 0; i < src.length; i++) raw.writeUInt16BE(src[i], y * (stride + 1) + 1 + i * 2);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = bpc; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
