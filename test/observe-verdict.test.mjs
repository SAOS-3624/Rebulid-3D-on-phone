import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EXPECT, inventoryDelta, joinActionStates, judge, maxDisplacement, maxStuck,
} from '../packages/bench/verdict.mjs';

const T0 = Date.parse('2026-12-04T07:00:00.000Z');
const at = (ms) => new Date(T0 + ms).toISOString();

/** 造一拍观测（默认：站着不动、准星对着 8 m 外的树、背包空） */
function st(i, over = {}) {
  return {
    ok: true,
    t: T0 + i * 1000,
    at: at(i * 1000),
    pos: over.pos ?? [0.5, 100, 2.5],
    yaw: 180,
    pitch: 0,
    hp: 20,
    food: 18,
    hand: null,
    aim: 8,
    aimKind: 'log',
    aimReachable: false,
    inv: { oak_log: 0 },
    moved: 0,
    turned: 0,
    stuck: i,
    ...over,
  };
}

const act = (ms, over = {}) => ({
  at: at(ms),
  action: 'chopNearest',
  ok: true,
  simulated: false,
  decidedBy: 'llm',
  vision: true,
  ...over,
});

/** 造 N 拍 */
const states = (n, over) => Array.from({ length: n }, (_, i) => st(i, typeof over === 'function' ? over(i) : over));

test('verdict：12-04 那个 bug —— 在 8 m 外白按左键，必须判 aim_far 而不是"卡住"', () => {
  const run = {
    states: states(20),
    events: Array.from({ length: 5 }, (_, i) => ({ seq: i + 1, at: at(i * 1000), action: 'idle_wake' })),
    actions: [act(5000), act(8000), act(11000)],
  };
  const v = judge(run);
  assert.equal(v.pass, false);
  assert.equal(v.numbers.unreachableChops, 3);
  assert.equal(v.numbers.maxAimAtChop, 8);
  assert.equal(v.attribute.code, 'aim_far', '归因必须是"够不着"—— 报成卡住就会让人去查碰撞，白绕十几分钟');
  assert.match(v.attribute.text, /4\.5/);
});

test('verdict：准星对着天空还动手 ⇒ not_aligned', () => {
  const run = {
    states: states(12, { aim: null, aimKind: 'air', aimReachable: false, stuck: 0 }),
    events: [],
    actions: [act(5000)],
  };
  const v = judge(run);
  assert.equal(v.numbers.skyChops, 1);
  assert.equal(v.attribute.code, 'not_aligned');
});

test('verdict：观测全是 no_player ⇒ 直说"观测没接上"，别拿后面的数字骗人', () => {
  const run = {
    states: Array.from({ length: 8 }, (_, i) => ({ ok: false, t: T0 + i * 1000, at: at(i * 1000), reason: 'no_player' })),
    events: [],
    actions: [act(3000)],
  };
  const v = judge(run);
  assert.equal(v.pass, false);
  assert.equal(v.numbers.okStates, 0);
  assert.equal(v.attribute.code, 'no_observation');
  assert.match(v.attribute.text, /名字|实体/);
});

test('verdict：走路场景里一直没动 ⇒ stuck（位移真值不达标 + 连续 19 拍 Δ=0）', () => {
  const run = {
    states: states(20),
    events: [],
    actions: [{ at: at(3000), action: 'walk', ok: true, simulated: false, decidedBy: 'llm', vision: true }],
  };
  const v = judge(run, { expect: EXPECT.walk });
  assert.equal(v.pass, false);
  assert.equal(v.numbers.movedMax, 0);
  assert.equal(v.attribute.code, 'stuck');
});

test('verdict：真砍到了（背包 +1）且全程对准 ⇒ PASS', () => {
  const run = {
    states: states(15, (i) => ({
      aim: 3, aimKind: 'log', aimReachable: true, stuck: 0,
      inv: { oak_log: i >= 10 ? 1 : 0 },
    })),
    events: [{ seq: 1, at: at(0), action: 'idle_wake' }],
    actions: [act(9000, { ok: true, detail: '砍下 4 格' })],
  };
  const v = judge(run);
  assert.equal(v.pass, true);
  assert.equal(v.attribute.code, 'ok');
  assert.equal(v.numbers.invDelta, 1);
});

test('verdict：目标达成但中间白按过一次 ⇒ PASS + ⚠️（ok_with_waste，不是 FAIL）', () => {
  /**
   * 2026-12-04 真机就是这个形状：木头拿到了 7 个，但最后一次 chopNearest
   * 在 6 m 外空按了 7 秒才被时间上限掐掉。报 FAIL 会把"成了"藏掉，
   * 报干净的 ok 又会把浪费藏掉 —— 所以单独一档。
   */
  const run = {
    states: states(20, (i) => ({
      // 第 12~16 秒那几拍它退到 6 m 外了（真机里是"走近不够又退开"）
      aim: i >= 12 && i <= 16 ? 6 : 3,
      aimKind: 'log',
      aimReachable: !(i >= 12 && i <= 16),
      stuck: 0,
      inv: { oak_log: i >= 12 ? 7 : 0 },
    })),
    events: [],
    actions: [act(4000, { elapsedMs: 2000 }), act(16000, { elapsedMs: 8000 })],
  };
  const v = judge(run);
  assert.equal(v.pass, true, '目标达成了就是 PASS');
  assert.equal(v.warned.length, 1);
  assert.equal(v.attribute.code, 'ok_with_waste');
  assert.match(v.attribute.text, /浪费/);
});

test('verdict：`at` 是动作**结束**时刻 —— 配对窗口必须往前推 elapsedMs', () => {
  /**
   * 这条钉住一个真机踩过的坑：动作结束才写日志，所以 [at, at+elapsed] 是"之后"。
   * 用错的窗口会把 4 次全部命中的砍树记成"4 次对着空气"。
   */
  const statesAt = [st(0, { aim: 8 }), st(4, { aim: 3 }), st(9, { aim: 3 }), st(20, { aim: 0 })];
  const [j] = joinActionStates([act(10000, { elapsedMs: 8000 })], statesAt);
  assert.equal(j.before.aim, 8, '开始前：还没走近（8 m）');
  assert.equal(j.during.aim, 3, '进行中最后一拍：已经在树跟前（3 m）');
  assert.equal(j.state.aim, 3);
});

test('verdict：动作全失败 ⇒ action_failed，并点出最多的那个原因', () => {
  const run = {
    states: states(15, { aim: 3, aimKind: 'log', aimReachable: true, stuck: 0 }),
    events: [],
    actions: [
      act(3000, { ok: false, reason: 'not_connected', detail: 'mod 没连上' }),
      act(6000, { ok: false, reason: 'not_connected', detail: 'mod 没连上' }),
      act(9000, { ok: false, reason: 'capability_disabled', detail: '没开 destroyBlocks' }),
    ],
  };
  const v = judge(run);
  assert.equal(v.pass, false);
  assert.equal(v.attribute.code, 'action_failed');
  assert.match(v.attribute.text, /not_connected/);
});

test('verdict：动作"成功"但背包没变 ⇒ no_effect，不许当成做成', () => {
  const run = {
    states: states(15, { aim: 3, aimKind: 'log', aimReachable: true, stuck: 0 }),
    events: [],
    actions: [act(9000, { ok: true, detail: '砍下 4 格（自述）' })],
  };
  const v = judge(run);
  assert.equal(v.pass, false);
  assert.equal(v.numbers.invDelta, 0);
  assert.equal(v.attribute.code, 'no_effect');
});

test('verdict：动作和观测按时间对上，超出 3 秒就不硬配', () => {
  const statesAt = [st(0, { aim: 2 }), st(10, { aim: 9 })];
  const near = joinActionStates([act(12000)], statesAt);
  assert.equal(near[0].state.aim, 9, '取动作前最近的一拍');
  const far = joinActionStates([act(60000)], statesAt);
  assert.equal(far[0].state, null, '差 50 秒就不是"当时的处境"了');
});

test('verdict：位移用"离起点最远"，来回晃不算走了很远', () => {
  const run = {
    states: [
      st(0, { pos: [0, 100, 0] }),
      st(1, { pos: [0, 100, 4] }),
      st(2, { pos: [0, 100, 0] }),
    ],
  };
  assert.equal(maxDisplacement(run.states), 4);
  assert.equal(maxStuck(run.states), 2);
  assert.equal(maxDisplacement([]), 0);
  assert.equal(inventoryDelta(run.states, 'oak_log'), 0);
  assert.equal(inventoryDelta([], 'oak_log'), null, '读不到就是 null，不是 0');
});

test('verdict：观测读不到准星（aimUnknown）不算"对着空气"', () => {
  /**
   * RCON 超时会让 `aim` 也是 null。它和"准星对着天空"在数据上长一样，
   * 但归因完全不同：一个是网络抖，一个是真没对准。`aimUnknown` 就是用来分开的。
   */
  const run = {
    states: states(12, {
      aim: null, aimKind: 'unknown', aimUnknown: true, stuck: 0,
      inv: { oak_log: 0 },
    }),
    events: [],
    actions: [act(5000, { ok: true })],
  };
  const v = judge(run);
  assert.equal(v.numbers.skyChops, 0);
  assert.notEqual(v.attribute.code, 'not_aligned');
});

test('verdict：判据列表每种 id 都只出现一次（报告可以照着念）', () => {
  const v = judge({ states: states(12), events: [], actions: [] });
  const ids = v.checks.map((c) => c.id);
  // chop 场景**不判**流畅度：挖树的时候站着不动是正常的，只把数字显示出来
  assert.deepEqual(ids, ['observed', 'arena', 'effect', 'reach', 'align', 'stuck', 'act', 'blind']);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(v.numbers.movingFrac != null, '数字还是要给的');

  const w = judge({ states: states(12), events: [], actions: [] }, { expect: EXPECT.walk });
  assert.ok(w.checks.some((c) => c.id === 'flow'), 'walk 是纯移动场景，要判流畅度');
});

test('verdict：流畅度 —— 一直站着不动就是 ⚠️（walk 场景要求一半时间在动）', () => {
  /**
   * 2026-12-04 真机：一轮 75 秒只有 6% 的采样在动、最长连续静止 42 拍。
   * 这条判据就是把"走走停停"变成一个能量出来的数。
   */
  const still = {
    states: states(20, { moved: 0, pos: [0, 100, 0], stuck: 0 }),
    events: [],
    actions: [{ at: at(3000), action: 'walk', ok: true, simulated: false, decidedBy: 'llm', vision: true }],
  };
  const a = judge(still, { expect: { ...EXPECT.walk, effect: { kind: 'none' } } });
  const flow = a.checks.find((c) => c.id === 'flow');
  assert.equal(flow.ok, false);
  assert.equal(a.numbers.movingFrac, 0);
  assert.equal(a.numbers.maxStillTicks, 20);

  const moving = {
    states: states(20, (i) => ({ moved: 0.4, pos: [0, 100, i * 0.4], stuck: 0 })),
    events: [],
    actions: [{ at: at(3000), action: 'walk', ok: true, simulated: false, decidedBy: 'llm', vision: true }],
  };
  const b = judge(moving, { expect: { ...EXPECT.walk, effect: { kind: 'none' } } });
  const flow2 = b.checks.find((c) => c.id === 'flow');
  assert.equal(flow2.ok, true);
  assert.equal(b.numbers.movingFrac, 1);
});

test('verdict：跑出考场（掉下台子/被 tp 走）⇒ left_arena，这一轮成败都不算数', () => {
  /**
   * 2026-12-04 第二轮真机：7×7 地板外面是半空，AI 走出去掉到 y=71，走了 66 m，
   * 砍的是野外随机一棵树。这种轮次里"木头 +7"是个陷阱 —— 必须直接判不算数。
   */
  const run = {
    states: states(20, (i) => ({ pos: [0, 100 - i * 1.5, i * 3.5], inv: { oak_log: i >= 12 ? 7 : 0 } })),
    events: [],
    actions: [act(9000, { ok: true })],
  };
  const v = judge(run);
  assert.equal(v.pass, false);
  assert.equal(v.numbers.movedMax > 15, true);
  assert.equal(v.attribute.code, 'left_arena');
  assert.match(v.attribute.text, /不算数/);
});
