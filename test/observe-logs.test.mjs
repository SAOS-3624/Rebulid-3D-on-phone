import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createStateLog, readJsonl, readRun } from '../apps/mc-now/observe/logs.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'dsh-observe-'));

test('logs：state.jsonl 每行一条，自带 seq（和 events 的行号同一套口径）', () => {
  const dir = tmp();
  try {
    const log = createStateLog({ dir });
    const a = log.append({ ok: true, t: 1000, pos: [0, 100, 0], aim: 3 }, { why: 'tick', eventSeq: 7 });
    const b = log.append({ ok: false, t: 2000, reason: 'no_player' }, { why: 'tick' });
    assert.equal(a.seq, 1);
    assert.equal(b.seq, 2);
    assert.equal(a.why, 'tick');
    assert.equal(a.eventSeq, 7, '采样时"最近一条事件是第几条"必须留着，不然对不上');
    assert.equal(a.at, new Date(1000).toISOString());
    assert.equal(log.seq, 2);

    const lines = readFileSync(join(dir, 'state.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[1]).seq, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('logs：readJsonl 坏行跳过但行号不错位（triggerEventSeq 全靠它）', () => {
  const dir = tmp();
  try {
    const p = join(dir, 'x.jsonl');
    appendFileSync(p, '{"a":1}\n');
    appendFileSync(p, 'not json\n');
    appendFileSync(p, '{"a":3}\n');
    const rows = readJsonl(p);
    assert.deepEqual(rows.map((r) => r.seq), [1, 3]);
    assert.equal(rows[1].rec.a, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('logs：readRun 三份日志一起读，缺哪份就是空数组（不抛）', () => {
  const dir = tmp();
  try {
    appendFileSync(join(dir, 'events.jsonl'), '{"kind":"idle","sec":1}\n');
    appendFileSync(join(dir, 'actions.jsonl'), '{"action":"chop","ok":true}\n');
    appendFileSync(join(dir, 'state.jsonl'), '{"v":1,"seq":1,"ok":true,"pos":[0,100,0]}\n');
    const run = readRun(dir);
    assert.equal(run.events.length, 1);
    assert.equal(run.events[0].seq, 1);
    assert.equal(run.actions.length, 1);
    assert.equal(run.states.length, 1);
    assert.equal(run.manifest, null);

    const empty = readRun(join(dir, 'nope'));
    assert.deepEqual([empty.events, empty.actions, empty.states], [[], [], []]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
