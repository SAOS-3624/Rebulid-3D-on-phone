import test from 'node:test';
import assert from 'node:assert/strict';

import { pickAction } from '../packages/core/pick.js';
import { createCatalog, DEFAULT_DIR } from '../apps/mc-now/actions/catalog.js';
import { resolveParams } from '../packages/core/params.js';

const catalog = createCatalog({ dir: DEFAULT_DIR, capabilities: ['world', 'input'] });
const P = resolveParams({}).values.action;

const ev = (o = {}) => ({
  v: 1, sec: 10, cells: 20, strength: 100, trackId: 1,
  bbox: { x: 0.85, y: 0.45, w: 0.08, h: 0.2 }, ...o,
});

test('pick：普通事件 → say，台词带方位', () => {
  const r = pickAction(ev({ strength: 100 }), { catalog, params: P });
  assert.equal(r.skip, false);
  assert.equal(r.actionId, 'say');
  assert.equal(r.args.text, '右边有东西');
  assert.equal(r.risk, 'read');
});

test('pick：左边 / 上方 的方位换算', () => {
  const r = pickAction(ev({ bbox: { x: 0.02, y: 0.02, w: 0.1, h: 0.1 } }), { catalog, params: P });
  assert.equal(r.args.text, '左边上方有东西');
});

test('pick：强度过阈值 → stop（先停手再看）', () => {
  const r = pickAction(ev({ strength: P.pickBigStrength + 1 }), { catalog, params: P });
  assert.equal(r.actionId, 'stop');
  assert.equal(r.risk, 'read');
  assert.match(r.why, /强度/);
});

test('pick：同一个 trackId 在窗口内只处理一次', () => {
  const state = { lastByTrack: new Map() };
  const e = ev({ trackId: 9, strength: 100 });
  assert.equal(pickAction(e, { catalog, params: P, state, now: 1000 }).skip, false);
  const second = pickAction(e, { catalog, params: P, state, now: 2000 });
  assert.equal(second.skip, true);
  assert.equal(second.reason, 'duplicate_track');
  // 过了窗口就重新允许
  const later = pickAction(e, { catalog, params: P, state, now: 1000 + P.pickDedupeSec * 1000 + 1 });
  assert.equal(later.skip, false);
});

test('pick：没有目录 / 事件不合法 → skip，不硬发', () => {
  assert.equal(pickAction(ev(), {}).reason, 'no_catalog');
  assert.equal(pickAction(null, { catalog, params: P }).reason, 'bad_event');
});

test('pick：只有 input 的 driver 也选得出 say/stop（这两个本来只要 input）', () => {
  const c = createCatalog({ dir: DEFAULT_DIR, capabilities: ['input'] });
  const r = pickAction(ev({ strength: 100 }), { catalog: c, params: P });
  assert.equal(r.skip, false);
  assert.equal(r.actionId, 'say');
});
