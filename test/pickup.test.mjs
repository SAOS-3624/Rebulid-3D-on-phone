/**
 * test/pickup.test.mjs — 拾取（`pickupNear`）的边界。
 *
 * 这条链上最容易犯的错是**信动作自述**：`chop` 报"砍下 3 格"、背包 +0（2026-12-05 真机）。
 * 所以这里钉的是：
 * - 成功判定只看**背包真值**（`invCount` 前后对比），不看"我走到那儿了"；
 * - 走不动（被挡住）就收手，别原地耗到超时；
 * - 掉落物读不到 / 没探针 ⇒ 明确报 `no_item_probe` / `empty`，不假报成功。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createSkills } from '../apps/mc-now/actions/skills.js';

/**
 * 造一个只有拾取链需要的那几个依赖的 skills 实例。
 * `items` 是"每次查掉落物时返回什么"的脚本；`inv` 是背包计数器（会随 `picked` 增长）。
 */
function makeSkills({ items = [], inv = 0, walkBlocked = false, walkTravel = 1.2, rcon = true } = {}) {
  let cur = inv;
  let i = 0;
  const calls = { walk: 0, item: 0 };
  const skills = createSkills({
    grab: async () => null,
    run: async () => ({ ok: true }),
    // 视锥/位置/朝向都不需要：pickupNear 只用"掉落物在哪 + 背包几个 + 怎么走"
    nearestItem: rcon
      ? async () => {
        calls.item += 1;
        const v = items[Math.min(i, items.length - 1)];
        /** 每次查询后前进一格（模拟"走过去之后，最近的那个变成下一个/没了"） */
        if (i < items.length - 1) i += 1;
        if (v === null || v === undefined) return null;
        if (v === 'picked') {
          cur += 1;
          return null;
        }
        return { x: v.x, y: 100, z: v.z, id: v.id ?? 'oak_log' };
      }
      : null,
    invCount: (item) => (item === 'oak_log' ? cur : 0),
  });
  return {
    skills, calls,
    state: () => ({ cur }),
    walk: async () => {
      calls.walk += 1;
      return { ok: !walkBlocked, travelledM: walkBlocked ? 0 : walkTravel, blocked: walkBlocked };
    },
  };
}

test('pickup：走过去之后背包涨了 ⇒ 成功，picked=涨的数量', async () => {
  const h = makeSkills({ items: [{ x: 3, z: 0 }, 'picked'] });
  const r = await h.skills.pickupNear({ want: 'oak_log', walk: h.walk });
  assert.equal(r.ok, true);
  assert.equal(r.picked, 1);
  assert.equal(h.calls.walk, 1, '只走一次就该搞定');
});

test('pickup：走到地方但背包没变 ⇒ 不谎报成功（reason=not_picked）', async () => {
  const h = makeSkills({ items: [{ x: 3, z: 0 }, { x: 3, z: 0 }, { x: 3, z: 0 }] });
  const r = await h.skills.pickupNear({ want: 'oak_log', walk: h.walk, maxTries: 3 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not_picked');
  assert.match(r.detail, /背包没变/);
  assert.equal(h.calls.walk, 3, '试满 3 次');
});

test('pickup：附近什么掉落物都没有 ⇒ **不算失败**（empty，一次都不走）', async () => {
  // 2026-12-05 真机修正：'没东西可捡'曾被记成失败动作，把  判据顶红
  const h = makeSkills({ items: [null] });
  const r = await h.skills.pickupNear({ want: 'oak_log', walk: h.walk });
  assert.equal(r.ok, true, '动作成功执行了，只是没有目标');
  assert.equal(r.empty, true);
  assert.equal(r.picked, 0);
  assert.equal(h.calls.walk, 0);
});

test('pickup：走不动（被挡住）就收手，不硬耗到 maxTries', async () => {
  const h = makeSkills({ items: [{ x: 3, z: 0 }, { x: 3, z: 0 }], walkBlocked: true });
  const r = await h.skills.pickupNear({ want: 'oak_log', walk: h.walk, maxTries: 3 });
  assert.equal(r.ok, false);
  assert.equal(h.calls.walk, 1, '被挡住一次就停');
});

test('pickup：没有掉落物探针 ⇒ 明确报 no_item_probe（不许假装捡到）', async () => {
  const h = makeSkills({ rcon: false });
  const r = await h.skills.pickupNear({ want: 'oak_log' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_item_probe');
});

test('pickup：不给 want 时不去猜背包（件数为 0 也照样报 empty）', async () => {
  const h = makeSkills({ items: [null] });
  const r = await h.skills.pickupNear({ walk: h.walk });
  assert.equal(r.empty, true);
  assert.equal(r.picked, 0);
  assert.equal(r.ok, true);
});
