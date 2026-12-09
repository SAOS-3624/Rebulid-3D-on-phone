/**
 * pick.js — 从一条事件里选一个动作。**P0 是确定性的，没有 LLM。**
 *
 * 这不是"智能"，是**把管子接通**：`events.jsonl` → 选 → 队列 → `actions.jsonl`。
 * P3 接 DeepSeek 时**只换这一个文件**（输入还是 event + 目录，输出还是 `{actionId, args}`）。
 *
 * ## 三条规则（都能解释，没有玄学）
 *
 * 1. 同一个 `trackId` 在 `pickDedupeSec` 内只处理一次 —— 一头牛走过不该报 6 次
 *    （`gate.trackRearmSec` 已经在检测侧压了一道，这里是下游的第二道）。
 * 2. 强度 ≥ `pickBigStrength` → `stop`（"动静太大，先停手"）。
 * 3. 其余 → `say`，台词带方位（b 框中心换算成左/中/右 + 上/下）。
 *
 * 选出来的动作**必须在目录里可见**（能力/风险都过）；不可见就 `skip`，不硬发。
 */

import { resolveParams } from './params.js';

const DIRS_X = [[0.34, '左边'], [0.66, '正前'], [1.01, '右边']];
const DIRS_Y = [[0.34, '上方'], [0.66, ''], [1.01, '下方']];

function where(bbox) {
  const cx = Number(bbox?.x ?? 0.5) + Number(bbox?.w ?? 0) / 2;
  const cy = Number(bbox?.y ?? 0.5) + Number(bbox?.h ?? 0) / 2;
  const x = DIRS_X.find(([lim]) => cx < lim)?.[1] ?? '正前';
  const y = DIRS_Y.find(([lim]) => cy < lim)?.[1] ?? '';
  return { text: `${x}${y}`, cx, cy };
}

/**
 * @param {object} event  `events.jsonl` 的一条
 * @param {object} o
 * @param {object} o.catalog  createCatalog()
 * @param {object} [o.params] `resolveParams().values.action`
 * @param {{lastByTrack?:Map<number,number>}} [o.state] 去重状态（跨事件复用）
 * @param {number} [o.now]
 * @returns {{skip:true,reason:string}|{skip:false,actionId:string,args:object,risk:string,why:string}}
 */
export function pickAction(event, o = {}) {
  const p = o.params ?? resolveParams().values.action;
  const catalog = o.catalog;
  const now = typeof o.now === 'number' ? o.now : Date.now();
  // 这个 driver 到底支持哪些动作（`driver.list()`）。不支持就别选出来白跑一趟。
  const supports = Array.isArray(o.supports) ? o.supports : null;
  const canDo = (id) => !supports || supports.includes(id);

  if (!catalog) return { skip: true, reason: 'no_catalog' };
  if (!event || typeof event !== 'object') return { skip: true, reason: 'bad_event' };

  // ① 同一件事别重复处理
  const tid = event.trackId;
  if (tid != null && o.state?.lastByTrack instanceof Map) {
    const last = o.state.lastByTrack.get(tid);
    if (last != null && now - last < p.pickDedupeSec * 1000) {
      return { skip: true, reason: 'duplicate_track' };
    }
    o.state.lastByTrack.set(tid, now);
  }

  const strength = Number(event.strength) || 0;
  const dir = where(event.bbox);

  // ② 动静大 → 先停手
  if (strength >= p.pickBigStrength) {
    const def = catalog.get('stop');
    if (!def || !catalog.isVisible(def)) return { skip: true, reason: 'action_unavailable' };
    if (!canDo('stop')) return { skip: true, reason: 'unsupported_by_driver' };
    return {
      skip: false,
      actionId: 'stop',
      args: {},
      risk: def.risk,
      why: `强度 ${strength.toFixed(1)} ≥ ${p.pickBigStrength}（${dir.text}）`,
    };
  }

  // ③ 其余 → 报方位
  const def = catalog.get('say');
  if (!def || !catalog.isVisible(def)) return { skip: true, reason: 'action_unavailable' };
  if (!canDo('say')) return { skip: true, reason: 'unsupported_by_driver' };
  return {
    skip: false,
    actionId: 'say',
    args: { text: `${dir.text}有东西` },
    risk: def.risk,
    why: `强度 ${strength.toFixed(1)}（${dir.text}）`,
  };
}
