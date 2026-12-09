#!/usr/bin/env node
/**
 * apps/mc-now/fake-host.mjs — 假宿主：循环「调模型 → 执行 → 等 → 再调」，不需要插件就能跑闭环。
 *
 * 它就是方案 §10 说的那个"命令行假宿主"。P1 用脚本 AI 验三项触发（画面/动作/玩家），
 * P2 换成真模型（`--brain llm`）验"每轮都有图、p50 ≤1s"。
 *
 * ## 两种脑子
 *
 * | `--brain` | 干啥 | 用途 |
 * |---|---|---|
 * | `scripted`（默认） | 按固定脚本动作，`wait` 和动作交替 | 验链路，不花 token |
 * | `llm` | deepseek-flash 看图选动作 | 验模型（P2） |
 *
 * ## 它**不**做的事
 *
 * 不做 safety、不做队列、不做阻塞 —— 那些在服务端。假宿主只是"模型那一侧"：
 * 它必须像真模型一样只通过 `/play` 说话，这样测出来的才是真闭环。
 *
 * 用法：
 *   node apps/mc-now/serve.mjs --frames synth
 *   node apps/mc-now/fake-host.mjs --rounds 20
 *   node apps/mc-now/fake-host.mjs --rounds 10 --brain llm --model deepseek-flash
 */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { createChatClient } from '../../packages/core/brain/client.js';
import { buildPlayMessages, imageToDataUrl } from '../../packages/core/brain/play-prompt.js';
import { extractJson } from '../../packages/core/brain/validate.js';

function parseArgv(argv) {
  const a = {
    base: `http://127.0.0.1:${process.env.DSH_PLAY_PORT ?? 8931}`,
    rounds: 20,
    /** 按**时间**跑（分钟）。给了它就不管 rounds，跑到点为止 —— P2 的"10 分钟不崩"。 */
    minutes: 0,
    brain: 'scripted',
    model: 'deepseek-flash',
    out: 'out/play',
    budgetMs: null,
    userAt: [],
    quiet: false,
    persona: '',
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--port') a.base = `http://127.0.0.1:${Number(next())}`;
    else if (k === '--base') a.base = next();
    else if (k === '--rounds') a.rounds = Number(next());
    else if (k === '--minutes') { a.minutes = Number(next()); a.rounds = 100000; }
    else if (k === '--brain') a.brain = next();
    else if (k === '--model') a.model = next();
    else if (k === '--out') a.out = next();
    else if (k === '--budget') a.budgetMs = Number(next());
    else if (k === '--user-at') a.userAt = String(next()).split(',').map(Number).filter(Number.isFinite);
    else if (k === '--persona') a.persona = next();
    else if (k === '--quiet') a.quiet = true;
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new Error(`不认识的参数：${k}`);
  }
  return a;
}

const HELP = `node apps/mc-now/fake-host.mjs [选项]

  --port <n> / --base <url>   服务在哪（默认 127.0.0.1:8931）
  --rounds <n>                跑多少轮（默认 20）
  --minutes <n>               按时间跑（跑满 n 分钟），会覆盖 --rounds
  --brain scripted|llm        脑子（默认 scripted，不花 token）
  --model deepseek-flash      llm 用的模型（只有 flash 能收图）
  --user-at 3,9               在第几轮之后"玩家说一句话"（验 user_text 那条路）
  --budget <ms>               单轮预算（默认服务端自己算）
  --quiet`;

/** 固定脚本：wait 和动作交替，保证三路（画面/动作/玩家）都能被触发。 */
const SCRIPT = [
  { action: 'wait' },
  { action: 'wait' },
  { action: 'walk', args: { m: 2 } },
  { action: 'wait' },
  { action: 'turn', args: { deg: 30 } },
  { action: 'wait' },
  { action: 'look', args: { deg: -15 } },
  { action: 'dig', args: { n: 1 } },
  { action: 'say', args: { text: '在走' } },
  { action: 'wait' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

async function post(base, path, body) {
  const r = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return r.json();
}

async function status(base) {
  const r = await fetch(`${base}/status`);
  return r.json();
}

async function main() {
  const a = parseArgv(process.argv.slice(2));
  if (a.help) { process.stdout.write(`${HELP}\n`); return; }

  const st0 = await status(a.base).catch(() => null);
  if (!st0) throw new Error(`连不上 ${a.base} —— 先起 node apps/mc-now/serve.mjs`);
  /**
   * 等第一帧到了再开跑。
   *
   * 不等的话第一轮必然 `blind`（服务刚起、抓帧还在启动），
   * 而 `blind=0` 是验收项 —— 那个 1 完全是测试自己的启动竞态，不是系统的毛病。
   */
  for (let i = 0; i < 60; i += 1) {
    const st = await status(a.base).catch(() => null);
    if ((st?.frames ?? 0) > 0) break;
    await sleep(250);
  }
  const actions = st0.actions ?? [];
  const hints = (st0.hints ?? []).map((h) => h.hints).join('\n');
  if (!a.quiet) {
    process.stdout.write(`▶ 假宿主 ${a.brain} · ${a.rounds} 轮\n`);
    process.stdout.write(`  服务：${a.base}（driver=${st0.driver} live=${st0.live}）\n`);
    process.stdout.write(`  可见动作：${actions.map((x) => x.id).join('/')}\n`);
    if (hints) process.stdout.write(`  操作提示：${[...hints].length} 字\n`);
  }

  const chatFile = resolve(a.out, 'chat.jsonl');
  mkdirSync(dirname(chatFile), { recursive: true });

  const client = a.brain === 'llm'
    ? createChatClient({ model: a.model, timeoutMs: 20000, thinking: 'disabled' })
    : null;
  if (client && !client.hasKey) throw new Error('没有 api key（D:/deepseek/3-Life/.secrets/deepseek.key 或 DEEPSEEK_API_KEY）');

  const rows = [];
  const reasons = {};
  const startedAt = Date.now();
  /** 连续 wait 的当前长度 / 历史最长（验收："连续 wait ≤2"）。 */
  let waitStreak = 0;
  let maxWaitStreak = 0;
  const isWait = (act) => act === 'wait';
  const history = [];
  let lastText = '';
  let lastImage = null;
  let lastSay = '';
  /** 连续同一个动作的计数（防"原地打转"）。 */
  let lastAction = '';
  let sameActionCount = 0;

  /**
   * **花了多少钱**。
   *
   * 这个数字必须随时能看到 —— 用户曾经因为"不知道它还在跑、还在烧 token"
   * 手动关掉了客户端。跑不跑可以商量，**看不见**不行。
   */
  const spend = { prompt: 0, completion: 0, cached: 0, calls: 0 };
  const spendLine = () => {
    if (!spend.calls) return '';
    const total = spend.prompt + spend.completion;
    const cache = spend.prompt ? Math.round((spend.cached / spend.prompt) * 100) : 0;
    return ` · ${String(spend.calls).padStart(3)} 次模型调用，累计 ${(total / 1000).toFixed(1)}k token`
      + (cache ? `（${cache}% 命中缓存）` : '');
  };

  for (let i = 0; i < a.rounds; i += 1) {
    if (a.minutes > 0 && Date.now() - startedAt >= a.minutes * 60000) break;
    // 到点就"玩家说一句话"（验 user_text 优先那条路）
    if (a.userAt.includes(i)) {
      appendFileSync(chatFile, `${JSON.stringify({ role: 'user', text: '你在干嘛？', at: Date.now() })}\n`);
      await sleep(600);                     // 让服务端轮询到
    }

    let req;
    let thinkMs = 0;
    /** 模型的"我看到了什么"—— 诊断它为什么反复做同一个动作，最关键的一行。 */
    let see = '';
    /** 模型输出的台词。**必须真的说出去**，否则它永远只是在自己脑子里说话。 */
    let sayText = '';
    if (a.brain === 'llm') {
      const img = imageToDataUrl(lastImage);
      const messages = buildPlayMessages({
        imageDataUrl: img,
        observation: lastText || '开始。先看一眼周围，再决定做什么。',
        actions, hints, persona: a.persona, history,
      });
      const t0 = Date.now();
      const res = await client.chat(messages, { maxTokens: 160 });
      thinkMs = Date.now() - t0;
      if (!res.ok) {
        rows.push({ i, reason: 'llm_error', ms: thinkMs, detail: res.error });
        if (!a.quiet) process.stdout.write(`${String(i).padStart(2, '0')} llm 失败：${res.error}\n`);
        await sleep(200);
        continue;
      }
      // 记一下花了多少（`usage` 是 OpenAI 格式；拿不到就当 0，不影响跑）
      if (res.usage) {
        spend.calls += 1;
        spend.prompt += res.usage.prompt_tokens ?? 0;
        spend.completion += res.usage.completion_tokens ?? 0;
        spend.cached += res.usage.prompt_cache_hit_tokens ?? 0;
      }
      const obj = extractJson(res.text) ?? {};
      if (obj.see) { see = String(obj.see).slice(0, 60); history.push(see); }
      req = { action: obj.action, args: obj.args ?? {} };
      sayText = typeof obj.say === 'string' ? obj.say.trim().slice(0, 120) : '';
      if (!req.action) { rows.push({ i, reason: 'no_action', ms: thinkMs }); continue; }
    } else {
      req = SCRIPT[i % SCRIPT.length];
    }

    if (req.action === lastAction) sameActionCount += 1; else { lastAction = req.action; sameActionCount = 1; }

    const t0 = Date.now();
    const r = await post(a.base, '/play', {
      action: req.action,
      args: req.args,
      ...(a.budgetMs ? { budgetMs: a.budgetMs } : {}),
    });
    const ms = Date.now() - t0;
    reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
    if (isWait(req.action) && (r.reason === 'timeout' || r.reason === 'frame_changed' || r.reason === 'must_act')) {
      waitStreak += 1;
      if (waitStreak > maxWaitStreak) maxWaitStreak = waitStreak;
    } else if (!isWait(req.action)) {
      waitStreak = 0;                     // 做了件事，计数清零（和服务端的口径一致）
    }
    rows.push({ i, action: req.action, reason: r.reason, ms, thinkMs, see, img: !!r.imagePath, cells: r.meta?.sheet?.cells ?? null });
    /**
     * 防"原地打转"：连着做同一个动作 ≥3 次，就在下一轮的观察里**硬塞一句**。
     * 比提示词可靠 —— 提示词它不看，但"当前"这句话它每轮都要读。
     */
    lastText = (r.text || '')
      + (sameActionCount >= 3
        ? `\n⚠️ 你已经连着做了 ${sameActionCount} 次 ${req.action}，画面没有变。`
          + '再重复一次不会有不同结果 —— 这一轮**必须换一个动作**（换方向 / hop / swim / level / 走开）。'
        : '');
    lastImage = r.imagePath || lastImage;

    /**
     * 台词单独发一次 `say`。
     *
     * `say` 不出图、不产生事件、不打断动作（§3.5），所以它可以在动作之后再发一条。
     * 之前这里**把 `obj.say` 直接丢了** —— 结果 AI 玩了一小时，游戏聊天框里一句话都没有，
     * 人根本不知道它在想什么。
     */
    /**
     * 台词：**不再限流**（2026-11-29）。
     *
     * 之前那套"同句 20 秒内不重复 + 至少隔 6 秒"是治标 —— 根子是 `say` 不出图，
     * 模型下一轮看到的还是旧图，所以只会重复同一句。现在 `say` 也出图了
     * （`session` 里和运动同一个窗口），模型能看见自己说完之后的画面，自然不重复。
     * 所以这里只保留"同一句不连发"这一条底线。
     */
    if (sayText && sayText !== lastSay) {
      try {
        const sr = await post(a.base, '/play', { action: 'say', args: { text: sayText } });
        rows[rows.length - 1].say = sayText;
        if (!a.quiet && sr.reason !== 'said') process.stdout.write(`   （台词没发出去：${sr.reason}）\n`);
      } catch { /* 说不了话不该中断这一轮 */ }
    }

    if (!a.quiet) {
      process.stdout.write(
        `${String(i).padStart(2, '0')} ${String(req.action).padEnd(6)} → ${String(r.reason).padEnd(14)}`
        + `${String(ms).padStart(5)}ms${thinkMs ? ` (想 ${thinkMs}ms)` : ''} `
        + `img=${r.imagePath ? 'Y' : '-'} cells=${r.meta?.sheet?.cells ?? '-'}`
        + `${see ? `  「${see}」` : ''}\n`,
      );
      // 每 20 轮报一次账（不刷屏，但一直看得见）
      if (spend.calls && i % 20 === 19) process.stdout.write(`     ↳ 花费${spendLine()}\n`);
    }
    // 别把服务打爆：一轮至少 120ms
    if (ms < 120) await sleep(120 - ms);
  }

  const st = await status(a.base);
  const times = rows.map((r) => r.ms).filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  const p50 = times.length ? times[Math.floor(times.length / 2)] : 0;
  const p95 = times.length ? times[Math.min(times.length - 1, Math.floor(times.length * 0.95))] : 0;
  /**
   * 分两个口径报 p50：
   * - **全部轮**里 wait 会一直阻塞到 7 秒兜底，混在一起看不出动作快不快；
   * - **动作轮**（不含 wait/say/stop）才是"它动一下要多久"。
   */
  const actTimes = rows.filter((r) => !['wait', 'say', 'stop'].includes(r.action))
    .map((r) => r.ms).filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  const p50Action = actTimes.length ? actTimes[Math.floor(actTimes.length / 2)] : 0;
  const summary = {
    rounds: rows.length,
    reasons,
    p50Ms: p50,
    p50ActionMs: p50Action,
    p95Ms: p95,
    maxMs: times.at(-1) ?? 0,
    maxWaitStreak,
    minutes: +((Date.now() - startedAt) / 60000).toFixed(1),
    images: rows.filter((r) => r.img).length,
    blind: st.blind,
    endActionMs: st.endActionMs,
    dropped: st.dropped,
    rejected_by_busy: st.rejected_by_busy,
    pendingBug: st.pendingBug,
    pending: st.pool?.pending,
    frames: st.frames,
    sheets: st.sheets,
    /** 这一轮花了多少（用户明确在意这个数字）。 */
    llmCalls: spend.calls,
    promptTokens: spend.prompt,
    completionTokens: spend.completion,
    cachedTokens: spend.cached,
  };
  process.stdout.write(`\n${JSON.stringify(summary, null, 2)}\n`);
  if (spend.calls) {
    process.stdout.write(
      `\n💰 这次一共 ${spend.calls} 次模型调用，输入 ${(spend.prompt / 1000).toFixed(1)}k + 输出 `
      + `${(spend.completion / 1000).toFixed(1)}k token`
      + (spend.cached ? `（其中 ${(spend.cached / 1000).toFixed(1)}k 命中缓存）` : '')
      + `\n`,
    );
  }

  // 验收判据（不通过就让退出码非 0，方便脚本判断）
  const problems = [];
  if (summary.pending !== 0) problems.push(`pending=${summary.pending} 必须恒为 0`);
  if (summary.pendingBug > 0) problems.push(`pendingBug=${summary.pendingBug}`);
  if (summary.blind > 0) problems.push(`blind=${summary.blind}（每轮都该有图）`);
  if (summary.maxMs > 46000) problems.push(`最长一轮 ${summary.maxMs}ms 超过 45 秒`);
  if (!reasons.action_done && !reasons.action_failed) problems.push('一次动作都没执行');
  if (summary.maxWaitStreak > 2) problems.push(`连续 wait ${summary.maxWaitStreak} 次（上限 2）`);
  if (a.brain === 'llm' && summary.p50ActionMs > 3000) {
    problems.push(`动作轮 p50 ${summary.p50ActionMs}ms 太慢（动作本身几十~几百毫秒，多出来的都是模型/出图）`);
  }
  if (problems.length) {
    process.stderr.write(`\n❌ 验收不通过：\n${problems.map((p) => `   - ${p}`).join('\n')}\n`);
    process.exit(1);
  }
  process.stdout.write('\n✅ 验收通过\n');
}

main().catch((e) => {
  process.stderr.write(`假宿主挂了：${e?.message ?? e}\n`);
  process.exit(1);
});
