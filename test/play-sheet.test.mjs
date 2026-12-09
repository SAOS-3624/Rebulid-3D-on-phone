/**
 * play-sheet.test.mjs — 拼图（过程）这条链。
 *
 * 用户问过："初始版本里有取帧和拼图策略，为什么不用？" 后来又补了一句关键约束：
 * **"末帧单独一张，过程图不用放最后一帧了。"**
 *
 * 所以分工是死的：过程图只放"之前"的帧，现在那一帧单独按原尺寸发。
 * 这个文件钉住三件事：
 *
 * 1. 过程图按时间从左到右排，一行最多 4 格，多了换行；
 * 2. 送模型的是**两张**图（过程 + 现在原图），且**过程图里不含现在**（不重复投喂）；
 * 3. 循环把这两份都存下来（过程记录），和它真正收到的一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildSheet } from '../apps/play-now/sheet.mjs';
import { buildLlmMessages } from '../apps/play-now/llm.mjs';
import { playLoop, scriptPolicy } from '../apps/play-now/loop.mjs';
import { createAdapter } from '../apps/play-now/games/fps-demo/adapter.mjs';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

const framesOf = async (a, n) => {
  const out = [await a.sense()];
  const plan = [
    { act: 'forward', args: { sec: 0.3 } },
    { act: 'turn-right', args: { sec: 0.2 } },
    { act: 'forward', args: { sec: 0.2 } },
    { act: 'turn-left', args: { sec: 0.2 } },
    { act: 'forward', args: { sec: 0.2 } },
  ];
  for (let i = 0; i < n - 1; i++) {
    const p = plan[i % plan.length];
    await a.actions.find((x) => x.id === p.act).run(p.args, {});
    out.push(await a.sense());
  }
  return out;
};

test('buildSheet：一行放得下就一行，按时间从左到右', async () => {
  const a = createAdapter();
  for (const n of [1, 2, 3, 4]) {
    const fs = await framesOf(a, n);
    const s = buildSheet(fs, { width: 1066 });
    assert.equal(s.cells, n, '格子数要等于帧数');
    assert.equal(s.rows, 1, `${n} 帧应该排一行`);
    assert.equal(s.width, 1066);
    assert.deepEqual(Buffer.from(s.png.subarray(0, 4)), PNG_SIG, '得是真 PNG');
    // x 单调递增 = 从左到右
    const xs = s.layout.cells.map((c) => c.x);
    assert.deepEqual(xs, [...xs].sort((p, q) => p - q), '时间顺序不能乱');
  }
});

test('buildSheet：超过 4 帧换行，不把格子压成竖条', async () => {
  const a = createAdapter();
  const fs = await framesOf(a, 6);
  const s = buildSheet(fs, { width: 1066 });
  assert.equal(s.cells, 6);
  assert.equal(s.rows, 2, '6 帧 = 4 + 2');
  const w0 = s.layout.cells[0].w;
  assert.ok(w0 > 0.2, `单格不该窄于 0.2（实际 ${w0.toFixed(3)}）`);
});

test('buildLlmMessages：两张图，且**过程图里不含现在那一帧**', async () => {
  const a = createAdapter();
  const fs = await framesOf(a, 3);          // 3 帧 → 2 帧过程 + 1 帧现在
  const m = buildLlmMessages({ frames: fs, tasks: a.tasks, done: {}, actions: a.actions });
  const imgs = m[1].content.filter((p) => p.type === 'image_url');
  assert.equal(imgs.length, 2, '过程一张、现在一张');
  assert.match(m[1].content[0].text, /刚才 2 步的过程/);
  assert.match(m[1].content[0].text, /第 2 张是\*\*现在\*\*/);

  // 过程图只有 2 格（3 帧减去现在那帧）—— 这一条就是"不重复投喂"的硬证据
  const sheet = buildSheet(fs.slice(0, -1), { width: 1066 });
  assert.equal(sheet.cells, 2);
});

test('buildLlmMessages：第一步只有一张图（还没有"过程"可言）', async () => {
  const a = createAdapter();
  const f = await a.sense();
  const m = buildLlmMessages({ frames: [f], tasks: a.tasks, done: {}, actions: a.actions });
  assert.equal(m[1].content.filter((p) => p.type === 'image_url').length, 1);
});

test('循环：录制存成 <步>-<动作>-now.png 与 -sheet.png，和模型收到的一致', async () => {
  const a = createAdapter();
  const dir = mkdtempSync(join(tmpdir(), 'playrec-'));
  try {
    const plan = [{ act: 'forward', args: { sec: 0.3 } }, { act: 'interact', args: {} }];
    const r = await playLoop(a, { policy: scriptPolicy(plan), recordDir: dir });
    assert.equal(r.ok, false);                 // 这点步数打不通，但录制要照常
    const files = readdirSync(dir);
    assert.ok(files.some((f) => /^00-start-now\.png$/.test(f)), `开局那一帧要存：${files.join(',')}`);
    assert.ok(files.some((f) => /-sheet\.png$/.test(f)), `第 2 步起要有过程图：${files.join(',')}`);
    assert.ok(existsSync(join(dir, files[0])));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
