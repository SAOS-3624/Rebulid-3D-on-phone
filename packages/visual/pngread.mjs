/**
 * pngread.mjs — **零依赖** PNG 解码（只吃 8 bit/通道、非隔行）。
 *
 * ## 为什么必须自己写
 *
 * 整条链（`depthsrc` → `tsdf` → `surface`）都只认"内存里的灰度数组"，
 * 合成数据集里那是 Python 提前算好的 `gray/*.u8.z`。**真帧没有那个文件** ——
 * MC 截出来的是 PNG，链子的第一格断了。
 * 主包零运行时依赖，不许为一张图引 pngjs；而 PNG 非隔行 8 bit 的解码
 * 就是一个 inflate + 五种行滤波，一百行的事。
 *
 * ## 支持范围（故意窄，宽了就是给自己挖坑）
 *
 * | colorType | 含义 | 支持 |
 * |---|---|---|
 * | 0 | 灰度 | ✓ |
 * | 2 | RGB | ✓（MC 截图就是它） |
 * | 3 | 调色板 | ✓（带 PLTE，tRNS 转 alpha） |
 * | 4 | 灰度+alpha | ✓ |
 * | 6 | RGBA | ✓（MC 开了"保留透明"会是它） |
 *
 * 不支持：16 bit/通道（读到会**明确报错**，不静默截断）、Adam7 隔行。
 *
 * ## 灰度公式必须和生成器一致
 *
 * `gen_scenes.py` 用的是 `(77R + 150G + 29B) >> 8`（Rec.601 的整数版）。
 * 换成 0.299/0.587/0.114 浮点会让同一张 RGB 出不同的灰度，
 * SGM 的 `lrTol`/`ratio` 全是在那套灰度上标定的 —— 差一点点就会静默掉覆盖率。
 */

import zlib from 'node:zlib';

const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CH = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * 解码一张 PNG。
 *
 * @param {Buffer|Uint8Array} buf
 * @returns {{w:number, h:number, channels:number, data:Uint8Array}}
 */
export function decodePNG(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer ?? buf, buf.byteOffset ?? 0, buf.length);
  if (b.length < 8 || !b.subarray(0, 8).equals(SIG)) throw new Error('不是 PNG（签名不对）');

  let off = 8;
  let w = 0, h = 0, bd = 0, ct = 0, interlace = 0;
  let pal = null, trns = null;
  const idat = [];

  while (off + 8 <= b.length) {
    const len = b.readUInt32BE(off);
    const type = b.toString('latin1', off + 4, off + 8);
    const data = b.subarray(off + 8, off + 8 + len);
    off += 12 + len;                                  // len + type(4) + data + crc(4)
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bd = data[8]; ct = data[9]; interlace = data[12];
    } else if (type === 'PLTE') pal = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }

  if (!w || !h) throw new Error('PNG 头里没有尺寸');
  if (bd !== 8) throw new Error(`只支持 8 bit/通道，这张是 ${bd} bit（16 bit 要另写）`);
  if (interlace) throw new Error('不支持 Adam7 隔行 PNG');
  const ch = CH[ct];
  if (!ch) throw new Error(`不支持的 colorType ${ct}`);

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  if (raw.length < (stride + 1) * h) throw new Error(`像素数据不够：${raw.length} < ${(stride + 1) * h}`);

  const out = new Uint8Array(stride * h);
  let p = 0;
  let prev = new Uint8Array(stride);       // 上一行**解码后**的值（滤波器 2/3/4 要）
  for (let y = 0; y < h; y++) {
    const f = raw[p++];
    const line = raw.subarray(p, p + stride);
    p += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    switch (f) {
      case 0:
        cur.set(line);
        break;
      case 1:                              // Sub：左邻
        for (let i = 0; i < stride; i++) cur[i] = (line[i] + (i >= ch ? cur[i - ch] : 0)) & 255;
        break;
      case 2:                              // Up：上邻
        for (let i = 0; i < stride; i++) cur[i] = (line[i] + prev[i]) & 255;
        break;
      case 3:                              // Average：左+上的均值
        for (let i = 0; i < stride; i++) {
          const a = i >= ch ? cur[i - ch] : 0;
          cur[i] = (line[i] + ((a + prev[i]) >> 1)) & 255;
        }
        break;
      case 4:                              // Paeth
        for (let i = 0; i < stride; i++) {
          const a = i >= ch ? cur[i - ch] : 0;
          const c = i >= ch ? prev[i - ch] : 0;
          const bb = prev[i];
          const pa = Math.abs(bb - c), pb = Math.abs(a - c), pc = Math.abs(a + bb - 2 * c);
          const pr = pa <= pb && pa <= pc ? a : pb <= pc ? bb : c;
          cur[i] = (line[i] + pr) & 255;
        }
        break;
      default:
        throw new Error(`未知行滤波 ${f}（第 ${y} 行）`);
    }
    prev = cur;
  }

  // 调色板要展开成真彩色，否则 SGM 会把索引当亮度
  if (ct === 3) {
    if (!pal) throw new Error('调色板 PNG 缺 PLTE');
    const nc = trns ? 4 : 3;
    const rgb = new Uint8Array(w * h * nc);
    for (let i = 0; i < w * h; i++) {
      const k = out[i] * 3;
      rgb[i * nc] = pal[k]; rgb[i * nc + 1] = pal[k + 1]; rgb[i * nc + 2] = pal[k + 2];
      if (nc === 4) rgb[i * nc + 3] = trns[out[i]] ?? 255;
    }
    return { w, h, channels: nc, data: rgb };
  }

  return { w, h, channels: ch, data: out };
}

/**
 * 灰度化 —— 公式和 `tools/gen_scenes.py` 完全一致（`(77R+150G+29B)>>8`）。
 *
 * @returns {Uint8Array} w*h
 */
export function lumaOf({ w, h, channels, data }) {
  const n = w * h;
  const g = new Uint8Array(n);
  if (channels === 1) { g.set(data.subarray(0, n)); return g; }
  if (channels === 2) {
    for (let i = 0; i < n; i++) g[i] = data[i * 2];
    return g;
  }
  const step = channels;
  for (let i = 0; i < n; i++) {
    const k = i * step;
    g[i] = (77 * data[k] + 150 * data[k + 1] + 29 * data[k + 2]) >> 8;
  }
  return g;
}

/** 一步到位：PNG 字节 → 灰度。真帧进链子的唯一入口。 */
export function grayFromPNG(buf) {
  return lumaOf(decodePNG(buf));
}
