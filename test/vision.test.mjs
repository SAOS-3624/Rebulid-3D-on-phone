/**
 * vision.test.mjs — 纯视觉找目标：**方位误差**才是要验的那个数。
 *
 * 场景是合成的（房间 + 一坨"人形"点 + 地面噪声），因为这里验的是算法本身。
 * 接真实帧只换输入（`unproject` 的深度从哪来），不该动 `findBlobs`。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { unproject, findBlobs, occupancyOf } from '../packages/visual/semantic/vision.mjs';

/** 一个 4×6×3 的房间：地板 + 四面墙（Solid 集合用字符串键） */
function roomSolid() {
  const s = new Set();
  const add = (x, y, z) => s.add(`${x},${y},${z}`);
  for (let x = -2; x <= 2; x++) for (let z = -3; z <= 3; z++) add(x, 0, z);      // 地板 y=0
  for (let y = 1; y <= 3; y++) {
    for (let z = -3; z <= 3; z++) { add(-2, y, z); add(2, y, z); }
    for (let x = -2; x <= 2; x++) { add(x, y, -3); add(x, y, 3); }
  }
  return s;
}

/** 一坨"人形"点：0.6 × 1.8 × 0.6 的柱体，中心在 (cx, ·, cz) */
function mobPoints(cx, cz, n = 240) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(
      cx + (rand(i * 3 + 1) - 0.5) * 0.55,
      1.0 + rand(i * 3 + 2) * 1.75,   // 站在 y=1 的地面上，身高 1.8 m
      cz + (rand(i * 3 + 3) - 0.5) * 0.55,
    );
  }
  return out;
}

/** 确定性伪随机（不引第三方） */
function rand(i) {
  const x = Math.sin(i * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}

const CAM = { fx: 200, fy: 200, cx: 160, cy: 120 };

test('findBlobs：地图解释不了的一坨点被找出来，方位/距离对得上', () => {
  const solid = roomSolid();
  const map = occupancyOf(solid);
  const cam = [0, 1.62, 0];
  // 怪站在房间东侧 2 m 处（+x），在世界里完全没有对应的实心方块
  const pts = mobPoints(2.0, 0.5);
  const blobs = findBlobs(pts, map, { cam, groundY: 1 });
  assert.equal(blobs.length, 1, `应该只找到 1 个团块，实际 ${blobs.length}`);
  const b = blobs[0];
  assert.ok(Math.abs(b.centroid[0] - 2.0) < 0.3, `x 质心差太多：${b.centroid[0]}`);
  assert.ok(Math.abs(b.centroid[2] - 0.5) < 0.3, `z 质心差太多：${b.centroid[2]}`);
  assert.ok(Math.abs(b.rangeM - Math.hypot(2.0, 0.5)) < 0.3, `距离差太多：${b.rangeM}`);
  // 方位按 MC 口径算：yaw = atan2(-dx, dz)。怪在 (2.0, 0.5)，相机在原点
  const wantBearing = (Math.atan2(-(b.centroid[0] - 0), b.centroid[2] - 0) * 180) / Math.PI;
  assert.ok(Math.abs(b.bearingDeg - wantBearing) < 6, `方位差太多：${b.bearingDeg}（应 ≈ ${wantBearing.toFixed(1)}）`);
});

test('findBlobs：别人建好的家具（地图里有）不会被当成怪', () => {
  const solid = roomSolid();
  const map = occupancyOf(solid);
  // 同一坨点落在**墙里**（地图里这块本来就是实心）——比如柱子/家具挡住了视线
  const pts = mobPoints(2.5, 0);   // 完全嵌在 x=2 那堵墙里（墙面 x∈[2,3)）
  const blobs = findBlobs(pts, map, { cam: [0, 1.62, -2], groundY: 1 });
  assert.equal(blobs.length, 0, '地图里有的东西不该被当成动态目标');
});

test('findBlobs：地面上的一层点不会被当成怪（高度判据）', () => {
  const solid = roomSolid();
  const map = occupancyOf(solid);
  const pts = [];
  for (let i = 0; i < 400; i++) {
    pts.push((rand(i * 5) - 0.5) * 3.5, 1.02, (rand(i * 7) - 0.5) * 5.5);
  }
  const blobs = findBlobs(pts, map, { cam: [0, 1.62, 0], groundY: 1 });
  assert.equal(blobs.length, 0, '贴着地面的点是被滤掉的（不然地板全是假目标）');
});

test('findBlobs：两只怪分开，按距离排序（先打近的）', () => {
  const solid = roomSolid();
  const map = occupancyOf(solid);
  const pts = [...mobPoints(1.0, 1.0), ...mobPoints(1.5, -2.0)];
  const blobs = findBlobs(pts, map, { cam: [0, 1.62, 0], groundY: 1 });
  assert.equal(blobs.length, 2, `应该两只，实际 ${blobs.length}`);
  assert.ok(blobs[0].rangeM < blobs[1].rangeM, '近的排前面');
});

test('unproject：已知内参和位姿下，中心像素反投影到相机正前方', () => {
  const w = 320, h = 240;
  const depth = new Float32Array(w * h).fill(5);      // 整张 5 m
  const cam = { ...CAM, r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] };
  const pts = unproject(depth, w, h, cam, { stride: 1 });
  assert.equal(pts.length / 3, w * h);
  // 第 (120,160) 个像素就在光心 → 应该是 (0,0,5)
  const i = (120 * w + 160) * 3;
  assert.ok(Math.abs(pts[i] - 0) < 1e-3 && Math.abs(pts[i + 2] - 5) < 1e-3, `反投影错了：${pts[i]}, ${pts[i + 2]}`);
});

test('unproject：无效深度（0 / NaN）被跳过', () => {
  const w = 4, h = 2;
  const depth = new Float32Array([0, NaN, 3, 0, 0, 0, 0, 0]);
  const cam = { ...CAM, r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] };
  const pts = unproject(depth, w, h, cam, { stride: 1 });
  assert.equal(pts.length / 3, 1, '只有那一个 3 m 的点是有效的');
});
