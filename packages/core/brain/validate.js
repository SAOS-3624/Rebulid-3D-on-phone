/**
 * brain/validate.js — 模型给的东西**先过闸再执行**。
 *
 * 和 `forcedTool()` 一个思路（鱼眼上踩过：模型在历史里说"我做不到"就一直做不到）：
 * 不指望模型守规矩，**用代码把范围钉死**。
 *
 * 三条原则：
 * 1. 动作不存在 / 不可见 / driver 不支持 → 直接拒（不是"试试看"）。
 * 2. 参数类型不对 → 拒；数字越界 → **夹回去并记录**（和 params.js 的口径一致）。
 * 3. 多余参数丢掉并记录 —— 模型很爱多给 `"reason"` 之类的字段。
 */

/**
 * 从一段可能带 ```json 围栏/多余文字的回复里抠出第一个 **能解析** 的 JSON 对象。
 *
 * 🔴 老写法是 `indexOf('{') ~ lastIndexOf('}')` 一把切下来 —— 模型偶尔**一次吐两个对象**
 * （2026-12-04 真机复现 3/6：`{…goTo…}{…walk…}`），一锅端的结果是 JSON.parse 失败、
 * 整条决策被判 `bad_json`、兜底成"说一句话"，然后下一轮同样命中 ⇒ 死循环。
 * 现在改成"从每个 `{` 起逐个配平、第一个配平且能 parse 的就是它"，顺手也挡住了
 * `"say":"含 } 的句子"` 这类字符串里的花括号。
 */
export function extractJson(text) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  if (!s) return null;
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  const body = fence ? fence[1] : s;
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] !== '{') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < body.length; j += 1) {
      const ch = body[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try { return JSON.parse(body.slice(i, j + 1)); } catch { break; }
          // 这个 `{` 起的配平块不是合法 JSON（多半是散文里的花括号），换下一个起点
        }
      }
    }
  }
  return null;
}

function checkParam(name, spec, value, notes) {
  if (value === undefined || value === null) {
    if (spec.default !== undefined) return { ok: true, value: spec.default };
    return { ok: false, error: `缺参数 ${name}` };
  }
  if (spec.type === 'number') {
    const n = Number(value);
    if (!Number.isFinite(n)) return { ok: false, error: `${name} 不是数字：${JSON.stringify(value)}` };
    const min = spec.min ?? -Infinity;
    const max = spec.max ?? Infinity;
    if (n < min || n > max) {
      const c = Math.min(max, Math.max(min, n));
      notes.push(`${name} ${n} 越界 [${min},${max}]，夹到 ${c}`);
      return { ok: true, value: c };
    }
    return { ok: true, value: n };
  }
  if (spec.type === 'string') {
    if (typeof value !== 'string') return { ok: false, error: `${name} 不是字符串` };
    if (Array.isArray(spec.enum)) {
      if (!spec.enum.includes(value)) return { ok: false, error: `${name} 只能是 ${spec.enum.join('/')}，收到 ${value}` };
      return { ok: true, value };
    }
    const max = spec.maxLength ?? 200;
    if (value.length > max) {
      notes.push(`${name} 超长 ${value.length}>${max}，截断`);
      return { ok: true, value: value.slice(0, max) };
    }
    return { ok: true, value };
  }
  if (spec.type === 'boolean') {
    if (typeof value !== 'boolean') return { ok: false, error: `${name} 不是布尔` };
    return { ok: true, value };
  }
  return { ok: false, error: `${name} 的类型 ${spec.type} 不认识` };
}

/**
 * @param {object|string} raw       模型输出（对象或原始文本）
 * @param {object} o
 * @param {object} o.catalog
 * @param {string[]|null} [o.supports]
 * @returns {{ok:true, actionId:string, args:object, say:string|null, saw:string|null, notes:string[], dropped:string[]}
 *          |{ok:false, reason:string, detail?:string}}
 */
export function validateDecision(raw, { catalog, supports = null } = {}) {
  try {
    const obj = typeof raw === 'string' ? extractJson(raw) : raw;
    if (!obj || typeof obj !== 'object') return { ok: false, reason: 'bad_json', detail: '抠不出 JSON 对象' };

    const actionId = obj.action;
    if (typeof actionId !== 'string' || !actionId.trim()) return { ok: false, reason: 'no_action' };
    const id = actionId.trim();

    const def = catalog?.get?.(id);
    if (!def) return { ok: false, reason: 'unknown_action', detail: id };
    if (catalog.isVisible && !catalog.isVisible(def)) return { ok: false, reason: 'not_visible', detail: id };
    if (Array.isArray(supports) && !supports.includes(id)) return { ok: false, reason: 'unsupported', detail: id };

    const rawArgs = (obj.args && typeof obj.args === 'object' && !Array.isArray(obj.args)) ? obj.args : {};
    const spec = def.params ?? {};
    const args = {};
    const notes = [];
    for (const [k, s] of Object.entries(spec)) {
      const r = checkParam(k, s, rawArgs[k], notes);
      if (!r.ok) return { ok: false, reason: 'bad_args', detail: r.error };
      args[k] = r.value;
    }
    const dropped = Object.keys(rawArgs).filter((k) => !(k in spec));

    let say = null;
    if (typeof obj.say === 'string' && obj.say.trim()) {
      say = obj.say.trim().slice(0, 120);
    }

    // 模型"看到了什么"——不是给执行用的，是给人核对"它到底看懂没有"
    let saw = null;
    if (typeof obj.see === 'string' && obj.see.trim()) {
      saw = obj.see.trim().slice(0, 200);
    }

    return { ok: true, actionId: id, args, say, saw, notes, dropped };
  } catch (e) {
    return { ok: false, reason: 'validate_error', detail: e?.message ?? String(e) };
  }
}
