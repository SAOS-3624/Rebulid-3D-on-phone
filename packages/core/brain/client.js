/**
 * brain/client.js — OpenAI 兼容的 chat completions 客户端（零依赖，用 node 22 自带的 fetch）。
 *
 * 为什么不用 SDK：四包铁律是"零运行时 JS 依赖，只 import node:*"。DeepSeek / 本地 vLLM /
 * 任何 OpenAI 兼容端点都是同一个 POST，自己写 30 行比引一个包稳。
 *
 * ⚠️ 陪玩场景**不开思考模式**：延迟是硬约束（调研 §3），而且 DSH 那个端点上
 * `thinking` 与 `tools` 互斥。这里走纯文本 JSON 输出，不碰 tools。
 *
 * 实测（2026-11-28，api.deepseek.com，deepseek-flash）：
 * - 默认（思考开）+ `max_tokens:200` → **content 是空字符串**，200 token 全花在 `reasoning_tokens`；
 * - 加 `thinking:{type:'disabled'}` → 63ms / 26 token 出结果。
 * 所以请求体默认就带 `thinking:{type:'disabled'}`；换别的端点不认这个字段时传 `thinking:'auto'`。
 */

import { resolveApiKey } from './key.js';

/**
 * @param {object} o
 * @param {string} [o.endpoint] 默认 `https://api.deepseek.com/v1`
 * @param {string} [o.apiKey]
 * @param {string} [o.model]    默认 `deepseek-flash`（实测比 v4-pro 快，够用）
 * @param {Function} [o.fetchFn] 测试注入
 * @param {number} [o.timeoutMs]
 * @param {'disabled'|'auto'} [o.thinking] 默认 disabled
 */
export function createChatClient(o = {}) {
  const endpoint = String(o.endpoint ?? process.env.DSH_BRAIN_ENDPOINT ?? 'https://api.deepseek.com/v1').replace(/\/+$/, '');
  // key 的查找顺序在 key.js 里（显式 > 环境变量 > 仓库外的 .secrets/deepseek.key）。
  // ⚠️ 用 `!== undefined` 判：传空字符串是**明确表示没有 key**（测试和 --brain off 都靠这个），
  // 不能让它悄悄落回到磁盘上那个真 key。
  const apiKey = o.apiKey !== undefined ? o.apiKey : resolveApiKey();
  const model = o.model ?? process.env.DSH_BRAIN_MODEL ?? 'deepseek-flash';
  const fetchFn = o.fetchFn ?? globalThis.fetch;
  const timeoutMs = Number(o.timeoutMs) || 4000;
  const thinking = o.thinking ?? 'disabled';

  const url = /\/chat\/completions$/.test(endpoint) ? endpoint : `${endpoint}/chat/completions`;

  return {
    id: 'chat',
    endpoint,
    model,
    thinking,
    get hasKey() { return !!apiKey; },

    /**
     * @param {Array<{role:string,content:string}>} messages
     * @param {object} [opts]
     * @returns {Promise<{ok:boolean, text?:string, error?:string, elapsedMs:number, usage?:object}>}
     */
    async chat(messages, opts = {}) {
      const t0 = Date.now();
      if (typeof fetchFn !== 'function') return { ok: false, error: '没有 fetch', elapsedMs: 0 };
      if (!apiKey) return { ok: false, error: '没有 api key（设 DEEPSEEK_API_KEY）', elapsedMs: 0 };

      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), Math.max(200, Number(opts.timeoutMs) || timeoutMs));
      try {
        const res = await fetchFn(url, {
          method: 'POST',
          signal: ac.signal,
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            messages,
            temperature: opts.temperature ?? 0,
            max_tokens: opts.maxTokens ?? 120,
            stream: false,
            // 关思考：不关的话 content 会是空的（token 全花在 reasoning 上），实测见文件头
            ...(thinking === 'auto' ? {} : { thinking: { type: thinking } }),
          }),
        });
        const elapsedMs = Date.now() - t0;
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          // 只留一句：这串会进 actions.jsonl 的 fallbackReason，带 request_id 会又长又吵
          const brief = String(body).replace(/\s+/g, ' ').slice(0, 120);
          return { ok: false, error: `HTTP ${res.status} ${brief}`, elapsedMs };
        }
        const json = await res.json();
        const text = json?.choices?.[0]?.message?.content;
        if (typeof text !== 'string') return { ok: false, error: '回包里没有 choices[0].message.content', elapsedMs };
        return { ok: true, text, elapsedMs, usage: json?.usage ?? null };
      } catch (e) {
        const elapsedMs = Date.now() - t0;
        /**
         * `fetch failed` 本身什么信息都没有 —— 真因在 `e.cause` 里
         * （`ECONNRESET` / `ENOTFOUND` / `UND_ERR_SOCKET` / `ETIMEDOUT`…）。
         * 不把它带出来，排查时只能靠猜（2026-11-29 踩过一整轮）。
         */
        const cause = e?.cause;
        const causeText = cause ? `（${cause.code ?? cause.message ?? String(cause)}）` : '';
        const msg = e?.name === 'AbortError'
          ? `超时（${timeoutMs}ms）`
          : `${e?.message ?? String(e)}${causeText}`;
        return { ok: false, error: msg, elapsedMs };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
