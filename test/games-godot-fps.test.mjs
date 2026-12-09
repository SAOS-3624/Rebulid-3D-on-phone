/**
 * games-godot-fps.test.mjs — Godot 真 3D 那款的端到端。
 *
 * ## 为什么默认跳过
 *
 * 它要**真的起一个 Godot 进程**（约 10~20 秒），而且只有装了 Godot 的机器跑得起来。
 * 放进默认套件会让 `node --test` 从 20 秒变 40 秒，还会在别人机器上红。
 * 所以用环境变量显式开：
 *
 * ```bash
 * DSH_GODOT_E2E=1 node --test test/games-godot-fps.test.mjs
 * ```
 *
 * 这样"默认快、想验就验"，而不是"为了好看把慢测试删掉"。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

import { createAdapter } from '../apps/play-now/games/godot-fps/adapter.mjs';
import { validateAdapter, findAction } from '../packages/core/game/adapter.mjs';

const ON = process.env.DSH_GODOT_E2E === '1';
const GODOT = process.env.DSH_GODOT
  ?? 'D:/deepseek/2-GAME/Godot_v4.7.2-stable_win64.exe/Godot_v4.7.2-stable_win64.exe';
const why = !ON
  ? '要起 Godot 进程（约 15 秒）；用 DSH_GODOT_E2E=1 打开'
  : (!existsSync(GODOT) ? `找不到 Godot：${GODOT}` : false);

const marks = async (a) => {
  const f = await a.sense();
  const out = {};
  for (const t of a.tasks) out[t.id] = Boolean(await t.check(f, {}));
  return out;
};
const play = (a, id, sec) => findAction(a, id).run(sec ? { sec } : {}, {});

test('godot-fps：契约全绿（4 动作 / 2 任务）', { skip: why }, async () => {
  const a = createAdapter();
  const v = await validateAdapter(a);
  assert.deepEqual(v.problems, [], v.problems.join('\n'));
  assert.equal(v.info.actions, 4);
  assert.equal(v.info.tasks, 2);
});

test('godot-fps：走过去不算、按下去才算（真 3D 里的因果链）', { skip: why }, async () => {
  const a = createAdapter();
  try {
    await a.start();

    let m = await marks(a);
    assert.equal(m['switch-on'], false, '开局开关是红的');
    assert.equal(m['exit-powered'], false, '开局出口是灰的');

    // 走到开关跟前：**只靠近不该有任何变化**
    await play(a, 'forward', 2.2);
    m = await marks(a);
    assert.equal(m['switch-on'], false, '只是走近，开关不该变绿');
    assert.equal(m['exit-powered'], false, '只是走近，出口不该通电');

    // 按下：两个颜色一起变
    await play(a, 'interact');
    m = await marks(a);
    assert.equal(m['switch-on'], true, '按了开关，方块该变绿');
    assert.equal(m['exit-powered'], true, '开关一通，出口面板该变青');
  } finally {
    await a.stop();
  }
});
