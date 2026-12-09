import test from 'node:test';
import assert from 'node:assert/strict';

import { parseKey, parseCombo, keyName, EXTENDED } from '../apps/mc-now/drivers/keyboard/keys.js';
import { createDriver } from '../apps/mc-now/drivers/keyboard/index.js';
import { resolveParams } from '../packages/core/params.js';

const P = { ...resolveParams({}).values.action, focusPollMs: 20, injectGapMs: 2, typeChunkGapMs: 2, typeChunkChars: 8 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 假宿主：记录每一条 op，前台标题可改。**不注入任何东西。** */
function fakeHost(opts = {}) {
  const sent = [];
  const state = { title: opts.title ?? '无标题 - 记事本', failOn: opts.failOn ?? null };
  return {
    sent,
    state,
    ops: () => sent.map((x) => x.op),
    keys: () => sent.filter((x) => x.op === 'key').map((x) => ({ vk: x.vk, down: x.down })),
    async waitReady() { return true; },
    async send(op) {
      sent.push({ ...op });
      if (op.op === 'foreground') return { ok: true, id: 1, title: state.title, pid: 4242, hwnd: 7 };
      if (state.failOn && state.failOn === op.op) return { ok: false, id: 2, error: '注入失败（测试）' };
      return { ok: true, id: 2 };
    },
    async close() { state.closed = true; },
    get stderrTail() { return []; },
    get exited() { return false; },
  };
}

const mk = (o = {}) => {
  const host = o.host ?? fakeHost(o.hostOpts);
  // 注意：不能写 `o.windowTitle ?? 默认值` —— 显式传 null 会被 ?? 吃掉，
  // 那样"没配白名单"这条根本测不到。
  const windowTitle = 'windowTitle' in o ? o.windowTitle : '记事本|Notepad';
  const driver = createDriver({ host, params: P, windowTitle, ...o.opts });
  return { host, driver };
};

// ── 键位表 ────────────────────────────────────────────────────
test('keys：字母/数字/功能键/符号都能解析成正确的 VK', () => {
  assert.equal(parseKey('w').vk, 0x57);
  assert.equal(parseKey('W').vk, 0x57);
  assert.equal(parseKey('a').vk, 0x41);
  assert.equal(parseKey('7').vk, 0x37);
  assert.equal(parseKey('f1').vk, 0x70);
  assert.equal(parseKey('f12').vk, 0x7b);
  assert.equal(parseKey('f24').vk, 0x87);
  assert.equal(parseKey('space').vk, 0x20);
  assert.equal(parseKey('enter').vk, 0x0d);
  assert.equal(parseKey('esc').vk, 0x1b);
  assert.equal(parseKey('escape').vk, 0x1b);
  assert.equal(parseKey('minus').vk, 0xbd);
  assert.equal(parseKey('numplus'), null, '不认识的键必须返回 null，不许猜');
});

test('keys：扩展键带 extended 标志（方向键不能变成小键盘数字）', () => {
  for (const k of ['up', 'down', 'left', 'right', 'delete', 'home', 'end', 'pageup', 'pagedown', 'insert']) {
    assert.equal(parseKey(k).extended, true, k);
  }
  assert.equal(parseKey('a').extended, false);
  assert.equal(EXTENDED.has(0x26), true);
});

test('keys：组合键 = 修饰在前，主键最后；两个主键算错', () => {
  const combo = parseCombo('ctrl+shift+esc');
  assert.deepEqual(combo.map((k) => k.vk), [0x11, 0x10, 0x1b]);
  assert.equal(combo[2].modifier, false);
  assert.equal(parseCombo('ctrl+a+b'), null, '两个主键不是组合键');
  assert.equal(parseCombo('ctrl+'), null);
  assert.equal(parseCombo('nope+x'), null);
  assert.equal(parseCombo('a').length, 1);
});

test('keys：反查名字给日志用', () => {
  assert.equal(keyName(0x57), 'w');
  assert.equal(keyName(0x11), 'ctrl');
  assert.equal(keyName(0x99), 'vk:153');
});

// ── 安全闸 ────────────────────────────────────────────────────
test('keyboard：没配白名单 → 一步都不注入（fail closed）', async () => {
  const { host, driver } = mk({ windowTitle: null });
  const r = await driver.run('key_press', { key: 'W' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_whitelist');
  assert.deepEqual(host.keys(), [], '不许发出任何按键');
  assert.equal(driver.injected, 0);
});

test('keyboard：前台不是白名单窗口 → focus_lost，零注入', async () => {
  const { host, driver } = mk({ hostOpts: { title: '微信' } });
  const r = await driver.run('key_press', { key: 'W' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'focus_lost');
  assert.match(r.detail, /微信/);
  assert.deepEqual(host.keys(), []);
});

test('keyboard：stop 永远放行（刹车不能被白名单拦住）', async () => {
  const { host, driver } = mk({ windowTitle: null });
  const r = await driver.run('stop', {});
  assert.equal(r.ok, true);
  assert.deepEqual(host.ops(), ['releaseAll']);
});

// ── 完成判定 ──────────────────────────────────────────────────
test('keyboard：key_press 按 times 次，每次都 down+up，并计数', async () => {
  const { host, driver } = mk();
  const r = await driver.run('key_press', { key: 'W', times: 3 });
  assert.equal(r.ok, true);
  assert.deepEqual(host.keys(), [
    { vk: 0x57, down: true }, { vk: 0x57, down: false },
    { vk: 0x57, down: true }, { vk: 0x57, down: false },
    { vk: 0x57, down: true }, { vk: 0x57, down: false },
  ]);
  assert.equal(driver.injected, 6);
  assert.match(r.detail, /W/);
});

test('keyboard：key_hold 按住到时间才返回，且必松手', async () => {
  const { host, driver } = mk();
  const t0 = Date.now();
  const r = await driver.run('key_hold', { key: 'W', ms: 120 });
  assert.equal(r.ok, true);
  assert.ok(Date.now() - t0 >= 110, '没按够时间就返回了');
  assert.deepEqual(host.keys(), [{ vk: 0x57, down: true }, { vk: 0x57, down: false }]);
});

test('keyboard：按住时被取消 → 返回 cancelled，但**必须先松手**', async () => {
  const { host, driver } = mk();
  const p = driver.run('key_hold', { key: 'W', ms: 5000 });
  await sleep(60);
  driver.cancel('test');
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'cancelled');
  const keys = host.keys();
  assert.equal(keys.at(-1).down, false, '最后一个动作必须是松手');
  assert.equal(host.ops().includes('releaseAll'), true);
});

test('keyboard：type_text 切块发送，块数正确', async () => {
  const { host, driver } = mk();
  const text = 'a'.repeat(20);
  const r = await driver.run('type_text', { text });
  assert.equal(r.ok, true);
  const types = host.sent.filter((x) => x.op === 'type');
  assert.equal(types.length, 3, '20 字 / 8 字一块 = 3 块');
  assert.equal(types.map((t) => t.text).join(''), text);
  assert.match(r.detail, /20 字/);
});

test('keyboard：打字中途被取消 → cancelled，已发的块不撤回', async () => {
  const { host, driver } = mk({ opts: { params: { ...P, typeChunkChars: 4, typeChunkGapMs: 30 } } });
  const p = driver.run('type_text', { text: 'abcdefghijklmnop' });
  await sleep(45);
  driver.cancel();
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'cancelled');
  const sentText = host.sent.filter((x) => x.op === 'type').map((t) => t.text).join('');
  assert.ok(sentText.length >= 4 && sentText.length < 16, `实际发了 ${sentText.length} 字`);
});

test('keyboard：换行发 CR（Windows 里 LF 不一定换行）', async () => {
  const { host, driver } = mk();
  await driver.run('type_text', { text: 'a\nb' });
  const sentText = host.sent.filter((x) => x.op === 'type').map((t) => t.text).join('');
  assert.equal(sentText, 'a\rb');
});

test('keyboard：未知键 / 未知鼠标键 → failed，且不猜', async () => {
  const { host, driver } = mk();
  assert.equal((await driver.run('key_press', { key: '不存在的键' })).reason, 'failed');
  assert.equal((await driver.run('click', { button: 'side' })).reason, 'failed');
  assert.equal(host.keys().length, 0);
});

// ── 焦点监控 ──────────────────────────────────────────────────
test('keyboard：运行中焦点跑掉 → ≤100ms 内 cancel + 松手', async () => {
  const host = fakeHost({ title: '无标题 - 记事本' });
  const driver = createDriver({ host, params: P, windowTitle: '记事本' });
  const p = driver.run('key_hold', { key: 'W', ms: 3000 });
  await sleep(60);
  host.state.title = '微信';            // 用户切走了
  const t0 = Date.now();
  const r = await p;
  const dt = Date.now() - t0;
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'focus_lost');
  assert.ok(dt < 150, `焦点切走后 ${dt}ms 才停，要求 ≤100ms 量级`);
  assert.equal(host.keys().at(-1).down, false);
});

// ── 暂停 / 销毁 ───────────────────────────────────────────────
test('keyboard：pause 立刻松手，暂停期间不发任何输入', async () => {
  const { host, driver } = mk();
  driver.pause();
  assert.equal(host.ops().at(-1), 'releaseAll', '暂停 = 立刻松手');
  const r = await driver.run('key_press', { key: 'W' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'cancelled');
  assert.equal(host.keys().length, 0);
  driver.resume();
  assert.equal((await driver.run('key_press', { key: 'W' })).ok, true);
});

test('keyboard：dispose 会松手并关掉宿主', async () => {
  const { host, driver } = mk();
  await driver.dispose();
  assert.equal(host.ops().includes('releaseAll'), true);
  assert.equal(host.state.closed, true);
  assert.equal((await driver.run('key_press', { key: 'W' })).reason, 'failed');
});

test('keyboard：combo 修饰键先下、主键最后，松开逆序', async () => {
  const { host, driver } = mk();
  const r = await driver.run('combo', { keys: 'ctrl+shift+esc' });
  assert.equal(r.ok, true);
  assert.deepEqual(host.keys(), [
    { vk: 0x11, down: true },
    { vk: 0x10, down: true },
    { vk: 0x1b, down: true },
    { vk: 0x1b, down: false },
    { vk: 0x10, down: false },
    { vk: 0x11, down: false },
  ]);
});

test('keyboard：combo 写错了 → failed，一个键都不按', async () => {
  const { host, driver } = mk();
  const r = await driver.run('combo', { keys: 'ctrl+a+b' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'failed');
  assert.equal(host.keys().length, 0);
});

test('keyboard：list() 不含 macro_sequence（没有模板表就别摆出来）', () => {
  const { driver } = mk();
  const list = driver.list();
  assert.ok(list.includes('key_press') && list.includes('stop') && list.includes('combo'));
  assert.equal(list.includes('macro_sequence'), false);
});
