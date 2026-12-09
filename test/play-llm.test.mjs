/**
 * play-llm.test.mjs — LLM 策略的**管道**测试。不联网、不烧 token。
 *
 * 真模型每次输出都不一样，拿它当测试只会得到一条"有时红有时绿"的测试。
 * 所以这里注入一个假的 `ask`，专门验那些**和模型聪不聪明无关**的东西：
 *
 * - 回包带 ```json 围栏 / 前后废话，能不能抠出来；
 * - 动作 id 写错，会不会重问一次而不是瞎凑；
 * - 重问还是错，会不会**老实失败**（而不是假装成功）；
 * - 整条链（loop + llmPolicy + adapter）跑起来，能不能真的把游戏打通。
 *
 * 真模型另有一条 `--policy llm` 的手动跑法，见 apps/play-now/llm.mjs 文件头。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseAction, buildLlmMessages, llmPolicy } from '../apps/play-now/llm.mjs';
import { playLoop } from '../apps/play-now/loop.mjs';
import { createAdapter } from '../apps/play-now/games/fps-demo/adapter.mjs';

/** 一个按剧本回话的假模型 */
const fakeAsk = (replies) => {
  let i = 0;
  const calls = [];
  const ask = async (messages, opts) => {
    calls.push({ messages, opts });
    const r = replies[Math.min(i++, replies.length - 1)];
    return { ok: true, text: typeof r === 'function' ? r() : r, elapsedMs: 1, usage: null };
  };
  ask.calls = calls;
  return ask;
};

test('parseAction：裸 JSON / 围栏 / 前后废话都能抠出来', () => {
  assert.deepEqual(parseAction('{"action":"forward","args":{"sec":1}}').action, 'forward');

  const fenced = '好的，我看看。\n```json\n{"see":"前面有墙","action":"turn-right","args":{"sec":0.5}}\n```\n就这样。';
  const p = parseAction(fenced);
  assert.equal(p.ok, true);
  assert.equal(p.action, 'turn-right');
  assert.equal(p.args.sec, 0.5);
  assert.equal(p.see, '前面有墙');
});

test('parseAction：字符串里带花括号不会把配平搞错', () => {
  const p = parseAction('{"see":"门上写着 {A} 这样的字","action":"forward","args":{}}');
  assert.equal(p.ok, true);
  assert.equal(p.action, 'forward');
});

test('parseAction：缺 action / 不是 JSON / 没闭合 —— 都要明确失败，不许猜', () => {
  assert.equal(parseAction('往前走一步').ok, false);
  assert.equal(parseAction('{"args":{}}').ok, false);
  assert.equal(parseAction('{"action":"forward"').ok, false);
  assert.equal(parseAction(null).ok, false);
});

test('parseAction：模型把 sec 写成字符串，要能纠正成数字', () => {
  const p = parseAction('{"action":"forward","args":{"sec":"2"}}');
  assert.equal(p.args.sec, 2);
  assert.equal(typeof p.args.sec, 'number');
});

test('buildLlmMessages：任务清单带勾、动作带参数、hints 原样进系统提示', () => {
  const a = createAdapter();
  const m = buildLlmMessages({
    frame: { buf: new Uint8Array(4 * 4 * 3), width: 4, height: 4 },
    tasks: a.tasks, done: { 'not-black': true }, actions: a.actions,
    hints: '开关是红色的', step: 0, maxSteps: 10,
  });
  const sys = m[0].content;
  assert.match(sys, /\[x\] not-black/);
  assert.match(sys, /\[ \] switch-on/);
  assert.match(sys, /- forward \[sec=1\]/);
  assert.match(sys, /开关是红色的/);
  // 用户消息里必须真的带图
  assert.equal(m[1].content[1].type, 'image_url');
  assert.match(m[1].content[1].image_url.url, /^data:image\/png;base64,/);
});

test('llmPolicy：动作 id 写错会重问一次，第二次对了就继续', async () => {
  const a = createAdapter();
  const ask = fakeAsk([
    '{"action":"jump","args":{}}',                       // 不存在的动作
    '{"action":"forward","args":{"sec":0.5}}',           // 改对了
  ]);
  const p = llmPolicy({ ask });
  const pick = await p.next({ frame: await a.sense(), marks: {}, adapter: a, step: 0 });
  assert.equal(pick.act, 'forward');
  assert.equal(ask.calls.length, 2, '应该问两次');
  // 重问的提示进的是 user 文本（历史里），不是 system
  assert.match(ask.calls[1].messages[1].content[0].text, /没有叫 "jump" 的动作/);
});

test('llmPolicy：两次都废 → 返回 null（循环会判失败，不会假装成功）', async () => {
  const a = createAdapter();
  const ask = fakeAsk(['我看看', '还是这样']);
  const p = llmPolicy({ ask });
  const pick = await p.next({ frame: await a.sense(), marks: {}, adapter: a, step: 0 });
  assert.equal(pick, null);
  assert.equal(p.last.ok, false);
});

test('llmPolicy：模型连不上 → 返回 null 并留下原因', async () => {
  const a = createAdapter();
  const p = llmPolicy({ ask: async () => ({ ok: false, error: 'HTTP 401', elapsedMs: 0 }) });
  assert.equal(await p.next({ frame: await a.sense(), marks: {}, adapter: a, step: 0 }), null);
  assert.match(p.last.why, /401/);
});

test('整条链：假模型按剧本走，loop 真的把 fps-demo 打通', async () => {
  const a = createAdapter();
  const plan = [
    '{"see":"正对着红色开关","action":"forward","args":{"sec":0.55}}',
    '{"see":"到开关跟前了","action":"interact","args":{}}',
    '{"see":"开关变绿了，得转身找路","action":"turn-right","args":{"sec":1.309}}',
    '{"see":"门开了，通道是蓝的","action":"forward","args":{"sec":11.5}}',
  ];
  const ask = fakeAsk(plan);
  const r = await playLoop(a, { policy: llmPolicy({ ask }), maxSteps: 8 });
  assert.equal(r.ok, true, r.why);
  assert.equal(r.steps, 4);
  assert.equal(ask.calls.length, 4);
});

test('llmPolicy：连着做同一个动作，第三轮会收到"你在重复"的提醒', async () => {
  const a = createAdapter();
  const ask = fakeAsk(['{"action":"turn-right","args":{"sec":1}}']);   // 永远同一个
  const p = llmPolicy({ ask });
  const frame = await a.sense();
  for (let i = 0; i < 3; i++) await p.next({ frame, marks: {}, adapter: a, step: i });

  // 第 4 次调用时，提示词里必须出现"换一个完全不同的做法"
  await p.next({ frame, marks: {}, adapter: a, step: 3 });
  const sys = ask.calls[ask.calls.length - 1].messages[0].content;
  assert.match(sys, /换一个完全不同的做法/);
});
