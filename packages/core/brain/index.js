/**
 * brain/index.js — 两种"选动作的大脑"，接口一样，可以随时换。
 *
 * | 大脑 | 花不花钱 | 用途 |
 * |---|---|---|
 * | `scripted` | 不花 | P0 的确定性规则（pick），**也是 llm 的兜底** |
 * | `llm` | 花 | 一次调用选一个动作；超时/坏 JSON/参数越界 → 退回 scripted |
 *
 * 关键设计：**大脑永远不决定"怎么执行"**，只回答"选哪个动作 + 参数"。
 * 执行（超时/重试/降级/安全闸）全在 queue，模型既碰不到键鼠也碰不到世界。
 */

import { resolveParams } from '../params.js';
import { pickAction } from '../pick.js';
import { buildMessages, imageToDataUrl } from './prompt.js';
import { validateDecision, extractJson } from './validate.js';

/** 确定性大脑：P0 那三条规则，永远不会失败。 */
export function createScriptedBrain(opts = {}) {
  const params = opts.params ?? resolveParams().values.action;
  const state = opts.state ?? { lastByTrack: new Map() };
  return {
    id: 'scripted',
    async decide(event, ctx = {}) {
      const catalog = opts.catalog ?? ctx.catalog;
      const pick = pickAction(event, { catalog, params, state, supports: ctx.supports ?? null });
      if (pick.skip) return { skip: true, reason: pick.reason, by: 'scripted' };
      return { actionId: pick.actionId, args: pick.args, say: null, by: 'scripted', why: pick.why };
    },
  };
}

/**
 * 模型大脑。
 *
 * @param {object} o
 * @param {object} o.client       createChatClient()
 * @param {object} o.catalog
 * @param {object} [o.fallback]   createScriptedBrain()（失败时用）
 * @param {string} [o.persona]
 * @param {object} [o.params]
 * @param {number} [o.maxHistory]
 * @param {(info:object)=>void} [o.onCall]  每次调用的观测（延迟/token/成功与否）
 */
export function createLlmBrain(o = {}) {
  const params = o.params ?? resolveParams().values.action;
  const fallback = o.fallback ?? createScriptedBrain({ catalog: o.catalog, params });
  const history = [];
  const maxHistory = Number(o.maxHistory ?? params.brainHistory ?? 3);
  const onCall = typeof o.onCall === 'function' ? o.onCall : null;
  const stats = { calls: 0, ok: 0, failed: 0, fallback: 0, totalMs: 0, vision: 0 };
  const lat = [];
  const tok = { prompt: 0, cached: 0, completion: 0 };
  const pct = (arr, p) => {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))];
  };

  return {
    id: 'llm',
    stats: () => ({
      ...stats,
      avgMs: stats.calls ? Math.round(stats.totalMs / stats.calls) : 0,
      p50Ms: pct(lat, 50),
      p95Ms: pct(lat, 95),
      tokens: { ...tok },
    }),

    /**
     * @param {object} event
     * @param {{supports?:string[], image?:string}} [ctx] `image` = 这一帧的截图路径
     * @returns {Promise<{actionId,args,say,saw,by,notes?,fallbackReason?}|{skip:true,reason:string,by:string}>}
     */
    async decide(event, ctx = {}) {
      const supports = ctx.supports ?? null;
      // 图是主菜：读不出来就退回纯文字（能跑，但模型只能靠文字猜）
      const imageDataUrl = imageToDataUrl(ctx.image ?? null);
      const messages = buildMessages({
        event,
        catalog: o.catalog,
        supports,
        history: history.slice(-maxHistory),
        persona: o.persona ?? '',
        imageDataUrl,
      });

      stats.calls += 1;
      if (imageDataUrl) stats.vision += 1;
      const res = await o.client.chat(messages, {
        timeoutMs: params.brainTimeoutMs,
        // 看图要留出"说完再选动作"的余量；纯文字 120 够
        maxTokens: imageDataUrl ? 500 : 120,
      });
      stats.totalMs += res.elapsedMs;
      lat.push(res.elapsedMs);
      if (lat.length > 200) lat.shift();
      if (res.usage) {
        tok.prompt += Number(res.usage.prompt_tokens) || 0;
        tok.cached += Number(res.usage.prompt_cache_hit_tokens ?? res.usage.prompt_tokens_details?.cached_tokens) || 0;
        tok.completion += Number(res.usage.completion_tokens) || 0;
      }
      if (onCall) {
        try { onCall({ ok: res.ok, elapsedMs: res.elapsedMs, error: res.error ?? null, usage: res.usage ?? null }); } catch { /* ignore */ }
      }

      // 事件进历史（不管这次成不成）
      history.push(event);
      while (history.length > 40) history.shift();

      if (!res.ok) {
        stats.failed += 1;
        stats.fallback += 1;
        const fb = await fallback.decide(event, { supports });
        return { ...fb, by: 'scripted', fallbackReason: `llm_failed:${res.error}` };
      }

      const v = validateDecision(res.text, { catalog: o.catalog, supports });
      if (!v.ok && /bad_json/.test(String(v.reason))) {
        /**
         * **格式错就再要一次**，别急着退化成"说一句话"。
         *
         * 实测：同一个提示词，模型偶发不按格式回（14 次里 7 次），一失败就退到
         * scripted 兜底 —— 而兜底只会重复同一句话，看起来像"AI 傻了"。
         * 加一句"只输出一行 JSON"重问一次，绝大多数能救回来，成本只有一次短调用。
         */
        const retry = await o.client.chat([
          ...messages,
          { role: 'assistant', content: String(res.text ?? '').slice(0, 400) },
          { role: 'user', content: '上面那条没有按格式。只输出**一行** JSON：{"see":"…","action":"…","args":{…},"say":"…"}，不要任何别的字。' },
        ], { timeoutMs: params.brainTimeoutMs, maxTokens: 300 });
        stats.retries = (stats.retries ?? 0) + 1;
        if (retry.ok) {
          const v2 = validateDecision(retry.text, { catalog: o.catalog, supports });
          if (v2.ok) {
            stats.ok += 1;
            return {
              actionId: v2.actionId,
              args: v2.args,
              say: v2.say,
              saw: v2.saw,
              by: 'llm',
              vision: !!imageDataUrl,
              notes: v2.notes,
              retried: true,
            };
          }
        }
      }
      if (!v.ok) {
        stats.failed += 1;
        stats.fallback += 1;
        const fb = await fallback.decide(event, { supports });
        // 把模型原文的头一段塞进原因里 —— 下次再坏能直接看出是"没回 JSON"还是"回了个做不到的动作"
        const head = String(res.text ?? '').replace(/\s+/g, ' ').slice(0, 60);
        return { ...fb, by: 'scripted', fallbackReason: `bad_decision:${v.reason}${v.detail ? `:${v.detail}` : ''}｜原文「${head}」` };
      }

      stats.ok += 1;
      return {
        actionId: v.actionId,
        args: v.args,
        say: v.say,
        saw: v.saw,
        by: 'llm',
        vision: !!imageDataUrl,
        notes: v.notes,
        dropped: v.dropped,
      };
    },
  };
}

/**
 * 按配置造一个大脑。没有 key 就自动退回 scripted（**不许因为没配好就崩**）。
 *
 * @param {object} o
 * @param {'auto'|'llm'|'scripted'} [o.kind]
 * @param {object} [o.client]
 * @param {object} o.catalog
 */
export function createBrain(o = {}) {
  const kind = o.kind ?? 'auto';
  const params = o.params ?? resolveParams().values.action;
  if (kind === 'scripted') {
    return { brain: createScriptedBrain({ catalog: o.catalog, params }), degraded: false, why: null };
  }
  const client = o.client;
  if (!client || (typeof client.hasKey === 'boolean' && !client.hasKey)) {
    return {
      brain: createScriptedBrain({ catalog: o.catalog, params }),
      degraded: kind !== 'scripted',
      why: '没有 api key，退回确定性规则',
    };
  }
  return {
    brain: createLlmBrain({
      client, catalog: o.catalog, params, persona: o.persona, onCall: o.onCall,
    }),
    degraded: false,
    why: null,
  };
}

export { buildMessages, extractJson, validateDecision };
