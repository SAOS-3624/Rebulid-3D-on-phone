import test from 'node:test';
import assert from 'node:assert/strict';

import { BOOLEAN_FLAGS, DEFAULT_ARGS, HELP, parseArgs } from '../apps/mc-now/cli.js';

test('cli：不认识的开关直接抛，不许静默忽略', () => {
  assert.throws(() => parseArgs(['--nope']), /不认识的参数/);
});

test('cli：三种输入源', () => {
  assert.equal(parseArgs(['--file', 'a.mp4']).kind, 'file');
  assert.equal(parseArgs(['--file', 'a.mp4']).file, 'a.mp4');
  assert.equal(parseArgs(['--screen']).kind, 'screen');
  assert.equal(parseArgs(['--stdin']).kind, 'stdin');
  assert.equal(parseArgs([]).kind, null);
});

test('cli：默认值只有一份（DEFAULT_ARGS），解析出来的不许多字段', () => {
  const a = parseArgs(['--screen']);
  for (const k of Object.keys(DEFAULT_ARGS)) assert.ok(k in a, `缺字段 ${k}`);
  assert.equal(a.every, 20);
  assert.equal(a.width, 800);
  assert.equal(a.brain, 'off');
  assert.equal(a.restart, true);
});

test('cli：--set 累加，短写法折算成同一个 key', () => {
  const a = parseArgs(['--screen', '--fps', '15', '--set', 'gate.tau=30,gate.minCells=4', '--long-edge', '900']);
  assert.deepEqual(a.sets, ['capture.fps=15', 'gate.tau=30', 'gate.minCells=4', 'wake.longEdgePx=900']);
});

test('cli：--mc 拆主机端口，端口缺省 25565', () => {
  const a = parseArgs(['--screen', '--mc', '127.0.0.1:52134']);
  assert.equal(a.mcHost, '127.0.0.1');
  assert.equal(a.mcPort, 52134);
  const b = parseArgs(['--screen', '--mc', 'localhost']);
  assert.equal(b.mcHost, 'localhost');
  assert.equal(b.mcPort, 25565);
});

test('cli：--live 与 driver / allow / window-title 都解出来', () => {
  const a = parseArgs(['--screen', '--live', '--driver', 'keyboard', '--allow', 'injectInput', '--window-title', '记事本']);
  assert.equal(a.live, true);
  assert.equal(a.driver, 'keyboard');
  assert.equal(a.allow, 'injectInput');
  assert.equal(a.windowTitle, '记事本');
});

test('cli：--size 拆宽高，--beep 系列互斥成一句', () => {
  assert.equal(parseArgs(['--size', '1024x576']).width, 1024);
  assert.equal(parseArgs(['--size', '1024x576']).height, 576);
  assert.equal(parseArgs(['--no-beep']).beepMode, 'off');
  assert.equal(parseArgs(['--beep', 'bell']).beepMode, 'bell');
});

test('cli：帮助里写的每个开关，解析器都得认（文档与代码不许走散）', () => {
  const flags = [...new Set([...HELP.matchAll(/(?:^|\s)(--[a-z][a-z-]*)/gm)].map((m) => m[1]))];
  assert.ok(flags.length > 20, `从帮助里只抠到 ${flags.length} 个开关，正则坏了`);
  for (const f of flags) {
    const argv = BOOLEAN_FLAGS.has(f) ? ['--screen', f] : ['--screen', f, f === '--file' ? 'a.mp4' : '12'];
    assert.doesNotThrow(() => parseArgs(argv), `帮助里有 ${f}，解析器不认识`);
  }
});
