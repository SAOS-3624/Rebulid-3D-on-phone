/**
 * act-discrete.test.mjs — **离散动作适配层**的保命测试（不连服）。
 *
 * 这一层是"纯视觉"和 `combat.fight` 之间的翻译器，也是最容易被"顺手改好"改坏的地方：
 * 步长、近身额度、跳坎记账，每一条都有实测数字撑着。
 *
 * 这里只钉四条**改了就会出人命**的：
 * 1. 2.6~3.3 m 这一段**不走**（等它自己过来，迎上去必空）
 * 2. 近身一次最多 3 m（方位被带偏时 3 m 是能兜住的量）
 * 3. 跟踪在手 ⇒ 一次只挥一刀（4 连挥 = 2.6 s 盲挥）
 * 4. `goto` 走完要告诉感知"画面尺度变了"（否则跟踪器搜索窗口不够）
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createDiscreteAct } from '../packages/plan/servo/act-discrete.mjs';

function makeAct(o = {}) {
  const calls = [];
  const flags = { scale: 0, walked: 0, turn: 0, closeEnter: 0 };
  const drv = {
    async run(action, args) {
      calls.push({ action, args });
      if (action === 'attack') return { ok: true, hits: args.n ?? 1 };
      return { ok: true };
    },
  };
  const sense = {
    lastRange: 8,
    closeMode: false,
    tracker: null,
    lastScan: null,
    lastScanYaw: null,
    pitchTarget: 0,
    cycleNow: 3,
    scaleChanged() { flags.scale += 1; },
    noteWalked() { flags.walked += 1; },
    noteTurn(d) { flags.turn += d; },
    ...o.sense,
  };
  const act = createDiscreteAct({
    drv,
    yawBook: { yaw: 0 },
    turnTo: async (abs) => { calls.push({ action: 'turnTo', abs }); return { ok: true }; },
    sense,
    metrics: { firstAttackAt: null, falseTargets: 0 },
    rc: async () => '',
    posOf: async () => null,
    parseRotation: () => null,
    user: 'ai',
    cfg: { hitRange: 2.5, fx: 500, ...o.cfg },
  });
  return { act, calls, flags, sense, drv };
}

const walks = (calls) => calls.filter((c) => c.action === 'walk');

test('远距离：先转头，再走 ≤1.2 m', async () => {
  const { act, calls, flags } = makeAct();
  await act.driver.run('look', { yaw: 40 });
  assert.ok(calls.some((c) => c.action === 'turnTo' && c.abs === 40), '要转到目标方位');

  const g = await act.driver.run('goto', { x: 0, y: 0, z: 0 });
  assert.equal(g.ok, true);
  const w = walks(calls);
  assert.equal(w.length, 1);
  assert.ok(w[0].args.m > 0 && w[0].args.m <= 1.2, `步长 ${w[0].args.m} 必须 ≤1.2`);
  assert.equal(flags.walked, 1, '走完要告诉感知"刚走过"（差分要等画面静）');
  assert.ok(flags.scale >= 1, '走完尺度会变 40%+，必须放宽跟踪器的搜索');
});

test('2.6~3.3 m：**不走**（僵尸自己会冲过来，迎上去必空）', async () => {
  const { act, sense } = makeAct();
  sense.lastRange = 3.0;
  const g = await act.driver.run('goto', {});
  assert.equal(g.skipped, true);
  assert.equal(g.step, 0);
});

test('近身：只许朝目标 ≤0.8 m，且一次近身最多 3 m', async () => {
  const { act, sense, calls } = makeAct({ sense: { closeMode: true, lastRange: 6 } });
  // 6 m ⇒ min(0.8, 6-3.4)=0.8
  let g = await act.driver.run('goto', {});
  assert.ok(g.step > 0 && g.step <= 0.8, `近身步长 ${g.step} 必须 ≤0.8`);
  // 一路走到额度用完
  sense.lastRange = 6;
  for (let i = 0; i < 6; i += 1) await act.driver.run('goto', {});
  const total = walks(calls).reduce((a, c) => a + c.args.m, 0);
  /**
   * ⚠️ 额度是按"走**之前**"判的（`if (closeWalk >= 3.0) return 0`），所以最后那一小步
   * 会溢出到 3.2 m。这是**原行为**（2026-12-03 定下的），M0 纯搬家期间不修，
   * M3 伺服化时一起收掉。这里只卡"不许无限制地走"。
   */
  assert.ok(total <= 3.2 + 1e-6, `一次近身走了 ${total} m，离 3 m 额度溢太多`);
  g = await act.driver.run('goto', {});
  assert.equal(g.skipped, true, '额度用完之后只转、只挥，不再走');
});

test('刚进近身：3 m 额度要重置（否则上一场的账会带到下一场）', async () => {
  const { act, sense, calls } = makeAct({ sense: { closeMode: true, lastRange: 6 } });
  for (let i = 0; i < 6; i += 1) await act.driver.run('goto', {});
  assert.ok(walks(calls).length > 0);
  act.onCloseEnter();
  const g = await act.driver.run('goto', {});
  assert.ok(g.step > 0, '重置之后应该又能走');
});

test('跟踪在手 ⇒ 一次只挥一刀；没有跟踪 ⇒ 4 连挥', async () => {
  const a = makeAct({ sense: { tracker: { hits: 3 }, lastRange: 2.0, closeMode: true } });
  await a.act.driver.run('attack', { n: 4 });
  const n1 = a.calls.filter((c) => c.action === 'attack').map((c) => c.args.n);
  assert.equal(n1.at(-1), 1, '跟踪时"一下一挥、挥完重瞄"');

  const b = makeAct({ sense: { tracker: null, lastRange: 2.0, closeMode: true } });
  await b.act.driver.run('attack', { n: 4 });
  const n2 = b.calls.filter((c) => c.action === 'attack').map((c) => c.args.n);
  assert.equal(n2.at(-1), 4, '没有跟踪就只能盲挥，一下挥够');
});

test('挥完要放宽尺度（击退 1.5 格 ⇒ 尺度骤变）', async () => {
  const { act, flags } = makeAct({ sense: { lastRange: 2.0, closeMode: true } });
  await act.driver.run('attack', { n: 1 });
  assert.ok(flags.scale >= 1);
});

test('只认 look / goto / attack / wait，别的动作明确拒绝', async () => {
  const { act } = makeAct();
  const r = await act.driver.run('mine', {});
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unsupported');
});
