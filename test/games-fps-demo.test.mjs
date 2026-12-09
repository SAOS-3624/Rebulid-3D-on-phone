/**
 * games-fps-demo.test.mjs — 把"自写第一人称"这个游戏钉进测试套件。
 *
 * 为什么值得一条测试：它是 ② 的**第一个真游戏**。如果 `GameAdapter` 撑不住它，
 * 后面接任何游戏都要返工（交接 §4.2 的原话：现在改比以后改便宜 100 倍）。
 *
 * 这里验三件事：
 * 1. 契约过得去（`validateAdapter` 全绿）；
 * 2. 判据**会翻**：用脚本动作真的玩一遍，看四个任务从 false 变 true；
 * 3. 判据**不是"永远 true"**：黑帧上必须全 false。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAdapter } from '../apps/play-now/games/fps-demo/adapter.mjs';
import { validateAdapter, findAction } from '../packages/core/game/adapter.mjs';

const marks = async (a) => {
  const f = await a.sense();
  const out = {};
  for (const t of a.tasks) out[t.id] = Boolean(await t.check(f, {}));
  return out;
};

const play = (a, id, sec) => findAction(a, id).run(sec ? { sec } : {}, {});

test('fps-demo：适配器契约全绿（11 动作 / 4 任务）', async () => {
  const a = createAdapter();
  const v = await validateAdapter(a);
  assert.deepEqual(v.problems, [], v.problems.join('\n'));
  assert.equal(v.info.actions, 11);
  assert.equal(v.info.tasks, 4);
  assert.equal(v.info.frame, '640×360');
});

test('fps-demo：判据不是"永远 true"——黑帧上全 false', async () => {
  const a = createAdapter();
  const black = { buf: new Uint8Array(320 * 180 * 3), width: 320, height: 180 };
  for (const t of a.tasks) {
    assert.equal(await t.check(black, {}), false, `${t.id} 在黑帧上不该通过`);
  }
});

test('fps-demo：脚本玩一遍，四个判据按因果顺序翻', async () => {
  const a = createAdapter();

  // 开局：面朝西，开关在 3 米外的墙上（红 → 绿还没发生）
  let m = await marks(a);
  assert.deepEqual(m, { 'switch-on': false, 'door-open': false, 'level-clear': false, 'not-black': true });

  // 走近 + 按 F：开关变绿；但**还面朝西**，门后的蓝地砖看不见 ⇒ door-open 必须仍是 false
  await play(a, 'forward', 0.55);
  await play(a, 'interact');
  m = await marks(a);
  assert.equal(m['switch-on'], true, '按了开关，画面里该有绿块');
  assert.equal(m['door-open'], false, '还没转身就判"门开了" ⇒ 那是在读状态，不是看画面');

  // 转身 180°：开关转到背后（绿块消失），门后那条蓝地砖露出来
  await play(a, 'turn-right', Math.PI / 2.4);
  m = await marks(a);
  assert.equal(m['switch-on'], false, '开关在背后了，还数到绿 ⇒ 判据有问题');
  assert.equal(m['door-open'], true, '门开了，画面里该看得见蓝色通道');

  // 走到底：站上黄地砖 ⇒ LEVEL CLEAR
  await play(a, 'forward', 11.5);
  m = await marks(a);
  assert.equal(m['level-clear'], true, '走到终点了，屏幕中央该出现 LEVEL CLEAR');
});

test('fps-demo：点地标一次走完（不用一步一步转）', async () => {
  const a = createAdapter();

  // 地标指的是"能站的那一格"，不是"东西在的地方"——开关在墙上，站不上去
  const r1 = await findAction(a, 'goto-place').run({ place: 'switch' }, {});
  assert.equal(r1.ok, true, r1.detail);
  assert.ok(r1.detail.includes('米'), '要走真的路，不是瞬移');

  const r2 = await findAction(a, 'interact').run({}, {});
  assert.equal(r2.ok, true);

  // 门开了才走得到终点（关着的时候 BFS 会老实报 no-path）
  const r3 = await findAction(a, 'goto-place').run({ place: 'goal' }, {});
  assert.equal(r3.ok, true, r3.detail);

  const f = await a.sense();
  assert.equal(await a.tasks.find((t) => t.id === 'level-clear').check(f, {}), true);
});

test('fps-demo：门还关着的时候，去终点必须有路不通的答复（不许假装走过去）', async () => {
  const a = createAdapter();
  const r = await findAction(a, 'goto-place').run({ place: 'goal' }, {});
  assert.equal(r.ok, false);
  assert.match(r.detail, /no-path/);
});
