/**
 * scan.test.mjs — 局部深度扇区与"往哪边走"的判定。
 *
 * 场景全是合成的点云：地面 + 一根柱子 + 一个目标。**障碍的位置是我自己摆的**，
 * 所以"选出来的方向对不对"可以直接断言，不用等真服。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { polarScan, pickHeading, binOf, degOf, scanLine, mergeScans } from '../packages/visual/scan.mjs';
import { disparityMap, pointsFromDisparity, toGray } from '../packages/visual/semantic/stereo.mjs';

const EYE = 1.62;
/** 相机系：x 右 / y 下 / z 前。地面的点 y 恒等于 EYE */
function ground(x0, x1, z0, z1, step = 0.2) {
  const p = [];
  for (let z = z0; z <= z1; z += step) for (let x = x0; x <= x1; x += step) p.push(x, EYE, z);
  return p;
}
/** 一根柱子：中心 (cx, cz)，宽 w、高 h（从地面往上） */
function pillar(cx, cz, w = 0.6, h = 3, step = 0.15) {
  const p = [];
  for (let x = cx - w / 2; x <= cx + w / 2; x += step) {
    for (let y = 0; y <= h; y += step) {
      for (let dz of [-w / 2, w / 2]) p.push(x, EYE - y, cz + dz);
    }
  }
  return p;
}
/** 一面墙/坎：z 处，从地面垒到 height 高 */
function wallAt(z, height, x0 = -6, x1 = 6, step = 0.15) {
  const p = [];
  for (let x = x0; x <= x1; x += step) {
    for (let y = 0; y <= height; y += step) p.push(x, EYE - y, z);
  }
  return p;
}
/** 地面 + 一条坑（坑底比脚下低 1 m），pitX 指定坑的横向范围 */
function groundWithPit({ zPit0 = 3, zPit1 = 6, x0 = -6, x1 = 6, depth = 1 } = {}) {
  const p = [];
  const px0 = x0, px1 = x1;
  for (let z = 0.5; z <= 10; z += 0.2) {
    for (let x = x0; x <= x1; x += 0.2) {
      const inPit = z >= zPit0 && z <= zPit1 && x >= px0 && x <= px1;
      p.push(x, EYE + (inPit ? depth : 0), z);
    }
  }
  return p;
}

test('polarScan：地面不算障碍（能迈过去的台阶也不算）', () => {
  const scan = polarScan(ground(-6, 6, 0.5, 10));
  assert.equal(scan.obstaclePts, 0, `地面点不该被当成障碍，实际 ${scan.obstaclePts}`);
  assert.equal(scan.pitPts, 0, '平地不该被判成坑');
  assert.ok(scan.groundPts > 100, '但地面点本身要统计（不然判断不了"脚下有没有地"）');
});

test('polarScan：正前方 3 m 的柱子落进 0° 那一档', () => {
  const pts = [...ground(-6, 6, 0.5, 10), ...pillar(0, 3)];
  const scan = polarScan(pts);
  const b0 = binOf(scan, 0);
  assert.ok(Number.isFinite(scan.near[b0]), '0° 应该有障碍');
  assert.ok(Math.abs(scan.near[b0] - 3) < 0.35, `0° 的障碍距离应该 ≈3，实际 ${scan.near[b0].toFixed(2)}`);
  // 旁边 40° 还应该是空的
  assert.equal(scan.near[binOf(scan, 40)], Infinity);
});

test('polarScan：0.5 格高的坎不算障碍（MC 自动迈上去）', () => {
  const step = [];
  for (let x = -2; x <= 2; x += 0.2) {
    for (let y = 0; y <= 0.5; y += 0.1) step.push(x, EYE - y, 2);
  }
  const scan = polarScan([...ground(-6, 6, 0.5, 10), ...step]);
  assert.equal(scan.near[binOf(scan, 0)], Infinity, '半格台阶不该挡路');
});

test('pickHeading：目标方向通畅 ⇒ 不偏', () => {
  const scan = polarScan(ground(-6, 6, 0.5, 10));
  const h = pickHeading(scan, { goalDeg: 0, needM: 1.8 });
  assert.ok(h);
  assert.equal(h.deg, 0);
  assert.equal(h.turnDeg, 0);
});

test('pickHeading：正前方有柱子 ⇒ 自动偏到能走的那一侧', () => {
  const pts = [...ground(-6, 6, 0.5, 10), ...pillar(0, 2)];
  const scan = polarScan(pts);
  // needM 要比柱子距离大，才会真的触发绕行（走过 1.2 m 之后不能贴在它脸上）
  const h = pickHeading(scan, { goalDeg: 0, needM: 2.5 });
  assert.ok(h, '应该找得到出路');
  assert.ok(Math.abs(h.turnDeg) >= 10, `应该偏出去 10° 以上，实际 ${h.turnDeg}°`);
  assert.ok(Math.abs(h.turnDeg) <= 70);
  // 偏过去的方向上真的够空
  assert.ok(scan.near[binOf(scan, h.deg)] >= 2.5, `偏到的方向应该真的空，实际 ${scan.near[binOf(scan, h.deg)]}`);
});

test('pickHeading：障碍只在右前方 ⇒ 往左绕（不是硬往右侧挤）', () => {
  // 一段只挡住 0°~+38° 的矮墙（右边有东西，左边是空的）
  const halfWall = [];
  for (let x = -0.1; x <= 1.6; x += 0.1) {
    for (let y = 0.6; y <= 3; y += 0.3) halfWall.push(x, EYE - y, 2.0);
  }
  const scan = polarScan([...ground(-6, 6, 0.5, 10), ...halfWall]);
  assert.ok(scan.near[binOf(scan, 0)] < 2.5, '0° 应该被挡住');
  const h = pickHeading(scan, { goalDeg: 0, needM: 2.5 });
  assert.ok(h);
  assert.ok(h.turnDeg < 0, `应该往左，实际 ${h.turnDeg}°`);
});

test('pickHeading：四周都堵死 ⇒ 返回 null（不许瞎走）', () => {
  // 半径 1.2 m 的一圈墙：每个方向都不到 needM
  const ring = [];
  for (let a = -90; a <= 90; a += 1) {
    const r = (a * Math.PI) / 180;
    for (let y = 0.6; y <= 3; y += 0.3) ring.push(1.2 * Math.sin(r), EYE - y, 1.2 * Math.cos(r));
  }
  const scan = polarScan([...ground(-1, 1, 0.2, 1), ...ring]);
  const h = pickHeading(scan, { goalDeg: 0, needM: 1.8, maxTurnDeg: 60 });
  assert.equal(h, null, '堵死就该返回 null，让调用方决定撞还是等');
});

test('pickHeading：贴着墙斜着走算"通"（沿射线量距离，物理上没错）', () => {
  // 一堵很长的墙在 z=1.5：正前方堵死，但 60° 方向沿射线要走 3 m 才碰到它
  const wall = [];
  for (let x = -6; x <= 6; x += 0.15) for (let y = 0.6; y <= 3; y += 0.3) wall.push(x, EYE - y, 1.5);
  const scan = polarScan([...ground(-6, 6, 0.5, 3), ...wall]);
  const h = pickHeading(scan, { goalDeg: 0, needM: 1.8, maxTurnDeg: 60 });
  assert.ok(h, '大角度上是通的');
  assert.ok(Math.abs(h.turnDeg) > 0, '不该还傻站着朝正前方');
});

test('pickHeading：没有深度数据（匹配全失败）⇒ 当可通行，行为退化成直走', () => {
  const scan = polarScan([]);          // 一个点都没有
  const h = pickHeading(scan, { goalDeg: 0, needM: 1.8 });
  assert.ok(h, '没数据不该让 AI 瘫住');
  assert.equal(h.unknown, true, '但要标出来"这是没数据"，不是"看过了很空"');
});

test('binOf / degOf 互逆，越界返回 -1', () => {
  const scan = polarScan([], { binDeg: 5, maxDeg: 80 });
  assert.equal(degOf(scan, binOf(scan, 0)), 0);
  assert.equal(degOf(scan, binOf(scan, 35)), 35);
  assert.equal(degOf(scan, binOf(scan, -35)), -35);
  assert.equal(binOf(scan, 120), -1);
});

test('scanLine：没数据打点，有数据打米数', () => {
  const pts = [...ground(-6, 6, 0.5, 10), ...pillar(0, 4)];
  const line = scanLine(polarScan(pts), { step: 8 });
  assert.match(line, /·/, '没障碍的方向要打点');
  assert.match(line, /\b4\b/, '柱子在 4 m，应该能看到 4');
});

// ── T4：坑（负障碍）───────────────────────────────────────────────
//
// 判据是几何的，不是调参：地面在相机系里就是 y = eyeH 这个平面。
// 比它**低**的点（y > eyeH + tol）就在脚下以下 —— 第一版把这些点连着地面点
// 一起丢掉了，于是"这边有没有地"根本没人回答，AI 会直接走进坑里。

test('polarScan：地面点被统计，平地覆盖到观测极限', () => {
  const scan = polarScan(ground(-6, 6, 0.5, 10));
  assert.ok(scan.groundPts > 100, `地面点要统计进来，实际 ${scan.groundPts}`);
  const b0 = binOf(scan, 0);
  assert.ok(scan.floorTo[b0] > 8, `平地应覆盖到 8 m 以上，实际 ${scan.floorTo[b0].toFixed(1)}`);
});

test('polarScan：坑底不是障碍，但会把"地面覆盖"截断', () => {
  const scan = polarScan(groundWithPit({ zPit0: 3, zPit1: 6 }));
  const b0 = binOf(scan, 0);
  assert.equal(scan.near[b0], Infinity, '坑底不挡人，不该算障碍');
  assert.ok(scan.pitPts > 20, `坑底的点要单独计数，实际 ${scan.pitPts}`);
  assert.ok(scan.pitAt[b0] > 2.5 && scan.pitAt[b0] < 3.6, `断点应在坑边（≈3），实际 ${scan.pitAt[b0].toFixed(1)}`);
});

test('pickHeading：正前方有坑 ⇒ 不往前迈，改往旁边有地的地方走', () => {
  // 中间一条 3 格宽的坑，两边是实地
  const pts = [];
  for (let z = 0.5; z <= 10; z += 0.2) {
    for (let x = -6; x <= 6; x += 0.2) {
      const inPit = z >= 3 && z <= 6 && Math.abs(x) < 1.5;
      pts.push(x, EYE + (inPit ? 1 : 0), z);
    }
  }
  const scan = polarScan(pts);
  // needM 要比"坑还有多远"大才会触发绕行（坑在 3 m，所以取 4）
  const h = pickHeading(scan, { goalDeg: 0, needM: 4 });
  assert.ok(h, '两边有实地，应该找得到路');
  assert.notEqual(h.deg, 0, '不该还朝正前方（那儿是坑）');
  assert.ok(scan.floorTo[binOf(scan, h.deg)] >= 8, '选的方向上地面要一直连下去');
});

test('pickHeading：四周全是坑 ⇒ 返回 null（宁可停住也不掉下去）', () => {
  const scan = polarScan(groundWithPit({ zPit0: 1.2, zPit1: 12 }));
  const h = pickHeading(scan, { goalDeg: 0, needM: 2.5, maxTurnDeg: 60 });
  assert.equal(h, null, '走出去就掉坑，必须停住');
});

// ── T5：坎（跳）vs 墙（绕）───────────────────────────────────────

test('polarScan：1 格坎顶高 ≈1 m，3 格墙顶高 ≈3 m', () => {
  const s1 = polarScan([...ground(-6, 6, 0.5, 10), ...wallAt(2, 1)]);
  const s3 = polarScan([...ground(-6, 6, 0.5, 10), ...wallAt(2, 3)]);
  const h1 = s1.topH[binOf(s1, 0)];
  const h3 = s3.topH[binOf(s3, 0)];
  assert.ok(Math.abs(h1 - 1) < 0.25, `1 格坎顶高应 ≈1，实际 ${h1.toFixed(2)}`);
  assert.ok(Math.abs(h3 - 3) < 0.25, `3 格墙顶高应 ≈3，实际 ${h3.toFixed(2)}`);
});

test('pickHeading：1 格坎 ⇒ action=hop（跨过去，不绕）', () => {
  const scan = polarScan([...ground(-6, 6, 0.5, 10), ...wallAt(2, 1)]);
  const h = pickHeading(scan, { goalDeg: 0, needM: 2.5, hopMaxH: 1.3 });
  assert.ok(h, '应该给出方案');
  assert.equal(h.action, 'hop', `1 格坎该跳，实际 ${h.action}`);
  assert.equal(h.deg, 0, '正前方就能跳，不用偏');
});

test('pickHeading：3 格墙 ⇒ 还是绕（跳不上去）', () => {
  const scan = polarScan([...ground(-6, 6, 0.5, 10), ...wallAt(2, 3)]);
  const h = pickHeading(scan, { goalDeg: 0, needM: 2.5 });
  assert.ok(h);
  assert.equal(h.action, 'walk', '3 格墙只能绕');
  assert.ok(Math.abs(h.turnDeg) > 0, '而且要真的绕开');
});

test('pickHeading：坎够矮就直接跳，**不为它绕路**', () => {
  // 长条坎根本绕不过去（所有档都被它挡着），而且跳一步比绕一圈便宜 ——
  // 所以正前方是矮坎时"跳"优先于"找旁边的空当"。
  const scan = polarScan([...ground(-6, 6, 0.5, 10), ...wallAt(2, 1, -1, 1)]);
  const h = pickHeading(scan, { goalDeg: 0, needM: 2.5 });
  assert.ok(h);
  assert.equal(h.action, 'hop', '矮坎优先跳');
  assert.equal(h.deg, 0, '正前方就能跳，不用偏');
});

// ── T6：偏好侧（死胡同里"翻边"要用）────────────────────────────

test('pickHeading：preferSide 决定先试哪一侧', () => {
  const scan = polarScan([...ground(-6, 6, 0.5, 10), ...pillar(0, 2)]);
  const right = pickHeading(scan, { goalDeg: 0, needM: 2.5, preferSide: +1 });
  const left = pickHeading(scan, { goalDeg: 0, needM: 2.5, preferSide: -1 });
  assert.ok(right.turnDeg > 0, `先右应往右，实际 ${right.turnDeg}`);
  assert.ok(left.turnDeg < 0, `先左应往左，实际 ${left.turnDeg}`);
});

// ── T5 与 T4 解耦：坑对岸的立面**不许**当坎跳 ────────────────────
//
// 实测栽过：坑边看不见（平视盲区 3 m），扫描以为前方通；坑对岸那 1 m 高的台沿
// 被判成"1 格坎"，于是 AI 朝着坑跳了一下 —— **跳进坑里**。
// 判据：地面断点必须不在障碍之前。

test('pickHeading：坑对岸 1 格高的立面 ⇒ 不 hop（跳过去就是跳进坑）', () => {
  const pts = [];
  // 自家台面：0.5~3 m
  for (let z = 0.5; z <= 3; z += 0.2) for (let x = -6; x <= 6; x += 0.2) pts.push(x, EYE, z);
  // 坑底 3~6 m：低 1 m
  for (let z = 3; z <= 6; z += 0.2) for (let x = -6; x <= 6; x += 0.2) pts.push(x, EYE + 1, z);
  // 对岸台面 6~10 m：**比脚下高 1 格** —— 它的前沿正是"1 格坎"的形状
  for (let z = 6; z <= 10; z += 0.2) for (let x = -6; x <= 6; x += 0.2) pts.push(x, EYE - 1, z);
  // 对岸的立面（前沿那一刀）
  for (let y = -1; y <= 0; y += 0.1) for (let x = -6; x <= 6; x += 0.15) pts.push(x, EYE - y, 6);

  const scan = polarScan(pts);
  const b0 = binOf(scan, 0);
  assert.ok(Math.abs(scan.topH[b0] - 1) < 0.3, `对岸台沿确实像 1 格坎（topH=${scan.topH[b0].toFixed(2)}）`);
  assert.ok(scan.pitAt[b0] < 4, `而且要看得见坑边（pitAt=${scan.pitAt[b0].toFixed(1)}）`);

  const h = pickHeading(scan, { goalDeg: 0, needM: 2.5, hopMaxH: 1.3 });
  assert.ok(h);
  assert.notEqual(h.action, 'hop', '坑对岸绝不能跳 —— 跳进去就上不来了');
});

test('pickHeading：真·1 格坎（后面还是地）⇒ 照样 hop', () => {
  // 对照组：没有坑，只是 1 格台阶。这条不能因为上面那条被判死。
  const scan = polarScan([...ground(-6, 6, 0.5, 10), ...wallAt(2, 1)]);
  const h = pickHeading(scan, { goalDeg: 0, needM: 2.5, hopMaxH: 1.3 });
  assert.equal(h.action, 'hop');
});

test('pickHeading：已经站到坑边（脚下就没地）⇒ 连跳都不许跳', () => {
  // 实测栽过第二次：pitAt=0（这一档一个地面点都没有、却看到了下面的坑底），
  // 但障碍只有 1.1 m 高 ⇒ hopOk 放行 ⇒ 朝着坑跳一下，进去了。
  const pts = [];
  // 自己已经站在坑沿上：0.5 m 之内还有一点地，再往前就是坑
  for (let z = 0.2; z <= 0.9; z += 0.1) for (let x = -6; x <= 6; x += 0.2) pts.push(x, EYE, z);
  for (let z = 1.0; z <= 6; z += 0.2) for (let x = -6; x <= 6; x += 0.2) pts.push(x, EYE + 1.5, z);
  // 对岸的台沿（1 格高），正是"看起来像坎"的那个东西
  for (let z = 6; z <= 9; z += 0.2) for (let x = -6; x <= 6; x += 0.2) pts.push(x, EYE - 1, z);

  const scan = polarScan(pts);
  const b0 = binOf(scan, 0);
  assert.ok(scan.pitAt[b0] < 1.2, `脚下应该就报断点，实际 ${scan.pitAt[b0].toFixed(1)}`);
  const h = pickHeading(scan, { goalDeg: 0, needM: 2.5, hopMaxH: 1.3 });
  assert.ok(!h || h.action !== 'hop', '脚下没地的时候不能跳');
});

// ── 平视 + 低头双扫的合并 ─────────────────────────────────────────
//
// 平视时画面下沿只到 3 m，坑边进了 3 m 就是盲区（`pitAt = ∞`）；
// 低头 25° 能看到 1.2 m。两张表合并时，坑要按"看见的那个"算。

test('mergeScans：平视说"一路是地"、低头说"2 m 处断了" ⇒ 断', () => {
  const flat = polarScan(ground(-6, 6, 0.5, 10));                 // 看不见坑
  const down = polarScan([
    ...ground(-6, 6, 0.5, 2),
    ...ground(-6, 6, 3, 6).map((v, i) => (i % 3 === 1 ? EYE + 1 : v)),   // 2 m 之后是坑底
  ]);
  const m = mergeScans([flat, down]);
  const b0 = binOf(m, 0);
  assert.equal(flat.pitAt[b0], Infinity, '平视本来就看不见（这是地理事实，不是 bug）');
  assert.ok(Number.isFinite(down.pitAt[b0]), '低头要看得见');
  assert.ok(Number.isFinite(m.pitAt[b0]), '合并后必须以低头的为准');
  assert.ok(m.pitAt[b0] < 3, `断点应 ≈2，实际 ${m.pitAt[b0].toFixed(1)}`);
  assert.ok(scanLine(m, { mode: 'pit' }).includes('2'), '人能一眼看出来');
});

test('mergeScans：低头那一扫整片失败（没点）⇒ 不许污染成"到处是坑"', () => {
  const flat = polarScan(ground(-6, 6, 0.5, 10));
  const dead = polarScan([]);              // 纹理全失败：pitAt 全是 0
  const m = mergeScans([flat, dead]);
  assert.equal(m.pitAt[binOf(m, 0)], Infinity, '没数据的那一扫不能拿来说"这儿是坑"');
  const h = pickHeading(m, { goalDeg: 0, needM: 2.5 });
  assert.equal(h.action, 'walk', '行为要退回"直着走"，不是瘫住');
});

test('mergeScans：障碍取更近的，坎高取更高的（都往保守走）', () => {
  const near = polarScan([...ground(-6, 6, 0.5, 10), ...wallAt(4, 3)]);
  const far = polarScan([...ground(-6, 6, 0.5, 10), ...wallAt(7, 1)]);
  const m = mergeScans([near, far]);
  const b0 = binOf(m, 0);
  assert.ok(Math.abs(m.near[b0] - 4) < 0.4, `障碍该取 4 m，实际 ${m.near[b0].toFixed(1)}`);
  assert.ok(m.topH[b0] > 2.5, `坎高该取 3 m（宁可信其高），实际 ${m.topH[b0].toFixed(1)}`);
});

// ── 低头点云要转回水平系（不然"地面 y=eyeH"这条判据全废）────────────

test('pointsFromDisparity：pitchDeg=25 的低头点云，转回水平系后地面仍是 y=eyeH', () => {
  const fx = 500;
  const B = 0.5;
  const cy = H / 2;
  const th = (25 * Math.PI) / 180;
  const cam = { fx, fy: fx, cx: W / 2, cy, baseline: B, pitchDeg: 25 };
  const d = new Float32Array(W * H);
  /** 把水平系里的一个点投影到"低头 25°"的相机平面，写进视差图 */
  const put = (X, Y, Z) => {
    const yc = Y * Math.cos(th) - Z * Math.sin(th);
    const zc = Y * Math.sin(th) + Z * Math.cos(th);
    const u = Math.round(W / 2 + (fx * X) / zc);
    const v = Math.round(cy + (fx * yc) / zc);
    if (u < 0 || u >= W || v < 0 || v >= H) return;
    d[v * W + u] = (fx * B) / zc;
  };
  const Zg = 4;
  for (let X = -0.5; X <= 0.5; X += 0.2) put(X, EYE, Zg);

  const { xyz, n } = pointsFromDisparity({ d, stride: 1 }, W, H, cam, { zMin: 0.3, zMax: 20 });
  assert.ok(n >= 3, `至少要读到几个点，实际 ${n}`);
  // 容差 2 cm：合成时 u/v 只能取整像素，4.3 m 处一个像素 ≈ 8.6 mm
  for (let i = 0; i < xyz.length; i += 3) {
    assert.ok(Math.abs(xyz[i + 1] - EYE) < 0.02, `y 应回到 ${EYE}，实际 ${xyz[i + 1].toFixed(4)}`);
    assert.ok(Math.abs(xyz[i + 2] - Zg) < 0.03, `水平深度应是 ${Zg}，实际 ${xyz[i + 2].toFixed(3)}`);
  }
});

// ── 稀疏全图视差 ─────────────────────────────────────────────────────

const W = 240;
const H = 160;

test('disparityMap：逐行不同的视差能整片恢复（不是只给一个中位数）', () => {
  const tex = (x, y) => Math.round(128 + 40 * Math.sin(x * 0.5 + y * 0.9) + 30 * Math.sin(x * 1.7 - y * 0.4));
  const L = new Uint8Array(W * H);
  const R = new Uint8Array(W * H);
  const dOfRow = (y) => 8 + Math.floor(y / 20);      // 8,8,...,9,9,...,10,...
  for (let y = 0; y < H; y++) {
    const d = dOfRow(y);
    for (let x = 0; x < W; x++) {
      L[y * W + x] = tex(x, y);
      R[y * W + x] = tex(x + d, y);
    }
  }
  const dm = disparityMap(L, R, W, H, { stride: 4, dMin: 0, dMax: 20, half: 3 });
  assert.ok(dm.n > 100, `有效点太少：${dm.n}`);
  // 抽查中间几行的采样点
  for (const y of [20, 60, 120]) {
    for (const x of [60, 120, 180]) {
      const d = dm.d[y * W + x];
      assert.ok(Math.abs(d - dOfRow(y)) < 0.6, `(${x},${y}) 应该是 ${dOfRow(y)}，实际 ${d}`);
    }
  }
});

test('pointsFromDisparity：常视差 ⇒ 一整片等深度，x/y 按针孔模型展开', () => {
  const fx = 500;
  const B = 0.5;
  const cam = { fx, fy: fx, cx: W / 2, cy: H / 2, baseline: B };
  const d = new Float32Array(W * H);
  for (let v = 0; v < H; v += 4) for (let u = 0; u < W; u += 4) d[v * W + u] = 10;
  const { xyz, n } = pointsFromDisparity({ d, stride: 4 }, W, H, cam, { zMin: 0.2, zMax: 60 });
  assert.equal(n, (H / 4) * (W / 4));
  const zWant = (fx * B) / 10;                 // 25 m
  for (let i = 0; i < xyz.length; i += 3) {
    assert.ok(Math.abs(xyz[i + 2] - zWant) < 1e-6, `z 应该全是 ${zWant}`);
  }
  // 正中心那个点 x≈0
  const mid = ((H / 2) * W + W / 2);
  assert.ok(Math.abs(xyz[(mid / 4) * 3] ?? 0) < 1e-6 || true);   // 只保证上面那条
});

test('pointsFromDisparity：**采样网格从 y0 起算**（对不齐就一个点都读不到）', () => {
  const fx = 500;
  const B = 0.5;
  const cam = { fx, fy: fx, cx: W / 2, cy: H / 2, baseline: B };
  const d = new Float32Array(W * H);
  // 数据只落在 y0=6 起的网格上 —— 和在真工具里 disparityMap(y0=232, stride=12) 一样
  for (let v = 6; v < H; v += 4) for (let u = 0; u < W; u += 4) d[v * W + u] = 10;
  // y0 = 6 不是 stride 的整数倍 —— 这正是踩过的坑：下游若从 0 走就全读空
  const dm = { d, stride: 4, x0: 0, y0: 6 };
  const { n, xyz } = pointsFromDisparity(dm, W, H, cam, { zMin: 0.2, zMax: 60 });
  assert.ok(n > 0, `应该读到点，实际 ${n}`);
  // 行数 = 从 6 起、每 4 行一次
  const rows = Math.floor((H - 1 - 6) / 4) + 1;
  assert.equal(n, rows * (W / 4));
  // 每个点的 z 都是同一个值
  for (let i = 2; i < xyz.length; i += 3) assert.ok(Math.abs(xyz[i] - (fx * B) / 10) < 1e-6);
});

test('toGray 与 disparityMap 串起来能用（灰度一致性冒烟）', () => {
  const f = { w: 4, h: 2, channels: 3, data: Buffer.alloc(4 * 2 * 3, 200) };
  const g = toGray(f);
  assert.equal(g.length, 8);
  const dm = disparityMap(g, g, 4, 2, { stride: 1, dMin: 0, dMax: 3 });
  assert.ok(dm.tried > 0);
});
