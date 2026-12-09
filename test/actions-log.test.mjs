import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createActionLog, readJsonlWithSeq, LOG_VERSION } from '../apps/mc-now/actions/log.js';

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'pn-act-'));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('actions.jsonl：一行一个 JSON，字段齐全，triggerEventSeq 指回事件', () => {
  const t = tmp();
  const log = createActionLog({ dir: t.dir });
  log.append({
    action: 'goto', args: { x: 1, y: 2, z: 3 }, driver: 'dryrun',
    ok: true, elapsedMs: 8.4, detail: 'arrived', triggerEventSeq: 42, taskId: 't7', attempt: 1,
  });
  const lines = readFileSync(log.file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);

  const o = JSON.parse(lines[0]);
  assert.equal(o.v, LOG_VERSION);
  assert.equal(o.action, 'goto');
  assert.deepEqual(o.args, { x: 1, y: 2, z: 3 });
  assert.equal(o.driver, 'dryrun');
  assert.equal(o.ok, true);
  assert.equal(o.elapsedMs, 8, '毫秒取整');
  assert.equal(o.triggerEventSeq, 42);
  assert.equal(o.taskId, 't7');
  assert.equal(o.simulated, true, '没写 simulated 默认当干跑');
  assert.equal(typeof o.at, 'string');
  assert.equal(log.count, 1);
});

test('actions.jsonl：只增不改，readTail 取最后 n 条', () => {
  const t = tmp();
  const log = createActionLog({ dir: t.dir, file: 'custom.jsonl' });
  for (let i = 1; i <= 5; i += 1) log.append({ action: 'say', args: { text: `${i}` }, triggerEventSeq: i });
  assert.equal(log.count, 5);
  const tail = log.readTail(2);
  assert.equal(tail.length, 2);
  assert.deepEqual(tail.map((r) => r.triggerEventSeq), [4, 5]);
  assert.equal(log.readTail(999).length, 5);
  t.done();
});

test('actions.jsonl：坏行跳过，不让历史文件把下游带崩', () => {
  const t = tmp();
  const log = createActionLog({ dir: t.dir });
  log.append({ action: 'say' });
  appendFileSync(log.file, '{ 这不是 json\n');
  log.append({ action: 'stop' });
  const tail = log.readTail(10);
  assert.equal(tail.length, 2);
  assert.deepEqual(tail.map((r) => r.action), ['say', 'stop']);
  t.done();
});

test('readJsonlWithSeq：行号从 1 起，就是 triggerEventSeq 的口径', () => {
  const t = tmp();
  const path = join(t.dir, 'events.jsonl');
  appendFileSync(path, `${JSON.stringify({ v: 1, sec: 1 })}\n`);
  appendFileSync(path, `${JSON.stringify({ v: 1, sec: 2 })}\n`);
  const items = readJsonlWithSeq(path, 5);
  assert.deepEqual(items.map((x) => x.seq), [1, 2]);
  assert.equal(items[1].rec.sec, 2);
  assert.deepEqual(readJsonlWithSeq(join(t.dir, 'nope.jsonl'), 5), []);
  t.done();
});

test('actions.jsonl：目录不存在会自动建（不能因为没 mkdir 就丢日志）', () => {
  const t = tmp();
  const log = createActionLog({ dir: join(t.dir, 'deep', 'nested') });
  log.append({ action: 'say' });
  assert.equal(readFileSync(log.file, 'utf8').trim().split('\n').length, 1);
  t.done();
});
