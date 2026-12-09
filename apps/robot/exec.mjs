/**
 * mc/exec.mjs — **执行器**：吃 `Step[]`，按 `kind` 分派给 bot 的原子动作。
 *
 * ## 它解决的问题（§4.4）
 *
 * 以前"走过去"只有 `bot.goto`：`GoalNear(x,y,z,1)` + 1.5 格容差，而且**pathfinder 会
 * 自己重新规划** —— 它可能走一条跟我们规划的不一样的路（比如自己去挖墙）。
 * 那对"验证我们自己的规划"是致命的：出问题时分不清是规划错了还是执行器抄了近路。
 *
 * 所以这里：
 * - **逐点/逐块**下发（`followPath` / `digAt` / `placeAt`），不交给 pathfinder 决定路线；
 * - **失败必须可见**：返回 `{ok:false, at, reason}`，把失败的那条边**拉黑**；
 * - 每个动作**带 deadline**，失败**重试 1 次**（上游 pathfinder 2.4.5 放置被拒会卡死，
 *   所以 deadline 不是可选项）。
 *
 * ## 跳怎么办
 *
 * 跳跃没法逐 tick 复现（起跳点容差 ±0.2 格，§9.1）。所以 `jumpGap`/`jumpUp` 交给
 * `followPath` 让 pathfinder 自己跳 —— **但落点是我们给的那一格**，跳不过去就报失败，
 * 不会绕路。这是"能验证规划"和"能落地"之间的折中，写在这里免得以后有人以为是漏了。
 */

/** 每类动作的 deadline（毫秒）。挖/放按方块硬度另算，这里的值是兜底。 */
export const DEADLINES = {
  walk: 20000,
  stepUp: 20000,
  drop: 10000,
  jumpGap: 25000,
  jumpUp: 25000,
  dig: 15000,
  place: 10000,
  unknown: 15000,
};

const edgeKey = (s) => `${(s.from ?? []).join(',')}>${(s.to ?? []).join(',')}:${s.kind}`;

/**
 * 把连续的"走过去"合并成一次 `followPath`（少几次 RPC，也和以前 goto 串行等价）。
 * 挖/放/跳不合并 —— 它们各有前置（先挖才能进）。
 */
export function groupWalks(steps) {
  const WALKISH = new Set(['walk', 'stepUp', 'drop']);
  const out = [];
  let buf = null;
  for (const s of steps) {
    if (WALKISH.has(s.kind)) {
      if (!buf) buf = { kind: s.kind, from: s.from, to: s.to, points: [s.to], costS: s.costS ?? 0, kinds: [s.kind] };
      else { buf.to = s.to; buf.points.push(s.to); buf.costS += s.costS ?? 0; buf.kinds.push(s.kind); }
    } else {
      if (buf) { out.push(buf); buf = null; }
      out.push(s);
    }
  }
  if (buf) out.push(buf);
  return out;
}

async function execOne(driver, s, o) {
  const timeoutMs = o.deadlineOf?.(s) ?? DEADLINES[s.kind] ?? 15000;
  const item = o.item ?? 'cobblestone';

  if (s.kind === 'walk' || s.kind === 'stepUp' || s.kind === 'drop') {
    const points = s.points ?? [s.to];
    return driver.run('followPath', { points, tol: 0.4, timeoutMs }, { timeoutMs });
  }

  if (s.kind === 'jumpGap' || s.kind === 'jumpUp') {
    // 见文件头：跳的时序不做，落点仍是我们给的格
    return driver.run('followPath', { points: [s.to], tol: 0.6, timeoutMs }, { timeoutMs });
  }

  if (s.kind === 'dig') {
    const block = s.effects?.break?.[0];
    if (!block) return { ok: false, reason: 'no-target', detail: 'dig 步没有 effects.break' };
    const r = await driver.run('digAt', { pos: block, item: o.tool }, { timeoutMs });
    if (!r.ok) return r;
    return driver.run('followPath', { points: [s.to], tol: 0.5, timeoutMs }, { timeoutMs });
  }

  if (s.kind === 'place') {
    const pos = s.effects?.place?.[0];
    if (!pos) return { ok: false, reason: 'no-target', detail: 'place 步没有 effects.place' };
    const r = await driver.run('placeAt', { pos, item }, { timeoutMs });
    if (!r.ok) return r;
    return driver.run('followPath', { points: [s.to], tol: 0.5, timeoutMs }, { timeoutMs });
  }

  return { ok: false, reason: 'unsupported', detail: `不认识的动作 ${s.kind}` };
}

/**
 * 跑完一串 Step。
 *
 * @param {{run:(action:string,args:object,o?:object)=>Promise<object>}} driver mineflayer 驱动
 * @param {object[]} steps
 * @param {object} [o]
 * @param {number} [o.retries=1] 每步失败重试几次
 * @param {Set<string>} [o.blacklist] 失败的边（给下一次重规划用）
 * @param {string} [o.item='cobblestone'] 放块用的物品
 * @param {(msg:string)=>void} [o.log]
 * @returns {Promise<{ok:boolean, done:number, total:number, at?:number, reason?:string, detail?:string, steps:object[]}>}
 */
export async function runSteps(driver, steps, o = {}) {
  const retries = o.retries ?? 1;
  const blacklist = o.blacklist ?? new Set();
  const log = o.log ?? (() => {});
  const plan = o.group === false ? steps : groupWalks(steps);
  const done = [];

  for (let i = 0; i < plan.length; i++) {
    const s = plan[i];
    const key = edgeKey(s);
    if (blacklist.has(key)) {
      return { ok: false, done: done.length, total: plan.length, at: i, reason: 'blacklisted', steps: plan };
    }
    let r = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      r = await execOne(driver, s, o);
      if (r.ok) break;
      log(`  第 ${i + 1}/${plan.length} 步（${s.kind}）失败：${r.reason || ''} ${r.detail || ''}${attempt < retries ? ' → 重试' : ''}`);
    }
    if (!r?.ok) {
      blacklist.add(key);
      return {
        ok: false, done: done.length, total: plan.length, at: i,
        reason: r?.reason ?? 'failed', detail: r?.detail, steps: plan,
      };
    }
    done.push(s);
    log(`  ${i + 1}/${plan.length} ${s.kind} → ${(s.to ?? []).join(',')}`);
  }
  return { ok: true, done: done.length, total: plan.length, steps: plan };
}

/**
 * 终点核对：最后一步的 `to` 与 bot 实际位置差多少。
 * @param {{x:number,y:number,z:number}} pos
 */
export function endpointError(pos, steps) {
  const last = steps?.[steps.length - 1]?.to;
  if (!last || !pos) return null;
  return +Math.hypot(pos.x - last[0], pos.y - last[1], pos.z - last[2]).toFixed(2);
}
