/**
 * sense.test.mjs — 感知链的**接线测试**（合成相机，不连服）。
 *
 * 拆文件最怕的不是语法错，是"依赖传错位"：`screen` 传了宽度、`yaw` 忘了传、
 * `truth` 接成了 `posOf` —— 这些在 `node --check` 里全都看不出来，只有在跑起来
 * 才会变成"方位差 180°"或者"永远 noData"。
 *
 * 所以这里用 `test/synth-frame.mjs` 那台合成相机跑三个场景，检查三件事：
 * 1. 有目标 ⇒ 给方位/距离，且 `lastRange` 跟着更新（`combat.fight` 靠它决定走不走）
 * 2. 干净画面 ⇒ `null`（"没看见"，要记 miss）
 * 3. 整幅在动 ⇒ `{noData:true}`（"这一帧不可用"，**不能**记 miss）
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createVision } from '../packages/visual/semantic/detect-live.mjs';
import { createSense } from '../packages/visual/semantic/sense.mjs';
import { createSynthCam, FX, W, H } from './synth-frame.mjs';

function makeSense(kind, o = {}) {
  const cam = createSynthCam(kind);
  const vision = createVision({
    grab: cam.grab,
    strafe: cam.strafe,
    look: cam.look,
    level: cam.level,
    fx: FX,
    baseline: 0.5,
    opts: { gapMs: 0, settleMs: 0, preMs: 0, stillWaitMs: 0 },
  });
  const rows = [];
  const sense = createSense({
    grab: cam.grab,
    vision,
    mobdet: null,
    fx: FX,
    bodyW: 1.0,
    screen: { w: W, h: H },
    yaw: () => 0,
    backOff: async () => ({ ok: true }),
    truth: async (est) => ({ est, truth: null, zHp: null }),
    metrics: { lockSeenAt: null, firstAttackAt: null, falseTargets: 0, modelRows: 0 },
    rows,
    onLog: () => {},
    opts: { startRange: 8, ...o },
  });
  return { cam, sense, rows };
}

test('有目标：给方位/距离，并把 lastRange 更新（fight 靠它决定走不走）', async () => {
  const { sense, rows } = makeSense('near');
  const r = await sense.detect();
  assert.ok(r, '应该看见目标');
  assert.equal(r.noData, undefined);
  assert.ok(Math.abs(r.bearingDeg - 8.18) < 0.05, `方位 ${r.bearingDeg} 应该是 ~8.18°`);
  /**
   * 距离是**融合**过的：双目 2.60 m、宽度估 `fx·1.0/55 = 3.49 m`，两者差 0.89 m > 0.8
   * ⇒ 按框宽可信度加权（0.17）⇒ ≈2.75 m。这里只卡"在 3 m 附近"，别把权重写死进测试。
   */
  assert.ok(r.rangeM > 2.4 && r.rangeM < 3.2, `距离 ${r.rangeM} 应该在 3 m 附近`);
  assert.equal(sense.lastRange, r.rangeM, 'lastRange 必须跟着更新');
  assert.equal(rows.length, 1, '每轮一行日志');
  assert.equal(rows[0].src, 'fused', '双目和宽度估差 0.89 m ⇒ 应该走融合');
});

test('干净画面：返回 null（"没看见"，要记 miss）', async () => {
  const { sense } = makeSense('empty');
  const r = await sense.detect();
  assert.equal(r, null);
  assert.equal(sense.lastRange, 8, '没看见时不许把 lastRange 写成 undefined');
});

test('整幅在动：返回 {noData:true}（"这一帧不可用"，不能记 miss）', async () => {
  const { sense } = makeSense('cammove');
  const r = await sense.detect();
  assert.equal(r?.noData, true);
  assert.equal(r.reason, 'camera-moving');
});

test('lastRange 不许被 undefined 覆盖（那会让 AI 在 8 m 外就开始挥）', async () => {
  const { sense } = makeSense('near');
  await sense.detect();
  const good = sense.lastRange;
  sense.lastRange = 8;
  // 侧车/抓帧失败那一类返回的是 {noData:true}，没有 rangeM
  const { sense: s2 } = makeSense('cammove');
  await s2.detect();
  assert.equal(s2.lastRange, 8, 'noData 不该改 lastRange');
  assert.ok(Number.isFinite(good));
});
