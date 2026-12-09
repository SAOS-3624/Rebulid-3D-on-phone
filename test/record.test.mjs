import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verify } from '../scripts/record.mjs';

test('自检：文件不存在 → 不许说"录好了"', () => {
  const r = verify(join(tmpdir(), 'play-now-不存在的文件.mp4'));
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /不存在/);
});

test('自检：只有几十字节 → 报"根本没写东西"', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-rec-'));
  const f = join(dir, 'tiny.mp4');
  writeFileSync(f, Buffer.alloc(28));
  const r = verify(f);
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /字节/);
});

test('自检：随机字节 → 当成"打不开"，而不是崩掉', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-rec-'));
  const f = join(dir, 'garbage.mp4');
  writeFileSync(f, Buffer.alloc(64 * 1024, 0x41));
  const r = verify(f);
  assert.equal(r.ok, false);
  assert.ok(r.problems.length > 0);
});
