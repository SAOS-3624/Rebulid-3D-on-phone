#!/usr/bin/env node
/**
 * actions-demo.mjs — P0/P3 的当场演示：**读到事件 → 选动作 → 干跑 → 写日志**。
 *
 * ```
 * node scripts/actions-demo.mjs                  # 3 条事件 → 3 个动作（确定性选择器，全 dry-run）
 * node scripts/actions-demo.mjs --brain          # 同一批事件交给"大脑"（离线桩模型，整条链路走真的）
 * node scripts/actions-demo.mjs --brain-live     # 真的调模型（要 DEEPSEEK_API_KEY）
 * node scripts/actions-demo.mjs --goal           # 目标不存在 → postcondition_failed
 * node scripts/actions-demo.mjs --goal-ok        # 背包已有 → already_satisfied
 * node scripts/actions-demo.mjs --bench          # 20 个动作，量串行吞吐
 * ```
 *
 * 没有 `--live`。这一轮**不许**有任何真实输入 —— 传了直接退出 1。
 *
 * 退出码：0 = 演示结果符合预期；1 = 不符合（可以当冒烟测试用）。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { resolveParams } from '../packages/core/params.js';
import { createCatalog } from '../apps/mc-now/actions/catalog.js';
import { createSafety } from '../apps/mc-now/actions/safety.js';
import { createQueue } from '../apps/mc-now/actions/queue.js';
import { createActionLog, readJsonlWithSeq } from '../apps/mc-now/actions/log.js';
import { createActionRunner } from '../apps/mc-now/actions/runner.js';
import { createWorldView, runGoal } from '../apps/mc-now/actions/goal.js';
import { resolveDriver } from '../apps/mc-now/drivers/index.js';
import { createDriver as createDryrun } from '../apps/mc-now/drivers/dryrun.js';
import { createBrain } from '../packages/core/brain/index.js';
import { createChatClient } from '../packages/core/brain/client.js';
import { buildMessages } from '../packages/core/brain/prompt.js';

const argv = process.argv.slice(2);
const has = (k) => argv.includes(`--${k}`);
const val = (k, def) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};

if (has('live')) {
  console.error('这个演示永远 dry-run。要看真实执行，用 apps/mc-now/main.mjs --live（还要 --allow + --window-title）。');
  process.exit(1);
}

const outDir = val('out', 'out/actions');
const n = Math.max(1, Number(val('n', '3')) || 3);
mkdirSync(outDir, { recursive: true });

const params = resolveParams().values.action;
const catalog = createCatalog({ capabilities: ['world', 'input'] });
const safety = createSafety({ live: false, params });
const driver = resolveDriver({ name: 'dryrun', live: false, params });

const line = (s = '') => process.stdout.write(`${s}\n`);
const rule = (t) => line(`\n── ${t} ${'─'.repeat(Math.max(0, 58 - t.length))}`);

/**
 * 离线桩模型：**不联网、不花钱**，但走的是真链路（prompt → JSON → 校验 → 队列 → 日志）。
 * 它只会干两件事：强度≥200 → stop，其余 → say 报方位。
 * 真模型出错时退回的也是同一套规则（`createScriptedBrain`）。
 */
function createStubClient() {
  return {
    id: 'stub-llm',
    hasKey: true,
    async chat(messages) {
      const user = messages.at(-1)?.content ?? '';
      const dir = (user.match(/(左边|右边|正前)(上方|下方)?/) ?? ['正前'])[0];
      const m = user.match(/强度 ([\d.]+)/);
      const strength = m ? Number(m[1]) : 0;
      const body = strength >= 200
        ? { action: 'stop', args: {}, say: '先停一下' }
        : { action: 'say', args: { text: `${dir}有东西` }, say: '那边好像有东西' };
      return { ok: true, text: JSON.stringify(body), elapsedMs: 8, usage: { total_tokens: 118 } };
    },
  };
}

// ── 大脑 ────────────────────────────────────────────────────
let brain = null;
let brainLabel = 'scripted（确定性规则）';
if (has('brain') || has('brain-live')) {
  if (has('brain-live')) {
    const client = createChatClient({ endpoint: val('brain-endpoint', undefined), model: val('brain-model', undefined) });
    const made = createBrain({ kind: 'auto', catalog, params, client });
    brain = made.brain;
    brainLabel = `${brain.id}${made.why ? `（${made.why}）` : ` · ${client.model}`}`;
  } else {
    brain = createBrain({ kind: 'llm', catalog, params, client: createStubClient() }).brain;
    brainLabel = 'llm · 离线桩（prompt→JSON→校验→队列全走真的）';
  }
}

const log = createActionLog({ dir: outDir });
const runner = createActionRunner({
  dir: outDir,
  params,
  catalog,
  safety,
  driver,
  log,
  brain,
  onDecision: (d) => {
    if (d.queued) line(`  🧠 ${d.by}${d.fallbackReason ? `（${d.fallbackReason}）` : ''} → ${d.actionId} ${JSON.stringify(d.args ?? {})}`);
    else line(`  🧠 跳过（${d.reason}）`);
  },
});
const queue = runner.queue;

line('PlayNow 动作层 · 目录 / 队列 / 后置条件 / dry-run');
line(`目录：${catalog.scenes.map((s) => `${s.scene}(${s.actions}+${s.goals}g)`).join(' · ')}`);
line(`能力：${catalog.capabilities.join('+')}｜可见动作 ${catalog.visibleActions().length} 个｜允许 risk ${catalog.allowRisks.join('/')}（destroy 默认关）`);
line(`安全：live=${safety.live} → dryRun=${safety.dryRun}｜能力开关 ${JSON.stringify(safety.capabilities())}`);
line(`driver：${driver.id}${driver.degraded ? `（配置要 ${driver.requested}，已降级）` : ''}｜大脑：${brainLabel}`);

rule('给模型看的 prompt（只含能做的）');
line(catalog.prompt());

// ── 1. 事件 → 动作 ────────────────────────────────────────────
/** 没有真实事件时造 3 条（source=demo，一眼能看出不是真的）。 */
function seedEvents(dir, count) {
  const path = join(dir, 'events.demo.jsonl');
  const rows = [
    { sec: 25.0, cells: 4, strength: 56.8, trackId: 1, bbox: { x: 0.05, y: 0.90, w: 0.03, h: 0.06 }, hsv: [47, 107, 98] },
    { sec: 52.5, cells: 20, strength: 167.2, trackId: 2, bbox: { x: 0.88, y: 0.47, w: 0.08, h: 0.25 }, hsv: [12, 140, 90] },
    { sec: 78.5, cells: 56, strength: 241.9, trackId: 3, bbox: { x: 0.40, y: 0.10, w: 0.20, h: 0.30 }, hsv: [96, 60, 120] },
  ].slice(0, count);
  const text = rows.map((r) => JSON.stringify({
    v: 1, at: new Date().toISOString(), ...r, sheet: null, size: [800, 450], source: 'demo',
  })).join('\n');
  writeFileSync(path, `${text}\n`);
  return path;
}

let eventsPath = val('events', join('out', 'watch', 'events.jsonl'));
let items = readJsonlWithSeq(eventsPath, n);
let seeded = false;
if (items.length < n) {
  eventsPath = seedEvents(outDir, n);
  items = readJsonlWithSeq(eventsPath, n);
  seeded = true;
}
line(`\n事件：${eventsPath}${seeded ? '（样本，source=demo）' : ''} 取 ${items.length} 条`);

if (brain && items[0]) {
  const msgs = buildMessages({ event: items[0].rec, catalog, supports: driver.list(), history: [] });
  const chars = msgs.reduce((a, m) => a + m.content.length, 0);
  line(`一条真实 prompt：${chars} 字（约 ${Math.round(chars / 1.6)} token，system 部分可缓存）`);
}

rule('执行（全部 dry-run）');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 真模型一次 100–900ms，样本事件是连着造的（真实是 4 秒以上一条）：
// --brain-live 就一条一条来，桩模型快，给 40ms 就够。
const sequential = has('brain-live');
let evIdx = 0;
for (const { seq, rec } of items) {
  evIdx += 1;
  const r = runner.handleEvent(rec, seq);
  if (r.queued) line(`[seq=${seq}] ${r.actionId} ${JSON.stringify(r.args ?? {})} → 排队 · ${r.why ?? ''}`);
  else if (r.reason === 'deciding') line(`[seq=${seq}] 交给大脑…`);
  else line(`[seq=${seq}] 跳过：${r.reason}`);
  if (sequential) await runner.drain(20000);
  else if (brain && evIdx < items.length) await sleep(40);
}
await runner.drain(15000);

const st = runner.stats();
const done = st.ok + st.failed + st.cancelled;
line(`\n队列：${JSON.stringify({ ok: st.ok, failed: st.failed, cancelled: st.cancelled, pending: st.pending, simulated: st.simulated, deciding: st.deciding })}`);
line(`日志：${log.file}（${log.readTail(200).length} 行）`);
line(`零注入证据：driver.injected=${driver.injected}｜simulated ${st.simulated}/${done}｜live=${safety.live}`);

// ── 2. 压测：队列跑完 N 个动作 ───────────────────────────────
let bench = null;
if (has('bench')) {
  const count = Math.max(1, Number(val('bench', '20')) || 20);
  const perMs = Math.max(0, Number(val('bench-latency', '20')) || 0);
  const bdriver = createDryrun({ out: () => {}, latencyMs: perMs, capabilities: ['world', 'input'] });
  const bqueue = createQueue({ driver: bdriver, safety, params });
  const t0 = Date.now();
  const batch = Math.max(1, Math.min(params.queueMaxDepth - 1, 8));
  const rs = [];
  let inflight = [];
  for (let i = 0; i < count; i += 1) {
    inflight.push(bqueue.push({
      actionId: 'say', args: { text: `bench-${i + 1}` }, risk: 'read', timeoutMs: 5000, triggerEventSeq: i + 1,
    }));
    if (inflight.length >= batch) {
      rs.push(...await Promise.all(inflight));
      inflight = [];
    }
  }
  rs.push(...await Promise.all(inflight));
  const ms = Date.now() - t0;
  bench = { count, perMs, ms, ok: rs.filter((r) => r.ok).length, batch };
  rule(`压测：${count} 个动作（每个模拟 ${perMs}ms，批次 ${batch}）`);
  line(`完成 ${bench.ok}/${count}｜墙钟 ${ms}ms｜吞吐 ${(count / (ms / 1000)).toFixed(1)} 个/秒｜理论下限 ${count * perMs}ms（串行=不许快于它）`);
}

// ── 3. 目标：后置条件 ────────────────────────────────────────
let goalResult = null;
if (has('goal') || has('goal-ok')) {
  const ok = has('goal-ok');
  const world = createWorldView({ inventory: ok ? { stone: 20 } : {} });
  const goal = catalog.get('acquire', { kind: 'goal' });
  rule(`目标 acquire（背包 ${ok ? '石头×20' : '空'}）`);
  const r = await runGoal({
    goal,
    args: { item: 'stone', count: 16 },
    queue,
    world,
    catalog,
    triggerEventSeq: items[0]?.seq,
  });
  goalResult = r;
  line(JSON.stringify({
    ok: r.ok, goal: r.goal, reason: r.reason, detail: r.detail ?? null,
    postcondition: r.postcondition ? { expr: r.postcondition.expr, ok: r.postcondition.ok, detail: r.postcondition.detail } : null,
    steps: r.steps, deficit: r.deficit ?? null, elapsedMs: r.elapsedMs,
  }, null, 2));
}

// ── 4. 判据 ─────────────────────────────────────────────────
rule('判据');
const wrote = log.readTail(200);
const checks = [];
checks.push(['读到 3 条事件', items.length === 3]);
checks.push(['选出并执行 >=1 个动作', st.ok >= 1]);
checks.push(['每条都写了 actions.jsonl（带 triggerEventSeq）', wrote.length >= 1 && wrote.every((r) => r.triggerEventSeq != null)]);
checks.push(['零真实输入', driver.injected === 0 && safety.live === false && st.simulated === done]);
if (brain) {
  checks.push(['大脑选的动作进了日志（decidedBy 有值）', wrote.some((r) => r.decidedBy === 'llm' || r.decidedBy === 'scripted')]);
}
if (has('goal')) {
  checks.push(['目标不存在 → 不谎报成功', goalResult?.ok === false && goalResult?.reason === 'postcondition_failed']);
}
if (has('goal-ok')) {
  checks.push(['背包已有 → already_satisfied', goalResult?.ok === true && goalResult?.reason === 'already_satisfied']);
}
if (bench) {
  checks.push([`队列跑完 ${bench.count} 个动作（串行，不快于 ${bench.count * bench.perMs}ms）`, bench.ok === bench.count && bench.ms >= bench.count * bench.perMs]);
}
let bad = 0;
for (const [name, okv] of checks) {
  line(`${okv ? '✓' : '✗'} ${name}`);
  if (!okv) bad += 1;
}
process.exit(bad ? 1 : 0);
