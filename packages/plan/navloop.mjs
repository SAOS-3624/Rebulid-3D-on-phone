/**
 * navloop.mjs — **边走边刷图、必要时重规划**的那点纯逻辑（不含任何 I/O）。
 *
 * 为什么单独抽出来：这两个判断（"这个台阶要不要跳"、"现在该不该重算路"）
 * 是**决策**，会被 MC 和真机小车两边共用，而且错一次就是"卡住"或"抖个不停"。
 * 放在执行层里写死，就只能靠"跑一遍看卡不卡"来验；抽出来就能单测。
 *
 * ## 为什么"重规划"必须省着用
 *
 * 地图每刷新一次（新深度/新区块）版本号就 +1。**版本变了就重算**是最省事的写法，
 * 也是最差的：10 Hz 刷新 ⇒ 10 Hz 重算 ⇒ 路一直在变、身体一直在追 → 走得像醉汉
 * （`Navigator.needsReplan` 里 `replanEveryM 0.35` 就是为这个加的）。
 *
 * 所以这里的规矩是：**只有"路真的走不通了"或"我已经不在路上了"才重算**：
 *
 * | 触发 | 判据 | 为什么 |
 * |---|---|---|
 * | `no-path` | 手里没有路 | 显然 |
 * | `map-blocked` | 地图版本变了 **且** 前方几米里有格变成不可走 | 新数据推翻了旧结论 |
 * | `off-path` | 离路径 > `devM`（默认 0.6 m） | 被人挤开/打滑/撞歪了 |
 * | `goal-changed` | 目标格换了 | 上层改主意 |
 *
 * 版本变了但路还通 ⇒ **不重算**（这就是"更流畅"的来源）。
 *
 * ## 台阶：允许规划、执行时预判
 *
 * MC 里 1 格台阶**要跳**。三种做法：
 *
 * | 做法 | 结果 |
 * |---|---|
 * | 规划时就不允许（`maxStepUp 0.15`） | 凡是有台阶的地形**没有路** —— 只能走平地 |
 * | 允许，但卡住了才跳 | 每级台阶都要"撞一下再跳"，一停一顿 |
 * | **允许，且提前跳**（这里） | 走到台阶前 0.6~1 m 主动起跳，节奏不断 |
 *
 * 实测（同级台阶 ×3）：卡住式 vs 预判式，用时和"卡顿次数"见
 * `docs/落地-小地图点选寻路-20261204.md` §8。
 */

/** 默认参数 */
export const NAV_DEFAULTS = Object.freeze({
  /** 允许"跳上去"的最高差（MC 人能跳 1 格；底盘要换成 0.62 那种"能不能自动上"） */
  maxJumpUp: 1.0001,
  /** 允许直接掉下去的最高差（MC 掉 3 格不摔死；再高就得绕） */
  maxDropDown: 3.0,
  /** 小于这个高差当平地（10 cm 的格子在 MC 里不存在，是给 2.5D 走行图留的余量） */
  flatEps: 0.3,
  /** 偏离路径多少米算"我不在路上了" */
  devM: 0.6,
  /** 两次重规划的最小间隔（防止抖动；`off-path` 也受它约束） */
  minGapMs: 400,
  /** 检查前方多少个航点还算"这一段"（0.1 m 格 ⇒ 6 点 ≈ 1.5 m；MC 1 m 格 ⇒ 6 点 = 6 m） */
  aheadPoints: 6,
});

/**
 * 这一步该怎么走（纯几何）。
 *
 * @param {number} curFloor 我脚下那层
 * @param {number|null} nextFloor 下一步那层（`null` = 没数据）
 * @param {object} [o]
 * @returns {{kind:'walk'|'jump'|'drop'|'blocked'|'unknown', ok:boolean, dh:number}}
 */
export function stepAction(curFloor, nextFloor, o = {}) {
  const P = { ...NAV_DEFAULTS, ...o };
  if (!Number.isFinite(nextFloor)) return { kind: 'unknown', ok: false, dh: NaN };
  if (!Number.isFinite(curFloor)) return { kind: 'unknown', ok: false, dh: NaN };
  const dh = nextFloor - curFloor;
  if (dh > P.maxJumpUp) return { kind: 'blocked', ok: false, dh };     // 2 格以上：跳不上去
  if (dh < -P.maxDropDown) return { kind: 'blocked', ok: false, dh };  // 掉下去太高
  if (dh > P.flatEps) return { kind: 'jump', ok: true, dh };
  if (dh < -P.flatEps) return { kind: 'drop', ok: true, dh };
  return { kind: 'walk', ok: true, dh };
}

/**
 * 现在该不该重算路线。
 *
 * @param {object} o
 * @param {number} o.version        当前地图版本
 * @param {number} o.plannedVersion 上一次规划时用的地图版本
 * @param {{x:number,z:number}} o.pose
 * @param {Array<{x:number,z:number}>} o.points 当前航点
 * @param {number} o.idx            当前要追的航点下标
 * @param {(x:number,z:number)=>boolean} o.isWalkable 查一个世界点能不能站（闭包住走行图）
 * @param {string|number} [o.goalKey] 目标标识（变了就重算）
 * @param {string|number} [o.plannedGoal]
 * @param {number} [o.nowMs]
 * @param {number} [o.lastPlanMs]
 * @param {number} [o.devM]
 * @param {number} [o.aheadPoints]
 * @param {number} [o.nextStepM]  "前方多少米"以内的点参与可达性检查（默认 1.5）
 * @returns {{replan:boolean, why:string, deviateM:number, blockedAhead:boolean}}
 */
export function shouldReplan(o) {
  const P = { ...NAV_DEFAULTS, ...o };
  const pts = Array.isArray(o.points) ? o.points : [];
  const pose = o.pose ?? { x: 0, z: 0 };
  const idx = Math.max(0, Math.min(o.idx ?? 0, Math.max(0, pts.length - 1)));

  // 手里没有路
  if (!pts.length) return { replan: true, why: 'no-path', deviateM: Infinity, blockedAhead: false };

  // 偏离：先量"到最近这一段"的距离（只看当前点附近几个，不是整条路）
  const dev = distanceToPath(pose, pts, idx);
  /**
   * 前方有没有格子被新数据推翻。
   *
   * 🔴 优先用 `isPathBlocked(pts, idx, aheadPoints)`：它按**相邻两格的高度差**判，
   *    而不是"这一格比我脚底下高多少"。后者会把**连续上台阶的路**误判成挡路 ——
   *    实测在真实地形爬坡（每格 +1）时每 0.1 s 报一次 map-blocked，路根本没坏。
   *    `isWalkable` 留着兼容单格判断（没有 `isPathBlocked` 时用）。
   */
  let blockedAhead = false;
  if (typeof o.isPathBlocked === 'function') {
    blockedAhead = o.isPathBlocked(pts, idx, P.aheadPoints) === true;
  } else if (typeof o.isWalkable === 'function') {
    let acc = 0;
    for (let k = idx; k < Math.min(pts.length, idx + P.aheadPoints); k++) {
      const p = pts[k];
      if (!o.isWalkable(p.x, p.z)) { blockedAhead = true; break; }
      if (k > idx) acc += Math.hypot(p.x - pts[k - 1].x, p.z - pts[k - 1].z);
      if (acc > (o.nextStepM ?? 1.5)) break;
    }
  }

  const gapOk = o.nowMs === undefined || o.lastPlanMs === undefined
    || (o.nowMs - o.lastPlanMs) >= P.minGapMs;

  if (o.goalKey !== undefined && o.plannedGoal !== undefined && o.goalKey !== o.plannedGoal) {
    return { replan: true, why: 'goal-changed', deviateM: dev, blockedAhead };
  }
  if (blockedAhead && o.version !== o.plannedVersion) {
    return { replan: true, why: 'map-blocked', deviateM: dev, blockedAhead };
  }
  if (dev > (o.devM ?? P.devM) && gapOk) {
    return { replan: true, why: 'off-path', deviateM: dev, blockedAhead };
  }
  return { replan: false, why: blockedAhead ? 'blocked-but-same-map' : 'ok', deviateM: dev, blockedAhead };
}

/**
 * 到"我这一段路"的距离 —— 量到**线段**，不是量到点。
 *
 * 🔴 这一个是实测改出来的：只量到最近**点**时，走斜线抄近路（人不是点，会切角）
 * 会让"离点 0.7 m、离路径 0.1 m"被判成"走偏了"，于是每秒重规划一次 ——
 * 四级台阶那趟 10.5 s 里重算了 10 次，路一直在换。量到线段就不会。
 */
export function distanceToPath(pose, pts, idx = 0, span = 12) {
  if (!Array.isArray(pts) || !pts.length) return Infinity;
  const a = Math.max(0, idx - 1), b = Math.min(pts.length - 1, idx + span);
  let best = Infinity;
  for (let k = a; k <= b; k++) {
    const p = pts[k];
    best = Math.min(best, Math.hypot(p.x - pose.x, p.z - pose.z));
    if (k < b) best = Math.min(best, pointSegDist(pose, p, pts[k + 1]));
  }
  return best;
}

/** 点到线段距离（2D） */
export function pointSegDist(p, a, b) {
  const dx = b.x - a.x, dz = b.z - a.z;
  const len2 = dx * dx + dz * dz;
  if (len2 < 1e-12) return Math.hypot(p.x - a.x, p.z - a.z);
  let t = ((p.x - a.x) * dx + (p.z - a.z) * dz) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + dx * t), p.z - (a.z + dz * t));
}

/**
 * 沿路径往前走若干米应该落在哪一格 —— 给"上一级台阶"用。
 *
 * @param {Array<{x:number,z:number}>} pts
 * @param {number} idx
 * @param {number} aheadM 往前看多远（默认 0.8 m，正好是"起跳前"该看的位置）
 * @returns {{x:number,z:number}|null}
 */
export function pointAhead(pts, idx, aheadM = 0.8) {
  if (!Array.isArray(pts) || !pts.length) return null;
  let k = Math.max(0, Math.min(idx, pts.length - 1));
  let acc = 0;
  for (; k + 1 < pts.length; k++) {
    acc += Math.hypot(pts[k + 1].x - pts[k].x, pts[k + 1].z - pts[k].z);
    if (acc >= aheadM) return pts[k + 1];
  }
  return pts[pts.length - 1];
}

/**
 * 从当前点开始，把"已经甩在身后"的航点跳掉。
 *
 * @returns {number} 新的 idx，范围 `[0, pts.length]`。
 *   **等于 `pts.length` 就是"全部走完了"** —— 调用方用 `idx < pts.length` 判结束，
 *   别再拿 `pts[idx]` 去取（越界）。这个约定写在这里，是因为它是个容易踩的边界。
 */
export function advanceIndex(pose, pts, idx, tolM = 0.55) {
  let k = Math.max(0, idx);
  while (k < pts.length) {
    const p = pts[k];
    const d = Math.hypot(p.x - pose.x, p.z - pose.z);
    if (d < tolM) { k++; continue; }
    // "越过了"就也算过：下一个更近 ⇒ 这个已经在身后
    if (k + 1 < pts.length) {
      const q = pts[k + 1];
      if (Math.hypot(q.x - pose.x, q.z - pose.z) < d * 0.8) { k++; continue; }
    }
    break;
  }
  return k;
}

// ────────────────────────────────────────────────────────── 节奏：走 / 跑 / 跳跑
/**
 * 三档节奏。**速度不同、风险也不同** —— 这不是"换个数字"，是换一种身体状态：
 *
 * | 档 | MC 里怎么按 | 速度 | 代价 |
 * |---|---|---|---|
 * | `walk` | 只按 W | 4.32 m/s | 最稳，窄处/边缘放心走 |
 * | `run` | W + 疾跑 | 5.61 m/s | 转向变大，贴墙容易蹭 |
 * | `sprint` | W + 疾跑 + 连跳 | 7.13 m/s | 最快，但**必须直**：拐弯要提前收，跳起来落点会飘 |
 *
 * 所以节奏不只是执行参数：**跑起来就别规划"贴着门框钻"的路**。
 * `paceClearM` 是这个意思 —— 该节奏下，路径上每一格的净空至少要这么多米。
 */
export const PACES = Object.freeze({
  walk: { id: 'walk', sprint: false, hop: false, speed: 4.317, paceClearM: 0.0 },
  run: { id: 'run', sprint: true, hop: false, speed: 5.612, paceClearM: 0.35 },
  sprint: { id: 'sprint', sprint: true, hop: true, speed: 7.127, paceClearM: 0.7 },
});

/** 名字 → 节奏描述（不认识就退到 `walk`，并**不要**抛：模型经常自己编词）。 */
export function paceOf(name) {
  const k = String(name ?? '').trim().toLowerCase();
  if (PACES[k]) return PACES[k];
  if (/跑|run|sprint|fast|快/.test(k)) return PACES.run;
  return PACES.walk;
}

// ────────────────────────────────────────────────────────── 大改道 ⇒ 叫醒上层
/**
 * **重规划之后，这算不算"大改"**（算的话要停下来问一句，而不是闷头走）。
 *
 * 为什么要有这条：小改（绕开一块石头）自己改就行；**大改**意味着"原来的意图可能不成立了"——
 * 比如目标其实在墙那头、要绕 30 m 外的一道门、或者方向整个反了。
 * 那种时候机器自己决定继续走，就是替人（或模型）做了它不该做的决定。
 *
 * 判据（两条，任一条成立就算大改）：
 * 1. **绕远**：`新剩余 / 旧剩余 ≥ ratioMin`（默认 1.6）**且** 多出来的 ≥ `absMinM/2`（默认 4 m）
 * 2. **掉头**：新路第一段和旧路第一段夹角 ≥ `turnMinDeg`（默认 120°）且多出 ≥ 3 m
 *
 * @param {object} o
 * @param {number} o.oldRemainingM 改之前还剩多少米
 * @param {number} o.newRemainingM 改之后还剩多少米
 * @param {number} [o.oldHeadingDeg] 改之前第一段的朝向（度）
 * @param {number} [o.newHeadingDeg]
 * @returns {{escalate:boolean, why:string, ratio:number, extraM:number, turnDeg:number}}
 */
export function escalateDetour(o = {}) {
  const oldM = Number(o.oldRemainingM);
  const newM = Number(o.newRemainingM);
  const ratioMin = o.ratioMin ?? 1.6;
  const absMinM = o.absMinM ?? 8;
  const turnMinDeg = o.turnMinDeg ?? 120;
  const none = { escalate: false, why: 'ok', ratio: 1, extraM: 0, turnDeg: 0 };
  if (!Number.isFinite(oldM) || !Number.isFinite(newM) || oldM <= 0.5) return none;

  const ratio = newM / oldM;
  const extraM = newM - oldM;
  const turnDeg = (Number.isFinite(o.oldHeadingDeg) && Number.isFinite(o.newHeadingDeg))
    ? Math.abs(wrapDeg(o.newHeadingDeg - o.oldHeadingDeg))
    : 0;

  if (ratio >= ratioMin && extraM >= absMinM / 2) {
    return { escalate: true, why: 'detour-longer', ratio: +ratio.toFixed(2), extraM: +extraM.toFixed(1), turnDeg: +turnDeg.toFixed(0) };
  }
  if (turnDeg >= turnMinDeg && extraM >= 3) {
    return { escalate: true, why: 'detour-backwards', ratio: +ratio.toFixed(2), extraM: +extraM.toFixed(1), turnDeg: +turnDeg.toFixed(0) };
  }
  return { escalate: false, why: 'ok', ratio: +ratio.toFixed(2), extraM: +extraM.toFixed(1), turnDeg: +turnDeg.toFixed(0) };
}

/** 角度归一化到 (-180, 180]（和 planner.mjs::wrapDeg 同口径，但这里不 import 上层） */
export function wrapDeg(d) {
  let x = ((d + 180) % 360 + 360) % 360 - 180;
  if (x === -180) x = 180;
  return x;
}

/** 一段路的总长（米） */
export function pathLength(pts) {
  let L = 0;
  for (let i = 1; i < (pts?.length ?? 0); i++) L += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
  return L;
}

/** 一段路的起始朝向（度，`yaw = atan2(−dx, dz)`，和 `toWaypoints` 同口径） */
export function headingOf(pts) {
  if (!pts || pts.length < 2) return NaN;
  const [a, b] = [pts[0], pts[1]];
  return (Math.atan2(-(b.x - a.x), b.z - a.z) * 180) / Math.PI;
}

// ────────────────────────────────────────────────────────── 跟随：看最远的"看得见"的那一点
/**
 * **纯追踪的目标点**：不是"当前那个航点"，而是**最远的一个"从我这里直线够得着"的点**。
 *
 * 为什么必须这样：航点是按 0.25~1 m 撒的，沿着墙拐弯时"当前航点"常常在墙的另一侧，
 * 于是人一头撞进墙角（实测：门口砌墙那次，`wpReached` 一直是 0，人顶着墙不动）。
 * 直接瞄"看得见的终点"会自然贴墙滑过去 —— 这也是所有游戏 AI 都在用的做法。
 *
 * @param {{x:number,z:number}} pose
 * @param {Array<{x:number,z:number}>} pts
 * @param {number} idx
 * @param {(x:number,z:number)=>boolean} isClear 这一格能不能站（按层判）
 * @param {object} [o] `{maxAhead=12, sampleM=0.4}`
 */
export function pickLookahead(pose, pts, idx, isClear, o = {}) {
  if (!Array.isArray(pts) || !pts.length) return 0;
  const maxAhead = o.maxAhead ?? 12;
  const sampleM = o.sampleM ?? 0.4;
  const start = Math.max(0, Math.min(idx, pts.length - 1));
  let best = start;
  for (let k = start + 1; k < Math.min(pts.length, start + maxAhead); k++) {
    if (!segmentClear(pose, pts[k], isClear, sampleM)) break;
    best = k;
  }
  return best;
}

/** 两点之间逐段采样，都能站才算"看得见" */
export function segmentClear(a, b, isClear, sampleM = 0.4) {
  const L = Math.hypot(b.x - a.x, b.z - a.z);
  const n = Math.max(1, Math.ceil(L / Math.max(0.1, sampleM)));
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    if (!isClear(a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t)) return false;
  }
  return true;
}
