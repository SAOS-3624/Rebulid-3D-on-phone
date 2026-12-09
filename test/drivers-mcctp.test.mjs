/**
 * drivers-mcctp.test.mjs — mcctp 驱动（**只写不读**）的契约测试。
 *
 * 这个驱动现在没有任何状态反馈，所以测的不是"走对没有"，而是：
 * 1. 换算是对的（米 → 毫秒、度 → relative）
 * 2. 松手是可靠的（任何路径结束都得 stop）
 * 3. **它真的读不到世界**（status 里没有位置/血/附近 —— 这是纯视觉的底线）
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createDriver, holdMsFor, portFromConfig, SPEED, SUPPORTED_ACTIONS,
} from '../apps/mc-now/drivers/mcctp/index.js';

/** 只会记消息的假 socket：这个驱动不需要任何回包。 */
function fakeSocket() {
  const listeners = { message: [], open: [], close: [], error: [] };
  const sent = [];
  let isOpen = false;
  return {
    sent,
    addEventListener(type, fn) {
      (listeners[type] ??= []).push(fn);
      if (type === 'open' && isOpen) queueMicrotask(() => fn({}));
    },
    send(str) { sent.push(JSON.parse(str)); },
    close() { isOpen = false; for (const fn of listeners.close) fn({}); },
    open() { isOpen = true; for (const fn of listeners.open) fn({}); },
  };
}

function setup(opts = {}) {
  const s = fakeSocket();
  const keys = [];
  s.open();
  const d = createDriver({
    wsFactory: () => s,
    connectTimeoutMs: 300,
    pressKey: (k) => { keys.push(k); return true; },
    dir: 'D:\\definitely\\not\\here',
    ...opts,
  });
  return { s, d, keys };
}

const actions = (s) => s.sent.map((m) => m.action);
const lastMove = (s) => [...s.sent].reverse().find((m) => m.action === 'move');

// ---------------------------------------------------------------- 换算

test('holdMsFor：走 3 米 ≈ 695ms（4.317 m/s）', () => {
  assert.equal(holdMsFor(3), Math.round((3 / SPEED.walk) * 1000));
  assert.ok(Math.abs(holdMsFor(3) - 695) <= 2, `实际 ${holdMsFor(3)}`);
});

test('holdMsFor：疾跑更快、潜行更慢；负数按绝对值', () => {
  assert.ok(holdMsFor(3, { sprint: true }) < holdMsFor(3));
  assert.ok(holdMsFor(3, { sneak: true }) > holdMsFor(3) * 3);
  assert.equal(holdMsFor(-3), holdMsFor(3));
  assert.equal(holdMsFor(0), 0);
});

// ---------------------------------------------------------------- 契约

test('能力里只有 input —— 没有 world，目录里"要世界"的动作自动隐藏', () => {
  const { d } = setup();
  assert.deepEqual(d.capabilities, ['input']);
  assert.ok(!d.capabilities.includes('world'));
});

test('list() 里没有 come / follow / goto / mine（它们要读世界）', () => {
  const { d } = setup();
  const list = d.list();
  for (const a of ['come', 'follow', 'goto', 'mine']) {
    assert.ok(!list.includes(a), `${a} 不该出现`);
  }
  assert.ok(list.includes('walk'));
  assert.ok(list.includes('respawn'));
});

test('status() 里没有任何世界状态（纯视觉的底线）', async () => {
  const { d } = setup();
  await d.init();
  const s = await d.status();
  assert.equal(s.ok, true);
  assert.equal(s.connected, true);
  for (const k of ['position', 'health', 'food', 'yaw', 'pitch', 'nearby', 'cursor', 'inventory', 'screen']) {
    assert.equal(s[k], undefined, `status 里不该有 ${k}`);
  }
});

test('portFromConfig：文件不在就 null（不猜端口）', () => {
  assert.equal(portFromConfig('D:\\definitely\\not\\here'), null);
});

// ---------------------------------------------------------------- 动作

/**
 * **转视角必须是分步的**。
 *
 * 2026-11-29 用户反馈："它的转头好像不是连续的，是直接跳过去的，这样没有画面连续性，
 * 根本看不懂空间结构，没有三维感知。"
 *
 * 根因：`look {yaw:60, relative:true}` 一条命令就把朝向改了 —— 抓帧管线 10~12fps，
 * 中间**一帧都采不到**，模型只拿到"转之前"和"转之后"两张不相干的图。
 *
 * 所以这里断言的不是"发了什么角度"，而是**发了多少条** —— 条数就是中间帧的素材。
 */
test('turn：分多步发 relative look（为了抓得到中间帧），总和等于目标角度', async () => {
  const { s, d } = setup();
  await d.init();
  const r = await d.run('turn', { deg: 60 });
  assert.equal(r.ok, true, JSON.stringify(r));
  const looks = s.sent.filter((m) => m.action === 'look');
  assert.ok(looks.length >= 4, `只发了 ${looks.length} 条 look —— 太少，抓不到中间帧`);
  for (const l of looks) {
    assert.equal(l.params.relative, true, '必须是相对角度（AI 不知道自己在几度）');
    assert.equal(l.params.pitch, 0, 'turn 只改水平朝向');
  }
  const sum = looks.reduce((a, l) => a + l.params.yaw, 0);
  assert.ok(Math.abs(sum - 60) < 0.5, `各步之和 ${sum.toFixed(2)}°，应该是 60°`);
});

test('look：正=抬头，所以发的是负 pitch，同样分步', async () => {
  const { s, d } = setup();
  await d.init();
  await d.run('look', { deg: 30 });
  const looks = s.sent.filter((m) => m.action === 'look');
  assert.ok(looks.length >= 3, `只发了 ${looks.length} 条 look`);
  for (const l of looks) assert.equal(l.params.yaw, 0);
  const sum = looks.reduce((a, l) => a + l.params.pitch, 0);
  assert.ok(Math.abs(sum - (-30)) < 0.5, `各步 pitch 之和 ${sum.toFixed(2)}°，应该是 -30°`);
});

test('walk：按住 W 到时间就松手，时长对得上', async () => {
  const { s, d } = setup();
  await d.init();
  const t0 = Date.now();
  const r = await d.run('walk', { m: 1, sprint: false });
  const ms = Date.now() - t0;
  assert.equal(r.ok, true, JSON.stringify(r));
  const want = holdMsFor(1);
  assert.ok(ms >= want - 30 && ms < want + 250, `真实 ${ms}ms，期望约 ${want}ms`);
  assert.equal(s.sent[0].action, 'move');
  assert.deepEqual(s.sent[0].params, { direction: 'forward', state: 'start' });
  assert.deepEqual(lastMove(s).params, { direction: 'forward', state: 'stop' });
});

test('walk 负数：走 backward，不是负的 forward', async () => {
  const { s, d } = setup();
  await d.init();
  await d.run('walk', { m: -1, sprint: false });
  assert.equal(s.sent[0].params.direction, 'backward');
});

test('walk 撞墙也不会报错 —— 它不知道撞墙（这就是开环的代价）', async () => {
  const { s, d } = setup();
  await d.init();
  const r = await d.run('walk', { m: 1, sprint: false });
  assert.equal(r.ok, true);
  assert.ok(!/blocked|stuck/.test(JSON.stringify(r)));
  assert.equal(lastMove(s).params.state, 'stop');
});

test('strafe：正=右，负=左', async () => {
  const { s, d } = setup();
  await d.init();
  await d.run('strafe', { m: 1 });
  assert.equal(s.sent[0].params.direction, 'right');
  s.sent.length = 0;
  await d.run('strafe', { m: -1 });
  assert.equal(s.sent[0].params.direction, 'left');
});

test('jump：跳 n 下就发 n 次', async () => {
  const { s, d } = setup();
  await d.init();
  const r = await d.run('jump', { n: 3 });
  assert.equal(r.ok, true);
  assert.equal(actions(s).filter((a) => a === 'jump').length, 3);
});

test('dig：按住左键 —— 只发一次 start + 一次 stop，不再补脉冲', async () => {
  const { s, d } = setup();
  await d.init();
  const r = await d.run('dig', { n: 1, sec: 0.4 });
  assert.equal(r.ok, true);
  const atk = s.sent.filter((m) => m.action === 'attack');
  assert.deepEqual(
    atk.map((m) => m.params?.state), ['start', 'stop'],
    '必须"按下 → 松开"各一次；2026-12-04 实测：补脉冲（按 3 tick 就松）永远挖不穿，'
      + ' 因为 MC 一松手就把挖掘进度清零',
  );
});

test('respawn：tab 移焦点 + enter 按下去（固定键序列，不读任何数据）', async () => {
  const { d, keys } = setup();
  await d.init();
  const r = await d.run('respawn', {});
  assert.equal(r.ok, true);
  assert.deepEqual(keys, ['tab', 'enter']);
});

test('say 走 send_chat', async () => {
  const { s, d } = setup();
  await d.init();
  await d.run('say', { text: '我在这儿' });
  assert.deepEqual(s.sent.at(-1), { action: 'send_chat', params: { message: '我在这儿' } });
});

test('cancel 把四个方向全松开（幂等，不需要知道按着什么）', async () => {
  const { s, d } = setup();
  await d.init();
  d.cancel();
  const stops = s.sent.filter((m) => m.action === 'move' && m.params.state === 'stop');
  assert.equal(stops.length, 4);
  assert.deepEqual(stops.map((m) => m.params.direction).sort(), ['backward', 'forward', 'left', 'right']);
});

test('不支持的动作直接拒绝，不发包', async () => {
  const { s, d } = setup();
  await d.init();
  for (const a of ['come', 'follow', 'goto', 'mine']) {
    const r = await d.run(a, {});
    assert.equal(r.ok, false, `${a} 应该被拒`);
    assert.equal(r.reason, 'unsupported');
  }
  assert.equal(s.sent.length, 0);
});

test('pause 期间不许偷偷动', async () => {
  const { s, d } = setup();
  await d.init();
  d.pause(); // pause 自己会松一遍手，所以先记下当前条数
  const before = s.sent.length;
  const r = await d.run('walk', { m: 1 });
  assert.equal(r.reason, 'paused');
  assert.equal(s.sent.length, before, '暂停期间还发了动作');
  d.resume();
  const r2 = await d.run('wait', { sec: 0.1 });
  assert.equal(r2.ok, true);
});

test('收到的消息全部丢掉（哪怕对方推了 game_state）', async () => {
  const s = fakeSocket();
  const msgListeners = [];
  s.addEventListener = ((orig) => (type, fn) => {
    if (type === 'message') msgListeners.push(fn);
    orig(type, fn);
  })(s.addEventListener.bind(s));
  const d = createDriver({
    wsFactory: () => s, connectTimeoutMs: 300, pressKey: () => true, dir: 'D:\\nope',
  });
  s.open();
  await d.init();
  // 手动塞一条"状态"进去，驱动里不该有任何字段被写
  for (const fn of msgListeners) {
    fn({ data: JSON.stringify({ type: 'game_state', playerState: { health: 3, x: 999 } }) });
  }
  const st = await d.status();
  assert.equal(st.health, undefined);
  assert.ok(!('position' in st));
});

test('SUPPORTED_ACTIONS 全都能跑（没有漏实现的）', async () => {
  const { d } = setup();
  await d.init();
  /** 内环原语有必填参数（不许猜"按哪个键"），单独给一份 */
  const ARGS = {
    moveHold: { dir: 'forward', on: false },
    attackPulse: {},
    aim: { dyaw: 1 },
    face: { yaw: 0 },
    digHold: { on: false },
  };
  for (const a of SUPPORTED_ACTIONS) {
    const r = await d.run(a, ARGS[a] ?? {
      deg: 1, m: 0.01, n: 1, sec: 0.02, text: 'x', slot: 1,
    });
    assert.notEqual(r.reason, 'unsupported', `${a} 没实现`);
    assert.equal(r.ok, true, `${a} 失败：${r.detail}`);
  }
});

// ---------------------------------------------------------------- §14.9 取消

const sleepMs = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

test('dig：signal abort 之后 600ms 内停下，且松手（stop）', async () => {
  const { s, d } = setup();
  await d.init();
  const ac = new AbortController();
  const p = d.run('dig', { n: 10, sec: 2 }, { signal: ac.signal }); // 原本要按 20 秒
  await sleepMs(120);
  ac.abort();
  const t0 = Date.now();
  const r = await p;
  const ms = Date.now() - t0;
  assert.equal(r.ok, false, '被取消的 dig 不许报成功');
  assert.equal(r.reason, 'cancelled');
  assert.ok(ms <= 600, `取消后 ${ms}ms 才返回（驱动每循环 ≤80ms 查一次，应该 <600）`);
  const atk = s.sent.filter((m) => m.action === 'attack');
  assert.equal(atk.at(-1)?.params?.state, 'stop', '取消之后必须松手（否则永远举着镐）');
  const before = atk.length;
  await sleepMs(300);
  const after = s.sent.filter((m) => m.action === 'attack').length;
  assert.equal(after, before, '取消之后还在发 attack（stop 停不下 dig 就是这个 bug）');
});

test('cancel() 真的能停下正在跑的 dig（不是只松手）', async () => {
  const { s, d } = setup();
  await d.init();
  const p = d.run('dig', { n: 16, sec: 5 }, {}); // 80 秒
  await sleepMs(120);
  d.cancel();
  const r = await p;
  assert.equal(r.reason, 'cancelled');
  assert.ok(actions(s).includes('move'), 'cancel 还要松手');
});

test('walk 被取消：按住的时间到一半就松手，并且报 cancelled', async () => {
  const { s, d } = setup();
  await d.init();
  const ac = new AbortController();
  const p = d.run('walk', { m: 20 }, { signal: ac.signal }); // 约 4.6 秒
  await sleepMs(150);
  ac.abort();
  const r = await p;
  assert.equal(r.reason, 'cancelled');
  const stops = s.sent.filter((m) => m.action === 'move' && m.params.direction === 'forward' && m.params.state === 'stop');
  // hold() 收尾发一次、releaseAll() 再发一次 —— 都发 stop 是幂等的，这里只要求"至少发过"
  assert.ok(stops.length >= 1, '被取消也必须把 W 松开，否则人一直往前走');
});

test('say 抛错时**不许** releaseAll —— 正在走的动作不能被它按停', async () => {
  const { s, d } = setup();
  await d.init();
  const walkP = d.run('walk', { m: 3 }, {}); // 695ms
  await sleepMs(60);
  // String(args.text) 会走 toString —— 用它制造一次真的异常，走 run() 的 catch
  const boom = { toString() { throw new Error('boom'); } };
  const r = await d.run('say', { text: boom }, {});
  assert.equal(r.ok, false, 'say 应该失败');
  const stopsEarly = s.sent.filter(
    (m) => m.action === 'move' && m.params.direction === 'forward' && m.params.state === 'stop',
  ).length;
  assert.equal(stopsEarly, 0, 'say 失败把正在走的动作按停了（releaseAll 泄漏）');
  const wr = await walkP;
  assert.equal(wr.ok, true, 'walk 应该正常走完');
});

// ---------------------------------------------------------------- dry-run 的铁律

test('dry-run 时一个包都不发（这是"演练"唯一诚实的定义）', async () => {
  const { s, d } = setup();
  await d.init();
  const before = s.sent.length;
  // 所有会按键的动作都来一遍，包括 stop（刹车也不该发）
  for (const [id, args] of [
    ['walk', { m: 3 }], ['dig', { n: 2 }], ['attack', { n: 2 }],
    ['jump', { n: 2 }], ['turn', { deg: 45 }], ['say', { text: 'hi' }], ['respawn', {}],
  ]) {
    const r = await d.run(id, args, { dryRun: true });
    assert.equal(r.ok, true, `${id} 在 dry-run 下应该"假装成功"`);
    assert.equal(r.dryRun, true, `${id} 必须标出来这是 dry-run`);
  }
  assert.equal(s.sent.length, before, `dry-run 却发了 ${s.sent.length - before} 个包`);
  assert.equal(d.injected, 0, 'dry-run 的注入计数必须是 0');
});

test('不给 dryRun 才是真发（默认不演练）', async () => {
  const { s, d } = setup();
  await d.init();
  const before = s.sent.length;
  await d.run('turn', { deg: 10 }, {});
  assert.ok(s.sent.length > before, '没有 dryRun 标记时必须真的发');
});

// ---------------------------------------------------------------- level（绝对俯仰）

test('level：发的是**绝对** pitch=0（relative:false），不是相对增量', async () => {
  const { s, d } = setup();
  await d.init();
  const r = await d.run('level', {});
  assert.equal(r.ok, true);
  const last = s.sent.filter((m) => m.action === 'look').at(-1);
  assert.deepEqual(last, { action: 'look', params: { yaw: 0, pitch: 0, relative: false } });
  assert.equal(last.params.relative, false,
    '必须是绝对 —— 相对的话 AI 不知道自己现在多少度，永远抬不平（实测过）');
});

test('level 在 SUPPORTED_ACTIONS 里（否则目录里看不见、选了会被拒）', () => {
  assert.ok(SUPPORTED_ACTIONS.includes('level'));
});

// ---------------------------------------------------------------- 混合按键（hop / swim）

test('hop：前进和跳跃必须**同时**发（先走会撞墙，先跳只原地跳）', async () => {
  const { s, d } = setup();
  await d.init();
  const r = await d.run('hop', { m: 2, n: 2 });
  assert.equal(r.ok, true);
  const sent = s.sent;
  const mv = sent.filter((x) => x.action === 'move');
  const jumps = sent.filter((x) => x.action === 'jump');
  assert.equal(mv[0].params.state, 'start', '第一件事是按住前进');
  assert.equal(mv.at(-1).params.state, 'stop', '最后要松手');
  assert.ok(jumps.length >= 2, `至少跳两下，实测 ${jumps.length}`);
  // 第一次跳必须发生在按住前进之后（否则是原地跳）
  const firstMoveIdx = sent.findIndex((x) => x.action === 'move' && x.params.state === 'start');
  const firstJumpIdx = sent.findIndex((x) => x.action === 'jump');
  assert.ok(firstJumpIdx > firstMoveIdx, '先按住前进再跳 —— 顺序反了就爬不上去');
});

test('swim：连按跳（空格）才浮得起来，一下没用', async () => {
  const { s, d } = setup();
  await d.init();
  const r = await d.run('swim', { sec: 1 });
  assert.equal(r.ok, true);
  const jumps = s.sent.filter((x) => x.action === 'jump').length;
  assert.ok(jumps >= 3, `1 秒里至少要按 3 次空格，实测 ${jumps}`);
});

test('swim forward：上浮时可选同时往前游，收尾要松手', async () => {
  const { s, d } = setup();
  await d.init();
  await d.run('swim', { sec: 0.6, forward: true });
  const mv = s.sent.filter((x) => x.action === 'move' && x.params.direction === 'forward');
  assert.equal(mv[0]?.params.state, 'start');
  assert.equal(mv.at(-1)?.params.state, 'stop');
});

test('jump：必须等落地再返回（否则末帧拍在半空，模型以为没跳成）', async () => {
  const { d } = setup();
  await d.init();
  const t0 = Date.now();
  const r = await d.run('jump', { n: 1 });
  const ms = Date.now() - t0;
  assert.equal(r.ok, true);
  // MC 一次跳跃滞空约 525ms，所以"跳一下"至少要 600ms 才拍得到地面
  assert.ok(ms >= 600, `跳一下只花了 ${ms}ms —— 滞空 525ms，等于在半空就截图了`);
});

// ---------------------------------------------------------------- 内环原语（M2）
//
// 四条判据：**只发 1 个包**、**不等**（< 5ms）、**口径一致**、**松手可达**。
// 这一组是"内环 25~30 Hz"能不能成立的地基 —— 任何一条里混进一个 sleep，
// 内环就退化成"看一眼走一步"。

test('moveHold：只发 1 个包，且立刻返回（内环不许等）', async () => {
  const { s, d } = setup();
  await d.init();
  const t0 = performance.now();
  const r = await d.run('moveHold', { dir: 'forward', on: true });
  const ms = performance.now() - t0;
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(s.sent.length, 1, `发了 ${s.sent.length} 个包，只要 1 个`);
  assert.deepEqual(s.sent[0], { action: 'move', params: { direction: 'forward', state: 'start' } });
  assert.ok(ms < 5, `moveHold 花了 ${ms.toFixed(1)}ms —— 有 sleep 就进不了内环`);
});

test('moveHold：漏了 dir 或 on 一律拒（不猜默认值 = 不许"一直往前走"）', async () => {
  const { s, d } = setup();
  await d.init();
  for (const args of [{}, { dir: 'forward' }, { on: true }, { dir: 'up', on: true }]) {
    const r = await d.run('moveHold', args);
    assert.equal(r.ok, false, `${JSON.stringify(args)} 应该被拒`);
    assert.equal(r.reason, 'bad_args');
  }
  assert.equal(s.sent.length, 0, '参数不对就不许发包');
});

test('attackPulse：只发 1 个 attack，不等冷却', async () => {
  const { s, d } = setup();
  await d.init();
  const t0 = performance.now();
  const r = await d.run('attackPulse', {});
  const ms = performance.now() - t0;
  assert.equal(r.ok, true);
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].action, 'attack');
  assert.ok(ms < 5, `attackPulse 花了 ${ms.toFixed(1)}ms —— 650ms 的节拍归调用方的计时器管`);
});

test('aim：相对、MC 口径（pitch 正 = 低头），一条包', async () => {
  const { s, d } = setup();
  await d.init();
  const r = await d.run('aim', { dyaw: -3.5, dpitch: 2 });
  assert.equal(r.ok, true);
  assert.equal(s.sent.length, 1);
  assert.deepEqual(s.sent[0], {
    action: 'look', params: { yaw: -3.5, pitch: 2, relative: true },
  });
});

test('aim 0°：不发包（死区里的抖动不该打到协议上）', async () => {
  const { s, d } = setup();
  await d.init();
  const r = await d.run('aim', { dyaw: 0, dpitch: 0 });
  assert.equal(r.ok, true);
  assert.equal(s.sent.length, 0);
});

test('face：绝对朝向（relative:false），pitch 缺省 0', async () => {
  const { s, d } = setup();
  await d.init();
  await d.run('face', { yaw: 90 });
  assert.deepEqual(s.sent.at(-1), { action: 'look', params: { yaw: 90, pitch: 0, relative: false } });
});

test('按住之后 stop / cancel 都能松手（内环刹车必须可达）', async () => {
  const { s, d } = setup();
  await d.init();
  await d.run('moveHold', { dir: 'forward', on: true });
  s.sent.length = 0;
  await d.run('stop', {});
  const stops = s.sent.filter((m) => m.action === 'move' && m.params.state === 'stop');
  assert.equal(stops.length, 4, 'stop 要把四个方向全松一遍');
});

// ---------------------------------------------------------------- 本体感觉

/**
 * 🔴 `pose()` 是**唯一一个不从截图来的量**，来源是驱动自己发出去的
 * `look / face / aim`。它唯一的用途是让辅助线的地平线跟着视角走
 * （`drawRuler` 的 `pitchDeg`）—— 静态地平线在低头挖方块时会把 8 m 线画到树干底下。
 *
 * 所以这里把"记账规则"钉死：相对动作累加、绝对动作重设、pitch 夹在 ±90。
 * 2026-12-04 真机对过一次：账本 25° / 游戏 `Rotation` 25°，一致。
 */
test('pose：账本跟着 look/face/aim 走，pitch 夹在 ±90', async () => {
  const { d } = setup();
  await d.init();
  assert.deepEqual(d.pose(), { pitch: 0, yaw: 0 }, '刚连上应该是 0');

  await d.run('face', { yaw: 30, pitch: 25 });
  assert.deepEqual(d.pose(), { pitch: 25, yaw: 30 }, 'face 是绝对朝向 ⇒ 直接重设');

  await d.run('look', { deg: 10 });         // look 正 = 抬头
  assert.equal(d.pose().pitch, 15);

  await d.run('aim', { dpitch: 7 });        // aim 正 = 低头（MC 口径）
  assert.equal(d.pose().pitch, 22);

  await d.run('turn', { deg: 15 });
  assert.equal(d.pose().yaw, 45, 'turn 正 = 右转');

  await d.run('face', { yaw: 0, pitch: 120 });
  assert.equal(d.pose().pitch, 90, 'MC 自己会把 pitch 夹到 90，账本也要夹');

  await d.run('level', {});
  assert.deepEqual(d.pose(), { pitch: 0, yaw: 0 }, 'level 是绝对归零');
});
