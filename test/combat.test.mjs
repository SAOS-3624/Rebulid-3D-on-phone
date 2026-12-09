/**
 * combat.test.mjs — 打怪循环：**方位来自检测器，检测器瞎了就当没看见**。
 *
 * 用假检测器 + 假驱动跑，不需要服务器。真帧接上之后只换 `detect`。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { fight, bearingDelta } from '../packages/plan/servo/combat.mjs';

const tgt = (bearingDeg, rangeM) => ({ bearingDeg, rangeM, centroid: [Math.cos(bearingDeg * Math.PI / 180) * rangeM, 101.9, 0] });

function fakeDriver() {
  const calls = [];
  return {
    calls,
    async run(action, args) {
      calls.push({ action, args });
      if (action === 'attack') return { ok: true, hits: args.n ?? 1 };
      return { ok: true };
    },
  };
}

test('远 → 先转头再靠近；近 → 直接打；打到目标消失算成功', async () => {
  const d = fakeDriver();
  const seq = [tgt(-40, 8), tgt(-40, 8), tgt(-40, 1.8), tgt(-40, 1.8), null, null, null];
  let i = 0;
  const r = await fight({ driver: d, detect: async () => seq[Math.min(i++, seq.length - 1)] }, { log: () => {} });

  assert.equal(r.ok, true);
  assert.ok(r.hits > 0, '应该至少打中一次');
  assert.equal(r.reason, 'target-gone');
  const acts = d.calls.map((c) => c.action);
  assert.ok(acts.includes('look'), '远处要先转头看它');
  assert.ok(acts.includes('goto'), '远处要靠近');
  assert.ok(acts.indexOf('look') < acts.indexOf('goto'), '先看再走');
  assert.ok(acts.includes('attack'), '近了要打');
});

test('检测器一直瞎 ⇒ 立刻报 lost-target，不许"瞎打"', async () => {
  const d = fakeDriver();
  const r = await fight({ driver: d, detect: async () => null }, { log: () => {} });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'lost-target');
  assert.ok(!d.calls.some((c) => c.action === 'attack'), '看不见就不该挥空');
});

test('走不过去会记账，三次之后放弃（不是死循环）', async () => {
  const d = fakeDriver();
  d.run = async (action, args) => {
    d.calls.push({ action, args });
    if (action === 'goto') return { ok: false, reason: 'stuck' };
    return { ok: true };
  };
  const r = await fight({ driver: d, detect: async () => tgt(10, 8) }, { log: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.reason, /^unreachable/);
  assert.equal(d.calls.filter((c) => c.action === 'goto').length, 4, '3 次失败 + 触发那一次');
});

test('bearingDelta：359° 和 1° 之间只差 2°，不绕一圈', () => {
  assert.equal(bearingDelta(359, 1), 2);
  assert.equal(bearingDelta(1, 359), -2);
  assert.equal(bearingDelta(-179, 179), -2);
});
