/**
 * text/digits.js — **从像素里认一个 5×7 点阵数字**（迷你 OCR）。
 *
 * 为什么放在 core：这不是"某个游戏的判据"，而是"从画面里读一个字符"的通用能力。
 * 两个游戏都要用（靶场的 HUD 命中数、横版的拾币数），复制两份迟早会走样。
 *
 * ## 它不做什么
 *
 * 不认任意字体、不做版面分析、不猜。**只认固定 5×7 点阵、固定字宽**的那种字。
 * 这是刻意的最小实现：先把"能从画面里读出信息"这条路走通，
 * 真实游戏那种反锯齿字体要另想办法（那时该上真 OCR，不是把它改大）。
 *
 * 认不出来返回 `null` —— **不猜**。猜错一个数字，判据就变成假的。
 */

/** 0~9 的字形，5 列 × 7 行 */
export const DIGITS = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
};

const isInk = (buf, w, x, y) => {
  const i = (y * w + x) * 3;
  return buf[i] > 140 && buf[i + 1] > 140 && buf[i + 2] > 140 ? '1' : '0';
};

/**
 * 把一个字形取成 5×7 的 0/1 字符串数组。
 * 采样点取每个 `scale × scale` 方块的中心，所以 scale 变了也不用改这里。
 */
export function readGlyph(buf, w, x0, y0, scale) {
  const out = [];
  const half = scale >> 1;
  for (let r = 0; r < 7; r++) {
    let row = '';
    for (let c = 0; c < 5; c++) row += isInk(buf, w, x0 + c * scale + half, y0 + r * scale + half);
    out.push(row);
  }
  return out;
}

/**
 * 认一个数字。
 * @param {object} o
 * @param {Uint8Array} o.buf   RGB
 * @param {number} o.w
 * @param {number} o.x         字形左上角
 * @param {number} o.y
 * @param {number} o.scale     一个点占几个像素
 * @param {number} [o.maxDist=4] 汉明距离超过这个数就当没认出来
 * @returns {string|null}
 */
export function readDigitAt({ buf, w, x, y, scale, maxDist = 4 }) {
  const g = readGlyph(buf, w, x, y, scale);
  let best = null, bestD = 99;
  for (const [d, tpl] of Object.entries(DIGITS)) {
    let dist = 0;
    for (let r = 0; r < 7; r++) for (let c = 0; c < 5; c++) if (g[r][c] !== tpl[r][c]) dist++;
    if (dist < bestD) { bestD = dist; best = d; }
  }
  return bestD <= maxDist ? best : null;
}
