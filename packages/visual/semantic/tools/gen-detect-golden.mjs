#!/usr/bin/env node
/**
 * tools/gen-detect-golden.mjs — 把 `mc/detect-live.mjs` 在**合成画面**上的输出存成 golden。
 *
 * 只在一种情况下该跑：**你故意改了检测器的行为**。
 * 平时它是尺子 —— `node --test test/detect-live-golden.test.mjs` 必须逐位一致，
 * 这样"拆文件"才敢拆（拆错了 golden 会立刻红）。
 *
 * ```
 * node packages/visual/semantic/tools/gen-detect-golden.mjs
 * ```
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createVision } from '../detect-live.mjs';
import { createSynthCam, snapDetect, snapScanOnly, SCENES, FX } from '../../../../test/synth-frame.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 仓库根：黄金文件跟着测试走（`test/golden/`），不跟着包走。
const ROOT = path.resolve(HERE, '..', '..', '..');
const OUT = path.join(ROOT, 'test', 'golden', 'detect-live.json');

function makeVision(kind) {
  const cam = createSynthCam(kind);
  const v = createVision({
    grab: cam.grab,
    strafe: cam.strafe,
    look: cam.look,
    level: cam.level,
    fx: FX,
    baseline: 0.5,
    opts: { gapMs: 0, settleMs: 0, preMs: 0, stillWaitMs: 0 },
  });
  return { cam, v };
}

const out = { fx: FX, baseline: 0.5, note: '合成相机；改检测器行为才重生成', cases: {} };

for (const kind of Object.keys(SCENES)) {
  const { cam, v } = makeVision(kind);
  const res = await v.detect({ withRange: true });
  out.cases[`detect:${kind}`] = { ...snapDetect(res, v.last), grabs: cam.state.grabs, strafes: cam.state.strafes };
}

// `scanOnly` 走的是另一条路（scanPair + 低头合并），单独锁一次
{
  const { cam, v } = makeVision('near');
  const s = await v.scanOnly({ lookDown: true });
  out.cases['scanOnly:near'] = snapScanOnly(s, cam);
}

mkdirSync(path.dirname(OUT), { recursive: true });
writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`);
console.log(`golden → ${path.relative(ROOT, OUT)}（${Object.keys(out.cases).length} 个场景）`);
