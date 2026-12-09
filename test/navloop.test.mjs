/**
 * navloop.test.mjs — "什么时候该重算路"和"这一步要不要跳"的判据。
 *
 * 这两件事错了，表现是**很难看出来的**：
 *   · 该重算不重算 → 人一直往一个已经不存在的方向走（日志里一切正常）
 *   · 不该重算一直重算 → 路每 0.1 s 换一条，身体在两条路之间来回追（"走得像醉汉"）
 * 所以两边都要有会翻的断言。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  stepAction, shouldReplan, distanceToPath, pointAhead, advanceIndex, NAV_DEFAULTS,
  PACES, paceOf, escalateDetour, pathLength, headingOf, pickLookahead, segmentClear,
} from '../packages/plan/navloop.mjs';

// ─────────────────────────────────────────────── 台阶
test('台阶：平地照走、1 格要跳、2 格判死、往下 3 格放行', () => {
  assert.equal(stepAction(64, 64).kind, 'walk');
  assert.equal(stepAction(64, 64.2).kind, 'walk', '20 cm 的差在 2.5D 走行图上当平路');
  assert.equal(stepAction(64, 65).kind, 'jump', 'MC 的 1 格台阶要跳');
  assert.equal(stepAction(64, 66).kind, 'blocked', '2 格跳不上去');
  assert.equal(stepAction(64, 63).kind, 'drop', '往下 1 格直接掉');
  assert.equal(stepAction(64, 61).kind, 'drop', '往下 3 格还能接受');
  assert.equal(stepAction(64, 58).kind, 'blocked', '往下 6 格会摔，得绕');
  assert.equal(stepAction(64, null).kind, 'unknown', '没数据就别瞎走');
  assert.equal(stepAction(64, NaN).ok, false);
});

test('台阶：底盘用的门槛（不许跳）只要换个参数，不用改调用方', () => {
  // 真机小车自己会上 6 cm 门槛、上不了 1 m 的台：maxJumpUp 0.62
  assert.equal(stepAction(0, 1, { maxJumpUp: 0.62 }).kind, 'blocked');
  // 0.5 m 对底盘是"能自己爬上去"，对人是"要跳" —— 同一个 kind，
  // 叫 `jump` 而不是 `walk`：它是**一个额外动作**，不是"平地继续走"。
  assert.equal(stepAction(0, 0.5, { maxJumpUp: 0.62 }).kind, 'jump');
  assert.equal(stepAction(0, 0.2, { maxJumpUp: 0.62 }).kind, 'walk', '20 cm 以内才算平路');
});

// ─────────────────────────────────────────────── 重规划
const line = (n = 20, step = 1) => Array.from({ length: n }, (_, i) => ({ x: i * step, z: 0 }));
const ALL_OK = () => true;

test('重规划：没路就重算', () => {
  const r = shouldReplan({ version: 1, plannedVersion: 1, pose: { x: 0, z: 0 }, points: [], idx: 0, isWalkable: ALL_OK });
  assert.equal(r.replan, true);
  assert.equal(r.why, 'no-path');
});

test('重规划：地图变了但路还通 ⇒ **不重算**（这就是"更流畅"的来源）', () => {
  const r = shouldReplan({
    version: 7, plannedVersion: 3,
    pose: { x: 3, z: 0.1 }, points: line(), idx: 3, isWalkable: ALL_OK,
    nowMs: 10_000, lastPlanMs: 0,
  });
  assert.equal(r.replan, false, '只是地图刷新了一版，路没坏，别动它');
  assert.equal(r.why, 'ok');
});

test('重规划：地图变了**且**前方被挡住 ⇒ 立刻重算（不受最小间隔限制）', () => {
  const blockedAt = (x) => x < 5;                     // 前方 5 m 处出现障碍
  const r = shouldReplan({
    version: 8, plannedVersion: 7,
    pose: { x: 3, z: 0 }, points: line(), idx: 3, isWalkable: blockedAt,
    nowMs: 10_010, lastPlanMs: 10_000,               // 只隔了 10 ms
    nextStepM: 3,
  });
  assert.equal(r.replan, true);
  assert.equal(r.why, 'map-blocked');
  assert.equal(r.blockedAhead, true);
});

test('重规划：挡住了但**地图没变** ⇒ 不重算（同一张图重算也是同一个结论）', () => {
  const r = shouldReplan({
    version: 5, plannedVersion: 5,
    pose: { x: 3, z: 0 }, points: line(), idx: 3,
    isWalkable: (x) => x < 5,
    nowMs: 10_000, lastPlanMs: 9_900,
  });
  assert.equal(r.replan, false);
  assert.equal(r.why, 'blocked-but-same-map');
});

test('重规划：走偏了要重算，但受"最小间隔"约束（否则会抖）', () => {
  const dev = { pose: { x: 5, z: 2.5 }, points: line(), idx: 5, isWalkable: ALL_OK };
  const tooSoon = shouldReplan({ ...dev, version: 1, plannedVersion: 1, nowMs: 10_050, lastPlanMs: 10_000 });
  assert.equal(tooSoon.replan, false, '刚算完 50 ms 就又算一次 = 抖');
  assert.ok(tooSoon.deviateM > 0.6);

  const later = shouldReplan({ ...dev, version: 1, plannedVersion: 1, nowMs: 10_500, lastPlanMs: 10_000 });
  assert.equal(later.replan, true);
  assert.equal(later.why, 'off-path');
});

test('重规划：目标换了就重算（不看地图版本）', () => {
  const r = shouldReplan({
    version: 1, plannedVersion: 1, pose: { x: 0, z: 0 }, points: line(), idx: 0,
    isWalkable: ALL_OK, goalKey: 'D7', plannedGoal: 'C3',
  });
  assert.equal(r.replan, true);
  assert.equal(r.why, 'goal-changed');
});

// ─────────────────────────────────────────────── 几何小工具
test('偏离量：量到**线段**，抄近路的切角不算走偏', () => {
  // 斜着走到 (0,0)→(10,10) 的路上，人切角站在 (5.5, 4.5)：离两端点 0.7 m，离线段只有 0.7/√2
  const diag = [{ x: 0, z: 0 }, { x: 10, z: 10 }];
  const d = distanceToPath({ x: 5.5, z: 4.5 }, diag, 0, 2);
  assert.ok(d < 0.75, `离线段应该 < 0.75 m（切角的正常偏移），实际 ${d}`);
  // 垂直走出去 2 m 才算走偏
  assert.ok(distanceToPath({ x: 5.5, z: 2.5 }, diag, 0, 2) > 2.0);
});

test('偏离量只量"我这一段"，不量整条路（绕远时末端离你很远，会误判）', () => {
  const pts = [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 2, z: 0 }, { x: 2, z: 40 }];
  const d = distanceToPath({ x: 1.1, z: 0.2 }, pts, 1);
  assert.ok(d < 0.3, `应该是 0.2 左右，实际 ${d}`);
  // span 限住了：不会去比 40 m 外那个点
  assert.ok(distanceToPath({ x: 1.1, z: 0.2 }, pts, 1, 2) < 0.3);
});

test('往前看 0.8 m 落在哪个点（起跳前看的那一格）', () => {
  const pts = Array.from({ length: 10 }, (_, i) => ({ x: i * 0.25, z: 0 }));
  const p = pointAhead(pts, 0, 0.8);
  assert.ok(p && Math.abs(p.x - 1.0) < 0.26, `应该落在 x≈1.0，实际 ${p?.x}`);
  assert.equal(pointAhead([], 0), null);
});

test('跳航点：到了就跳、越过了也跳、否则停在那', () => {
  const pts = [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 2, z: 0 }, { x: 3, z: 0 }];
  // (0,0) 离 0.9 m 不算到，但 (1,0) 离我只有 0.1 m ⇒ 第一个点已经在身后了，往后推
  assert.equal(advanceIndex({ x: 0.9, z: 0 }, pts, 0), 2, '0 号在身后、1 号脚下 ⇒ 该追 2 号');
  assert.equal(advanceIndex({ x: 0.2, z: 0 }, pts, 0), 1, '脚下这点还没到，只是"下一个更近" ⇒ 推一格');
  // 最后一个点也到了 ⇒ 返回 pts.length，等于"走完了"（调用方用它判结束）
  assert.equal(advanceIndex({ x: 2.9, z: 0 }, pts, 0), pts.length);
  assert.ok(advanceIndex({ x: 99, z: 99 }, pts, 0) <= pts.length, '永远不会越界');
});

test('默认参数别乱动：MC 能跳 1 格、掉 3 格', () => {
  assert.ok(NAV_DEFAULTS.maxJumpUp >= 1.0 && NAV_DEFAULTS.maxJumpUp < 1.1);
  assert.equal(NAV_DEFAULTS.maxDropDown, 3.0);
  assert.ok(NAV_DEFAULTS.devM >= 0.3 && NAV_DEFAULTS.devM <= 1.0);
});

// ─────────────────────────────────────────────── 节奏（走/跑/跳跑）
test('节奏：三档速度递增，且"跑起来要更宽的净空"', () => {
  const w = paceOf('walk'), r = paceOf('run'), s = paceOf('sprint');
  assert.ok(w.speed < r.speed && r.speed < s.speed, '速度必须单调');
  assert.equal(w.sprint, false); assert.equal(r.sprint, true); assert.equal(s.hop, true);
  assert.ok(w.paceClearM < r.paceClearM && r.paceClearM < s.paceClearM, '越快越怕蹭墙');
});

test('节奏：模型自己编词也不炸（"快跑" → run，"sprint" → sprint，胡写 → walk）', () => {
  assert.equal(paceOf('sprint').id, 'sprint');
  assert.equal(paceOf('跑').id, 'run');
  assert.equal(paceOf('快跑').id, 'run');
  assert.equal(paceOf('RUN').id, 'run');
  assert.equal(paceOf('慢慢挪').id, 'walk');
  assert.equal(paceOf(undefined).id, 'walk');
  assert.equal(paceOf(123).id, 'walk');
});

// ─────────────────────────────────────────────── 大改道要不要叫醒上层
test('大改道：小绕行不打扰、绕远 1.6 倍要叫醒', () => {
  const small = escalateDetour({ oldRemainingM: 20, newRemainingM: 24 });
  assert.equal(small.escalate, false, '多 4 m 不至于叫醒');

  const big = escalateDetour({ oldRemainingM: 20, newRemainingM: 40 });
  assert.equal(big.escalate, true);
  assert.equal(big.why, 'detour-longer');
  assert.ok(big.ratio >= 1.6 && big.extraM >= 4);
});

test('大改道：比例够了但绝对量太小也不算（3 m 的路翻倍没必要问）', () => {
  const r = escalateDetour({ oldRemainingM: 3, newRemainingM: 6 });
  assert.equal(r.escalate, false, '几米的路翻倍也还是几米');
});

test('大改道：方向整个反了要叫醒（哪怕只多绕几米）', () => {
  const r = escalateDetour({ oldRemainingM: 15, newRemainingM: 19, oldHeadingDeg: 0, newHeadingDeg: 170 });
  assert.equal(r.escalate, true);
  assert.equal(r.why, 'detour-backwards');
  assert.ok(r.turnDeg >= 120);
});

test('大改道：已经快到了不叫醒（剩余不足半米没有比较意义）', () => {
  assert.equal(escalateDetour({ oldRemainingM: 0.3, newRemainingM: 999 }).escalate, false);
  assert.equal(escalateDetour({ oldRemainingM: NaN, newRemainingM: 10 }).escalate, false);
});

test('路径长度与起始朝向（给"大改道"判定喂的）', () => {
  const pts = [{ x: 0, z: 0 }, { x: 0, z: 3 }, { x: 4, z: 3 }];
  assert.equal(pathLength(pts), 7);
  assert.ok(Math.abs(headingOf(pts) - 0) < 1e-9, '第一段指向 +z ⇒ yaw 0');
  assert.ok(Number.isNaN(headingOf([{ x: 1, z: 1 }])));
});

// ─────────────────────────────────────────────── 纯追踪：瞄"看得见的那个点"
const openField = () => true;

test('纯追踪：没有遮挡时直接瞄最远的那一点（不逐格蹭）', () => {
  const pts = Array.from({ length: 10 }, (_, i) => ({ x: i, z: 0 }));
  assert.equal(pickLookahead({ x: 0, z: 0 }, pts, 0, openField, { maxAhead: 5 }), 4);
});

test('纯追踪：墙在前面就退回墙这边的那一点（别瞄墙后头的）', () => {
  const pts = Array.from({ length: 10 }, (_, i) => ({ x: i, z: 0 }));
  // x ≥ 3 不可走：只能瞄到 2.几
  const k = pickLookahead({ x: 0, z: 0 }, pts, 0, (x) => x < 3, { maxAhead: 8, sampleM: 0.25 });
  assert.ok(k >= 1 && k <= 3, `应该落在墙前，实际 idx=${k}`);
});

test('纯追踪：贴着墙角拐弯时，不要瞄墙对面的航点', () => {
  // L 形：先往 +x 再往 +z，拐角在 (5,0)；从 (4,0) 看，(5,5) 中间要横穿 (5,2)
  const pts = [{ x: 4, z: 0 }, { x: 5, z: 0 }, { x: 5, z: 2 }, { x: 5, z: 5 }];
  const wall = (x, z) => !(x === 5 && z > 0.5 && z < 4.5);   // x=5 那道墙（除拐角附近）
  const k = pickLookahead({ x: 4, z: 0 }, pts, 0, wall, { maxAhead: 4, sampleM: 0.25 });
  assert.ok(k <= 1, `不该瞄到墙对面，实际 idx=${k}`);
});
