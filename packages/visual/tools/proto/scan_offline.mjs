/**
 * scan_offline.mjs — 把一次真机扫描的**两帧原样**拿回来重算。
 *
 * 现场出问题时最怕两件事：①只剩一句"读数不对"，②只能靠猜。
 * `DSH_SCAN_DUMP=<前缀>` 会把 `scan` 内部真正喂给 SGM 的两帧灰度（640×360）
 * 和位姿落盘，这个脚本就在这上面重跑，并且**直接量帧与帧之间的真实平移**：
 *
 *   1. SGM 重算一遍，看它给出的视差分布；
 *   2. 在墙面上取一条横带，**穷举平移量做 SAD**，找真正对得最齐的那个 d；
 *   3. 用 `Z = f·b/d` 反推"帧是不是真的隔了 b 那么远"。
 *
 * 第 3 步是关键：它能把"几何算错"和"帧本身不对"分开 ——
 * 2026-11-29 真机那次读数偏小，就是靠这一步定位到"帧之间的位移比实测的大"。
 *
 *   node tools/proto/scan_offline.mjs out/play/lastscan
 */
import { readFileSync } from 'node:fs';

import { sgm } from '../../scene/sgm.js';
import { dmaxForFocal } from '../../scene/scan.js';

const prefix = process.argv[2] ?? 'out/play/lastscan';
const meta = JSON.parse(readFileSync(`${prefix}.json`, 'utf8'));
const A = new Uint8Array(readFileSync(`${prefix}.a.u8`));
const B = new Uint8Array(readFileSync(`${prefix}.b.u8`));
const { w, h, f, baseline } = meta;

if (A.length !== w * h || B.length !== w * h) throw new Error(`帧尺寸不对：${A.length} / ${B.length} vs ${w * h}`);

console.log(`帧 ${w}×${h}  f=${f.toFixed(1)}  实测基线 b=${baseline.toFixed(3)}  点 ${meta.points}`);
console.log(`位姿 p0=(${meta.pose0.x.toFixed(2)}, ${meta.pose0.y.toFixed(2)}, ${meta.pose0.z.toFixed(2)}) yaw ${meta.pose0.yaw.toFixed(1)}`);
console.log(`     p1=(${meta.pose1.x.toFixed(2)}, ${meta.pose1.y.toFixed(2)}, ${meta.pose1.z.toFixed(2)}) yaw ${meta.pose1.yaw.toFixed(1)}`);

/** 一条横带上的 SAD 平移搜索：返回最对齐的位移（像素，可亚像素）。 */
function bestShift(y0, y1, x0, x1, dMax = 120) {
  const sad = new Float64Array(dMax + 1);
  for (let d = 0; d <= dMax; d++) {
    let s = 0;
    let n = 0;
    for (let y = y0; y < y1; y++) {
      const row = y * w;
      for (let x = x0; x + d < x1; x++) {
        s += Math.abs(A[row + x + d] - B[row + x]);
        n += 1;
      }
    }
    sad[d] = n ? s / n : Infinity;
  }
  let bi = 0;
  for (let d = 1; d <= dMax; d++) if (sad[d] < sad[bi]) bi = d;
  // 抛物线亚像素
  let sub = 0;
  if (bi > 0 && bi < dMax) {
    const den = sad[bi - 1] - 2 * sad[bi] + sad[bi + 1];
    if (den !== 0) sub = (0.5 * (sad[bi - 1] - sad[bi + 1])) / den;
  }
  return { d: bi + sub, sad: sad[bi], curve: sad };
}

// 墙面横带：取画面中间偏下、正中 1/3 宽度（避开两边的侧墙和左下角的胳膊）
const band = bestShift(Math.round(h * 0.35), Math.round(h * 0.75), Math.round(w * 0.3), Math.round(w * 0.7));
console.log(`\n横带实测：最对齐的位移 d = ${band.d.toFixed(2)} px（SAD ${band.sad.toFixed(1)}）`);
console.log(`  → 若基线真是 ${baseline.toFixed(2)}，那这段的深度 = ${(f * baseline / band.d).toFixed(2)} 格`);
for (const cand of [0.7, 0.85, 1.0, 1.07, 1.2]) {
  console.log(`     反推：如果深度是 4.5 格，帧间位移应该是 b = ${(band.d * 4.5 / f).toFixed(2)}（b=${cand} 时深度 ${(f * cand / band.d).toFixed(2)}）`);
  break;
}

// SGM 重算
const t0 = Date.now();
const disp = sgm(A, B, w, h, { dmax: dmaxForFocal(f), paths: 4 });
const ms = Date.now() - t0;
const ds = [];
for (let y = Math.round(h * 0.35); y < Math.round(h * 0.75); y++) {
  for (let x = Math.round(w * 0.3); x < Math.round(w * 0.7); x++) {
    const v = disp[y * w + x];
    if (v > 0.5) ds.push(v);
  }
}
ds.sort((a, b) => a - b);
const med = ds.length ? ds[ds.length >> 1] : NaN;
console.log(`\nSGM 重算：${ds.length} 个有效像素（${ms} ms）  中位视差 ${med.toFixed(2)} px`
  + `  → 深度 ${(f * baseline / med).toFixed(2)} 格`);
console.log(`  视差分布 P10/P50/P90 = ${ds[Math.floor(ds.length * 0.1)]?.toFixed(1)} / ${med.toFixed(1)} / ${ds[Math.floor(ds.length * 0.9)]?.toFixed(1)}`);
