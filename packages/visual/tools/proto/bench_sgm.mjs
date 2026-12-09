/**
 * 分阶段计时 + 精度（真存档同一对帧、同一个真值）。
 *
 *   node tools/proto/bench_sgm.mjs            # 两个档位都跑
 *   node tools/proto/bench_sgm.mjs --tier=320 # 只跑 320 档
 *
 * dmax 走 `scan.js::dmaxForFocal`，和线上同一套参数 —— 评测和实际跑的不能是两套数。
 * 前置：`python export_case.py`（裸数据不进 git）。
 */
import { readFileSync } from 'node:fs';

const tierArg = (process.argv.find((s) => s.startsWith('--tier=')) ?? '').split('=')[1];
const S = await import('../../scene/sgm.js');
const { dmaxForFocal } = await import('../../scene/scan.js');

const DIR = 'D:/deepseek/3-Life/dsh-play-now/tools/proto/case';
const meta = JSON.parse(readFileSync(`${DIR}/meta.json`, 'utf8'));
const W0 = meta.w, H0 = meta.h, F0 = meta.f, B = meta.B;
const left0 = new Uint8Array(readFileSync(`${DIR}/left.u8`));
const right0 = new Uint8Array(readFileSync(`${DIR}/right.u8`));
const gtRaw = readFileSync(`${DIR}/gt.f32`);
const gtAt = (i) => gtRaw.readFloatLE(i * 4);

function half(a, w, h) {
  const w2 = w >> 1, h2 = h >> 1;
  const o = new Uint8Array(w2 * h2);
  for (let y = 0; y < h2; y++) {
    for (let x = 0; x < w2; x++) {
      const i = (2 * y) * w + 2 * x;
      o[y * w2 + x] = (a[i] + a[i + 1] + a[i + w] + a[i + w + 1]) >> 2;
    }
  }
  return o;
}
function halfGt(w, h) {
  const w2 = w >> 1, h2 = h >> 1;
  const o = new Float32Array(w2 * h2);
  for (let y = 0; y < h2; y++) {
    for (let x = 0; x < w2; x++) {
      let s = 0, n = 0;
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const g = gtAt((2 * y + dy) * w + (2 * x + dx));
          if (g > 0.5 && g < 30) { s += g; n++; }
        }
      }
      o[y * w2 + x] = n >= 3 ? s / n : NaN;
    }
  }
  return o;
}

/**
 * 评测口径：**分两个带**。
 *
 * `全图` 是历史口径，会把 16 格外的点也算进来 —— 那一段的误差按 Z² 增长，
 * 20 格外的点是几十格的误差，把 P90 完全带偏。而我们真正用的只有 **1.5~16 格**
 * （雷达半径 16、`framePoints` 也在这里截断），所以两个数都要看，
 * 别拿"全图 P90"去判断可用性。
 */
function score(disp, w, h, f, gtFn) {
  const all = [];
  const near = [];
  for (let i = 0; i < w * h; i++) {
    const d = disp[i];
    if (!(d > 0.5)) continue;
    const g = gtFn(i);
    if (!(g > 0.5 && g < 30)) continue;
    const e = Math.abs((f * B) / d - g);
    all.push(e);
    if (g <= 16) near.push(e);
  }
  const band = (errs) => {
    if (!errs.length) return { n: 0, med: 0, p90: 0, ok1: 0 };
    errs.sort((a, b) => a - b);
    const n = errs.length;
    return {
      n,
      med: errs[n >> 1],
      p90: errs[Math.floor(n * 0.9)],
      ok1: errs.filter((e) => e < 1).length / n,
    };
  };
  return { n: all.length, cov: (100 * all.length) / (w * h), ...band(all), near: band(near) };
}

const ms = (t) => `${(t).toFixed(0)}ms`;
const one = (r) => `中位 ${r.med.toFixed(3)} P90 ${r.p90.toFixed(2)} <1 ${(r.ok1 * 100).toFixed(0)}%`;
const fmt = (r) => (r.n === 0
  ? '无有效像素'
  : `有效 ${String(r.n).padStart(6)} (${r.cov.toFixed(1)}%)  全图[${one(r)}]  ≤16格[${one(r.near)} n=${r.near.n}]`);

/** 分阶段：census / cost / aggregate / wta / lr，各计一次。 */
function staged(L, R, w, h, f, dmax, paths) {
  const t = {};
  let t0 = performance.now();
  const cL = S.census(L, w, h, 5);
  const cR = S.census(R, w, h, 5);
  t.census = performance.now() - t0;

  t0 = performance.now();
  const cost = S.costVolume(L, R, cL, cR, w, h, dmax, 0.5);
  t.cost = performance.now() - t0;

  t0 = performance.now();
  const agg = S.aggregate(cost, w, h, dmax, 6, 24, paths);
  t.agg = performance.now() - t0;

  if (typeof S.leftRightCheck !== 'function' || !agg) return { t, disp: null };
  return { t, cost, cL, cR, agg };
}

function run(L, R, w, h, f, dmax, paths, gtFn, label) {
  const { t } = staged(L, R, w, h, f, dmax, paths);
  const t0 = performance.now();
  const disp = S.sgm(L, R, w, h, { dmax, P1: 6, P2: 24, lr: true, paths });
  const total = performance.now() - t0;
  const r = score(disp, w, h, f, gtFn);
  console.log(`${label.padEnd(26)} ${fmt(r)}  | 总 ${ms(total)}  `
    + `census ${ms(t.census)} cost ${ms(t.cost)} agg ${ms(t.agg)}（${paths}路）`);
  if (tierArg && !label.includes(tierArg)) return null;
  return { disp, total, r };
}

const L2 = half(left0, W0, H0), R2 = half(right0, W0, H0), G2 = halfGt(W0, H0);
const W1 = W0 >> 1, H1 = H0 >> 1, F1 = F0 / 2;

console.log('实现：packages/visual/scene/sgm.js');
// dmax 和 scan.js 用同一个函数推，别在评测里写死一个数
if (!tierArg || tierArg === '640') {
  run(left0, right0, W0, H0, F0, dmaxForFocal(F0), 4, gtAt, `640×360 dmax${dmaxForFocal(F0)} p4 LR`);
}
if (!tierArg || tierArg === '320') {
  run(L2, R2, W1, H1, F1, dmaxForFocal(F1), 4, (i) => G2[i], `320×180 dmax${dmaxForFocal(F1)} p4 LR`);
}
