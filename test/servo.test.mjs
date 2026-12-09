/**
 * servo.test.mjs — **内环的三件套**：状态估计 / 伺服 / 安全闸。
 *
 * 这一组不连服、不看帧，只钉"纯代码那部分"的行为。它们错了的后果都很具体：
 *
 * | 错了 | 现象 |
 * |---|---|
 * | 低通 α 太大 | 画面抖（帕金森），每刀都空 |
 * | 死区没了 | 20 Hz 把 ±1° 的噪声放大成可见的抖 |
 * | 攻击不是计时器 | 4 连挥 = 2.6 s 盲挥 ⇒ 20 多刀打不死 |
 * | 外推没上限 | 目标急转时"赌它继续走" ⇒ 砍空气 |
 * | 安全闸只在外环 | 走得快 = 掉台也快 |
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createState, STATE_DEFAULTS } from '../packages/plan/servo/agent-state.mjs';
import { createServo, SERVO_DEFAULTS } from '../packages/plan/servo/servo.mjs';
import { createSafety, yawDrift } from '../packages/plan/servo/safety.mjs';

const mob = (o = {}) => ({
  cls: 'zombie', conf: 0.8, box: [100, 100, 160, 300], offDeg: 0, rangeM: 5, hPx: 200, pitchDeg: 3, ...o,
});

// ─────────────────────────────────────────── AgentState

test('低通：阶跃进去只吃 α，不会一步跳到观测值', () => {
  const st = createState({ now: () => 0 });
  st.update({ t: 0, mobs: [mob({ offDeg: 0 })] }, 0);
  st.update({ t: 50, mobs: [mob({ offDeg: 10 })] }, 50);
  // α=0.35 ⇒ 0 + 0.35*10 = 3.5（而不是 10）
  assert.ok(Math.abs(st.get(50).target.brg - 3.5) < 1e-9);
  for (let i = 1; i < 30; i += 1) st.update({ t: 50 + i * 50, mobs: [mob({ offDeg: 10 })] }, 50 + i * 50);
  assert.ok(Math.abs(st.get(1500).target.brg - 10) < 0.01, '收敛到观测值');
});

test('角度低通要过 wrap：179° → −179° 只走 2°，不是 358°', () => {
  const st = createState({ now: () => 0 });
  st.update({ t: 0, mobs: [mob({ offDeg: 179 })] }, 0);
  const before = st.get(0).target.brg;
  st.update({ t: 50, mobs: [mob({ offDeg: -179 })] }, 50);
  const after = st.get(50).target.brg;
  assert.ok(Math.abs(before - after) < 1, `跳了 ${Math.abs(before - after)}° —— wrap 没做`);
});

test('age：600 ms 没更新就当没有目标（stale），但把 age 带出去', () => {
  const st = createState({ now: () => 0 });
  st.update({ t: 0, mobs: [mob()] }, 0);
  assert.equal(st.get(100).target.stale, false);
  const stale = st.get(700).target;
  assert.equal(stale.stale, true, '过期数据不能当目标用');
  assert.ok(stale.age >= 700);
});

test('missStreak：连续没框到要计数（打死了靠它判）', () => {
  const st = createState({ now: () => 0 });
  st.update({ t: 0, mobs: [mob()] }, 0);
  assert.equal(st.get(0).missStreak, 0);
  for (let i = 1; i <= 3; i += 1) st.update({ t: i * 50, mobs: [] }, i * 50);
  assert.equal(st.get(150).missStreak, 3);
});

test('外推：速度补偿 40 ms 延迟，但**有上限**（±3° / ±0.3 m）', () => {
  const st = createState({ now: () => 0, latencyMs: 40 });
  // 每 50 ms 转 5° ⇒ 0.1°/ms ⇒ 40 ms 应该外推 4°，但上限 3°
  st.update({ t: 0, mobs: [mob({ offDeg: 0 })] }, 0);
  st.update({ t: 50, mobs: [mob({ offDeg: 5 })] }, 50);
  st.update({ t: 100, mobs: [mob({ offDeg: 10 })] }, 100);
  const s = st.get(100);
  assert.ok(s.target.brgPred > s.target.brg, '应该朝运动方向外推');
  assert.ok(s.target.brgPred - s.target.brg <= 3 + 1e-9, `外推 ${s.target.brgPred - s.target.brg}° 超过 3° 上限`);
});

test('距离外推不超过 ±0.3 m', () => {
  const st = createState({ now: () => 0, latencyMs: 40 });
  st.update({ t: 0, mobs: [mob({ rangeM: 8 })] }, 0);
  st.update({ t: 50, mobs: [mob({ rangeM: 5 })] }, 50);
  st.update({ t: 100, mobs: [mob({ rangeM: 2 })] }, 100);
  const s = st.get(100);
  assert.ok(Math.abs(s.target.rangePred - s.target.range) <= 0.3 + 1e-9);
});

test('选目标：按框高（= 按距离），不按置信度', () => {
  const st = createState({ now: () => 0 });
  st.update({
    t: 0,
    mobs: [
      mob({ cls: 'husk', conf: 0.95, hPx: 40, offDeg: 30 }),
      mob({ cls: 'zombie', conf: 0.3, hPx: 250, offDeg: 2 }),
    ],
  }, 0);
  assert.equal(st.get(0).target.cls, 'zombie', '近的那个（框高 250）才是威胁');
});

test('卡死：2 s 内位移 < 0.3 m ⇒ stuck', () => {
  const st = createState({ now: () => 0 });
  const self = (t, x, z) => ({ t, self: { x, y: 100, z, hp: 20 } });
  st.update(self(0, 0, 0), 0);
  st.update(self(1000, 0.05, 0), 1000);
  st.update(self(2000, 0.1, 0), 2000);
  assert.equal(st.get(2000).stuck, true);
  const st2 = createState({ now: () => 0 });
  st2.update(self(0, 0, 0), 0);
  st2.update(self(2000, 1.5, 0), 2000);
  assert.equal(st2.get(2000).stuck, false);
});

// ─────────────────────────────────────────── Servo

/**
 * `err` 是**绝对方位误差**（内环唯一用的角度量）。
 * 不给就按 `brgPred - applied.yaw` 推（和 `AgentState` 的内部算法一致）。
 */
const snap = (o = {}) => {
  const { applied, err, ...tgt } = o;
  const ap = { yaw: 0, pitch: 0, ...applied };
  const brgPred = tgt.brgPred ?? 0;
  return {
    t: 0,
    target: {
      brg: 0, range: 5, pitch: 0, brgPred, rangePred: 5, age: 20, stale: false, ...tgt,
      err: err ?? brgPred - ap.yaw,
    },
    self: null,
    ground: null,
    missStreak: 0,
    stuck: false,
    applied: ap,
  };
};

test('没有目标 / 过期 ⇒ 一个动作都不发', () => {
  const s = createServo();
  assert.equal(s.step({ target: null }, 0).reason, 'no-target');
  assert.equal(s.step(snap({ stale: true }), 0).reason, 'no-target');
  const c = s.step({ target: null }, 0);
  assert.equal(c.move, 0);
  assert.equal(c.attack, false);
  assert.equal(c.turnDeg, 0);
});

test('死区 1.5°：误差小于它一律不转', () => {
  const s = createServo();
  assert.equal(s.step(snap({ brgPred: 1.0, brg: 1.0 }), 0).turnDeg, 0);
  assert.ok(s.step(snap({ brgPred: 2.0, brg: 2.0 }), 0).turnDeg > 0);
});

test('按速率限幅：33 ms 一拍 ≈4°（120°/s），不是一次转到底', () => {
  const s = createServo();
  // 第一拍给标称 33 ms
  const c1 = s.step(snap({ err: 45 }), 1000);
  assert.ok(Math.abs(c1.turnDeg - 3.96) < 0.2, `第一拍 ${c1.turnDeg}°，应该是 ~4°`);
  // 第二拍隔 100 ms ⇒ 可以转 12°（单拍硬上限）
  const c2 = s.step(snap({ err: 45 }), 1100);
  assert.ok(Math.abs(c2.turnDeg - 12) < 0.2, `100 ms 后 ${c2.turnDeg}°，应该是 12°`);
  // 反向同理
  const s2 = createServo();
  assert.ok(s2.step(snap({ err: -45 }), 0).turnDeg < 0);
});

test('两帧之间**不许**重复施加同一个误差（真机栽过：偏 3° 转过头 65°）', () => {
  const st = createState({ now: () => 0 });
  st.update({ t: 0, mobs: [mob({ offDeg: 3 })] }, 0);
  const s = createServo();
  const e0 = st.get(0).target.err;
  assert.ok(Math.abs(e0 - 3) < 1e-6, `初始误差 ${e0}°`);
  // 转 3° 之后，同一个"画面里偏 3°"不该再让误差保持 3°
  st.noteApplied({ turnDeg: 3 });
  const e1 = st.get(50).target.err;
  assert.ok(Math.abs(e1) < 0.5, `转过之后误差应该归零，实际 ${e1}°`);
  assert.equal(s.step(st.get(50), 50).turnDeg, 0, '已经对准了就不许再转');
});

test('前进：>3.3 m 才走，>7 m 且数据新鲜才疾跑，3.3 m 内站着等', () => {
  const s = createServo();
  const at = (range, age = 20) => s.step(snap({ range, rangePred: range, age }), 0);
  assert.equal(at(8).move, 1);
  assert.equal(at(8).sprint, true);
  assert.equal(at(8, 300).sprint, false, '300 ms 的旧位置 + 5.6 m/s = 盲走 1.7 m');
  assert.equal(at(8, 300).move, 1, '但还能走');
  assert.equal(at(8, 900).move, 0, '数据过期就别动了');
  assert.equal(at(5).sprint, false);
  assert.equal(at(3.5).move, 1);
  assert.equal(at(3.0).move, 0);
  assert.equal(at(3.0).sprint, false);
});

test('制动：僵尸冲过来时提前收油门（1 s 从 7.5 m 变 1.44 m 的那次教训）', () => {
  const s = createServo();
  // 接近速度 7 m/s（vRange 单位 m/ms）⇒ 制动 2.45 m ⇒ 6 m 外就该停
  const fast = snap({ range: 5.5, rangePred: 5.5, vRange: -0.007 });
  assert.equal(s.step(fast, 0).move, 0, '5.5 m + 7 m/s 接近 ⇒ 已经该收了');
  const slow = snap({ range: 5.5, rangePred: 5.5, vRange: -0.0005 });
  assert.equal(createServo().step(slow, 0).move, 1, '慢慢靠近就该继续走');
});

test('太近（<1.8 m）⇒ 后退，把目标收回模型看得见的距离', () => {
  const s = createServo();
  assert.equal(s.step(snap({ range: 1.2, rangePred: 1.2 }), 0).move, -1);
});

test('攻击是**计时器**：650 ms 冷却，不是每拍都挥', () => {
  const s = createServo();
  const st = snap({ range: 2.4, rangePred: 2.4, err: 2 });
  assert.equal(s.step(st, 1000).attack, true);
  assert.equal(s.step(st, 1100).attack, false, '冷却中不许再挥');
  assert.equal(s.step(st, 1600).attack, false);
  assert.equal(s.step(st, 1660).attack, true, '650 ms 之后才允许下一刀');
  assert.equal(s.attacks, 2);
});

test('角度窗口 ±12°：歪着够近也不许挥（挥了也是空）', () => {
  const s = createServo();
  const c = s.step(snap({ range: 2.2, rangePred: 2.2, err: 20 }), 0);
  assert.equal(c.attack, false);
  assert.ok(c.turnDeg > 0 && c.turnDeg <= 4, '但要按速率转过去');
});

test('俯仰：目标在画面下方 ⇒ dpitch 为正（MC 口径 = 低头），每拍 ≤5°', () => {
  const s = createServo();
  const c = s.step(snap({ pitch: 12 }), 0);
  assert.equal(c.dpitch, 5);
  const c2 = s.step(snap({ pitch: 12, applied: { yaw: 0, pitch: 10 } }), 0);
  assert.equal(c2.dpitch, 2);
});

// ─────────────────────────────────────────── Safety

test('硬闸：掉下台子 ⇒ 全停（连转都不转）', () => {
  const sf = createSafety({ fallM: 3 });
  sf.setOrigin({ y: 100 });
  const st = { self: { x: 0, y: 96.5, z: 0, hp: 20, at: 1000 }, ground: null };
  const c = sf.check(st, { turnDeg: 5, move: 1, sprint: true, attack: true, dpitch: 3 }, 1000);
  assert.deepEqual(c.veto, ['fell-off']);
  assert.equal(c.move, 0);
  assert.equal(c.turnDeg, 0);
  assert.equal(c.attack, false);
});

test('硬闸：血没了 ⇒ 全停', () => {
  const sf = createSafety();
  const c = sf.check({ self: { y: 100, hp: 0, at: 0 }, ground: null }, { turnDeg: 3, move: 1 }, 100);
  assert.deepEqual(c.veto, ['dead']);
  assert.equal(c.move, 0);
});

test('硬闸：前方地面没了 ⇒ 只砍前进，**保留转向**（要能退出来）', () => {
  const sf = createSafety({ ledgeM: 0.35 });
  const c = sf.check({ self: null, ground: { aheadM: 0.2, at: 0 } }, { turnDeg: 4, move: 1, sprint: true }, 100);
  assert.deepEqual(c.veto, ['ledge']);
  assert.equal(c.move, 0);
  assert.equal(c.sprint, false);
  assert.equal(c.turnDeg, 4, '转向要留着 —— 否则站坑边就彻底动不了');
});

test('`self` 过期（>1.2 s）就不参与判定，别拿一分钟前的坐标急刹', () => {
  const sf = createSafety({ fallM: 3, selfStaleMs: 1200 });
  sf.setOrigin({ y: 100 });
  const c = sf.check({ self: { y: 90, hp: 1, at: 0 }, ground: null }, { move: 1, turnDeg: 0 }, 5000);
  assert.deepEqual(c.veto, []);
  assert.equal(c.move, 1);
});

test('yawDrift：自记账和真实朝向脱节要能查出来（实测栽过：日志说 52°，实际 0°）', () => {
  assert.equal(yawDrift(52, 0).ok, false);
  assert.ok(Math.abs(yawDrift(52, 0).drift + 52) < 1e-9);
  assert.equal(yawDrift(0, 10).ok, true);
  assert.equal(yawDrift(359, 1).ok, true);
  assert.equal(yawDrift(NaN, 1).drift, null);
});

test('参数默认值和架构文档一致（改这些数就是改物理，必须成对改测试）', () => {
  assert.equal(STATE_DEFAULTS.alphaBrg, 0.35);
  assert.equal(STATE_DEFAULTS.alphaRange, 0.3);
  assert.equal(STATE_DEFAULTS.maxAgeMs, 600);
  assert.equal(SERVO_DEFAULTS.deadbandDeg, 1.5);
  assert.equal(SERVO_DEFAULTS.maxTurnDegPerSec, 120);
  assert.equal(SERVO_DEFAULTS.stopRangeM, 3.3);
  assert.equal(SERVO_DEFAULTS.attackCooldownMs, 650);
  assert.equal(SERVO_DEFAULTS.attackRangeM, 2.9);
  assert.equal(SERVO_DEFAULTS.keepMinRangeM, 2.0);
});
