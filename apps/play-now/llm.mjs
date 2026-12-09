/**
 * apps/play-now/llm.mjs — **让模型自己玩**：看图 → 选动作 → 交给循环执行。
 *
 * ## 它在整个链路里的位置
 *
 * ```
 * loop.mjs   负责"看→判→动→再判"的循环和停止条件   ← 和游戏无关
 * llm.mjs    只回答一个问题：下一步做什么            ← 这里才是"聪明"的部分
 * ```
 *
 * 两者分开的好处：换策略不用碰循环，换循环不用碰提示词。
 *
 * ## 🔴 三条硬规矩
 *
 * 1. **模型只看得到画面**（PNG 像素）+ 判据结果 + 动作清单 + 游戏常识（hints）。
 *    判据结果本身也是像素算出来的，所以整条链没有"读状态"的口子。
 * 2. **输出必须是 JSON**，而且动作 id 必须在清单里。不在就**重问一次**（把错误告诉它），
 *    再不行就老实失败 —— 不许瞎猜一个动作往上凑。
 * 3. **原地打转要打断**：同一组 (action, args) 连做 3 次且没有任何任务新达成，
 *    就在下一轮提示词里硬塞一句"你在重复，换个做法"。
 *    （这是 MC 那边踩过的坑：模型会一直 turn 20 多次，它以为每次角度不同就算不同动作。）
 *
 * ## 为什么提示词要自己写一份，不复用 MC 的
 *
 * `packages/core/brain/play-prompt.js` 那个 `PLAY_SYSTEM` 通篇是 MC 的常识
 * （挖矿、准星对着方块、四连挥）。接到别的游戏上就是误导。
 * 这里只写"怎么当一个玩家"，游戏常识全部来自 adapter 的 `hints`。
 */

import { createChatClient } from '../../packages/core/brain/client.js';
import { encodePng } from '../../packages/core/frames/png.js';
import { buildSheet, sheetToDataUrl } from './sheet.mjs';

export const LLM_SYSTEM = `你是一个**只能看见画面**的玩家。你没有地图、没有坐标、没有内存视图，只有给你的图。

图可能是**两张**：
- 第 1 张是**刚才几步的过程**（按时间从左到右拼在一起，第一步时没有）；
- 第 2 张是**现在**，原尺寸。

用"过程"判断你上一手到底有没有效果，用"现在"判断细节。

每一轮我给你：图、这一关的几个任务（以及哪些已经做到）、你可以做的动作、这个游戏的常识。
你要选**下一步做哪一个动作**。

输出**一行 JSON**，不要解释、不要 Markdown、不要代码块：

{"see":"<一句话：你在画面里看到什么、现在卡在哪>","action":"<动作 id>","args":{...},"why":"<为什么选它>"}

规则：
1. \`action\` 必须是动作清单里**原样**的 id，一个字都不能改；
2. 需要持续时间的动作用 \`args\` 里的秒数或距离参数；
3. **已经做到的任务不要再去验证**，把注意力放在还没做到的上；
4. 如果第 1 张的过程图里几格**几乎一样**，说明你上一手没效果：**换一个做法**，不要重复；
5. 拿不准就选一个能带来**新信息**的动作（转身看四周 / 往前走），而不是原地不动。`;

/** 把一张画面编成 data URL（图片是 base64 内联，不落盘、不发外链） */
export function frameToDataUrl(frame) {
  const png = encodePng(frame.buf, frame.width, frame.height, { level: 3 });
  return `data:image/png;base64,${Buffer.from(png).toString('base64')}`;
}

/**
 * 动作 → 提示词里那一行。
 *
 * 🔴 格式别套括号：第一版写成 `forward(sec:number=1（按住多少秒（转身约…））)`，
 * 括号套括号，人看着都糊，模型更别说。现在是 `- forward [sec=1] — 往前走 · 按住多少秒`。
 */
function actionLine(a) {
  const ps = Object.entries(a.params ?? {})
    .map(([k, p]) => `${k}=${p.default ?? '?'}`)
    .join(' ');
  const hints = Object.values(a.params ?? {})
    .map((p) => p.hint)
    .filter(Boolean)
    .join('；');
  const left = `- ${a.id}${ps ? ` [${ps}]` : ''} — ${a.title ?? ''}`;
  return hints ? `${left} · ${hints}` : left;
}

/**
 * 组这一轮的对话。**纯函数**，好测。
 *
 * @param {object} o
 * @param {Array} [o.frames]   最近几帧（旧→新）。≥2 帧就拼成一张图，让模型看得出"刚才有没有变化"
 * @param {object} [o.frame]   单帧（等价于 `frames: [frame]`，留着方便调用）
 * @param {Array} o.tasks       adapter.tasks
 * @param {object} o.done       `{taskId: true}` 已经达成的
 * @param {Array} o.actions
 * @param {string} [o.hints]
 * @param {Array<string>} [o.history] 最近几步的人类可读描述（旧→新）
 * @param {number} [o.step]
 * @param {number} [o.maxSteps]
 * @param {string} [o.nudge]    额外塞一句（比如"你在重复"）
 * @param {number} [o.sheetWidth] 拼图宽度
 */
export function buildLlmMessages(o) {
  const frames = (o.frames ?? (o.frame ? [o.frame] : [])).filter((f) => f?.buf);
  const tasks = (o.tasks ?? [])
    .map((t) => `- [${o.done?.[t.id] ? 'x' : ' '}] ${t.id}：${t.title ?? ''}`)
    .join('\n');
  const actions = (o.actions ?? []).map(actionLine).join('\n');

  const system = [
    LLM_SYSTEM,
    `\n## 这一关的任务（[x] = 已经做到，不用再管）\n${tasks}`,
    `\n## 你可以做的动作\n${actions}`,
    o.hints ? `\n## 这个游戏的常识\n${o.hints}` : '',
    o.nudge ? `\n## 注意\n${o.nudge}` : '',
  ].join('');

  const n = frames.length;
  const past = n - 1;
  const text = [
    `第 ${(o.step ?? 0) + 1}/${o.maxSteps ?? '?'} 步。` +
      (past > 0
        ? `第 1 张是刚才 ${past} 步的过程（按时间从左到右）；第 2 张是**现在**（原尺寸）。`
        : '') +
      '看图，选下一步。',
    o.history?.length ? `最近几步：\n${o.history.slice(-4).join('\n')}` : '',
  ].filter(Boolean).join('\n');

  /**
   * 两张图，各司其职，**不重复投喂**：
   *
   * - 第 1 张：过程图，只放"之前"的帧 —— 用来回答"我上一手有没有效果"
   * - 第 2 张：现在这一帧的**原尺寸** —— 用来回答"现在到底长什么样"（瞄准、读小字）
   *
   * 早先的版本把"现在"也排进过程图（给它通栏）。既然第二张已经是原图，
   * 那就是同一份信息送两遍：白花 token，还把过程格挤小了。
   */
  const content = [{ type: 'text', text }];
  if (past > 0) {
    const sheet = buildSheet(frames.slice(0, -1), { width: o.sheetWidth ?? 1066 });
    content.push({ type: 'image_url', image_url: { url: sheetToDataUrl(sheet) } });
  }
  const now = frames.at(-1);
  content.push({
    type: 'image_url',
    image_url: { url: `data:image/png;base64,${Buffer.from(encodePng(now.buf, now.width, now.height, { level: 3 })).toString('base64')}` },
  });

  return [{ role: 'system', content: system }, { role: 'user', content }];
}

/** 从模型回包里抠出 JSON。允许它带 ```json 围栏或前后废话，但不许抠不出来还硬猜。 */
export function parseAction(text) {
  if (typeof text !== 'string') return { ok: false, why: '回包不是字符串' };
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();

  /** 从第一个 { 开始做括号配平，取第一段完整的对象 */
  const start = cleaned.indexOf('{');
  if (start < 0) return { ok: false, why: '回包里没有 JSON' };
  let depth = 0, end = -1, inStr = false, esc = false;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  if (end < 0) return { ok: false, why: 'JSON 没闭合' };

  let obj;
  try { obj = JSON.parse(cleaned.slice(start, end)); } catch (e) {
    return { ok: false, why: `JSON 解析失败：${e?.message ?? e}` };
  }
  if (!obj || typeof obj !== 'object') return { ok: false, why: '不是对象' };
  if (!obj.action) return { ok: false, why: '缺 action 字段' };

  return {
    ok: true,
    action: String(obj.action),
    args: sanitizeArgs(obj.args),
    see: typeof obj.see === 'string' ? obj.see : '',
    why: typeof obj.why === 'string' ? obj.why : '',
  };
}

/** 参数只留数字/字符串/布尔；模型常把 `sec` 写成字符串 */
function sanitizeArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string') {
      const n = Number(v);
      out[k] = Number.isFinite(n) && v.trim() !== '' ? n : v;
    }
  }
  return out;
}

/**
 * 造一个 LLM 策略。
 *
 * @param {object} o
 * @param {(messages:Array, opts:object)=>Promise<{ok:boolean,text?:string,error?:string,elapsedMs?:number,usage?:object}>} [o.ask]
 *        注入的"问模型"函数（测试用假的，生产用 `client.chat`）
 * @param {object} [o.client] 不给 ask 时自己建一个（读 .secrets/deepseek.key）
 * @param {(s:string)=>void} [o.log]
 * @param {Function} [o.onStep] 每步回调（记录/画图用）
 */
export function llmPolicy(o = {}) {
  const client = o.ask ? null : createChatClient({ model: o.model, timeoutMs: o.timeoutMs ?? 60000 });
  const ask = o.ask ?? ((messages, opts) => client.chat(messages, opts));
  const log = o.log ?? (() => {});

  const history = [];
  /** 上一轮选的动作（用来判断是不是又做了一遍一模一样的事） */
  let lastKey = '';
  let sameKeyN = 0;
  let lastParse = null;

  return {
    name: 'llm',
    get last() { return lastParse; },

    async next(ctx) {
      const { frame, marks, adapter, step } = ctx;
      const done = { ...marks };

      const nudge = sameKeyN >= 2
        ? `你已经连着 ${sameKeyN + 1} 次做同一个动作而且没有任何新进展。**换一个完全不同的做法**（换方向、换顺序、或者先退一步看看四周）。`
        : '';

      /** 解析失败时，把错误原样带回去重问一次 —— 这叫"给它改正的机会"，不是重新开始 */
      let retryNote = '';
      for (let attempt = 0; attempt < 2; attempt++) {
        const messages = buildLlmMessages({
          frames: ctx.frames ?? [frame],
          tasks: adapter.tasks,
          done,
          actions: adapter.actions,
          hints: adapter.hints,
          history: retryNote ? [...history, retryNote] : history,
          step, maxSteps: ctx.maxSteps,
          nudge,
        });

        const t0 = Date.now();
        const r = await ask(messages, { maxTokens: 300, temperature: 0 });
        const ms = r?.elapsedMs ?? Date.now() - t0;
        if (!r?.ok) {
          lastParse = { ok: false, why: r?.error ?? '模型没回' };
          return null;                     // 连不上就别硬撑，交给循环判失败
        }

        const p = parseAction(r.text);
        if (!p.ok) { retryNote = `上一轮你的输出没法用（${p.why}）。只输出一行 JSON。`; continue; }

        const a = adapter.actions.find((x) => x.id === p.action);
        if (!a) {
          const ids = adapter.actions.map((x) => x.id).join(' / ');
          retryNote = `没有叫 "${p.action}" 的动作。只能从这些里选：${ids}。`;
          continue;
        }

        const key = `${p.action}:${JSON.stringify(p.args)}`;
        sameKeyN = key === lastKey ? sameKeyN + 1 : 0;
        lastKey = key;
        history.push(`${p.action}${Object.keys(p.args).length ? ` ${JSON.stringify(p.args)}` : ''} → ${p.see || p.why || '（没说）'}（${ms}ms）`);

        lastParse = { ...p, ms, usage: r.usage };
        log(`  · 模型：${p.action} ${JSON.stringify(p.args)} — ${p.see || p.why || ''}（${ms}ms）`);
        return { act: p.action, args: p.args };
      }

      lastParse = { ok: false, why: retryNote };
      return null;
    },
  };
}
