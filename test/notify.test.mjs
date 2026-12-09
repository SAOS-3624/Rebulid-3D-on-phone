import test from 'node:test';
import assert from 'node:assert/strict';
import { createNotifier } from '../apps/mc-now/notify.js';

/** 假的子进程：不真的起进程，只记录调用，手动控制"什么时候播完"。 */
function fakeSpawn() {
  const calls = [];
  const kids = [];
  const fn = (cmd, args) => {
    calls.push({ cmd, args });
    const handlers = {};
    const kid = {
      on(ev, h) { handlers[ev] = h; return kid; },
      unref() { return kid; },
      finish() { handlers.close?.(); },
      fail() { handlers.error?.(new Error('boom')); },
    };
    kids.push(kid);
    return kid;
  };
  return { fn, calls, kids };
}

test('提示音：mode=off 时什么都不做，也不起子进程', () => {
  const sp = fakeSpawn();
  const n = createNotifier({ mode: 'off', spawn: sp.fn });
  assert.equal(n.start(), false);
  assert.equal(n.event(), false);
  assert.equal(sp.calls.length, 0);
});

test('提示音：mode=bell 时不子进程、只走终端响铃', () => {
  const sp = fakeSpawn();
  const n = createNotifier({ mode: 'bell', spawn: sp.fn });
  assert.equal(n.event(), true);
  assert.equal(sp.calls.length, 0);
});

test('提示音：上一声没播完就吞掉这一次（不许堆叠）', () => {
  const sp = fakeSpawn();
  const n = createNotifier({ mode: 'beep', spawn: sp.fn });
  assert.equal(n.event(), true, '第一声应该发出');
  assert.equal(n.event(), false, '还在播时应该被吞掉');
  assert.equal(sp.calls.length, 1, `只该起一个子进程，实际 ${sp.calls.length}`);
  assert.equal(n.stats.busy, true);
});

test('提示音：上一声播完之后能再响', () => {
  const sp = fakeSpawn();
  const n = createNotifier({ mode: 'beep', spawn: sp.fn });
  n.event();
  sp.kids[0].finish();
  assert.equal(n.event(), true);
  assert.equal(sp.calls.length, 2);
});

test('提示音：子进程起不来时不崩，并且能继续尝试', () => {
  const sp = fakeSpawn();
  const n = createNotifier({ mode: 'beep', spawn: sp.fn });
  n.event();
  sp.kids[0].fail();
  assert.equal(n.stats.failed, 1);
  assert.equal(n.stats.busy, false, '失败后必须解锁，否则以后永远不响');
  assert.equal(n.event(), true);
});
