/**
 * motion-stereo.test.mjs — 运动基线立体的**判据部分**（纯几何，不跑 SGM）。
 *
 * 这些都是纯函数：给定两帧的位置/朝向，算相对几何、判能不能用。
 * SGM 本身在 `sgm-extra.mjs` 已有覆盖，这里只测"新加的那层判断"。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { relativeGeometry, judgePair, pickPair } from '../packages/visual/motion-stereo.mjs';
import { basisMatrixYPR } from '../packages/visual/pose.mjs';

/** 造一帧：位置 + yaw/pitch/roll。 */
const fr = (id, pos, yaw = 0, pitch = 0, roll = 0) => ({ id: String(id), pos, yaw, pitch, roll });

test('relativeGeometry：沿 right 平移 ⇒ 横向占比 1', () => {
  // yaw=0 时 right = (-1,0,0) ⇒ 沿 +right 走 = x 减小
  const A = fr(0, [0, 0, 0]);
  const B = fr(1, [-0.3, 0, 0], 0);   // 世界 x 减 0.3 = 沿 right 0.3
  const g = relativeGeometry(A, B);
  assert.ok(Math.abs(g.dist - 0.3) < 1e-9, `dist=${g.dist}`);
  assert.ok(Math.abs(g.baselineLateral - 0.3) < 1e-9, `lateral=${g.baselineLateral}`);
  assert.ok(g.lateralRatio > 0.99, `横向占比应 ≈1，实测 ${g.lateralRatio}`);
  assert.ok(g.baselineForward < 1e-9, `不该有前后分量，实测 ${g.baselineForward}`);
});

test('🔴 relativeGeometry：纯前向平移 ⇒ 横向占比 ≈0（视差不可观）', () => {
  // yaw=0 时 fwd = +z ⇒ 沿 +z 走是纯前向
  const g = relativeGeometry(fr(0, [0, 0, 0]), fr(1, [0, 0, 0.5]));
  assert.ok(g.lateralRatio < 1e-9, `横向占比应 ≈0，实测 ${g.lateralRatio}`);
  assert.ok(Math.abs(g.baselineForward - 0.5) < 1e-9, `前后分量应为 0.5，实测 ${g.baselineForward}`);
});

test('relativeGeometry：转角按两光轴夹角算', () => {
  const g = relativeGeometry(fr(0, [0, 0, 0], 0), fr(1, [0, 0, 0], 30));
  assert.ok(Math.abs(g.rotDeg - 30) < 1e-6, `应 30°，实测 ${g.rotDeg}`);
});

test('relativeGeometry：带 roll 的帧，right 用 basis 不是 yaw/pitch', () => {
  /**
   * 相机 roll 90° 时，"横向"在世界里变成竖直方向。
   * 用 `basisOf(yaw,pitch)` 忽略 roll 会把（沿图像 x 的）真实基线算成 0，
   * 于是这一对明明可用却被判成纯前向 —— 白白丢掉可用的立体对。
   */
  const A = fr(0, [0, 0, 0], 0, 0, 90);
  const B = fr(1, [0, 0.3, 0]);          // 世界 +y（竖直）走 0.3
  const g = relativeGeometry(A, B);
  assert.ok(g.baselineLateral > 0.25,
    `roll=90° 时图像横向就是世界竖直 ⇒ 横向分量应 ≈0.3，实测 ${g.baselineLateral.toFixed(3)}`);
});

test('judgePair：正常横向位移 ⇒ 通过，并给出视差与分辨率', () => {
  const g = relativeGeometry(fr(0, [0, 0, 0]), fr(1, [-0.3, 0, 0]));
  const jd = judgePair(g, { f: 300, zTypical: 3 });
  assert.equal(jd.ok, true, jd.why);
  // d = f·b/Z = 300*0.3/3 = 30
  assert.ok(Math.abs(jd.disparity - 30) < 1e-6, `视差应 30px，实测 ${jd.disparity}`);
  // δZ = Z²/(f·b) = 9/90 = 0.1 m/px
  assert.ok(Math.abs(jd.depthRes - 0.1) < 1e-9, `分辨率应 0.1 m/px，实测 ${jd.depthRes}`);
});

test('judgePair：纯前向 ⇒ 拒绝且理由说的是"前后运动"', () => {
  const g = relativeGeometry(fr(0, [0, 0, 0]), fr(1, [0, 0, 0.5]));
  const jd = judgePair(g);
  assert.equal(jd.ok, false);
  assert.match(jd.why, /前后|光轴/);
});

test('judgePair：基线太短 ⇒ 拒绝（视差不足 8px）', () => {
  const g = relativeGeometry(fr(0, [0, 0, 0]), fr(1, [-0.02, 0, 0]));
  const jd = judgePair(g, { f: 300, zTypical: 3, minDisp: 8 });
  assert.equal(jd.ok, false);
  assert.match(jd.why, /视差|太短/);
});

test('judgePair：朝向差太大 ⇒ 拒绝', () => {
  const A = fr(0, [0, 0, 0], 0);
  const B = fr(1, [-0.4, 0, 0], 40);
  const g = relativeGeometry(A, B);
  const jd = judgePair(g, { maxRotDeg: 25 });
  assert.equal(jd.ok, false);
  assert.match(jd.why, /朝向差/);
});

test('pickPair：在一串纯前向的帧里找不到搭档（不硬凑）', () => {
  // 一条沿 +z 直线前进的轨迹（纯前向）
  const frames = [];
  for (let i = 0; i < 10; i++) frames.push(fr(i, [0, 0, i * 0.2]));
  assert.equal(pickPair(frames, 0, { f: 300 }), null, '纯前向轨迹不该挑出搭档');
});

test('pickPair：横向轨迹能挑到，且基线随间隔变大', () => {
  // 沿 -x（= +right）走，每帧 0.1 m
  const frames = [];
  for (let i = 0; i < 12; i++) frames.push(fr(i, [-i * 0.1, 0, 0]));
  const p2 = pickPair(frames, 0, { f: 300, minStep: 2, maxStep: 6, zTypical: 3, minOverlap: 0 });
  assert.ok(p2, '应能挑到搭档');
  assert.ok(p2.idxB >= 2, `间隔应 ≥2，实测 ${p2.idxB}`);
  // 更远的间隔基线更长 ⇒ 如果允许更长 step，基线应更大
  const p5 = pickPair(frames, 0, { f: 300, minStep: 5, maxStep: 6, zTypical: 3, minOverlap: 0 });
  assert.ok(p5.idxB >= 5);
  assert.ok(p5.geo.baselineLateral > p2.geo.baselineLateral,
    `更远间隔基线应更大：${p5.geo.baselineLateral.toFixed(2)} vs ${p2.geo.baselineLateral.toFixed(2)}`);
});
