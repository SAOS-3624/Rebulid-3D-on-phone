/**
 * session × 雷达：**"看见过"必须每轮都出现在提示词里**。
 *
 * 这一条是几何感知真正落地的地方 —— 算法再准，如果那一行不进 `text`，
 * 模型就还是瞎的。反过来，如果地图是空的还硬塞八个问号，那就是纯噪声。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createSession } from '../apps/mc-now/server/session.js';
import { createDriver as createDryrun } from '../apps/mc-now/drivers/dryrun.js';
import { createSafety } from '../apps/mc-now/actions/safety.js';
import { createCatalog } from '../apps/mc-now/actions/catalog.js';
import { resolveParams } from '../packages/core/params.js';
import { createRadar } from '../packages/visual/scene/radar.js';

const params = resolveParams({}).values;
const POSE = { x: 0, y: 1.62, z: 0, yaw: 180, pitch: 0 };

/** 一面窄墙（正前方 5 格）铺成点云。 */
function wallPoints(z0 = -5) {
  const pos = [];
  const wt = [];
  for (let x = -2; x <= 2; x += 0.25) {
    for (let y = -2; y <= 2; y += 0.25) { pos.push(x, 1.62 + y, z0); wt.push(1); }
  }
  return { pos: Float32Array.from(pos), wt: Float32Array.from(wt) };
}

function mk({ withRadar = true, scanText = '【周边】前 5.0 · 前右 ?' } = {}) {
  const radar = createRadar();
  if (withRadar) {
    const w = wallPoints();
    radar.addScan(w.pos, w.wt, { yaw: 180, hfovDeg: 64 });
  }
  let scans = 0;
  const scan = {
    radar,
    run: async () => {
      scans += 1;
      return {
        ok: true, ms: 5, points: 800, total: radar.size, baseline: 0.8, unknown: 6,
        detail: '往右挪了 0.80 格，640×360 上测到 800 个点',
        text: scanText,
      };
    },
  };
  const session = createSession({
    params,
    driver: createDryrun({ out: () => {}, actions: null }),
    safety: createSafety({ live: true, capabilities: { injectInput: true }, params: params.action }),
    catalog: createCatalog({ capabilities: ['input'], scenes: ['minecraft'] }),
    posProbe: async () => ({ ...POSE }),
    scan,
  });
  return { session, radar, scans: () => scans };
}

test('session：scan 不在 driver.list() 里也要能过校验（它由池执行）', async () => {
  const { session } = mk();
  // dryrun 的 list() 是 null（不限制）；这里换一个"只认 turn/strafe"的驱动模拟真 mcctp
  const strict = createSession({
    params,
    driver: { ...createDryrun({ out: () => {}, actions: ['turn', 'strafe'] }), id: 'strict' },
    safety: createSafety({ live: true, capabilities: { injectInput: true }, params: params.action }),
    catalog: createCatalog({ capabilities: ['input'], scenes: ['minecraft'] }),
    posProbe: async () => ({ ...POSE }),
    scan: {
      radar: createRadar(),
      run: async () => ({ ok: true, ms: 3, detail: '往右挪了 0.8 格', text: '【周边】前 9.9', points: 3, total: 3 }),
    },
  });
  const r = await strict.play({ action: 'scan' });
  assert.equal(r.reason, 'action_done', r.text);
  assert.match(r.text, /【周边】前 9\.9/);
  assert.ok(session, '对照组只是用来占位');
});

test('session：动作回复里带【周边】那一行', async () => {
  const { session } = mk();
  const r = await session.play({ action: 'turn', args: { deg: 45 } });
  assert.equal(r.reason, 'action_done');
  assert.match(r.text, /【周边】前 5\.0/);
  assert.match(r.meta.radar, /前 5\.0/, 'meta 里也留一份（排查用）');
});

test('session：地图还空的时候就一个字都不说', async () => {
  const { session } = mk({ withRadar: false });
  const r = await session.play({ action: 'turn', args: { deg: 45 } });
  assert.doesNotMatch(r.text, /【周边】/);
  assert.equal(r.meta.radar, null);
});

test('session：scan 的回复用的是它自己的报告，不重复粘一行', async () => {
  const { session, scans } = mk();
  const r = await session.play({ action: 'scan' });
  assert.equal(r.reason, 'action_done');
  assert.equal(scans(), 1);
  assert.match(r.text, /往右挪了 0\.80 格/, '要报实测基线，不是"我以为挪了 1 格"');
  assert.match(r.text, /【周边】前 5\.0/);
  assert.equal((r.text.match(/【周边】/g) ?? []).length, 1, '报告里已经有了，别再加一行');
  assert.match(r.text, /实际挪了|挪了 0\.8/, 'scan 是主动移动，不能被说成"被动挪了"');
});

test('session：scan 失败就把原因说清楚', async () => {
  const { session } = mk();
  // 把 scan 换成一个会失败的
  const s2 = createSession({
    params,
    driver: createDryrun({ out: () => {}, actions: null }),
    safety: createSafety({ live: true, capabilities: { injectInput: true }, params: params.action }),
    catalog: createCatalog({ capabilities: ['input'], scenes: ['minecraft'] }),
    posProbe: async () => ({ ...POSE }),
    scan: { radar: createRadar(), run: async () => ({ ok: false, reason: 'blocked', detail: '两边都挪不动', ms: 2 }) },
  });
  const r = await s2.play({ action: 'scan' });
  assert.equal(r.reason, 'action_failed');
  assert.match(r.text, /两边都挪不动/);
  assert.doesNotMatch(r.text, /【周边】/);
  assert.ok(session, '另一个实例只是用来对比');
});
