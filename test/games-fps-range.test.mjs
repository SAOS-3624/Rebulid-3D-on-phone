/**
 * games-fps-range.test.mjs — 靶场这关，重点验**认数字**。
 *
 * 为什么单独一条：这是"从画面里读出信息"的最硬的最小样本。
 * 认不出数字，就说明这套东西只能判"颜色在不在"，判不了"发生了几次"。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAdapter, readHudDigit } from '../apps/play-now/games/fps-range/adapter.mjs';
import { validateAdapter, findAction } from '../packages/core/game/adapter.mjs';

const play = (a, id, sec) => findAction(a, id).run(sec ? { sec } : {}, {});
const marks = async (a) => {
  const f = await a.sense();
  const out = {};
  for (const t of a.tasks) out[t.id] = Boolean(await t.check(f, {}));
  return out;
};

test('fps-range：契约全绿（5 动作 / 2 任务）', async () => {
  const a = createAdapter();
  const v = await validateAdapter(a);
  assert.deepEqual(v.problems, []);
  assert.equal(v.info.actions, 5);
  assert.equal(v.info.tasks, 2);
});

test('fps-range：迷你 OCR 能把 HUD 上的数字认出来（0→1→2→3）', async () => {
  const a = createAdapter();
  const read = async () => {
    const f = await a.sense();
    return readHudDigit(f.buf, f.width, f.height);
  };
  assert.equal(await read(), '0', '开局应该是 0/3');

  await play(a, 'turn-left', 22 / 90);
  await play(a, 'fire');
  assert.equal(await read(), '1', '打中第一个靶之后应该是 1');

  await play(a, 'turn-right', 22 / 90);
  await play(a, 'fire');
  assert.equal(await read(), '2');

  await play(a, 'turn-right', 26 / 90);
  await play(a, 'fire');
  assert.equal(await read(), '3');
});

test('fps-range：判据按预期翻（且黑帧上全 false）', async () => {
  const a = createAdapter();
  const black = { buf: new Uint8Array(640 * 360 * 3), width: 640, height: 360 };
  for (const t of a.tasks) assert.equal(await t.check(black, {}), false, `${t.id} 在黑帧上不该通过`);

  let m = await marks(a);
  assert.equal(m['hits-3'], false);
  assert.equal(m.crosshair, true, '准星一直都在');

  await play(a, 'turn-left', 22 / 90); await play(a, 'fire');
  await play(a, 'turn-right', 22 / 90); await play(a, 'fire');
  await play(a, 'turn-right', 26 / 90); await play(a, 'fire');

  m = await marks(a);
  assert.equal(m['hits-3'], true, 'HIT 3/3 意味着三个靶全打掉');
});

test('fps-range：没打中的时候数字不许乱跳（认不出就返回 null，不猜）', async () => {
  const a = createAdapter();
  await play(a, 'turn-left', 0.6);          // 转向空白处
  await play(a, 'fire');
  const f = await a.sense();
  assert.equal(readHudDigit(f.buf, f.width, f.height), '0', '打空了，命中数还是 0');

  // 人为糊掉 HUD：认不出来必须是 null，而不是硬猜一个
  const broken = { buf: Uint8Array.from(f.buf), width: f.width, height: f.height };
  for (let y = 0; y < 30; y++) for (let x = 0; x < 120; x++) {
    const i = (y * f.width + x) * 3;
    broken.buf[i] = 0; broken.buf[i + 1] = 0; broken.buf[i + 2] = 0;
  }
  assert.equal(readHudDigit(broken.buf, broken.width, broken.height), null);
});
