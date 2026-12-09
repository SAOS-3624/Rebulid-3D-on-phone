import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createCatalog, DEFAULT_DIR, DEFAULT_ALLOW_RISKS } from '../apps/mc-now/actions/catalog.js';

const cat = () => createCatalog({ dir: DEFAULT_DIR, capabilities: ['world', 'input'] });

/**
 * ⚠️ 这里**不钉绝对数量**：动作目录是数据，加动作不该让回归变红。
 * 钉的是"关键动作还在不在"和"过滤有没有生效" —— 那才是会出事的地方。
 */
test('catalog：读真目录 —— 两个场景、动作齐全、各有 stop', () => {
  const c = cat();
  assert.ok(c.actions().length >= 20, `动作太少（${c.actions().length}），像是目录被截断了`);
  assert.equal(c.goals().length, 2);
  assert.deepEqual(c.scenes.map((s) => s.scene).sort(), ['desktop', 'minecraft']);
  assert.deepEqual(DEFAULT_ALLOW_RISKS, ['read', 'move', 'build']);

  // 给 AI 的运动原语一个都不能少（act.mjs 和将来的插件都靠这几个）
  for (const id of ['turn', 'look', 'walk', 'strafe', 'jump', 'dig', 'attack', 'use', 'wait']) {
    assert.ok(c.get(id), `动作目录里少了 ${id}`);
  }
  // 每个场景都要有刹车
  assert.ok(c.getAll('stop').length >= 2, '每个场景都该有一个 stop');
});

test('catalog：按能力过滤 —— 只有 input 的 driver 看不到 goto/mine', () => {
  const c = createCatalog({ dir: DEFAULT_DIR, capabilities: ['input'] });
  const ids = c.ids();
  // 纯输入也能做的（键鼠原语 + 运动原语）
  for (const id of ['say', 'stop', 'key_press', 'turn', 'walk']) {
    assert.ok(ids.includes(id), `只有 input 时 ${id} 应该可见`);
  }
  // 要世界模型才定的，一律不给
  for (const id of ['goto', 'follow', 'come', 'mine', 'acquire']) {
    assert.equal(ids.includes(id), false, `${id} 要 world，不该出现在纯输入的能力里`);
  }
  assert.deepEqual(c.blockedBy(c.get('goto')).missing, ['world']);
  assert.ok(c.visibleActions().length < cat().visibleActions().length, '纯输入可见的应该更少');
});

test('catalog：destroy 默认禁用（不给模型看），但 driver 物理上能做', () => {
  const c = cat();
  const dig = c.get('dig');
  assert.equal(dig.risk, 'destroy');
  assert.equal(c.isVisible(dig), false, '默认不许给模型看');
  assert.equal(c.canRun(dig), true, '能力齐，只是风险开关关着');
  assert.ok(c.runnableIds().includes('dig'));

  const open = createCatalog({ dir: DEFAULT_DIR, capabilities: ['world', 'input'], allowRisks: [...DEFAULT_ALLOW_RISKS, 'destroy'] });
  assert.equal(open.isVisible(open.get('dig')), true);
  assert.ok(open.visibleActions().length > c.visibleActions().length, '打开 destroy 之后可见动作应该变多');
});

test('catalog：get / getAll —— stop 在两个场景各有一份', () => {
  const c = cat();
  assert.equal(c.getAll('stop').length, 2);
  assert.equal(c.get('stop').scene, 'desktop');
  assert.equal(c.get('stop', { scene: 'minecraft' }).title, '停下');
  assert.equal(c.get('acquire'), null, '默认只找原子动作');
  assert.equal(c.get('acquire', { kind: 'goal' }).postcondition, 'inventory.count(item) >= count');
});

test('catalog：prompt 只列能做的，目标带后置条件', () => {
  const c = cat();
  const text = c.prompt();
  assert.match(text, /能力：world\+input/);
  assert.match(text, /- say\(text: string ≤120字\)/);
  assert.match(text, /\[目标\] acquire/);
  assert.match(text, /完成条件 inventory\.count\(item\) >= count/);
  assert.equal(text.includes('- mine('), false, 'destroy 默认不该出现在 prompt 里');
  assert.equal(text.includes('- goto('), true);

  const inputOnly = createCatalog({ dir: DEFAULT_DIR, capabilities: ['input'] }).prompt();
  assert.equal(inputOnly.includes('- goto('), false);
});

test('catalog：requires 里写错能力名 → 当成缺能力（fail closed），不是放行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pn-cat-'));
  try {
    writeFileSync(join(dir, 'bad.json'), JSON.stringify({
      scene: 'bad', driver: 'dryrun',
      actions: [
        { id: 'fly', title: '飞', requires: ['worlds'], params: {}, timeoutMs: 1000, risk: 'move' },
        { id: 'stop', title: '停', requires: ['input'], params: {}, timeoutMs: 1000, risk: 'read' },
      ],
    }));
    const c = createCatalog({ dir, capabilities: ['world', 'input'] });
    assert.equal(c.isVisible(c.get('fly')), false);
    assert.deepEqual(c.blockedBy(c.get('fly')).unknown, ['worlds']);
    assert.equal(c.ids().includes('fly'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('catalog：文件坏了直接抛（目录是数据，坏了不能静默）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pn-cat-'));
  try {
    writeFileSync(join(dir, 'broken.json'), '{ not json');
    assert.throws(() => createCatalog({ dir, capabilities: ['input'] }), /读不了/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
