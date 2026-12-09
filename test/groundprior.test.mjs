/**
 * groundprior.test.mjs — 地面先验的边界条件（这个模块的失败方式全是"静默改错"）。
 *
 * 三条必须钉住的：
 *   · 有 mask 才动，没 mask 一个像素都不许动；
 *   · 本来就在平面上的像素**不许动**（`minShift` 那一条）—— 拿先验换掉好像素是净亏；
 *   · 位移超过 `maxShift` 的**不许动**（那是别的物体，硬拉会在物体和地面之间造一层假面）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { applyGroundPrior, sampleField } from '../packages/visual/groundprior.mjs';
import { heightFieldFromBoxes, fieldStats } from '../packages/plan/groundheight.mjs';
import { basisOf } from '../packages/visual/scene/depth.js';
import { renderVoxelDepth, buildBlockGrid } from '../apps/mc-now/world/voxdepth.mjs';

/** 造一张"水平地面 y=0、相机在 (0,2,0)、低头 25°"的深度图（前向深度） */
function planeDepth(w, h, cam) {
  const { fwd, right, up } = basisOf(cam.yaw, cam.pitch);
  const d = new Float32Array(w * h).fill(NaN);
  for (let v = 0; v < h; v++) {
    for (let u = 0; u < w; u++) {
      const uu = (u - cam.cx) / cam.f, vv = (cam.cy - v) / cam.f;
      const dyf = uu * right[1] + vv * up[1] + fwd[1];   // 前向深度=1 时的 y 变化率
      if (Math.abs(dyf) < 1e-3) continue;
      const Z = (0 - cam.pos[1]) / dyf;
      if (Z > 0.35 && Z < 20) d[v * w + u] = Z;
    }
  }
  return d;
}

const W = 64, H = 48;
const CAM = { pos: [0, 2, 0], yaw: 0, pitch: 25, f: 80, cx: (W - 1) / 2, cy: (H - 1) / 2 };

test('没有 mask 就一个像素都不动', () => {
  const d = planeDepth(W, H, CAM);
  const r = applyGroundPrior(d, W, H, CAM, null, [0]);
  assert.equal(r.stats.applied, false);
  for (let i = 0; i < d.length; i++) {
    const a = d[i], b = r.depth[i];
    assert.ok((a === a) === (b === b) && (!(a === a) || a === b), `像素 ${i} 被改了`);
  }
});

test('地面像素被拉回平面，非地面像素不动', () => {
  const d = planeDepth(W, H, CAM);
  const mask = new Uint8Array(W * H);
  // 只让下半张图（地面）参与
  for (let v = H / 2; v < H; v++) for (let u = 0; u < W; u++) mask[v * W + u] = 1;
  // 人为把深度整体放大 25%（模拟 SGM 在掠射地面上的高估）
  const bad = new Float32Array(d);
  for (let i = 0; i < bad.length; i++) if (bad[i] === bad[i]) bad[i] *= 1.25;
  const r = applyGroundPrior(bad, W, H, CAM, mask, [0], { maxShift: 2.0, minShift: 0.02 });
  assert.ok(r.stats.snapped > 100, `应该修了不少：${JSON.stringify(r.stats)}`);
  let worst = 0, n = 0;
  for (let i = 0; i < d.length; i++) {
    if (!mask[i] || !(d[i] === d[i])) continue;
    if (!(r.depth[i] === r.depth[i])) continue;
    worst = Math.max(worst, Math.abs(r.depth[i] - d[i]));
    n++;
  }
  assert.ok(n > 100);
  assert.ok(worst < 0.02, `修完还差 ${worst.toFixed(3)} m`);
});

test('本来就在平面上的像素不许动（minShift）', () => {
  const d = planeDepth(W, H, CAM);
  const mask = new Uint8Array(W * H);
  for (let v = H / 2; v < H; v++) for (let u = 0; u < W; u++) mask[v * W + u] = 1;
  const r = applyGroundPrior(d, W, H, CAM, mask, [0], { maxShift: 2.0 });
  assert.equal(r.stats.snapped, 0, '没有误差就不该改');
  assert.ok(r.stats.agree > 100, '应该都落在"本来就一致"那一档');
});

test('位移超过 maxShift 的不许动（那是别的物体）', () => {
  const d = planeDepth(W, H, CAM);
  const mask = new Uint8Array(W * H).fill(1);
  // 造一个"柱子"：中间一块深度只有地面的 1/5
  const bad = new Float32Array(d);
  for (let v = 10; v < 20; v++) for (let u = 20; u < 30; u++) if (bad[v * W + u] === bad[v * W + u]) bad[v * W + u] *= 0.2;
  const r = applyGroundPrior(bad, W, H, CAM, mask, [0], { maxShift: 0.5 });
  let changedInPillar = 0;
  for (let v = 10; v < 20; v++) for (let u = 20; u < 30; u++) {
    const i = v * W + u;
    if (bad[i] === bad[i] && r.depth[i] !== bad[i]) changedInPillar++;
  }
  assert.equal(changedInPillar, 0, '柱子上的像素被硬拉成了地面');
});

test('体素网格 vs 字符串 Map：逐位一致', () => {
  const blocks = new Map();
  for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) {
    blocks.set(`${x},0,${z}`, 'stone');
    if (Math.abs(x) === 3 || Math.abs(z) === 3) for (let y = 1; y <= 2; y++) blocks.set(`${x},${y},${z}`, 'stone');
  }
  const grid = buildBlockGrid(blocks, { x0: -4, y0: -1, z0: -4, x1: 4, y1: 3, z1: 4 });
  const cam = { pos: [0.3, 1.62, 0.2], yaw: 17, pitch: 12, f: 80, cx: (W - 1) / 2, cy: (H - 1) / 2 };
  const a = renderVoxelDepth(blocks, cam, W, H, { zMax: 32 });
  const b = renderVoxelDepth(blocks, cam, W, H, { zMax: 32, grid });
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    const na = a[i] === a[i], nb = b[i] === b[i];
    if (na !== nb) { diff++; continue; }
    if (na && Math.abs(a[i] - b[i]) > 1e-9) diff++;
  }
  assert.equal(diff, 0, `网格版和 Map 版差 ${diff} 个像素`);
});

// ── 局部地面高度场（T1：接现实的那一半） ────────────────────────────────
//
// 这一组守的是"真实世界没有水平面"这件事：地面是**斜的**，`levels` 模式在斜面上
// 最多只能对一个高度，越远越偏；高度场模式必须把它整片拉回来。

/** 斜面 h(x,z) = slope·x + base 上的精确深度图（前向深度） */
function slopeDepth(w, h, cam, slope, base) {
  const { fwd, right, up } = basisOf(cam.yaw, cam.pitch);
  const d = new Float32Array(w * h).fill(NaN);
  const ox = cam.pos[0], oy = cam.pos[1], oz = cam.pos[2];
  for (let v = 0; v < h; v++) {
    for (let u = 0; u < w; u++) {
      const uu = (u - cam.cx) / cam.f, vv = (cam.cy - v) / cam.f;
      const dxf = uu * right[0] + vv * up[0] + fwd[0];
      const dyf = uu * right[1] + vv * up[1] + fwd[1];
      const dzf = uu * right[2] + vv * up[2] + fwd[2];
      // oy + Z·dyf = slope·(ox + Z·dxf) + base
      const den = dyf - slope * dxf;
      if (Math.abs(den) < 1e-4) continue;
      const Z = (slope * ox + base - oy) / den;
      if (Z > 0.35 && Z < 20) d[v * w + u] = Z;
    }
  }
  return d;
}

/** 斜面高度场（世界坐标，cell 很小，保证格内高度差可忽略） */
function slopeField(x0, z0, nx, nz, cell, slope, base) {
  const h = new Float32Array(nx * nz);
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) h[j * nx + i] = slope * (x0 + (i + 0.5) * cell) + base;
  }
  return { x0, z0, nx, nz, cell, h };
}

test('高度场：斜坡上整片拉回来（levels 模式做不到的）', () => {
  const SLOPE = 0.12;          // 12% 的坡，真实世界里非常普通
  const d0 = slopeDepth(W, H, CAM, SLOPE, 0);
  const mask = new Uint8Array(W * H);
  for (let v = H / 2; v < H; v++) for (let u = 0; u < W; u++) mask[v * W + u] = 1;
  const bad = new Float32Array(d0);
  for (let i = 0; i < bad.length; i++) if (bad[i] === bad[i]) bad[i] *= 1.15;

  const field = slopeField(-6, -6, 480, 480, 0.025, SLOPE, 0);
  const r = applyGroundPrior(bad, W, H, CAM, mask, field, { maxShift: 2.0 });
  assert.ok(r.stats.snapped > 200, `应该修了不少：${JSON.stringify(r.stats)}`);

  let worst = 0, n = 0;
  for (let i = 0; i < d0.length; i++) {
    if (!mask[i] || !(d0[i] === d0[i]) || !(r.depth[i] === r.depth[i])) continue;
    worst = Math.max(worst, Math.abs(r.depth[i] - d0[i]));
    n++;
  }
  assert.ok(n > 200);
  assert.ok(worst < 0.02, `斜坡修完还差 ${worst.toFixed(3)} m`);
});

test('高度场：洞用最近有效格兜底，且不把 0 当高度', () => {
  const f = { x0: 0, z0: 0, nx: 4, nz: 4, cell: 0.25, h: new Float32Array(16).fill(NaN) };
  f.h[0] = 72.0;                                      // 只有 (0,0) 格有数据
  assert.equal(sampleField(f, 0.05, 0.05, 2).h, 72.0);
  assert.equal(sampleField(f, 0.05, 0.05, 2).d, 0);
  const nb = sampleField(f, 0.30, 0.30, 2);            // 隔一格
  assert.equal(nb.h, 72.0);
  assert.ok(nb.d >= 1, '应该报"用了几格外的值"');
  const none = sampleField(f, 100, 100, 2);            // 整张场外
  assert.ok(none.h !== none.h, '场外必须返回 NaN，不能返回 0');
  // 全空场：一格都不许给值（0 是最毒的那种"像样的错值"）
  const empty = { x0: 0, z0: 0, nx: 4, nz: 4, cell: 0.25, h: new Float32Array(16).fill(NaN) };
  assert.ok(sampleField(empty, 0.1, 0.1, 2).h !== sampleField(empty, 0.1, 0.1, 2).h);
});

test('高度场：没有 mask 就一个像素都不动（新路径同样守）', () => {
  const d = slopeDepth(W, H, CAM, 0.1, 0);
  const field = slopeField(-6, -6, 480, 480, 0.025, 0.1, 0);
  const r = applyGroundPrior(d, W, H, CAM, null, field, {});
  assert.equal(r.stats.applied, false);
  for (let i = 0; i < d.length; i++) assert.equal(r.depth[i], d[i]);
});

test('真值方块 → 高度场：每列取方块顶，空列是 NaN', () => {
  const boxes = [
    { c: [0, 71, 0] }, { c: [0, 70, 0] },     // 同一列两块，顶 = 72
    { c: [1, 71, 0] },
  ];
  const f = heightFieldFromBoxes(boxes, { cell: 0.5 });
  // 世界 (0.2, 0.2) 落在方块 (0,?,0) 里
  const a = sampleField(f, 0.2, 0.2, 0);
  assert.equal(a.h, 72);
  const b = sampleField(f, 1.2, 0.2, 0);
  assert.equal(b.h, 72);
  const c = sampleField(f, 5.2, 5.2, 0);      // 没有方块
  assert.ok(c.h !== c.h, '空列必须是 NaN');
  const st = fieldStats(f);
  assert.ok(st.filled > 0 && st.filled < st.cells);
});
