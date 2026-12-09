import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createChatClient } from '../packages/core/brain/client.js';
import { resetKeyCache, resolveApiKey } from '../packages/core/brain/key.js';
import { buildMessages, buildObservation, direction } from '../packages/core/brain/prompt.js';
import { validateDecision, extractJson } from '../packages/core/brain/validate.js';
import { createLlmBrain, createScriptedBrain, createBrain } from '../packages/core/brain/index.js';
import { createCatalog, DEFAULT_DIR } from '../apps/mc-now/actions/catalog.js';
import { resolveParams } from '../packages/core/params.js';

const P = resolveParams({}).values.action;
const catalog = createCatalog({ dir: DEFAULT_DIR, capabilities: ['world', 'input'] });
const ev = (o = {}) => ({ v: 1, sec: 10, cells: 20, strength: 120, trackId: 1, bbox: { x: 0.85, y: 0.45, w: 0.08, h: 0.2 }, ...o });

/** 本地桩服务器：不联网、不花钱。 */
async function stub(handler) {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => handler(req, res, body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise((r) => server.close(r)),
  };
}
const reply = (content) => (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 42 } }));
};

// ── 解析与校验 ────────────────────────────────────────────────
test('brain：能从 ```json 围栏/废话里抠出 JSON', () => {
  assert.deepEqual(extractJson('{"action":"say","args":{}}'), { action: 'say', args: {} });
  assert.deepEqual(extractJson('好的：\n```json\n{"action":"stop"}\n```\n完毕'), { action: 'stop' });
  assert.equal(extractJson('完全不是 JSON'), null);
  assert.equal(extractJson(''), null);
});

test('brain：合法决策原样通过', () => {
  const v = validateDecision({ action: 'say', args: { text: '左边有东西' }, say: '好像有东西' }, { catalog });
  assert.equal(v.ok, true);
  assert.equal(v.actionId, 'say');
  assert.equal(v.args.text, '左边有东西');
  assert.equal(v.say, '好像有东西');
});

test('brain：不存在的动作 / driver 不支持的动作都拒', () => {
  assert.equal(validateDecision({ action: 'fly' }, { catalog }).reason, 'unknown_action');
  assert.equal(validateDecision({ action: 'mine' }, { catalog }).reason, 'not_visible', 'destroy 默认不该给模型看');
  assert.equal(validateDecision({ action: 'say' }, { catalog, supports: ['stop'] }).reason, 'unsupported');
});

test('brain：参数越界夹回去并记录，类型不对直接拒', () => {
  const clamped = validateDecision({ action: 'key_hold', args: { key: 'w', ms: 999999 } }, { catalog });
  assert.equal(clamped.ok, true);
  assert.equal(clamped.args.ms, 10000);
  assert.match(clamped.notes.join(), /越界/);

  assert.equal(validateDecision({ action: 'key_hold', args: { key: 'w', ms: '很久' } }, { catalog }).reason, 'bad_args');
  assert.equal(validateDecision({ action: 'click', args: { button: 'side' } }, { catalog }).reason, 'bad_args');
});

test('brain：缺必填参数拒，多余参数丢掉并记录', () => {
  assert.equal(validateDecision({ action: 'goto', args: { x: 1 } }, { catalog }).reason, 'bad_args');
  const v = validateDecision({ action: 'say', args: { text: 'hi', reason: '我觉得' } }, { catalog });
  assert.equal(v.ok, true);
  assert.deepEqual(v.dropped, ['reason']);
});

test('brain：超长字符串截断（不是拒）', () => {
  const v = validateDecision({ action: 'say', args: { text: 'x'.repeat(300) } }, { catalog });
  assert.equal(v.ok, true);
  assert.equal(v.args.text.length, 120);
  assert.match(v.notes.join(), /截断/);
});

// ── 提示词 ────────────────────────────────────────────────────
test('prompt：只列 driver 支持的动作，带方位和最近几条', () => {
  const msgs = buildMessages({
    event: ev(),
    catalog,
    supports: ['say', 'stop'],
    history: [ev({ sec: 5, strength: 80 })],
  });
  const sys = msgs[0].content;
  const user = msgs[1].content;
  assert.match(sys, /- say\(/);
  assert.match(sys, /- stop\(/);
  assert.equal(sys.includes('- goto('), false, '不支持的动作不许出现在清单里');
  assert.match(user, /当前：10\.0s/);
  assert.match(user, /右边/);
  assert.match(user, /之前：5\.0s/);
  assert.equal(direction({ x: 0.02, y: 0.02, w: 0.1, h: 0.1 }), '左边上方');
  assert.match(buildObservation({ event: ev() }), /强度 120\.0/);
});

// ── 客户端（本地桩）───────────────────────────────────────────
test('client：200 正常取 content；没 key 直接拒', async () => {
  const s = await stub(reply('{"action":"stop"}'));
  try {
    const c = createChatClient({ endpoint: s.url, apiKey: 'k', model: 'm' });
    const r = await c.chat([{ role: 'user', content: 'hi' }]);
    assert.equal(r.ok, true);
    assert.equal(r.text, '{"action":"stop"}');
    assert.deepEqual(r.usage, { total_tokens: 42 });

    const noKey = createChatClient({ endpoint: s.url, apiKey: '' });
    assert.equal((await noKey.chat([])).ok, false);
  } finally { await s.close(); }
});

test('client：500 和超时都返回 ok:false，不抛', async () => {
  const bad = await stub((req, res) => { res.writeHead(500); res.end('boom'); });
  try {
    const c = createChatClient({ endpoint: bad.url, apiKey: 'k', timeoutMs: 500 });
    const r = await c.chat([]);
    assert.equal(r.ok, false);
    assert.match(r.error, /HTTP 500/);
  } finally { await bad.close(); }

  const slow = await stub(() => { /* 永不回包 */ });
  try {
    const c = createChatClient({ endpoint: slow.url, apiKey: 'k', timeoutMs: 200 });
    const r = await c.chat([]);
    assert.equal(r.ok, false);
    assert.match(r.error, /超时/);
    assert.ok(r.elapsedMs >= 150);
  } finally { await slow.close(); }
});

// ── 两种大脑 ──────────────────────────────────────────────────
test('brain：llm 正常 → by=llm', async () => {
  const s = await stub(reply('{"action":"say","args":{"text":"左边有东西"},"say":"那边" }'));
  try {
    const client = createChatClient({ endpoint: s.url, apiKey: 'k' });
    const brain = createLlmBrain({ client, catalog, params: P });
    const d = await brain.decide(ev(), { supports: ['say', 'stop'] });
    assert.equal(d.actionId, 'say');
    assert.equal(d.by, 'llm');
    assert.equal(brain.stats().ok, 1);
  } finally { await s.close(); }
});

test('brain：坏 JSON / 未知动作 → 退回确定性规则，并写明原因', async () => {
  for (const content of ['我觉得应该跑', '{"action":"fly"}']) {
    const s = await stub(reply(content));
    try {
      const client = createChatClient({ endpoint: s.url, apiKey: 'k' });
      const brain = createLlmBrain({ client, catalog, params: P, fallback: createScriptedBrain({ catalog, params: P }) });
      const d = await brain.decide(ev({ strength: 100 }), { supports: ['say', 'stop'] });
      assert.equal(d.by, 'scripted');
      assert.match(d.fallbackReason, /bad_decision/);
      assert.equal(d.actionId, 'say', '兜底也要给出一个动作');
    } finally { await s.close(); }
  }
});

test('brain：模型 500 → 退回确定性规则（不抛、不卡）', async () => {
  const s = await stub((req, res) => { res.writeHead(500); res.end('x'); });
  try {
    const client = createChatClient({ endpoint: s.url, apiKey: 'k' });
    const brain = createLlmBrain({ client, catalog, params: P });
    const d = await brain.decide(ev(), { supports: ['say', 'stop'] });
    assert.equal(d.by, 'scripted');
    assert.match(d.fallbackReason, /llm_failed/);
  } finally { await s.close(); }
});

test('brain：没有 key 就自动退回 scripted，并说明为什么', () => {
  const made = createBrain({ kind: 'auto', catalog, client: createChatClient({ apiKey: '' }) });
  assert.equal(made.brain.id, 'scripted');
  assert.equal(made.degraded, true);
  assert.match(made.why, /key/);
});

test('brain：scripted 的 by 标记正确，且遵守 supports', async () => {
  const b = createScriptedBrain({ catalog, params: P });
  const d = await b.decide(ev({ strength: 100 }), { supports: ['say', 'stop'] });
  assert.equal(d.by, 'scripted');
  assert.equal(d.actionId, 'say');
  const skipped = await b.decide(ev({ trackId: 9 }), { supports: ['stop'] });
  assert.equal(skipped.skip, true);
  assert.equal(skipped.reason, 'unsupported_by_driver');
});

// ── 看图 ──────────────────────────────────────────────────────
test('prompt：有图就走多模态，没有就纯字符串', () => {
  const withImg = buildMessages({ event: ev(), catalog, supports: ['say', 'stop'], imageDataUrl: 'data:image/png;base64,AAA' });
  assert.equal(Array.isArray(withImg[1].content), true);
  assert.equal(withImg[1].content[0].type, 'text');
  assert.equal(withImg[1].content[1].type, 'image_url');
  assert.match(withImg[1].content[1].image_url.url, /^data:image\/png;base64,/);
  assert.match(withImg[0].content, /先看"现在"那格/);

  const noImg = buildMessages({ event: ev(), catalog, supports: ['say', 'stop'] });
  assert.equal(typeof noImg[1].content, 'string');
});

test('brain：模型说的 see 被保留下来（给人和日志核对"看懂没有"）', () => {
  const v = validateDecision({ see: '玩家站在草地上，旁边停着小飞机', action: 'say', args: { text: 'x' } }, { catalog });
  assert.equal(v.ok, true);
  assert.equal(v.saw, '玩家站在草地上，旁边停着小飞机');
  assert.equal(validateDecision({ action: 'say', args: { text: 'x' } }, { catalog }).saw, null);
});

test('brain：图读不出来就退回纯文字，不许崩', async () => {
  const fake = {
    hasKey: true,
    async chat(messages) {
      // 断言进来的是纯文字（没有 image_url）
      assert.equal(typeof messages[1].content, 'string');
      return { ok: true, text: '{"see":"看不清","action":"say","args":{"text":"hi"}}', elapsedMs: 5 };
    },
  };
  const brain = createLlmBrain({ client: fake, catalog, params: P });
  const d = await brain.decide(ev(), { supports: ['say', 'stop'], image: 'D:/不存在这个文件.png' });
  assert.equal(d.by, 'llm');
  assert.equal(d.vision, false);
  assert.equal(d.saw, '看不清');
  assert.equal(brain.stats().vision, 0);
});


// ---------------------------------------------------------------- key 从哪来

test('key 文件：只写一行 sk-xxx 能读出来', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pn-key-'));
  const f = join(dir, 'deepseek.key');
  writeFileSync(f, 'sk-abcdefghijklmnop\n', 'utf8');
  const old = process.env.DSH_BRAIN_KEY_FILE;
  delete process.env.DSH_BRAIN_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  process.env.DSH_BRAIN_KEY_FILE = f;
  resetKeyCache();
  try {
    assert.equal(resolveApiKey(), 'sk-abcdefghijklmnop');
  } finally {
    resetKeyCache();
    if (old === undefined) delete process.env.DSH_BRAIN_KEY_FILE;
    else process.env.DSH_BRAIN_KEY_FILE = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('key 文件：写成 ENV=sk-xxx 也认（有人习惯复制 .env 那行）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pn-key-'));
  const f = join(dir, 'deepseek.key');
  writeFileSync(f, 'DEEPSEEK_API_KEY=sk-zzzzzzzzzzzz\n', 'utf8');
  const old = process.env.DSH_BRAIN_KEY_FILE;
  delete process.env.DSH_BRAIN_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  process.env.DSH_BRAIN_KEY_FILE = f;
  resetKeyCache();
  try {
    assert.equal(resolveApiKey(), 'sk-zzzzzzzzzzzz');
  } finally {
    resetKeyCache();
    if (old === undefined) delete process.env.DSH_BRAIN_KEY_FILE;
    else process.env.DSH_BRAIN_KEY_FILE = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('显式传空字符串 = 明确没有 key，不许落回到磁盘上的真 key', () => {
  const c = createChatClient({ apiKey: '' });
  assert.equal(c.hasKey, false);
});
