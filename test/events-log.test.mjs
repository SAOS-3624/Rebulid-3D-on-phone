import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEventLog } from '../apps/mc-now/events-log.js';

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'pn-log-'));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const rec = (n) => ({
  sec: n * 2.5,
  sheet: `${String(n).padStart(3, '0')}-watch-watch.png`,
  cells: 20,
  strength: 167.17,
  trackId: n,
  bbox: { x: 0.1, y: 0.2, w: 0.05, h: 0.25 },
  hsv: [47, 107, 98],
});

test('事件日志：写进去的每行都是合法 JSON，字段齐全', () => {
  const t = tmp();
  const log = createEventLog({ dir: t.dir, source: 'screen', size: [800, 450] });
  log.append(rec(1));
  log.append(rec(2));
  const lines = readFileSync(log.file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const o = JSON.parse(lines[0]);
  assert.equal(o.v, 1);
  assert.equal(o.sheet, '001-watch-watch.png');
  assert.equal(o.sec, 2.5);
  assert.deepEqual(o.size, [800, 450]);
  assert.equal(o.source, 'screen');
  assert.equal(o.strength, 167.2, '强度保留一位小数');
  assert.deepEqual(Object.keys(o.bbox), ['x', 'y', 'w', 'h']);
  assert.equal(log.count, 2);
  t.done();
});

test('事件日志：追加不覆盖（重启一次也不能把上次的清掉）', () => {
  const t = tmp();
  createEventLog({ dir: t.dir, source: 'a', size: [800, 450] }).append(rec(1));
  const second = createEventLog({ dir: t.dir, source: 'a', size: [800, 450] });
  second.append(rec(2));
  const lines = readFileSync(second.file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2, '第二个实例应该是追加，不是重建');
  t.done();
});

test('滚动清理：只留最近 N 张图，只动本项目的文件', () => {
  const t = tmp();
  const log = createEventLog({ dir: t.dir, source: 'a', size: [800, 450] });
  for (let i = 1; i <= 10; i += 1) writeFileSync(join(t.dir, rec(i).sheet), 'x');
  writeFileSync(join(t.dir, 'events.jsonl'), 'keep\n');
  writeFileSync(join(t.dir, '我的截图.png'), 'keep');   // 用户自己的文件，不能删
  writeFileSync(join(t.dir, 'manifest.json'), 'keep');

  const removed = log.prune(4);
  assert.equal(removed, 6, `该删 6 张，实际 ${removed}`);
  const left = readdirSync(t.dir).sort();
  assert.ok(left.includes('007-watch-watch.png'), '最近 4 张要留着');
  assert.ok(left.includes('010-watch-watch.png'));
  assert.ok(!left.includes('001-watch-watch.png'), '最早的该删掉');
  assert.ok(left.includes('events.jsonl'), '日志不参与滚动');
  assert.ok(left.includes('我的截图.png'), '非本项目文件不能删');
  t.done();
});

test('滚动清理：keep=0 时一张都不删', () => {
  const t = tmp();
  const log = createEventLog({ dir: t.dir, source: 'a', size: [800, 450] });
  for (let i = 1; i <= 5; i += 1) writeFileSync(join(t.dir, rec(i).sheet), 'x');
  assert.equal(log.prune(0), 0);
  assert.equal(readdirSync(t.dir).length, 5);
  t.done();
});

test('usage 统计张数与体积', () => {
  const t = tmp();
  const log = createEventLog({ dir: t.dir, source: 'a', size: [800, 450] });
  writeFileSync(join(t.dir, '001-watch-watch.png'), 'x'.repeat(1048576));
  writeFileSync(join(t.dir, '002-mid-a.png'), 'x'.repeat(524288));
  writeFileSync(join(t.dir, 'notes.txt'), 'x'.repeat(9999));
  const u = log.usage();
  assert.equal(u.files, 2, '只数本项目的图');
  assert.equal(u.mb, 1.5);
  t.done();
});

test('重启后行号接着数 —— triggerEventSeq 不会指到别人的事件', () => {
  const t = tmp();
  const a = createEventLog({ dir: t.dir, source: 'a' });
  a.append(rec(1));
  a.append(rec(2));
  assert.equal(a.seq, 2);
  assert.equal(a.count, 2);

  // 第二次启动：count 归零（这是"本次运行"），seq 必须从文件里接着数
  const b = createEventLog({ dir: t.dir, source: 'a' });
  assert.equal(b.count, 0);
  assert.equal(b.seq, 2);
  b.append(rec(3));
  assert.equal(b.seq, 3);
  assert.equal(readFileSync(b.file, 'utf8').trim().split('\n').length, 3);
  t.done();
});
