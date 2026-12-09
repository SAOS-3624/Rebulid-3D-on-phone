import test from 'node:test';
import assert from 'node:assert/strict';

import { createSafety, CAPABILITY_KEYS } from '../apps/mc-now/actions/safety.js';
import { resolveDriver } from '../apps/mc-now/drivers/index.js';
import { resolveParams } from '../packages/core/params.js';

const P = resolveParams({}).values.action;

test('safety：默认全关，真实模式下 move 被 injectInput 拦下', () => {
  const s = createSafety({ live: true });
  assert.equal(s.dryRun, false);
  for (const k of CAPABILITY_KEYS) assert.equal(s.capability(k), false, `${k} 默认必须是关的`);

  const d = s.decide({ id: 'key_press', risk: 'move' });
  assert.equal(d.allowed, false);
  assert.equal(d.reason, 'capability_disabled');
  assert.equal(d.capability, 'injectInput');
});

test('safety：destroy 默认禁用 —— 开了 injectInput 也还要 destroyBlocks', () => {
  const s = createSafety({ live: true, capabilities: { injectInput: true } });
  const d = s.decide({ id: 'mine', risk: 'destroy' });
  assert.equal(d.allowed, false);
  assert.equal(d.capability, 'destroyBlocks');

  s.setCapability('destroyBlocks', true);
  assert.equal(s.decide({ id: 'mine', risk: 'destroy' }).allowed, true);
});

test('safety：dry-run 放行但会告诉你"真实模式下会被谁拦"', () => {
  const s = createSafety({ live: false });
  const d = s.decide({ id: 'mine', risk: 'destroy' });
  assert.equal(d.allowed, true);
  assert.equal(d.mode, 'simulate');
  assert.equal(d.wouldDeny.reason, 'capability_disabled');
  assert.equal(d.wouldDeny.capability, 'injectInput', '全关时先撞上的是 injectInput');

  // 开了注入、没开拆方块 → 下一个被拦的就是 destroyBlocks（两道闸是叠加的）
  const s2 = createSafety({ live: false, capabilities: { injectInput: true } });
  assert.equal(s2.decide({ id: 'mine', risk: 'destroy' }).wouldDeny.capability, 'destroyBlocks');
});

test('safety：fail closed —— 未知能力/非布尔/未知 risk/空动作全部拒绝', () => {
  const s = createSafety({ live: true, capabilities: { injectInput: true, teleport: 'yes', 让他飞: true } });
  assert.equal(s.capability('teleport'), false, '非布尔按关处理');
  assert.equal(s.capability('让他飞'), false, '未知能力按关处理');
  assert.equal(s.warnings.length, 2);

  assert.equal(s.decide(null).reason, 'unknown_action');
  assert.equal(s.decide({}).reason, 'unknown_risk');
  assert.equal(s.decide({ risk: 'nuke' }).reason, 'unknown_risk');
  // 动作自己声明的额外能力（teleport/readHidden 只能这么表达）
  const t = s.decide({ risk: 'move', needs: ['teleport'] });
  assert.equal(t.allowed, false);
  assert.equal(t.capability, 'teleport');
});

test('safety：速率闸 —— 最小间隔', () => {
  let now = 1000;
  const s = createSafety({
    live: true,
    capabilities: { injectInput: true },
    params: { ...P, injectMinGapMs: 100, injectMaxPerSec: 10 },
    now: () => now,
  });
  assert.equal(s.throttle().ok, true);
  s.noteInject();
  const blocked = s.throttle();
  assert.equal(blocked.ok, false);
  assert.ok(blocked.waitMs > 0 && blocked.waitMs <= 100, `waitMs=${blocked.waitMs}`);
  assert.equal(blocked.reason, 'min_gap');

  now += 100;
  assert.equal(s.throttle().ok, true);
});

test('safety：速率闸 —— 每秒上限（和最小间隔是两道独立的闸）', () => {
  let now = 0;
  const s = createSafety({
    live: true,
    capabilities: { injectInput: true },
    params: { ...P, injectMinGapMs: 0, injectMaxPerSec: 2 },
    now: () => now,
  });
  s.noteInject();
  now = 10;
  s.noteInject();
  now = 20;
  const b = s.throttle();
  assert.equal(b.ok, false);
  assert.equal(b.reason, 'max_per_sec');
  assert.ok(b.waitMs > 900, `要等到第一秒窗口滑出，实际 ${b.waitMs}`);

  now = 1001;
  assert.equal(s.throttle().ok, true, '窗口滑出后应放行');
});

test('safety：dry-run 不受速率闸限制（没有真实输入可限）', () => {
  const s = createSafety({ live: false, params: { ...P, injectMinGapMs: 1000 } });
  s.noteInject();
  assert.equal(s.throttle().ok, true);
});

test('safety：急停之后所有动作都拒绝', () => {
  const s = createSafety({ live: false });
  s.stop('用户拍了急停');
  const d = s.decide({ risk: 'read' });
  assert.equal(d.allowed, false);
  assert.equal(d.reason, 'emergency_stop');
  s.reset();
  assert.equal(s.decide({ risk: 'read' }).allowed, true);
});

test('safety：setCapability 只认已知能力和布尔值', () => {
  const s = createSafety({ live: true });
  assert.equal(s.setCapability('injectInput', true), true);
  assert.equal(s.setCapability('injectInput', 'yes'), false);
  assert.equal(s.setCapability('root', true), false);
  assert.deepEqual(Object.keys(s.snapshot().capabilities).sort(), [...CAPABILITY_KEYS].sort());
});

test('driver：没有 live 一定是 dryrun，配置写 mineflayer 也一样', () => {
  const d = resolveDriver({ name: 'mineflayer' });
  assert.equal(d.id, 'dryrun');
  assert.equal(d.requested, 'mineflayer');
  assert.equal(d.degraded, true);
  assert.equal(d.injected, 0);
});

test('driver：live + 没实现的 driver 直接抛错，不许悄悄降级', () => {
  // keyboard / mineflayer 现在都能造出来了，用还没写的 http 当"未实现"
  assert.throws(() => resolveDriver({ name: 'http', live: true }), /还没实现/);
  assert.throws(() => resolveDriver({ name: '不存在的', live: true }), /还没实现/);
});

test('driver：live 造 keyboard 不会立刻拉起子进程（懒启动）', () => {
  const d = resolveDriver({ name: 'keyboard', live: true, windowTitle: '记事本' });
  assert.equal(d.id, 'keyboard');
  assert.equal(d.injected, 0);
  // 没调 init/run 就不该有宿主进程；有的话这条会直接挂住（旧实现的坑）
  assert.equal(d.lastForeground, null);
});
