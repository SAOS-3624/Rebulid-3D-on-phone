/**
 * plan/steps.mjs — **`Step`：规划器的输出单位**（航点降级成它的投影）。
 *
 * ## 为什么必须换掉"航点"
 *
 * `toWaypoints` 把一切压成 `{x,y,z,yaw,seg,cum}`：上台阶和平走长得一样，
 * "这里要跳""这里要挖""这里要助跑"全丢了。执行层拿到它只能猜 ——
 * 猜错的代价是掉沟里或者卡在墙里。
 *
 * 换成 Step 之后：
 * ```
 * Plan { steps[] }  ← 规划器输出
 *        ↓ stepsToWaypoints()   ← 旧下游（mc-live-run 等）照旧能跑
 *   航点 = steps.filter(kind==='walk').map(s=>s.to) 的投影（不是主输出）
 * ```
 *
 * @typedef {object} Step
 * @property {'walk'|'stepUp'|'drop'|'jumpUp'|'jumpGap'|'dig'|'place'|'turn'|'unknown'} kind
 * @property {number[]} from   `[x,y,z]`（MC 里是脚位整数，真机是世界浮点）
 * @property {number[]} to
 * @property {number}   costS  预计耗时（秒）—— 唯一的代价口径
 * @property {object}   [req]   `{sprint?:boolean, blocks?:number, tool?:string, headClear?:number}`
 * @property {object}   [effects] `{break?:number[][], place?:number[][]}`（世界变更清单）
 * @property {object}   [ctrl]  斜跳才用 `{yaw, jumpTick, strafe}`，由物理搜索生成
 */

import { toWaypoints } from '../planner.mjs';
import { grid8ActionSet } from './actions.mjs';

/** 高度差判"台阶/掉落"的死区（米）。真机的地面高度是浮点，抖动不要当成台阶。 */
const DH_EPS = 0.02;

/**
 * 路径（平滑后的航点序列）→ `Step[]`。
 *
 * ⚠️ **它不改数**：`stepsToWaypoints(toSteps(path))` 必须与 `toWaypoints(path)` 逐位一致，
 * 所以这里只做"给相邻两点贴标签 + 算耗时"，不重采样、不平滑、不挪点。
 *
 * @param {Array<[number,number,number]>} path
 * @param {object} [o]
 * @param {object} [o.actions=grid8ActionSet] 决定 `spec.speed`（米/秒）
 */
export function toSteps(path, o = {}) {
  const actions = o.actions ?? grid8ActionSet;
  const speed = o.speed ?? actions.spec.speed ?? 0.6;
  const steps = [];
  for (let i = 1; i < (path?.length ?? 0); i++) {
    const from = path[i - 1];
    const to = path[i];
    const seg = Math.hypot(to[0] - from[0], to[2] - from[2]);
    const dh = +(to[1] - from[1]).toFixed(4);
    const kind = dh > DH_EPS ? 'stepUp' : dh < -DH_EPS ? 'drop' : 'walk';
    const step = {
      kind,
      from: [from[0], from[1], from[2]],
      to: [to[0], to[1], to[2]],
      costS: +(seg / speed).toFixed(4),
    };
    if (kind === 'stepUp') step.req = { stepUp: dh };
    if (kind === 'drop') step.req = { drop: -dh };
    steps.push(step);
  }
  return steps;
}

/**
 * `Step[]` → 旧航点（`{points, length, steps}`）。
 *
 * 逐位一致靠的是"原样拼回点列、再调同一个 `toWaypoints`"—— 任何重采样都会破坏它。
 */
export function stepsToWaypoints(steps) {
  if (!steps || !steps.length) return toWaypoints([]);
  const pts = [steps[0].from, ...steps.map((s) => s.to)];
  return toWaypoints(pts);
}

/** 动作直方图（`{walk: 16, stepUp: 1, drop: 1}`）—— 评估和日志用。 */
export function stepHistogram(steps) {
  const h = {};
  for (const s of steps) h[s.kind] = (h[s.kind] ?? 0) + 1;
  return h;
}

/** 一共要挖几块、放几块、跳几次（执行前核对背包用）。 */
export function stepTotals(steps) {
  const t = { dig: 0, place: 0, jump: 0, costS: 0 };
  for (const s of steps) {
    if (s.kind === 'dig') t.dig += s.effects?.break?.length ?? 1;
    if (s.kind === 'place') t.place += s.effects?.place?.length ?? s.req?.blocks ?? 1;
    if (s.kind === 'jumpGap' || s.kind === 'jumpUp') t.jump++;
    t.costS += s.costS ?? 0;
  }
  t.costS = +t.costS.toFixed(3);
  return t;
}
