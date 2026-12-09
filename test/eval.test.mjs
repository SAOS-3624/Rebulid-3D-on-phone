import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeNormal, scoreEvents, loadEventSpec, summarizeScenes, rateCi, minutesForUpper } from '../scripts/eval-wake.mjs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('误报率：素材不足一小时也要按小时折算', () => {
  const r = summarizeNormal(3, 600);       // 10 分钟 3 次
  assert.equal(r.hours, 0.1667);
  assert.equal(r.perHour, 18);
});

test('误报率：零素材不算除零', () => {
  assert.equal(summarizeNormal(0, 0).perHour, 0);
});

test('召回：事件窗口内第一次唤醒算命中，延迟按毫秒', () => {
  const r = scoreEvents([
    { id: 'a', file: 'a.mp4', eventAtSec: 3, wakes: [2.5, 3.4, 9] },
    { id: 'b', file: 'b.mp4', eventAtSec: 3, wakes: [8] },        // 窗口外
    { id: 'c', file: 'c.mp4', eventAtSec: 3, wakes: [] },         // 完全没报
  ], { windowSec: 3, preSec: 1 });

  assert.equal(r.total, 3);
  assert.equal(r.recalled, 1);
  assert.equal(r.recall, 0.333);
  assert.equal(r.latencyMs.median, 400);
  assert.equal(r.clips[0].latencyMs, 400);
  assert.equal(r.clips[0].preWakes, 1, '2.5s 那次是早报，不算命中但要记着');
  assert.equal(r.clips[1].miss, 'out-of-window');
  assert.equal(r.clips[2].miss, 'no-wake');
});

test('召回：同一事件重复唤醒只算一次，多余的单独计数', () => {
  const r = scoreEvents([{ id: 'a', file: 'a.mp4', eventAtSec: 2, wakes: [2.1, 2.3, 2.9] }], { windowSec: 3 });
  assert.equal(r.recalled, 1);
  assert.equal(r.extraWakes, 2);
  assert.equal(r.latencyMs.median, 100);
});

test('召回：中位数在偶数个样本上取均值', () => {
  const r = scoreEvents([
    { id: 'a', file: 'a', eventAtSec: 0, wakes: [0.1] },
    { id: 'b', file: 'b', eventAtSec: 0, wakes: [0.3] },
  ], { windowSec: 1 });
  assert.equal(r.latencyMs.median, 200);
});

test('标注：目录里的 manifest.json 优先于同名 sidecar', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-eval-'));
  writeFileSync(join(dir, 'a.mp4'), 'x');
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ eventAtSec: 9 }));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify([
    { file: 'a.mp4', eventAtSec: 3.2, kind: 'mob' },
  ]));
  const { specs, warn } = loadEventSpec(dir);
  assert.equal(specs.length, 1);
  assert.equal(specs[0].eventAtSec, 3.2);
  assert.equal(specs[0].kind, 'mob');
  assert.equal(warn.length, 0);
});

test('标注：既没清单也没 sidecar 也没兜底 → 跳过并警告，不猜', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-eval-'));
  writeFileSync(join(dir, 'b.mp4'), 'x');
  const { specs, warn } = loadEventSpec(dir);
  assert.equal(specs.length, 0);
  assert.match(warn[0], /没有 eventAtSec/);
});

test('标注：--event-at 兜底时要留警告（这批数字不严谨）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-eval-'));
  writeFileSync(join(dir, 'c.mp4'), 'x');
  const { specs, warn } = loadEventSpec(dir, 4);
  assert.equal(specs[0].eventAtSec, 4);
  assert.match(warn[0], /不严谨/);
});

test('按场景拆：同名前缀合并，不同场景分开算', () => {
  const rows = summarizeScenes([
    { file: '01-house.mp4', seconds: 600, wakes: 2, suppressed: 10 },
    { file: 'house-2.mp4', seconds: 300, wakes: 1, suppressed: 0 },
    { file: 'cave-1.mp4', seconds: 600, wakes: 40, suppressed: 0 },
  ]);
  const house = rows.find((r) => r.scene === 'house');
  const cave = rows.find((r) => r.scene === 'cave');
  assert.equal(house.files, 2);
  assert.equal(house.seconds, 900);
  assert.equal(house.wakes, 3);
  assert.equal(house.perHour, 12);
  assert.equal(cave.perHour, 240);
});

test('按场景拆：时长 0 不炸', () => {
  const rows = summarizeScenes([{ file: 'x.mp4', seconds: 0, wakes: 3 }]);
  assert.equal(rows[0].perHour, 0);
});

test('置信区间：零报警时上界 = 3/T（三次法则）', () => {
  assert.equal(rateCi(0, 600).hi, 18);     // 10 分钟
  assert.equal(rateCi(0, 1800).hi, 6);     // 30 分钟
  assert.equal(rateCi(0, 3600).hi, 3);     // 60 分钟
  assert.equal(rateCi(0, 600).lo, 0);
});

test('置信区间：样本越长越窄，点估计不变', () => {
  const a = rateCi(6, 600);
  const b = rateCi(36, 3600);
  assert.equal(a.perHour, b.perHour, '同样的率，点估计应该一样');
  assert.ok(b.hi - b.lo < a.hi - a.lo, '样本长了区间要变窄');
});

test('置信区间：大量计数时接近正态（±1.645√k）', () => {
  const r = rateCi(505, 731);
  assert.ok(Math.abs(r.perHour - 2487) < 1);
  assert.ok(r.hi > r.perHour && r.lo < r.perHour);
});

test('样本要多长：零报警压到 4/h 需要约 45 分钟', () => {
  assert.ok(Math.abs(minutesForUpper(4, 0) - 44.9) < 0.5);
});

test('summarizeNormal 必须带上 ci95（没有区间的 0 会骗人）', () => {
  const r = summarizeNormal(0, 600);
  assert.equal(r.perHour, 0);
  assert.equal(r.ci95.hi, 18);
});
