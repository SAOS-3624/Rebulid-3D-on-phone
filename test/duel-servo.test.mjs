/**
 * duel-servo.test.mjs — **内环跑起来**（假驱动 + 假模型，不连服）。
 *
 * 这一条测的不是数学（那是 `servo.test.mjs`），是**循环本身**：
 * 生产者/消费者有没有互相拖死、发包是不是非阻塞、攻击间隔是不是真的有 650 ms、
 * 目标消失会不会收工。
 *
 * 假驱动只把包记下来 —— 真驱动那 4 个原语已经由 `test/drivers-mcctp.test.mjs` 钉过
 * "只发 1 包、不等"了。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createState } from '../packages/plan/servo/agent-state.mjs';
import { createServo } from '../packages/plan/servo/servo.mjs';
import { createSafety } from '../packages/plan/servo/safety.mjs';
import { runDuelServo } from '../packages/plan/servo/tasks/duel-servo.mjs';

const W = 480;
const H = 270;
const FX = 192;

/** 一个假环境：帧是空白，模型说"正前方 2.5 m 有个僵尸"（或者什么都没有） */
function makeEnv({ withMob = true, box = [200, 50, 260, 200] } = {}) {
  const sent = [];
  /** 测试可以中途翻这个开关（"先看见、再消失"） */
  const ctl = { withMob };
  const env = {
    user: 'ai',
    W,
    H,
    FX,
    yawBook: { yaw: 0 },
    grab: async () => ({ w: W, h: H, data: new Uint8Array(W * H * 3), channels: 3 }),
    posOf: async () => null,
    rc: async () => '',
    drv: {
      async run(action, args) {
        sent.push({ action, args, t: Date.now() });
        return { ok: true };
      },
    },
  };
  const detect = async () => (ctl.withMob
    ? { ok: true, boxes: [{ name: 'zombie', conf: 0.9, x0: box[0], y0: box[1], x1: box[2], y1: box[3] }], w: W, h: H }
    : { ok: true, boxes: [], w: W, h: H });
  return { env, detect, sent, ctl };
}

function run(o = {}) {
  const { env, detect, sent, ctl } = makeEnv(o);
  const state = createState({ now: () => Date.now() });
  const servo = createServo();
  const safety = createSafety();
  const events = [];
  const p = runDuelServo({
    env,
    detect,
    state,
    servo,
    safety,
    fx: FX,
    pickOpts: { conf: 0.2, confOther: 0.5, allMobs: false },
    cfg: {
      maxMs: o.maxMs ?? 1400,
      periodMs: o.periodMs ?? 20,
      selfEveryMs: 100000,
      neverSeenMs: o.neverSeenMs ?? 4000,
    },
    onEvent: (e) => events.push(e),
    onLog: () => {},
  });
  return { p, sent, events, state, servo, ctl };
}

test('内环跑得起来：有拍、有周期、挥击间隔 ≈650 ms', async () => {
  const { p, sent, events } = run({ maxMs: 1400 });
  const out = await p;
  assert.ok(out.stats.ticks >= 10, `只跑了 ${out.stats.ticks} 拍`);
  assert.ok(out.stats.frames >= 3, '生产者要一直在采帧');
  assert.ok(out.stats.periodP50 >= 10 && out.stats.periodP50 <= 80,
    `周期中位 ${out.stats.periodP50} ms —— 应该在 20~33 ms 这一带`);
  assert.ok(out.stats.attacks >= 2, `1.4 s 里只挥了 ${out.stats.attacks} 刀`);
  for (const g of out.stats.attackGaps) {
    assert.ok(g >= 600, `两刀之间只隔 ${g} ms —— 冷却 650 ms 没生效`);
  }
  assert.ok(events.some((e) => e.ev === 'start'));
  assert.ok(events.some((e) => e.ev === 'stop'));
});

test('攻击用脉冲（attackPulse），**不许**用阻塞的 attack {n}', async () => {
  const { p, sent } = run({ maxMs: 800 });
  await p;
  assert.ok(sent.some((s) => s.action === 'attackPulse'), '要发 attackPulse');
  assert.ok(!sent.some((s) => s.action === 'attack'), '内环里不许出现阻塞的 attack');
  assert.ok(!sent.some((s) => s.action === 'walk'), '内环里不许出现阻塞的 walk');
});

test('近身（2.5 m）不走，只挥', async () => {
  const { p, sent } = run({ maxMs: 800 });
  await p;
  const holds = sent.filter((s) => s.action === 'moveHold' && s.args.on);
  assert.equal(holds.length, 0, '3 m 内不该前压（HIT_RANGE 2.5 + 0.5 余量）');
});

test('看见之后再消失（连续 3 帧没框到）⇒ target-gone 收工，不是等超时', async () => {
  const { p, events, ctl } = run({ maxMs: 4000 });
  await new Promise((r) => setTimeout(r, 400));
  ctl.withMob = false;              // 打到一半目标没了
  const out = await p;
  assert.equal(out.reason, 'target-gone');
  assert.equal(out.ok, true);
  assert.ok(out.wallMs < 3000, `用了 ${out.wallMs} ms —— 应该几帧就收工`);
  assert.ok(events.some((e) => e.ev === 'stop' && e.reason === 'target-gone'));
});

test('**一帧都没看见** ⇒ no-target（不是 target-gone）', async () => {
  const { p } = run({ withMob: false, maxMs: 4000, neverSeenMs: 800 });
  const out = await p;
  assert.equal(out.reason, 'no-target', '从来没看见 ≠ 目标没了');
  assert.equal(out.ok, false);
  assert.ok(out.wallMs >= 700 && out.wallMs < 2500);
});

test('远处（8 m）会前压 + 疾跑', async () => {
  // 框高 47 px ⇒ 1.95*192/47 ≈ 8 m
  const { p, sent } = run({ maxMs: 500, box: [225, 60, 240, 107] });
  await p;
  assert.ok(sent.some((s) => s.action === 'moveHold' && s.args.on), '8 m 要往前走');
  assert.ok(sent.some((s) => s.action === 'sprint' && s.args.state === 'start'), '8 m 要疾跑');
});
