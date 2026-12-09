/**
 * ⚠️ **旧入口（陪玩那一套）—— 不许接到新的 play_now 链路上。**
 *
 * 它直接 `queue.push`，**绕过了 `actions/pool.js`**。新链路（`session.js` / `serve.js`）
 * 的铁律是"所有动作只能从 pool 进、busy 时只收 say/stop、pending 恒 0"，
 * 从这里进去就全破了（方案 §14.10 第 1 条）。
 *
 * 现在它只服务旧的 `apps/mc-now/main.mjs --actions`（待机提醒 + 确定性选择器）。
 * 新功能一律走 `apps/mc-now/server/session.js`；这一套要么迁到 pool 上，要么整体删掉。
 */
// 架构参考 mc_aiplayer (MIT, © 2026 zoyluo) https://github.com/zoyluoblue/mc_aiplayer
// 照它的是「Goal 是类型化的 + 完成判定 = 后置条件（Task 停了 ≠ 成功）」；实现为本项目自写。
/**
 * goal.js — 类型化目标 + 后置条件求值。
 *
 * ## 这一层解决的那个坑（坑 11）
 *
 * 「挖到一半卡住 → 状态机 DONE → 汇报成功 → 玩家发现背包空的」。
 * 所以**执行完不算完，必须拿后置条件再验一遍**；验不过就返回 `postcondition_failed`
 * （"没做到"），不是 `ok:true`。
 *
 * ## 后置条件是个很小的表达式 DSL
 *
 * 只允许 check-actions.mjs 里那五种谓词，别发明语法：
 *
 * ```
 * inventory.count(item) >= count      distance(player) <= radius
 * health() >= 6                       hunger() >= 4
 * block_at(x,y,z) == 'stone'          entity_near(zombie, 8) >= 1
 * ```
 *
 * 右边可以是数字、目标参数名（`count` / `radius`），或 `world.` 开头的世界字段。
 * 左边参数里带引号的当字面量，不带引号的先查目标参数（所以 `item` 会被替换成 `stone`）。
 * **求值不出来一律当 false**（fail closed）—— 宁可报"没做到"，不假装做到了。
 */

const CMP = new Set(['>=', '<=', '==', '>', '<']);
const PRED_RE = /^([a-z_]+(?:\.[a-z_]+)?)\(([^)]*)\)\s*(>=|<=|==|>|<)\s*([\w.]+|'[^']*'|"[^"]*")$/;
const POSTCOND_TIMEOUT_MS = 300000;

/** 已实现的 Goal 类型。P0 只有一种，别急着加。 */
export const GOAL_IMPLS = Object.freeze(['acquire']);

/**
 * 解析后置条件。
 * @returns {{ok:true,pred:string,args:object[],op:string,rhs:string}|{ok:false,error:string}}
 */
export function parsePostcondition(expr) {
  if (typeof expr !== 'string') return { ok: false, error: 'postcondition 不是字符串' };
  const m = PRED_RE.exec(expr.trim());
  if (!m) return { ok: false, error: `看不懂的后置条件：${expr}` };
  const [, pred, argStr, op, rhs] = m;
  if (!CMP.has(op)) return { ok: false, error: `不支持的比较符 ${op}` };

  const args = [];
  for (const piece of argStr.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (/^'.*'$/.test(piece) || /^".*"$/.test(piece)) args.push({ lit: piece.slice(1, -1) });
    else if (Number.isFinite(Number(piece))) args.push({ lit: Number(piece) });
    else args.push({ ref: piece });
  }
  return { ok: true, pred, args, op, rhs };
}

/** 左边参数：先查目标参数，查不到就当字面量（`distance(player)` 里的 `player`）。 */
function resolveArg(a, args) {
  if ('lit' in a) return a.lit;
  return Object.prototype.hasOwnProperty.call(args, a.ref) ? args[a.ref] : a.ref;
}

/** 数字就转数字，否则留字符串（`block_at(...) == item` 这类要能比字符串）。 */
function coerce(v) {
  if (typeof v === 'number') return v;
  const n = Number(v);
  return Number.isFinite(n) && v !== '' && v !== null ? n : v;
}

/** 右边：数字 / 目标参数 / `world.` 字段 / 裸字面量（只对 `==` 有意义）。 */
function resolveRhs(token, args, world) {
  if (/^'.*'$/.test(token) || /^".*"$/.test(token)) return token.slice(1, -1);
  const n = Number(token);
  if (Number.isFinite(n)) return n;
  if (Object.prototype.hasOwnProperty.call(args, token)) return coerce(args[token]);
  if (token.startsWith('world.')) {
    let cur = world;
    for (const k of token.slice(6).split('.')) cur = cur?.[k];
    return coerce(typeof cur === 'function' ? cur() : cur);
  }
  return token;
}

const READ = {
  'inventory.count': (a, world) => (world?.inventory?.count ? Number(world.inventory.count(String(a[0]))) : 0),
  distance: (a, world) => (world?.distanceTo ? Number(world.distanceTo(String(a[0]))) : Infinity),
  health: (_a, world) => (world?.health ? Number(world.health()) : 0),
  hunger: (_a, world) => (world?.hunger ? Number(world.hunger()) : 0),
  block_at: (a, world) => (world?.blockAt ? String(world.blockAt(Number(a[0]), Number(a[1]), Number(a[2]))) : ''),
  entity_near: (a, world) => (world?.entityNear ? Number(world.entityNear(String(a[0]), Number(a[1]))) : 0),
  /**
   * **离出发点走了多远**（水平距离，米）。
   *
   * 加它是为了给"走过去"这类任务一个可判的后置条件：
   * `walk` 考场以前没有 `--task`，AI 就在原地自己编任务（去挖萤石灯）——
   * 有了 `moved_from_start() >= 6` 才说得清"走到北墙"到底算不算做完。
   * 默认 0（没有世界视图时），**不猜**。
   */
  moved_from_start: (_a, world) => (world?.movedM ? Number(world.movedM()) : 0),
};

function compare(actual, op, expected) {
  switch (op) {
    case '>=': return actual >= expected;
    case '<=': return actual <= expected;
    case '>': return actual > expected;
    case '<': return actual < expected;
    case '==': return actual === expected;
    default: return false;
  }
}

/**
 * 求值后置条件。**永不抛**：任何异常都返回 `ok:false`。
 *
 * @param {string} expr
 * @param {{world?:object,args?:object}} ctx
 * @returns {{ok:boolean|null, expr:string, pred?:string, left?:number|string, op?:string, right?:number|string, detail?:string, error?:string}}
 */
export function evaluatePostcondition(expr, ctx = {}) {
  try {
    const parsed = parsePostcondition(expr);
    if (!parsed.ok) return { ok: false, expr: String(expr), error: parsed.error, detail: parsed.error };

    const fn = READ[parsed.pred];
    if (!fn) {
      const error = `没实现的谓词：${parsed.pred}`;
      return { ok: false, expr, pred: parsed.pred, error, detail: error };
    }
    const args = ctx.args ?? {};
    const vals = parsed.args.map((a) => resolveArg(a, args));
    const left = fn(vals, ctx.world);
    const right = resolveRhs(parsed.rhs, args, ctx.world);
    // 大小比较必须是数字；`==` 允许字符串（`block_at(1,2,3) == 'stone'`）
    if (parsed.op !== '==' && typeof right !== 'number') {
      const error = `右边 ${parsed.rhs} 不是数字（${String(right)}）`;
      return { ok: false, expr, pred: parsed.pred, left, right: String(right), error, detail: error };
    }
    const ok = compare(left, parsed.op, right);
    return {
      ok,
      expr,
      pred: parsed.pred,
      left,
      op: parsed.op,
      right,
      detail: `${parsed.pred}(${vals.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(', ')}) = ${left}，要求 ${parsed.op} ${right}`,
    };
  } catch (e) {
    return { ok: false, expr: String(expr), error: e?.message ?? String(e), detail: e?.message ?? String(e) };
  }
}

/**
 * 一个最小世界视图。P0 没有真 driver，用它当"司机的仪表盘"：
 * 背包、位置、血量、饿、方块、附近实体。真 driver（P2）实现同样几个方法即可。
 */
export function createWorldView(opts = {}) {
  const inv = new Map();
  for (const [k, v] of Object.entries(opts.inventory ?? {})) inv.set(k, Number(v) || 0);
  const pos = opts.position ?? null;
  const playerPos = opts.playerPosition ?? null;

  return {
    inventory: {
      count: (item) => inv.get(item) ?? 0,
      set(item, n) { inv.set(item, Number(n) || 0); return inv.get(item); },
      add(item, n = 1) { inv.set(item, (inv.get(item) ?? 0) + (Number(n) || 0)); return inv.get(item); },
      entries: () => [...inv.entries()],
    },
    get position() { return pos; },
    health: () => Number(opts.health ?? 20),
    hunger: () => Number(opts.hunger ?? 20),
    distanceTo(target) {
      if (Number.isFinite(opts.playerDistance)) return Number(opts.playerDistance);
      if (target === 'player' && pos && playerPos) {
        return Math.hypot(pos.x - playerPos.x, pos.y - playerPos.y, pos.z - playerPos.z);
      }
      return Infinity;
    },
    blockAt: (x, y, z) => opts.blocks?.[`${x},${y},${z}`] ?? 'air',
    entityNear(type, radius) {
      return (opts.entities ?? []).filter((e) => e.type === type && Number(e.dist) <= Number(radius)).length;
    },
  };
}

/** `acquire` 的计划：P0 就是一次 mine（MC 里挖方块 = 拿到掉落物）。 */
function planAcquire(goal, args) {
  const count = Math.max(1, Number(args.count) || 1);
  return [{
    actionId: 'mine',
    args: { block: String(args.item), count },
    why: `挖 ${count} 个 ${args.item}`,
  }];
}

/**
 * 跑一个目标：先验后置条件（可能一开始就成立）→ 执行计划 → **再验一遍**。
 *
 * @param {object} o
 * @param {object} o.goal        catalog 里的 goal 项（或同形状的 def）
 * @param {object} [o.args]      目标参数
 * @param {object} o.queue       createQueue()
 * @param {object} [o.world]     createWorldView()
 * @param {object} [o.catalog]   用来查计划里动作的 risk/timeoutMs/可见性
 * @param {object} [o.params]
 * @param {(goal:object,args:object)=>object[]} [o.plan]  自定义计划（测试用）
 */
export async function runGoal(o = {}) {
  const { goal, queue, world, catalog } = o;
  const t0 = Date.now();
  const fail = (reason, extra = {}) => ({
    ok: false, goal: goal?.id ?? null, reason, steps: [], elapsedMs: Date.now() - t0, ...extra,
  });

  if (!goal || typeof goal !== 'object' || !goal.id) return fail('bad_goal');
  if (!queue || typeof queue.push !== 'function') return fail('no_queue');
  if (!world) return fail('no_world', { detail: '没有世界视图，后置条件求值不了（fail closed）' });

  const args = { ...(o.args ?? {}) };
  const expr = goal.postcondition;
  const check = () => evaluatePostcondition(expr, { world, args });

  const before = check();
  if (before.ok === true) {
    return { ok: true, goal: goal.id, reason: 'already_satisfied', postcondition: before, steps: [], elapsedMs: Date.now() - t0 };
  }

  if (!GOAL_IMPLS.includes(goal.id)) {
    return fail('goal_not_implemented', { detail: `P0 只实现了 ${GOAL_IMPLS.join('/')}`, postcondition: before });
  }
  if (goal.id === 'acquire' && !args.item) return fail('bad_args', { detail: 'acquire 需要 item' });

  // 计划里的动作必须是这个 driver 现在能做的，否则报 no_plan 而不是发一条注定失败的指令
  const planFn = typeof o.plan === 'function' ? o.plan : planAcquire;
  const steps = planFn(goal, args) ?? [];
  if (!steps.length) return fail('no_plan', { postcondition: before });
  for (const s of steps) {
    if (catalog && typeof catalog.get === 'function') {
      const def = catalog.get(s.actionId);
      const runnable = typeof catalog.canRun === 'function' ? catalog.canRun(def) : (def && catalog.isVisible(def));
      if (!runnable) {
        return fail('no_plan', {
          detail: `driver 做不了 ${s.actionId}（缺能力）`,
          postcondition: before,
        });
      }
    }
  }

  const deadline = t0 + (Number(goal.timeoutMs) || POSTCOND_TIMEOUT_MS);
  const results = [];

  for (const step of steps) {
    if (Date.now() > deadline) {
      return { ok: false, goal: goal.id, reason: 'goal_timeout', steps: results, postcondition: check(), elapsedMs: Date.now() - t0 };
    }
    const def = catalog?.get?.(step.actionId) ?? null;
    // 计划里的动作默认按最严的 risk 走：目录查不到就不给 destroy 之外的假设
    const r = await queue.push({
      actionId: step.actionId,
      args: step.args ?? {},
      risk: step.risk ?? def?.risk ?? 'destroy',
      needs: step.needs,
      timeoutMs: step.timeoutMs ?? def?.timeoutMs,
      triggerEventSeq: o.triggerEventSeq,
    });
    results.push({ actionId: step.actionId, ok: r.ok, reason: r.reason ?? null, detail: r.detail ?? null });
    if (!r.ok) {
      const reason = r.reason === 'capability_disabled' ? 'denied' : (r.reason ?? 'step_failed');
      return {
        ok: false, goal: goal.id, reason,
        detail: `计划第 ${results.length} 步 ${step.actionId} 没成功：${r.detail ?? r.reason}`,
        steps: results, postcondition: check(), elapsedMs: Date.now() - t0,
      };
    }
  }

  // 「指令发完了」到这里为止；下面这一步才是 AIBot 那条：Task 停了 ≠ 成功
  const after = check();
  if (after.ok === true) {
    return { ok: true, goal: goal.id, reason: 'satisfied', postcondition: after, steps: results, elapsedMs: Date.now() - t0 };
  }
  return {
    ok: false,
    goal: goal.id,
    reason: 'postcondition_failed',
    detail: `没做到：${after.detail ?? '后置条件不成立'}`,
    postcondition: after,
    steps: results,
    deficit: goal.id === 'acquire'
      ? { item: args.item, want: Number(args.count) || 1, have: Number(after.left) || 0 }
      : undefined,
    elapsedMs: Date.now() - t0,
  };
}
