/**
 * detect-live-golden.test.mjs — **拆文件不许改行为**的那把尺子。
 *
 * 合成相机 + 五个场景（近距目标 / 贴脸 / 横条 / 空场 / 整幅在动）跑一遍
 * `createVision().detect()`，和 `test/golden/detect-live.json` 逐字段比对。
 *
 * 红了只有两种可能：
 * 1. 拆错了（绝大多数情况）—— 去查 `mc/perceive/*` 和 `mc/detect-live.mjs` 的接线；
 * 2. **故意**改了检测器行为 —— 那就 `node tools/gen-detect-golden.mjs` 重生成，
 *    并在提交信息里写清为什么改。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createVision } from '../packages/visual/semantic/detect-live.mjs';
import { createSynthCam, snapDetect, snapScanOnly, SCENES, FX } from './synth-frame.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = JSON.parse(readFileSync(path.join(HERE, 'golden', 'detect-live.json'), 'utf8'));

function makeVision(kind) {
  const cam = createSynthCam(kind);
  const v = createVision({
    grab: cam.grab,
    strafe: cam.strafe,
    look: cam.look,
    level: cam.level,
    fx: FX,
    baseline: 0.5,
    // 测试里不睡：`sleep(0)` 还是会让出一拍，但结果与真实等待无关（画面是脚本化的）
    opts: { gapMs: 0, settleMs: 0, preMs: 0, stillWaitMs: 0 },
  });
  return { cam, v };
}

test('golden 文件里有 5 个 detect 场景 + 1 个 scanOnly', () => {
  assert.deepEqual(Object.keys(GOLDEN.cases).sort(), [
    'detect:band', 'detect:cammove', 'detect:empty', 'detect:near', 'detect:onface', 'scanOnly:near',
  ]);
});

for (const kind of Object.keys(SCENES)) {
  test(`detect:${kind} 与 golden 逐字段一致`, async () => {
    const { cam, v } = makeVision(kind);
    const res = await v.detect({ withRange: true });
    const got = { ...snapDetect(res, v.last), grabs: cam.state.grabs, strafes: cam.state.strafes };
    assert.deepEqual(got, GOLDEN.cases[`detect:${kind}`]);
  });
}

test('scanOnly:near 与 golden 一致（低头合并那条路）', async () => {
  const { cam, v } = makeVision('near');
  const s = await v.scanOnly({ lookDown: true });
  assert.deepEqual(snapScanOnly(s, cam), GOLDEN.cases['scanOnly:near']);
});
