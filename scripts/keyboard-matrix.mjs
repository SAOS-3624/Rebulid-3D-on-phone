#!/usr/bin/env node
/**
 * keyboard-matrix.mjs — P1 的打字正确性矩阵：8 组文本，每组一个全新的假目标窗口。
 *
 * 为什么单列一个脚本：`keyboard-selftest.mjs` 验的是"安全闸 + 完成判定"，
 * 这里验的是"一个字都不能错"——中文、空格、大写、符号、换行、长文本轮着来。
 * 目标窗口是自写的 TextBox（每 100ms 落盘），不用记事本（多标签 + 会话恢复 + 吞键）。
 *
 * 用法：node scripts/keyboard-matrix.mjs   （会抢焦点）
 * 退出码：0 全对；1 有错
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDriver } from '../apps/mc-now/drivers/keyboard/index.js';
import { spawnHost } from '../apps/mc-now/drivers/keyboard/host.js';

const TARGET = fileURLToPath(new URL('../test/fixtures/kb-target.ps1', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const codes = (s) => [...s].map((c) => c.codePointAt(0).toString(16)).join(' ');

const CASES = [
  { name: 'A 16 字 一块', text: 'abcdefghijklmnop', chunk: 16 },
  { name: 'B 17 字 两块', text: 'abcdefghijklmnopq', chunk: 16 },
  { name: 'C 20 字 chunk=8', text: 'abcdefghijklmnopqrst', chunk: 8 },
  { name: 'D 24 字 一块', text: 'abcdefghijklmnopqrstuvwx', chunk: 24 },
  { name: 'E 带空格', text: 'HELLO-12345 second line', chunk: 16 },
  { name: 'F 中文', text: '第二行 abc 中文', chunk: 16 },
  { name: 'G 大写+符号', text: 'AbC ~!@#$%^&*()_+{}', chunk: 16 },
  { name: 'H 长文本 200 字', text: 'x'.repeat(120) + ' 中文混排 ' + 'abc'.repeat(10), chunk: 16 },
];

const host = spawnHost({});
if (!await host.waitReady(20000)) {
  console.log('宿主没起来：', host.stderrTail.join('\n'));
  process.exit(1);
}

let bad = 0;
for (const c of CASES) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-kbt-'));
  const token = `kbt${process.pid}_${Math.floor(Math.random() * 10000)}`;
  const outFile = join(dir, 'text.txt');
  const readyFile = join(dir, 'ready.txt');

  const target = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', TARGET,
    '-Token', token, '-Out', outFile, '-ReadyFile', readyFile,
  ], { stdio: 'ignore', windowsHide: false });

  let driver = null;
  try {
    for (let i = 0; i < 150 && !existsSync(readyFile); i += 1) await sleep(60);
    if (!existsSync(readyFile)) { console.log(`✗ ${c.name} 假目标没起来`); bad += 1; continue; }
    await sleep(200);

    let fg = null;
    for (let i = 0; i < 60; i += 1) {
      const r = await host.send({ op: 'foreground' }, { timeoutMs: 2000 });
      if (r?.ok && String(r.title).includes(token)) { fg = r; break; }
      await sleep(60);
    }
    if (!fg) { console.log(`✗ ${c.name} 假目标不在前台`); bad += 1; continue; }

    driver = createDriver({
      host, windowTitle: token, scanCodes: false,
      params: { focusPollMs: 100, injectGapMs: 6, typeChunkChars: c.chunk, typeChunkGapMs: 8 },
    });
    await driver.init();

    const t0 = Date.now();
    const r = await driver.run('type_text', { text: c.text });
    const ms = Date.now() - t0;
    await sleep(250);
    const got = existsSync(outFile) ? readFileSync(outFile, 'utf8') : '';
    const ok = got === c.text;
    console.log(`${ok ? '✓' : '✗'} ${c.name}  ${ms}ms  ${ok ? '' : `got ${got.length}/${c.text.length}`}`);
    if (!ok) {
      bad += 1;
      console.log(`   want: ${codes(c.text)}`);
      console.log(`   got : ${codes(got)}`);
      console.log(`   type: ok=${r.ok} ${r.detail ?? ''}`);
    }
  } finally {
    try { if (driver) await driver.run('stop', {}); } catch { /* ignore */ }
    try { target.kill(); } catch { /* ignore */ }
    await sleep(120);
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

await host.close();
console.log(bad ? `\n✗ ${bad}/${CASES.length} 没过` : `\n✓ ${CASES.length} 全过`);
process.exit(bad ? 1 : 0);
