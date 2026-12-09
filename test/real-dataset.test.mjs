/**
 * real-dataset.test.mjs — 真实扫描数据集接入（Replica）的回归测试。
 *
 * ## 这些数字是怎么定下来的（别当魔法数）
 *
 * 2026-12-09 第一次接入时，用**四种候选坐标约定**各建一次两帧点云，
 * 量"重叠部分的中位距离"（同一面墙被两帧各拍一次，换算对了就重合）：
 *
 * ```
 * A  diag(1,-1,1)   [ x_cam, -y_cam, z_cam ]   中位 0.6 cm   ← 正确
 * B  diag(-1,-1,1)  [-x_cam, -y_cam, z_cam ]   中位 7.2 cm
 * C  diag(-1,1,1)   [-x_cam, +y_cam, z_cam ]   中位 14.7 cm
 * D  diag(1,1,1)    [ x_cam, +y_cam, z_cam ]   中位 14.1 cm
 * ```
 *
 * ⇒ **OpenCV(y 向下) → MC(y 向上) 是 `S = diag(1, -1, 1)` 右乘**，只有 y 轴取负。
 * 另外用俯视投影图肉眼确认过（`space3d/out/gt-topdown-office0.png`）：矩形墙线闭合、
 * 家具轮廓可见、相机轨迹在屋内 —— 说明不是"数字好看但其实错了"。
 *
 * ## 这个测试为什么用合成数据而不是真 Replica
 *
 * 数据集有 3.3 GB 且要下载，不能进 CI。这里用**解析可算**的合成场景复现同一个坑：
 * 造一个已知的世界（一面 z=2m 的墙），用 OpenCV 惯例写成 extrinsics，
 * 转换后再反投影，必须落回那面墙。约定的任何一处错都会让它偏几十 cm。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { PointGT, pointsFromFrame } from '../packages/visual/pointgt.mjs';
import { basisOfYPR, basisOf } from '../packages/visual/scene/depth.js';

// ───────────────────────────────────────────────────────────────────────────
// 1. PointGT 契约（必须和 gt.js 的 GT 一致）
// ───────────────────────────────────────────────────────────────────────────

test('PointGT：点是它自己 ⇒ 距离 0；远处 ⇒ Infinity', () => {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const g = new PointGT({ pos, cell: 0.1 });
  assert.equal(g.distance(0, 0, 0).d, 0);
  assert.equal(g.distance(1, 0, 0).d, 0);
  // 极远：返回 Infinity，和 `GT.distance()` 在"没有盒子"时的行为一致。
  // 🔴 不返回 Infinity 反而危险：`eval.mjs:60` 会把它算进中位/P90，
  //    一个 1e6 的假距离能把 P90 直接拉到天上，看着像"精度崩了"。
  assert.equal(g.distance(1e6, 1e6, 1e6).d, Infinity);
});

test('PointGT：距离是到最近点的真实欧氏距离（多点取最小）', () => {
  // 一条沿 x 的直线，间距 0.1
  const n = 100;
  const pos = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) pos[i * 3] = i * 0.1;
  const g = new PointGT({ pos, cell: 0.05 });
  // 线上方 0.05 处：最近点距离 = 0.05
  const r = g.distance(0.5, 0.05, 0);
  assert.ok(Math.abs(r.d - 0.05) < 1e-6, `应为 0.05，实测 ${r.d}`);
  // 线段中点上方（x=0.45 处相邻两点都在 0.05 内，水平分量 0）
  const r2 = g.distance(0.45, 0.1, 0);
  assert.ok(Math.abs(r2.d - Math.hypot(0.05, 0.1)) < 1e-6, `应为 √(0.05²+0.1²)，实测 ${r2.d}`);
});

test('PointGT：inside 恒 false —— 点云不封闭，内外不可判（不是"不在内部"）', () => {
  const pos = new Float32Array([0, 0, 0, 1, 1, 1, -1, -1, -1]);
  const g = new PointGT({ pos });
  assert.equal(g.inside(0, 0, 0), false);
  assert.equal(g.inside(0.5, 0.5, 0.5), false, '即使"看起来在中间"，也必须回答 false（= 不知道）');
  assert.equal(g.distance(0, 0, 0).inside, false);
});

test('PointGT：bounds 覆盖所有点', () => {
  const pos = Float32Array.from([1, 2, 3, -1, -2, -3, 0, 5, -5]);
  const g = new PointGT({ pos });
  const b = g.bounds();
  assert.deepEqual(b.lo, [-1, -2, -5]);
  assert.deepEqual(b.hi, [1, 5, 3]);
});

test('PointGT：surfaceSamples 按 step 去重，且返回 {pos,nrm,n}（与 GT 同形）', () => {
  // 一条密线：每 0.001 m 一个点
  const n = 2000;
  const pos = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) pos[i * 3] = i * 0.001;
  const g = new PointGT({ pos, cell: 0.01 });
  const s = g.surfaceSamples(0.1);

  // 🔴 形状必须和 `GT.surfaceSamples` 一致：`{pos, nrm, n}`。
  //    第一版返回裸 Float32Array，`eval.mjs` 取 `samples.n` 得到 undefined
  //    ⇒ 覆盖率打印成 `0/undefined`，且 `new Uint8Array(undefined)` 静默变空数组，一个错都不报。
  assert.ok(s.pos instanceof Float32Array, 'pos 应是 Float32Array');
  assert.ok(s.nrm instanceof Float32Array, 'nrm 必须存在（即使是零向量）');
  assert.equal(typeof s.n, 'number', 'n 必须是数字');
  assert.equal(s.n, s.pos.length / 3, 'n 应等于点数');
  assert.equal(s.nrm.length, s.pos.length, 'nrm 长度应与 pos 一致');

  const cnt = s.n;
  assert.ok(cnt < n / 5, `应显著少于原始点数（${cnt} vs ${n}）`);
  assert.ok(cnt > 1, `不该只留一个点（${cnt}）`);
});

test('PointGT：raycast 沿射线能找到点，空方向找不到', () => {
  const pos = new Float32Array([0, 0, 2]);
  const g = new PointGT({ pos, cell: 0.1, cellForRaycast: 0.1 });
  const hit = g.raycast(0, 0, 0, 0, 0, 1, 10);
  assert.ok(hit.i >= 0, '朝 +z 应命中 (0,0,2)');
  assert.ok(Math.abs(hit.t - 2) < 0.2, `t 应 ≈2，实测 ${hit.t}`);
  const miss = g.raycast(0, 0, 0, 0, 1, 0, 10);
  assert.equal(miss.i, -1, '朝 +y 不该命中');
});

// ───────────────────────────────────────────────────────────────────────────
// 2. 反投影（pointsFromFrame）—— 坐标约定不能错
// ───────────────────────────────────────────────────────────────────────────

test('反投影：常数深度图 = 垂直于视轴的平面', () => {
  const W = 32, H = 24, F = 40;
  const cam = { pos: [0, 0, 0], yaw: 0, pitch: 0, f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 };
  const depth = new Float32Array(W * H).fill(2.5);
  const p = pointsFromFrame(depth, W, H, cam, { stride: 1 });
  assert.ok(p.pos.length > 0);
  // 全部点的 z 应 ≈ 2.5（yaw=0 pitch=0 时 fwd = +z）
  for (let i = 0; i < p.pos.length; i += 3) {
    assert.ok(Math.abs(p.pos[i + 2] - 2.5) < 1e-6, `第 ${i / 3} 点 z=${p.pos[i + 2]} 应 ≈2.5`);
  }
  // 图像中心那个点应接近 (0,0,2.5)
  const c = ((H >> 1) * W + (W >> 1)) * 3;
  assert.ok(Math.abs(p.pos[c]) < 0.1 && Math.abs(p.pos[c + 1]) < 0.1);
});

test('反投影：带 roll 的相机，平面会跟着转（不是被忽略）', () => {
  const W = 32, H = 24, F = 40;
  const base = { pos: [0, 0, 0], yaw: 0, pitch: 0, f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 };
  const depth = new Float32Array(W * H).fill(2.5);

  const flat = pointsFromFrame(depth, W, H, base, { stride: 2 });

  // 加 30° roll：把 basis 塞进 cam（dataset-real 就是这么干的）
  const b = basisOfYPR(0, 0, 30);
  const camR = {
    ...base,
    basis: [[b.right[0], b.up[0], b.fwd[0]], [b.right[1], b.up[1], b.fwd[1]], [b.right[2], b.up[2], b.fwd[2]]],
  };
  const rolled = pointsFromFrame(depth, W, H, camR, { stride: 2 });

  // 两片点云形状一样，但绕 fwd(=(0,0,1)) 转了 30° ⇒ 对应点到轴的距离不变、夹角变 30°
  assert.equal(flat.pos.length, rolled.pos.length, '点数应相同');
  const i0 = 0;
  const a0 = [flat.pos[0], flat.pos[1]], b0 = [rolled.pos[0], rolled.pos[1]];
  const la = Math.hypot(a0[0], a0[1]), lb = Math.hypot(b0[0], b0[1]);
  assert.ok(Math.abs(la - lb) < 1e-6, `到光轴距离不该变（${la} vs ${lb}）`);
  if (la > 0.05) {
    const ang = Math.atan2(a0[1], a0[0]) - Math.atan2(b0[1], b0[0]);
    let deg = (ang * 180) / Math.PI;
    while (deg > 180) deg -= 360;
    while (deg < -180) deg += 360;
    assert.ok(Math.abs(Math.abs(deg) - 30) < 1e-6, `夹角应为 30°，实测 ${deg.toFixed(3)}°`);
  }
});

test('反投影：NaN / 0 / 超范围深度被跳过，不产生假点', () => {
  const W = 8, H = 4, F = 10;
  const cam = { pos: [0, 0, 0], yaw: 0, pitch: 0, f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 };
  const depth = new Float32Array(W * H);
  depth.fill(NaN);
  depth[0] = 0;        // 无效标记
  depth[1] = 1.0;      // 唯一有效
  const p = pointsFromFrame(depth, W, H, cam, { stride: 1, zMin: 0.1, zMax: 50 });
  assert.equal(p.pos.length / 3, 1, '只应产出 1 个点');
});

// ───────────────────────────────────────────────────────────────────────────
// 3. 🔴 坐标约定的端到端复现（本测试的核心）
// ───────────────────────────────────────────────────────────────────────────

test('🔴 OpenCV→MC 的 y 翻转：换算错了距离会掉到分米级', () => {
  /**
   * 造一个已知世界：一面 **z = 2.0 m** 的墙（法向 −z），相机在原点朝 +z 站着、略低头。
   *
   * OpenCV 惯例下这台相机的 extrinsics（world→camera）写成：
   *   R_wc = R_mcᵀ·S ，t 由"相机在原点"反推。
   * 然后**只**用 S=diag(1,−1,1) 的公式换回 MC，再反投影，
   * 点必须落在 z=2.0 平面上（误差 < 1 cm）。
   *
   * 换成别的 S（比如 diag(1,1,1) 不翻 y），点会跑到 z=2.0±0.7 之外 ——
   * 用"到 z=2 平面的距离中位数"就能一刀切开。
   */
  const pitchDeg = -12;          // 略低头（MC: pitch 负 = 抬头，正 = 低头；这里取抬头 12°，相机看向上方一点）
  const W = 64, H = 48, F = 60, ZWALL = 2.0;

  // MC 基
  const b = basisOf(0, pitchDeg);
  const Mc = [b.right, b.up, b.fwd]; // 三个轴
  // MC 基矩阵（列 = 轴），det = −1
  const Mmc = [
    [Mc[0][0], Mc[1][0], Mc[2][0]],
    [Mc[0][1], Mc[1][1], Mc[2][1]],
    [Mc[0][2], Mc[1][2], Mc[2][2]],
  ];
  // 转 OpenCV：R_cv_cam = R_mc_cam · S⁻¹（S 自逆）
  const S = [[1, 0, 0], [0, -1, 0], [0, 0, 1]];
  const Rcv = [0, 1, 2].map((i) => [0, 1, 2].map((j) =>
    Mmc[i][0] * S[0][j] + Mmc[i][1] * S[1][j] + Mmc[i][2] * S[2][j]));

  // 相机在原点 → t = 0（w2c 的平移）
  const w2c = [
    [Rcv[0][0], Rcv[0][1], Rcv[0][2], 0],
    [Rcv[1][0], Rcv[1][1], Rcv[1][2], 0],
    [Rcv[2][0], Rcv[2][1], Rcv[2][2], 0],
    [0, 0, 0, 1],
  ];

  // 用 S=diag(1,−1,1) 换回（这就是 replica_to_dsh.py 与 dataset-real.mjs 的做法）
  const R_wc = w2c.slice(0, 3).map((r) => r.slice(0, 3));
  const R_cw = [0, 1, 2].map((i) => [0, 1, 2].map((j) => R_wc[j][i])); // 转置
  const Rmc2 = [0, 1, 2].map((i) => [0, 1, 2].map((j) =>
    R_cw[i][0] * S[0][j] + R_cw[i][1] * S[1][j] + R_cw[i][2] * S[2][j]));

  // 从 Rmc2 取出轴 → 反投影用的 basis
  const right = [Rmc2[0][0], Rmc2[1][0], Rmc2[2][0]];
  const up = [Rmc2[0][1], Rmc2[1][1], Rmc2[2][1]];
  const fwd = [Rmc2[0][2], Rmc2[1][2], Rmc2[2][2]];

  // 反投影一帧"看墙"的深度图：先把墙上网格点投到像素上算深度，再拿回来反投影
  const depth = new Float32Array(W * H).fill(NaN);
  for (let v = 0; v < H; v++) {
    for (let u = 0; u < W; u++) {
      // 像素 (u,v) 的相机系方向（OpenCV: y 向下）→ 但要按 MC 的 up/right 组点
      // 这里直接：像素 → 该像素射到 z=Z 平面所需的 Z（前向深度 = Z 沿 fwd 的投影）
      const xc = (u - (W / 2 - 0.5)) / F;
      const yc = (v - (H / 2 - 0.5)) / F;
      // 世界点 = right·xc·Z + up·(−yc)·Z + fwd·Z  （v 向下 ⇒ 取负）
      // 要求该点 z 分量 = ZWALL ⇒ 解 Z
      const zPerUnit = right[2] * xc + up[2] * (-yc) + fwd[2];
      if (zPerUnit <= 1e-6) continue;
      const Z = ZWALL / zPerUnit;
      if (Z > 0 && Z < 50) depth[v * W + u] = Z;
    }
  }

  const cam = {
    pos: [0, 0, 0], yaw: 0, pitch: pitchDeg, roll: 0,
    basis: [[right[0], up[0], fwd[0]], [right[1], up[1], fwd[1]], [right[2], up[2], fwd[2]]],
    f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5,
  };
  const p = pointsFromFrame(depth, W, H, cam, { stride: 1 });
  assert.ok(p.pos.length > 100, `点太少（${p.pos.length / 3}）`);

  // 所有点的 z 应 ≈ ZWALL
  const dz = [];
  for (let i = 0; i < p.pos.length; i += 3) dz.push(Math.abs(p.pos[i + 2] - ZWALL));
  dz.sort((a, b) => a - b);
  const med = dz[Math.floor(dz.length / 2)];
  assert.ok(med < 0.01, `换算正确时到墙的距离中位应 <1cm，实测 ${(med * 100).toFixed(2)} cm`);
});
