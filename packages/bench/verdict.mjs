/**
 * observe/verdict.mjs — 把三份日志判成 **PASS / FAIL + 一句话归因**。
 *
 * ## 为什么必须有这一层
 *
 * 以前跑完一轮，我做的事是：翻 `actions.jsonl`、翻 `events.jsonl`、
 * 回想刚才屏幕上发生了什么、然后"我觉得它好像卡住了"。
 * 于是同一个 bug 能查十几分钟 —— 因为**没有人把"应该发生什么"写下来**。
 *
 * 这里只做纯计算：喂三份日志 + 一句期望，出来 `check` 列表和归因。
 * 不连 RCON、不抓帧、不看模型 —— 所以能拿真实日志回放、能单测。
 *
 * ## 判据（每条都是"能证伪"的）
 *
 * | id | 判据 | 不成立通常意味着 |
 * |---|---|---|
 * | `observed` | 有效 state 采样 ≥ `minStates` | 观测没接上（RCON/实体名） |
 * | `effect` | 背包/位移真值达到期望 | 任务没做成 |
 * | `stuck` | 最长连续"没动没转" ≤ `maxStuckTicks` | 撞墙/卡死/发呆 |
 * | `reach` | 动作发生时准星没有"够不着" | 看得见挖不着（**12-04 那个 bug**） |
 * | `align` | 动作发生时准星没有对着空气 | 没对准 |
 * | `act` | 失败动作占比 ≤ `maxFailFrac` | 动作层/驱动坏了 |
 * | `blind` | 没有"没截图的瞎猜决策" | 出图链路断了 |
 *
 * ## 归因（一句话说清"它为什么没干成"）
 *
 * 归因是**按特异性排序**取的：先排除"根本没在观测"，再排除"没目标/太远/没对准"，
 * 最后才是"卡住/动作失败/没效果"。这个顺序是有讲究的 —— 反过来的话，
 * 一个"站在 8 m 外"的 bug 会被报成"卡住"（因为它确实没动）。
 */

/** 各场景的期望值。真正的场景搭建（方块/tp）在 `apps/mc-now/tools/harness/scenes.mjs`。 */
export const EXPECT = Object.freeze({
  /** 砍树：背包里必须真的多出木头 */
  chop: {
    minStates: 10,
    minActions: 1,
    effect: { kind: 'inventory', item: 'oak_log', min: 1 },
    maxStuckTicks: 12,
    maxStuckFrac: 0.5,
    maxFailFrac: 0.5,
    maxUnreachableChops: 0,
    maxSkyChops: 0,
    maxBlind: 0,
    /**
     * 离起点最远能走多少米。超过 = **跑出考场**（掉下去了 / 被 tp 走 / 墙没砌上）。
     *
     * 取 15 = 考场（半径 10 的正方形房间）的对角线 14.1 再加一点余量：
     * 房间内怎么走都不可能超；一旦掉到外面的地形就是几十米起跳。
     * 2026-12-04 第二轮真机：AI 从 7×7 的地板上走出去掉到 y=71，一路走了 66 m，
     * 顺手砍了野外一棵树 —— 那轮"木头 +7"根本不是考场里那棵。`maxRoamM` 就是让这种轮次判不出来不成立。
     */
    maxRoamM: 15,
  },
  /** 走路：真的走出去一段（用位移真值，不看动作说自己走了多远） */
  walk: {
    minStates: 10,
    minActions: 1,
    effect: { kind: 'moved', min: 3 },
    maxStuckTicks: 12,
    maxStuckFrac: 0.5,
    maxFailFrac: 0.5,
    maxUnreachableChops: 0,
    maxSkyChops: 0,
    maxBlind: 0,
    maxRoamM: 12,
    /** 纯移动场景：一半以上时间该在动 */
    minMovingFrac: 0.45,
  },
  /** 空场：不要求做成什么，只验"观测链路是通的" */
  empty: {
    minStates: 10,
    minActions: 0,
    effect: { kind: 'none' },
    maxStuckTicks: 999,
    maxStuckFrac: 1,
    maxFailFrac: 1,
    maxUnreachableChops: 999,
    maxSkyChops: 999,
    maxBlind: 999,
    maxRoamM: 999,
    minMovingFrac: 0.3,
  },
});

/** 动手类的动作（挖/砍）。判断"够不够得着"只对它们有意义。 */
const CHOP_RE = /^(chop|chopNearest|dig|digThrough|mine|attack)/;

const iso = (v) => {
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

/**
 * 把动作和它发生时的 state 对上。
 *
 * ## 🔴 先记住这个口径：`actions.jsonl.at` 是**动作结束的时刻**
 *
 * 那一行是动作跑完才写的（`createActionLog().append()` 在 finally 里），
 * 所以窗口是 **`[at - elapsedMs, at]`**，不是 `[at, at + elapsedMs]`。
 * 2026-12-04 第一次写反了：配到的是"动作结束之后它站着发呆"那几拍，
 * 于是 4 次全部命中的砍树被记成"4 次准星对着空气"—— 差一步就把好结果判成坏的。
 *
 * ## 为什么要取"动作进行中最后那一拍"，而不是"开始前那一拍"
 *
 * 同一轮真机：`chopNearest` 一次跑 **11 秒**（先走 3 m 再挖）。只按"开始前 3 秒"配对，
 * 配到的是**还没走的时候** —— 准星最近的方块在 6 m 外，于是被记成"够不着还硬按"，
 * 整轮判 FAIL，而它其实砍下了 7 个木头。
 *
 * 所以每一对给两个：
 * - `before`：动作**开始前**最近的一拍（"它当时以为什么处境"）
 * - `during`：动作窗口内**最后**一拍（"它真动手那一刻的处境"）
 *
 * 判据里能用 `during` 就用 `during`，没有（动作比采样间隔还短）才退回 `before`。
 *
 * @returns {Array<{action:object, before:object|null, during:object|null, state:object|null}>}
 */
export function joinActionStates(actions, states, lookbackMs = 3000) {
  const ok = states.filter((s) => s.ok !== false && s.pos);
  return (actions ?? []).map((a) => {
    const at = iso(a.at);            // ← 结束时刻
    const start = at == null ? null : at - (Number(a.elapsedMs) || 0);
    let before = null;
    let during = null;
    if (at != null) {
      for (const s of ok) {
        const st = iso(s.at);
        if (st == null) continue;
        if (st <= start && start - st <= lookbackMs && (!before || iso(before.at) < st)) before = s;
        // 动作窗口内（末尾多给 500ms：动作结束到下一拍采样之间有时间差）
        if (st >= start && st <= at + 500 && (!during || iso(during.at) < st)) during = s;
      }
    }
    return { action: a, before, during, state: during ?? before };
  });
}

/**
 * 位移：所有采样里离**起点**最远的那个距离。
 * 用起点而不是累加路径长度 —— 来回晃不该被算成"走了很多"。
 */
export function maxDisplacement(states) {
  const ok = states.filter((s) => s.ok !== false && Array.isArray(s.pos));
  if (!ok.length) return 0;
  const [x0, , z0] = ok[0].pos;
  let best = 0;
  for (const s of ok) best = Math.max(best, Math.hypot(s.pos[0] - x0, s.pos[2] - z0));
  return +best.toFixed(2);
}

/**
 * 背包增量（最后一条 - 第一条）。读不到就是 null（不是 0）。
 */
export function inventoryDelta(states, item) {
  const vals = states.map((s) => (s.ok === false ? null : s.inv?.[item])).filter((v) => typeof v === 'number');
  if (!vals.length) return null;
  return vals[vals.length - 1] - vals[0];
}

/**
 * 最长连续"没动也没转"的拍数。
 * 直接用每拍自带的 `stuck`（它已经是连续的），取最大值 —— 比事后重新数更可靠。
 */
/**
 * **原地类动作**：这些动作在跑的时候"人不动、朝向也不变"是**正确**的。
 *
 * 2026-12-09 真机：`craft` 四步做完木镐，报告却归因"卡住：最长连续 41 拍没动没转" ——
 * 合成要一直站在工作台前点格子，本来就不该动。把它算成"卡死"会让人以为出了故障。
 * 这类动作的拍子直接跳过（不看它的 `stuck`）；`walk` / `chopNearest` 不在表里，卡住了照算。
 */
export const IDLE_ACTIONS = Object.freeze(new Set([
  'craft', 'craftAtTable', 'openCraftingTable', 'smelt', 'equip', 'inventory_click',
  'close_screen', 'open_inventory', 'panorama', 'turn', 'look', 'level', 'say', 'wait',
  'select_slot', 'hover_slot', 'cursor', 'attackPulse',
]));

export function maxStuck(states, idle = IDLE_ACTIONS) {
  /**
   * 🔴 **自己重算，不能直接用探针的 `s.stuck`。**
   *
   * 探针那个数在**动作执行期间照样累加**（合成 16 秒一直站着 ⇒ stuck 已经是 16），
   * 所以"跳过豁免的那几拍、取后面拍的 stuck"照样能取到 29 —— 2026-12-09 合成考场
   * 就是这么一直报"卡住 29 拍（上限 12）"的，而它其实一直在点格子。
   * 这里只在**非原地动作期间**数"位置没变"的连续拍数。
   */
  let idleLen = 0;
  let best = 0;
  /**
   * 用探针的 `s.stuck`（"连续没动没转"的权威计数），但要把**原地动作期间**那段扣掉：
   * 探针不知道你在点合成格子，它只看到"人没动"。
   *
   * 为什么不干脆自己按 `moved` 重算：挖树/合成时 `moved` 本来就是 0，
   * 重算会把"正常干活"全算成卡住（单测当场五个红）。
   */
  for (const s of states) {
    if (idle.has(String(s.action ?? ''))) { idleLen += 1; continue; }
    const v = Math.max(0, (Number(s.stuck) || 0) - idleLen);
    if (v > best) best = v;
  }
  return best;
}

/**
 * **流畅度**：在动的时间占比 + 最长连续静止拍数。
 *
 * 这是"走走停停"的量化。2026-12-04 改动前实测：chop 场景 71 拍里只有 4 拍在动
 * （**6%**），最长连续静止 **42 拍** —— 也就是说它 75 秒里有 70 秒站在原地。
 *
 * ⚠️ 它不能当成"越大越好"的指标：砍树的时候本来就不该动（挖穿要按住不动）。
 * 所以它只在**纯移动**场景（`walk` / `empty`）当判据，在 `chop` 里只显示数字。
 */
export function flowMetrics(states) {
  const ok = (states ?? []).filter((s) => s.ok !== false && Array.isArray(s.pos));
  if (!ok.length) return null;
  const moving = ok.filter((s) => (s.moved ?? 0) > 0.05);
  let run = 0;
  let maxStill = 0;
  for (const s of ok) {
    if ((s.moved ?? 0) <= 0.05) {
      run += 1;
      if (run > maxStill) maxStill = run;
    } else {
      run = 0;
    }
  }
  return {
    movingTicks: moving.length,
    movingFrac: +(moving.length / ok.length).toFixed(2),
    maxStillTicks: maxStill,
  };
}

/**
 * 判一轮。
 *
 * @param {object} run `{states, events, actions}`（`readRun()` 的返回）
 * @param {object} [o]
 * @param {object} [o.expect] 见 `EXPECT`
 * @param {number} [o.seconds] 实际跑了多少秒（有 manifest 时用来判"超时但做成了"）
 * @returns {{pass:boolean, checks:object[], numbers:object, attribute:{code:string,text:string,hint:string}}}
 */
export function judge(run, o = {}) {
  const expect = { ...EXPECT.chop, ...(o.expect ?? {}) };
  const states = run.states ?? [];
  const events = run.events ?? [];
  const actions = run.actions ?? [];

  const okStates = states.filter((s) => s.ok !== false && s.pos);
  const chopActions = actions.filter((a) => CHOP_RE.test(String(a.action ?? '')));
  const joined = joinActionStates(chopActions, states);
  const failActions = actions.filter((a) => a.ok !== true && a.simulated === false);
  /**
   * `blind` = "**声称看了图**但其实没有"的决策。
   *
   * 两类不算：
   * - `scripted`：兜底本来就不看图；
   * - `policy`：策略层是**代码判的**，它压根不需要图（`--task-done` + 真值）。
   *   把它算成"瞎猜"会误伤 —— 2026-12-04 真机：一轮只做了 1 个 policy 动作、
   *   木头 +1、0 失败，却因为这条硬判据判成 FAIL。
   */
  const blind = actions.filter((a) => a.vision === false
    && a.decidedBy && a.decidedBy !== 'scripted' && a.decidedBy !== 'policy');

  /**
   * 动作发生的那一刻，准星最近的方块有多远 / 是不是空的。
   *
   * 用 `during`（动作窗口内最后一拍）：一次 `chopNearest` 是"先走再挖"，
   * 拿开始前那拍会把"还没走到"误判成"够不着硬按"（2026-12-04 真机踩过）。
   */
  const momentOf = (j) => j.during ?? j.before;
  const aims = joined.map((j) => momentOf(j)?.aim).filter((v) => v !== undefined);
  const maxAimAtChop = aims.reduce((m, v) => (typeof v === 'number' && v > m ? v : m), 0);
  const unreachableChops = joined.filter((j) => {
    const s = momentOf(j);
    return typeof s?.aim === 'number' && s.aim > 4.5;
  }).length;
  const skyChops = joined.filter((j) => {
    const s = momentOf(j);
    // `aimUnknown` 的那几拍是"RCON 没答上来"，不是"准星对着空气" —— 不能算进这里
    return Boolean(s) && s.aim == null && s.aimUnknown !== true;
  }).length;

  /**
   * **任务窗口**：从开始到"全部任务做完"那一刻（最后一条 `task_done` 事件）。
   *
   * 为什么要裁：任务达成后 `runner.halt()` 只关动作层、帧和观测照跑（不然
   * `observed` 采不到 10 拍）。但那段"干站着"会被算成卡住 57~63 拍、在动 3% ——
   * 于是"做完了"和"卡死了"在报告里长得一模一样。
   * 裁完之后：**卡住/流畅只看它在干活的那段时间**，`observed`/`arena` 仍然看整轮。
   */
  const doneEv = [...events].reverse().find((e) => e.kind === 'task_done');
  const doneAt = doneEv ? Date.parse(doneEv.at) : NaN;
  const winStates = Number.isFinite(doneAt)
    ? okStates.filter((s) => Date.parse(s.at) <= doneAt)
    : okStates;
  /** 裁剪后至少要有 3 拍，否则（任务 2 秒就做完）退回整轮，别拿 1 拍当结论 */
  const taskWindow = winStates.length >= 3 ? winStates : okStates;

  const stuckMax = maxStuck(taskWindow);
  const stuckFrac = okStates.length ? +(states.filter((s) => (s.stuck ?? 0) >= 3).length / states.length).toFixed(2) : 0;
  const failFrac = actions.length ? +(failActions.length / actions.length).toFixed(2) : 0;
  const movedMax = maxDisplacement(states);
  const flow = flowMetrics(taskWindow);
  const inv = expect.effect?.kind === 'inventory' ? inventoryDelta(states, expect.effect.item) : null;
  /** 任务耗时：第一拍到最后一拍 `task_done`（没有 task_done 就是 null） */
  const firstAt = okStates.length ? Date.parse(okStates[0].at) : NaN;
  const taskSeconds = Number.isFinite(doneAt) && Number.isFinite(firstAt)
    ? +((doneAt - firstAt) / 1000).toFixed(1)
    : null;

  const numbers = {
    states: states.length,
    okStates: okStates.length,
    events: events.length,
    actions: actions.length,
    chopActions: chopActions.length,
    failActions: failActions.length,
    failFrac,
    blind: blind.length,
    stuckMax,
    stuckFrac,
    movedMax,
    invDelta: inv,
    maxAimAtChop: +maxAimAtChop.toFixed(1),
    unreachableChops,
    skyChops,
    // 流畅度（"走走停停"的量化）
    movingFrac: flow?.movingFrac ?? null,
    movingTicks: flow?.movingTicks ?? 0,
    maxStillTicks: flow?.maxStillTicks ?? 0,
    seconds: o.seconds ?? null,
    /**
     * **任务耗时**（第一拍 → 最后一拍 `task_done`）。
     *
     * 为什么不能拿整轮时长当"快慢"：任务 8 秒做完，进程还要跑到 `--limit` 收尾
     * （`halt()` 只关动作层，观测照跑，否则 `observed` 采不到 10 拍）。
     * 真机（2026-12-09 collect 考场）：3 个木头 7.5 秒捡完，报告却写"用了 50 s、超预算 45 s"。
     */
    taskSeconds,
  };

  const checks = [];
  /**
   * @param {string} id
   * @param {string} title
   * @param {boolean} ok
   * @param {string} detail
   * @param {object} [o]
   * @param {boolean} [o.hard] 这一条决定 PASS/FAIL 吗（默认 true）
   * @param {boolean} [o.na]   判不了（没有观测）。既不算过也不算不过
   */
  const add = (id, title, ok, detail, o = {}) => checks.push({
    id, title, ok, detail, hard: o.hard !== false, na: o.na === true,
  });

  // ① 观测本身可信吗（不可信的话后面每一条都没有意义）
  add('observed', '观测',
    okStates.length >= expect.minStates,
    okStates.length
      ? `${okStates.length} 拍有效（要求 ≥${expect.minStates}）`
      : (states.length ? `${states.length} 拍全是读不到：${states[0]?.reason ?? '?'}` : '一条都没采到'));

  /**
   * ①' **它有没有跑出考场**。
   *
   * 这条不是"AI 能力"判据，是"这轮数字算不算数"的判据：出了考场，
   * 成功和失败都不能说明问题（它砍的可能是野外的树）。
   */
  // 🔴 `ok` 在"没有观测"时必须是 false —— 打印层是按 `c.ok ? '✓' : (c.na ? '—' : ...)` 取符号的，
  // 写成 `okStates.length === 0 || …` 就会印出「✓ 在考场内　没有观测，判不了」（自相矛盾的假绿灯）。
  add('arena', '在考场内',
    okStates.length > 0 && movedMax <= (expect.maxRoamM ?? 999),
    okStates.length === 0
      ? '没有观测，判不了'
      : `离起点最远 ${movedMax} m（上限 ${expect.maxRoamM ?? 999}）`,
    { na: okStates.length === 0 });

  // ② 目标做成没（背包/位移真值，不听动作自己说）
  if (expect.effect?.kind === 'inventory') {
    const good = inv != null && inv >= expect.effect.min;
    add('effect', '效果',
      good,
      inv == null
        ? `读不到背包（${expect.effect.item}）`
        : `${expect.effect.item} ${inv >= 0 ? '+' : ''}${inv}（要求 ≥${expect.effect.min}）`);
  } else if (expect.effect?.kind === 'moved') {
    add('effect', '效果', movedMax >= expect.effect.min,
      `最远走了 ${movedMax} m（要求 ≥${expect.effect.min}）`);
  } else {
    add('effect', '效果', true, '本场景不要求做成什么', { hard: false });
  }

  // ③ 够不够得着（12-04 那个 bug 的专门判据）
  //
  // 🔴 没有观测时这三条必须标成"判不了"，不能给个 ✓ —— 老日志（没有 state.jsonl）
  // 里 74 次动手会被打成"0 次够不着"，看着像满分，其实一个数都没有。
  //
  // 这三条是**软判据**：目标达成了但中间白按几次，记 ⚠️ 不记 FAIL（`ok_with_waste`）。
  // 目标没达成的那些轮次，归因会先挑出它们（`aim_far` / `not_aligned`），所以不会漏。
  const noObs = okStates.length === 0;
  const naDetail = '没有观测（state.jsonl），这条判不了';
  const soft = { hard: false, na: noObs };
  add('reach', '够得着', noObs ? false : unreachableChops <= expect.maxUnreachableChops,
    noObs ? naDetail
      : (chopActions.length
        ? `${chopActions.length} 次动手动作里，有 ${unreachableChops} 次准星最近的方块 >4.5 m`
        : '这轮没动手'), soft);

  // ④ 对不对准
  add('align', '对准', noObs ? false : skyChops <= expect.maxSkyChops,
    noObs ? naDetail
      : (chopActions.length ? `${skyChops} 次动手时准星对着空气/天空` : '这轮没动手'), soft);

  // ⑤ 卡住
  add('stuck', '卡住', noObs ? false : stuckMax <= expect.maxStuckTicks,
    noObs ? naDetail : `最长连续 ${stuckMax} 拍没动没转（上限 ${expect.maxStuckTicks}）`, soft);

  /**
   * ⑥ **流畅度**（"走走停停"的量化）。
   *
   * 只在给了 `minMovingFrac` 的场景判：砍树的时候本来就不该动（挖穿要按住），
   * 拿它当判据会冤枉正常行为。纯移动场景（walk / empty）才该"一直在动"。
   */
  if (expect.minMovingFrac != null) {
    add('flow', '流畅', noObs ? false : (numbers.movingFrac ?? 0) >= expect.minMovingFrac,
      noObs ? naDetail
        : `在动 ${Math.round((numbers.movingFrac ?? 0) * 100)}% 的时间`
          + `（要求 ≥${Math.round(expect.minMovingFrac * 100)}%），最长连续静止 ${numbers.maxStillTicks} 拍`,
      soft);
  }

  // ⑥ 动作层健康度
  //
  // 两个都要：**次数够**（不然"一次都没动"会被算成 0% 失败 = 满分）+ 失败率不高。
  const minActions = expect.minActions ?? 0;
  add('act', '动作', actions.length >= minActions && failFrac <= expect.maxFailFrac,
    actions.length
      ? `${failActions.length}/${actions.length} 次失败（上限 ${Math.round(expect.maxFailFrac * 100)}%${actions.length < minActions ? `，要求 ≥${minActions} 次` : ''}）`
      : `一次动作都没有（要求 ≥${minActions}）`);

  // ⑦ 看图（瞎猜的决策）
  add('blind', '截图', blind.length <= expect.maxBlind,
    blind.length ? `${blind.length} 次决策没有截图` : '每次决策都有图');

  const pass = checks.filter((c) => c.hard && !c.na).every((c) => c.ok);
  /** 软判据没过 = 做成了但有浪费。**不算 FAIL，但要出现在报告里**。 */
  const warned = checks.filter((c) => !c.hard && !c.na && !c.ok);
  return {
    pass,
    warned,
    checks,
    numbers,
    attribute: attribute({
      pass, warned, numbers, expect, states, actions, chopActions,
    }),
  };
}

/**
 * 归因：**按特异性排序**，取第一个命中的。
 *
 * 顺序不能随便改。举个反例：把"卡住"排在"够不着"前面，那么
 * "站在 8 m 外对着树按左键"会被报成"卡住"（它确实没动）—— 于是下一轮又去查碰撞，
 * 而真正的原因是距离。12-04 就是这么绕了十几分钟。
 */
function attribute({ pass, warned = [], numbers, expect, states, actions, chopActions }) {
  const noAct = (text, hint) => ({ code: 'no_action', text, hint });

  // 0) 观测没接上 —— 后面所有数字都不可信，必须先修这个
  if (!numbers.okStates) {
    if (!states.length) {
      /**
       * 一条 state 都没有 = 这一轮**根本没接观测**（老版本的 `play-now` 不打 state.jsonl）。
       * 这种日志只能看"它选了什么动作"，回答不了"它当时够不够得着" —— 必须说明白，
       * 否则人会拿一个 74 次动手、0 次判据的日志当"跑过了"。
       */
      return {
        code: 'no_observation',
        text: '这个目录里没有 state.jsonl —— 这轮压根没接观测，判不了"当时够不够得着"',
        hint: '重跑时加 --state-every 1000（probe-play 默认就给）；或者用 --replay 换一个有 state.jsonl 的目录',
      };
    }
    const reasons = [...new Set(states.map((s) => s.reason).filter(Boolean))];
    const r = reasons[0] ?? 'unknown';
    if (r === 'no_player') {
      return {
        code: 'no_observation',
        text: '观测没接上：RCON 读不到这个实体（它没进世界，或者名字不是这个）',
        hint: '先在游戏里跑 `list` 看真实名字，再用 --user 指定；顺带确认服务端 RCON 密码',
      };
    }
    return {
      code: 'no_observation',
      text: `观测没接上（${r}）—— 这轮所有数字都不能信`,
      hint: '先单独跑 node apps/mc-now/tools/ai-state.mjs，它通了再跑 play-now',
    };
  }

  // 1) 跑出考场 —— 之后所有结论都不成立（它砍的可能是野外的树）
  if (numbers.okStates && expect.maxRoamM && numbers.movedMax > expect.maxRoamM) {
    return {
      code: 'left_arena',
      text: `跑出考场：离起点 ${numbers.movedMax} m（上限 ${expect.maxRoamM} m）—— 这一轮的成败都不算数`,
      hint: '查考场是不是封闭的（`verifyScene` 的"围墙"那条）/ 有没有被别的脚本 tp 走；先修考场再谈策略',
    };
  }

  // 2) 没做成，且是"看得见够不着"
  if (!pass && numbers.unreachableChops > expect.maxUnreachableChops) {
    return {
      code: 'aim_far',
      text: `看得见、够不着：动手时准星最近的方块 ${numbers.maxAimAtChop} m（交互距离 4.5 m），${numbers.unreachableChops} 次白按`,
      hint: '走接近再挖（chopNearest 的 walkUntilBlocked），别指望模型自己估距离 —— 它没有深度',
    };
  }

  // 2) 没做成，且准星对着空气
  if (!pass && numbers.skyChops > expect.maxSkyChops) {
    return {
      code: 'not_aligned',
      text: `没对准：${numbers.skyChops} 次动手时准星对着空气（偏了或者抬头过高）`,
      hint: '对准是几何问题，交给代码：用 chopNearest（视野真值给方位）而不是让模型 turn',
    };
  }

  // 3) 没做成，且一直没动
  if (!pass && numbers.stuckMax > expect.maxStuckTicks) {
    return {
      code: 'stuck',
      text: `卡住：最长连续 ${numbers.stuckMax} 拍位置和朝向都没变（撞墙/卡死/发呆）`,
      hint: '看 state.jsonl 那几拍的 pos/aim：撞墙通常是 aim ≤1 m 且 moved=0',
    };
  }

  // 4) 没做成，动作失败
  if (!pass && numbers.failFrac > expect.maxFailFrac) {
    const reasons = new Map();
    for (const a of actions) {
      if (a.ok === true) continue;
      const k = a.reason ?? a.detail ?? 'unknown';
      reasons.set(k, (reasons.get(k) ?? 0) + 1);
    }
    const top = [...reasons.entries()].sort((a, b) => b[1] - a[1])[0];
    return {
      code: 'action_failed',
      text: `动作失败：${numbers.failActions}/${numbers.actions} 次，最多的是「${top?.[0]}」（${top?.[1]} 次）`,
      hint: '先看那条失败的具体 detail；驱动/权限类失败（capability_disabled / not_connected）不用怀疑策略',
    };
  }

  // 5) 一个动手动作都没有 —— 模型压根没选它
  if (!pass && chopActions.length === 0) {
    return noAct(
      actions.length
        ? '没动手：这轮动作里没有一次挖/砍（模型选了别的）'
        : '一次动作都没有：模型没被叫醒，或者每一条事件都被跳过',
      actions.length
        ? '看 actions.jsonl 的 decidedBy/reason：全是 not_visible 就是动作没进目录（--allow）'
        : '看 runner 的跳过明细（brain_busy / chain_limit / brain_skip）和 --idle-wake 是不是 0',
    );
  }

  // 6) 动手了、动作也说成功，但没有效果
  if (!pass) {
    return {
      code: 'no_effect',
      text: '动作报成功但真值没变（背包/位移都没动）—— 要么挖不动（太硬），要么掉落没捡到',
      hint: '对着同一点连挖两轮：第一轮 broke、第二轮 no-effect 就说明目标其实变了，是"判定成功"过早',
    };
  }

  // 7) 做成了，但过程有浪费（软判据没过）
  //
  // 这一档是刻意拆出来的：2026-12-04 真机第一轮，木头拿到了 7 个（目标达成），
  // 但有一次 `chopNearest` 在 6 m 外空按了 7 秒才被时间上限掐掉。
  // 报成 FAIL 会让"成了"这件事变得看不出来，报成干净的 ok 又会把浪费藏掉。
  if (pass && warned.length) {
    return {
      code: 'ok_with_waste',
      text: `做成了，但过程有 ${warned.length} 处浪费：${warned.map((w) => `${w.title}（${w.detail}）`).join('；')}`,
      hint: '目标已经达成，别为这几处改策略；要压的是"白按"本身的成本（每次白按 ≈ 3~7 秒）',
    };
  }

  // 8) 做成了但慢
  if (isSlow(numbers, expect)) {
    const took = numbers.taskSeconds ?? numbers.seconds;
    return {
      code: 'slow',
      text: `做成了，但用了 ${took} s（预算 ${expect.maxSeconds} s）`,
      hint: '瓶颈通常是"等画面静 + 逐格抬头"；先把每轮感知/动作耗时打出来再动阈值',
    };
  }

  return { code: 'ok', text: '做成了，而且过程干净（没够不着、没瞎猜、没卡住）', hint: '' };
}

/** 慢不慢只有在给了预算、且真的做成了的时候才有意义（优先用任务耗时，见 `taskSeconds`） */
function isSlow(numbers, expect) {
  const took = numbers.taskSeconds ?? numbers.seconds;
  return Boolean(expect.maxSeconds) && took != null && took > expect.maxSeconds;
}
