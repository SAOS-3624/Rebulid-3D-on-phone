#!/usr/bin/env node
/**
 * probe-tracking.mjs — **帧到图能修回多少位姿误差**。
 *
 * ## 实验设计
 *
 * 1. 用前 N 帧的**真值位姿**建一张地图（地图本身是准的）；
 * 2. 从第 N+1 帧开始，每帧给它一个**故意弄脏的先验**（模拟 IMU/匀速的漂移）；
 * 3. 跑 `ModelTracker.track()`，看修正后的位姿离真值还有多远；
 * 4. 和"不修正（直接用脏先验）"对比 —— 差值就是帧到图的净收益。
 *
 * ## 为什么这个实验比"跑完整条轨迹"更有说服力
 *
 * 完整轨迹里误差是累积的，很难分清"这一段是前一帧带过来的还是这一帧自己错的"。
 * 分开每帧单独喂脏先验，**每帧的修正量就是独立的**，能直接看出"吸附能力"有多大。
 * （完整轨迹的累积对比是下一步的事，且需要先有 IMU 预积分才公平。）
 *
 * ## 用法
 *
 *   node packages/visual/tools/probe-tracking.mjs office0 60 20
 *       场景  建图帧数  测试帧数
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRealScene, camOfFrame } from '../dataset-real.mjs';
import { Tsdf } from '../tsdf.js';
import { ModelTracker, yprOfPose } from '../tracking-map.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REAL = path.resolve(HERE, '..', '..', '..', 'space3d', 'data-real');

const name = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'office0';
const build = Number(process.argv[3]) || 60;
const testN = Number(process.argv[4]) || 20;

const s = loadRealScene(path.join(REAL, name), { gtStride: 2 });

/** 2×2 盒式降采样（忽略 NaN）。 */
function halfBy(depth, w, h) {
  const w2 = w >> 1, h2 = h >> 1;
  const out = new Float32Array(w2 * h2);
  for (let y = 0; y < h2; y++) {
    for (let x = 0; x < w2; x++) {
      const i = (2 * y) * w + 2 * x;
      const v = [depth[i], depth[i + 1], depth[i + w], depth[i + w + 1]].filter((q) => q === q);
      out[y * w2 + x] = v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN;
    }
  }
  return { depth: out, w: w2, h: h2 };
}

const hd = halfBy(s.depth(s.frames[0].id), s.w, s.h);
const W = hd.w, H = hd.h, F = s.f / 2, CX = W / 2 - 0.5, CY = H / 2 - 0.5;
const camOf = (i) => ({ ...camOfFrame(s.frames[i], s.meta), f: F, cx: CX, cy: CY });
const depthOf = (i) => halfBy(s.depth(s.frames[i].id), s.w, s.h).depth;

console.log(`${name}  ${W}×${H}  f=${F.toFixed(1)}  建图 ${build} 帧，测 ${testN} 帧`);

// ── 建图：用真值位姿 ──
const tsdf = new Tsdf({ voxel: 0.05, zMax: 16 });
let t0 = Date.now();
for (let i = 0; i < build; i++) tsdf.integrate(depthOf(i), W, H, camOf(i));
const st = tsdf.statsOut();
console.log(`建图 ${Date.now() - t0} ms  块 ${st.blocks}  ${st.mib} MiB`);

const tracker = new ModelTracker(tsdf, { rayStride: 4, icpStride: 2, maxDist: 0.5, minUsed: 300 });

/**
 * 脏化：模拟"IMU 短时还行、但有零偏"的先验。
 * 参数取的是这个项目一直在用的量级（`pose.mjs` 的 `yawBias` / `jitterDeg`）。
 */
const NOISE = [
  { tag: 'yaw 0.5° + 2cm', yaw: 0.5, posM: 0.02 },
  { tag: 'yaw 1.0° + 3cm', yaw: 1.0, posM: 0.03 },
  { tag: 'yaw 2.0° + 5cm', yaw: 2.0, posM: 0.05 },
  { tag: 'yaw 5.0° + 10cm', yaw: 5.0, posM: 0.10 },
];

/** 把真值位姿按给定噪声弄脏（方向用确定性交替，保证可复现）。 */
function dirty(gt, k, n) {
  const sgn = k % 2 ? 1 : -1;
  return {
    ...gt,
    yaw: gt.yaw + sgn * n.yaw,
    pos: [gt.pos[0] + sgn * n.posM, gt.pos[1] + sgn * n.posM * 0.5, gt.pos[2] + sgn * n.posM * 0.7],
  };
}

const rows = [];
for (const n of NOISE) {
  let beforeSum = 0, afterSum = 0, rotBefore = 0, rotAfter = 0;
  let okN = 0, failN = 0, msSum = 0, rmsSum = 0;
  for (let k = 0; k < testN; k++) {
    const i = build + k;
    if (i >= s.frames.length) break;
    const gt = camOf(i);
    const prior = dirty(gt, k, n);

    const trim = (v) => ((v % 360) + 540) % 360 - 180;
    const ePos = (a, b) => Math.hypot(a.pos[0] - b.pos[0], a.pos[1] - b.pos[1], a.pos[2] - b.pos[2]);
    const eRot = (a, b) => Math.abs(trim(a.yaw - b.yaw));

    beforeSum += ePos(prior, gt);
    rotBefore += eRot(prior, gt);

    const r = tracker.track(depthOf(i), W, H, prior);
    msSum += r.ms ?? 0;
    if (r.ok) {
      okN++;
      afterSum += ePos(r.cam, gt);
      rotAfter += eRot(r.cam, gt);
      rmsSum += r.rms ?? 0;
    } else {
      failN++;
      if (failN <= 2) console.log(`    ✗ 第 ${i} 帧失败：${r.why}`);
      afterSum += ePos(prior, gt);   // 失败时不修正，如实算进去
      rotAfter += eRot(prior, gt);
    }
  }
  const n2 = okN + failN || 1;
  rows.push({
    tag: n.tag,
    posBefore: (beforeSum / n2) * 100,
    posAfter: (afterSum / n2) * 100,
    rotBefore: rotBefore / n2,
    rotAfter: rotAfter / n2,
    ok: okN, fail: failN,
    ms: msSum / n2,
    rms: okN ? (rmsSum / okN) * 100 : NaN,
  });
}

console.log('\n先验弄脏 → 帧到图修正后的残差（均值）：');
console.log('  噪声条件           位置 前→后            航向 前→后           成功率   耗时   残差');
for (const r of rows) {
  const f = (v, u) => v.toFixed(2).padStart(6) + u;
  console.log(
    `  ${r.tag.padEnd(18)} ${f(r.posBefore, 'cm')} → ${f(r.posAfter, 'cm')}   `
    + `${f(r.rotBefore, '°')} → ${f(r.rotAfter, '°')}   `
    + `${r.ok}/${r.ok + r.fail}`.padStart(8)
    + `  ${r.ms.toFixed(0).padStart(4)}ms`
    + `  ${Number.isNaN(r.rms) ? '—' : r.rms.toFixed(2) + 'cm'}`,
  );
}
console.log('\n判据：位置残差应显著下降、成功率应为 100%（地图准、先验在收敛域内）。');
console.log('      若高噪声下成功率掉，说明先验已超出 ICP 收敛域 —— 那是要补 IMU 预积分的地方。');
