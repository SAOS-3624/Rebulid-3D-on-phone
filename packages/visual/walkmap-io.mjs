/**
 * walkmap-io.mjs — **走行图的存档格式**（纯序列化，不认识"规划"）。
 *
 * 为什么放在视觉包里：`pipeline.mjs`（视觉）跑完也要能把走行图落盘，
 * 而视觉包不许 import 规划包。所以"格式"归视觉，**用格式的人**归规划
 * （`packages/plan/minimap.mjs` 只是把它再 export 出去，方便外面一处引用）。
 *
 * ## 为什么不用 JSON 直存数组
 *
 * 一份 300×300 的走行图有 9 万格，`JSON.stringify(Float32Array)` 会变成 9 万个
 * 对象字面量；这里 floor/ceil 存 int16 毫米、walk 存位图、都是 base64。
 * 一份 44×44 m 的地图大约 95 KB，读回来逐位一致（含 NaN）。
 */

// ────────────────────────────────────────────────────────── 存盘 / 读盘
/**
 * 走行图落盘。**为什么不用 JSON 直存数组**：mcroom5 有 ~10 万格，
 * `JSON.stringify(Float32Array)` 会变成 10 万个 `null`（TypedArray 不走 toJSON 的数值路），
 * 而且解析回来是普通数组，`wm.walk[i]` 那种热循环会慢一个量级。
 * 这里 floor/ceil 存 int16 毫米、walk 存位图，都是 base64。
 */
export function dumpWalkmap(wm, extra = {}) {
  const mm = (src) => {
    const out = new Int16Array(src.length);
    for (let i = 0; i < src.length; i++) {
      const v = src[i];
      out[i] = v === v ? Math.max(-32767, Math.min(32767, Math.round(v * 1000))) : -32768;
    }
    return Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString('base64');
  };
  const bits = new Uint8Array(Math.ceil(wm.walk.length / 8));
  for (let i = 0; i < wm.walk.length; i++) if (wm.walk[i]) bits[i >> 3] |= 1 << (i & 7);
  return {
    format: 'dsh-walkmap',
    version: 1,
    cell: wm.cell,
    x0: wm.x0,
    z0: wm.z0,
    nx: wm.nx,
    nz: wm.nz,
    floorMM: mm(wm.floor),
    ceilMM: wm.ceil ? mm(wm.ceil) : null,
    walkBits: Buffer.from(bits).toString('base64'),
    stats: wm.stats ?? null,
    ...extra,
  };
}

export function loadWalkmap(obj) {
  const o = typeof obj === 'string' ? JSON.parse(obj) : obj;
  if (o.format !== 'dsh-walkmap') throw new Error(`不是走行图存档：${o.format}`);
  const nx = o.nx, nz = o.nz, n = nx * nz;
  const unmm = (b64) => {
    if (!b64) return null;
    const buf = Buffer.from(b64, 'base64');
    const src = new Int16Array(buf.buffer, buf.byteOffset, buf.byteLength >> 1);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = src[i] === -32768 ? NaN : src[i] / 1000;
    return out;
  };
  const bits = Buffer.from(o.walkBits, 'base64');
  const walk = new Uint8Array(n);
  for (let i = 0; i < n; i++) walk[i] = (bits[i >> 3] >> (i & 7)) & 1;
  return {
    cell: o.cell, x0: o.x0, z0: o.z0, nx, nz,
    floor: unmm(o.floorMM), ceil: unmm(o.ceilMM), walk,
    stats: o.stats ?? {},
  };
}
