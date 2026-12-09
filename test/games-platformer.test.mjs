/**
 * games-platformer.test.mjs — 横版跳跃这款，重点验"第一人称之外也能接"。
 *
 * 前三款都是第一人称（转身 + 前进 + 准星）。这一款把那些假设全推翻：
 * **没有转身动作**、有重力、有相机滚动。如果同一个契约在这儿也成立，
 * "任意游戏"才站得住。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createAdapter } from '../apps/play-now/games/platformer/adapter.mjs';
import { validateAdapter, findAction } from '../packages/core/game/adapter.mjs';
import { playLoop, scriptPolicy } from '../apps/play-now/loop.mjs';

const marks = async (a) => {
  const f = await a.sense();
  const out = {};
  for (const t of a.tasks) out[t.id] = Boolean(await t.check(f, {}));
  return out;
};

test('platformer：契约全绿（4 动作 / 3 任务）', async () => {
  const a = createAdapter();
  const v = await validateAdapter(a);
  assert.deepEqual(v.problems, [], v.problems.join('\n'));
  assert.equal(v.info.actions, 4);
  assert.equal(v.info.tasks, 3);
  assert.equal(v.info.frame, '640×360');
});

test('platformer：动作集里**没有转身** —— 这是它和前三款的根本区别', async () => {
  const a = createAdapter();
  const ids = a.actions.map((x) => x.id);
  assert.ok(!ids.some((id) => /turn/.test(id)), `侧视游戏不该有转身动作：${ids.join(' / ')}`);
  assert.deepEqual(ids.sort(), ['jump', 'left', 'right', 'run-jump']);
});

test('platformer：判据不是"永远 true"——黑帧上全 false', async () => {
  const a = createAdapter();
  const black = { buf: new Uint8Array(640 * 360 * 3), width: 640, height: 360 };
  for (const t of a.tasks) assert.equal(await t.check(black, {}), false, `${t.id} 在黑帧上不该通过`);
});

test('platformer：走 → 助跑跳 → 走，三件事按顺序达成', async () => {
  const a = createAdapter();

  let m = await marks(a);
  assert.equal(m['coins-2'], false, '开局一枚都没捡');
  assert.equal(m['level-clear'], false);
  assert.equal(m['not-black'], true);

  // 先走到第一枚金币（在地上）
  await findAction(a, 'right').run({ sec: 4.0 }, {});
  m = await marks(a);
  assert.equal(m['coins-2'], false, '只捡到一枚，HUD 还不是 2');

  // 助跑跳上平台捡第二枚
  await findAction(a, 'run-jump').run({ sec: 0.9 }, {});
  m = await marks(a);
  assert.equal(m['coins-2'], true, '两枚都捡了，HUD 该显示 2（这是认字认出来的）');

  // 走到旗子
  await findAction(a, 'right').run({ sec: 4.5 }, {});
  m = await marks(a);
  assert.equal(m['level-clear'], true);
});

test('platformer：走完整条链（loop + 参考解），3 步全达成', async () => {
  const a = createAdapter();
  const plan = JSON.parse(readFileSync(new URL('../apps/play-now/games/platformer/plan.json', import.meta.url), 'utf8'));
  const r = await playLoop(a, { policy: scriptPolicy(plan) });
  assert.equal(r.ok, true, r.why);
  assert.equal(r.steps, 3);
  for (const t of a.tasks) assert.equal(r.last[t.id], true, `${t.id} 没记成达成`);
});
