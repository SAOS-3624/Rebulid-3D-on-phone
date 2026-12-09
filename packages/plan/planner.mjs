/**
 * planner.mjs — **第 2 步的第一个真零件**：在 2.5D 走行图上规划一条能走的路线。
 *
 * ## 它和 `walkmap.js::astar` 的区别（那条是"验证版"）
 *
 * | | `astar`（验证版） | 这里（规划器） |
 * |---|---|---|
 * | 代价 | 只算步长 + 上台阶 | 步长 × **离障碍的距离惩罚** + 上台阶 + 转向惩罚 |
 * | 输出 | 一串格子 | **平滑过、按 0.25 m 重采样、带朝向/速度的航点** |
 * | 起点 | 固定 | **当前位姿**（可反复调用 = 重规划） |
 * | 验收 | 路长 | 路长 + 最小净空 + **真值方块上的碰撞数** |
 *
 * ## 三条设计决定
 *
 * 1. **贴墙走的代价要涨**。A* 在格子上会紧贴着障碍边缘走（最短路），
 *    但真机上"擦着墙角过去"是不可接受的：定位差 5 cm 就撞。
 *    所以用一张**到最近不可走格的倒距离场**（chamfer）做乘性代价：
 *    `cost = 步长 × (1 + wClear/(d+0.15))`。d 是到障碍的距离（米）。
 * 2. **平滑必须做碰撞检查**。捷径（shortcut）如果直接连两点，必须逐格验证
 *    整段都可走、且净空够 —— 否则会把路抄到墙里去。
 * 3. **验收必须用真值方块**，不能用走行图自己（那是"自己批自己"）。
 */

import { snapToWalkable, snapInComponent, components } from './walkmap.js';
import { grid8ActionSet } from './plan/actions.mjs';
// ⚠️ 循环依赖是**有意的**：`plan/steps.mjs` 只用 `toWaypoints`，而 `planner` 只在
//    `Navigator` 里用 `toSteps`。ESM 的活绑定能吃下这种互相引用（两边都不在模块顶层调用）。
import { toSteps } from './plan/steps.mjs';

/**
 * 到最近"不可走格"的距离场（米）。chamfer 3-4 两遍扫描，O(N)。
 * @returns {Float32Array} 每个格到最近障碍的距离（障碍格自身 = 0）
 */
export function clearanceField(wm) {
  const { nx, nz, walk, cell } = wm;
  const d = new Float32Array(nx * nz);
  const BIG = 1e6;
  for (let i = 0; i < d.length; i++) d[i] = walk[i] ? BIG : 0;
  const a = cell, b = cell * Math.SQRT2;
  // 前向
  for (let z = 0; z < nz; z++) {
    for (let x = 0; x < nx; x++) {
      const i = z * nx + x;
      let v = d[i];
      if (x > 0) v = Math.min(v, d[i - 1] + a);
      if (z > 0) {
        v = Math.min(v, d[i - nx] + a);
        if (x > 0) v = Math.min(v, d[i - nx - 1] + b);
        if (x + 1 < nx) v = Math.min(v, d[i - nx + 1] + b);
      }
      d[i] = v;
    }
  }
  // 反向
  for (let z = nz - 1; z >= 0; z--) {
    for (let x = nx - 1; x >= 0; x--) {
      const i = z * nx + x;
      let v = d[i];
      if (x + 1 < nx) v = Math.min(v, d[i + 1] + a);
      if (z + 1 < nz) {
        v = Math.min(v, d[i + nx] + a);
        if (x + 1 < nx) v = Math.min(v, d[i + nx + 1] + b);
        if (x > 0) v = Math.min(v, d[i + nx - 1] + b);
      }
      d[i] = v;
    }
  }
  return d;
}

/**
 * 带净空代价的 A*（8 邻域，上台阶有上限）。
 *
 * 🔴 **它只管搜索，"怎么走"由 `actions`（ActionSet）说了算。** 默认 `grid8`（2.5D 走行图、
 * 真机底盘）；MC 在 3D 方块世界上用的是另一份（`mc/actions.mjs`，T3）。
 * 规划器本身不认识"MC"或"小车"任何一个词 —— 这是 §4 的目标架构。
 *
 * @param {object} wm 走行图
 * @param {number[]} start `[x,z]`
 * @param {number[]} goal `[x,z]`
 * @param {object} [o]
 * @param {object} [o.actions=grid8ActionSet] 腿脚（`{id,spec,neighbors(wm,cur,ctx),costS(edge)}`）
 * @param {number} [o.maxStepUp] 上一格台阶的上限（默认听 ActionSet 的 spec）
 * @param {number} [o.maxDrop]
 * @param {number} [o.wClear=0.8]    净空代价权重（0 = 退回最短路）
 * @param {Float32Array} [o.clear]   预先算好的距离场（重规划时可以复用）
 * @param {number} [o.cornerLevelEps] 斜走的"角规则"阈值：邻格高度差超过它就算挡。
 *   不传 = 老行为（只挡已知障碍）。MC 要传 `maxStepUp`，否则**斜着摆的墙**会被当成有缝。
 * @returns {{path:number[][], cost:number, expanded:number, startCell:number, goalCell:number}|null}
 */
export function planPath(wm, start, goal, o = {}) {
  const actions = o.actions ?? grid8ActionSet;
  const maxStep = o.maxStepUp ?? actions.spec.stepUp;
  const maxDrop = o.maxDrop ?? actions.spec.maxDrop;
  const wClear = o.wClear ?? 0.8;
  const clear = o.clear ?? clearanceField(wm);
  const s0 = snapToWalkable(wm, start[0], start[1]);
  const g = snapToWalkable(wm, goal[0], goal[1]);
  if (s0 < 0 || g < 0) return null;

  const first = astar(wm, s0, g, { actions, maxStep, maxDrop, wClear, clear, cornerLevelEps: o.cornerLevelEps });
  if (first) return first;

  /**
   * 🔴 **起点常常是一个孤岛**：`seedWalkable` 会把"相机站过的列"强行标成可走，
   * 而它四周可能一格数据都没有（SGM 下墙根 / 门洞就是这样）。于是起点落在
   * 一个 1 格的小块里，A* 永远无路 —— 而只要把起点挪进隔壁块就能走。
   *
   * 实测 `mcroom5` + SGM：可走 954 格分成 2 块（953 + 1），起点正好在那个 1 格块里，
   * 规划器报"无路"。挪一格之后就有路了。
   *
   * 只在**第一次失败之后**做连通块分析（O(格数)，~1 ms）：成功路径不受影响，
   * 10 Hz 重规划的开销不变。
   *
   * 🔴 **挪起点的距离必须封顶（2 m）**。不封顶的话，`snapInComponent` 会把起点
   *    挪到"目标那一侧最近的格" —— 中间隔着**一堵墙**也照挪，于是"根本过不去"
   *    被报成"有路"（路径从墙那边开始）。实测：小地图点选隔着封死的墙，规划器说通，
   *    执行层走两步卡死。孤岛重试只该救"起点脚下差一两格"这种情况。
   */
  const comp = components(wm);
  const labG = comp.labels[g];
  if (labG < 0) return null;
  const snapR = Math.max(3, Math.ceil(2 / wm.cell));
  for (const [x, z] of [[start[0], start[1]]]) {
    const s2 = snapInComponent(wm, comp.labels, labG, x, z, snapR);
    if (s2 < 0 || s2 === s0) continue;
    const r = astar(wm, s2, g, { actions, maxStep, maxDrop, wClear, clear, cornerLevelEps: o.cornerLevelEps });
    if (r) return { ...r, startSnapped: s2, startMoved: true };
  }
  return null;
}

/**
 * 走行图上的 A*（净空代价）。`planPath` 的内部实现，单独抽出来是为了"起点孤岛"
 * 那个重试能复用同一份搜索。
 *
 * 邻域/代价全部来自 `o.actions`（见 `plan/actions.mjs`），这里只留搜索本身：
 * 堆、closed 表、父指针、路径回溯。
 */
export function astar(wm, s, g, o = {}) {
  const actions = o.actions ?? grid8ActionSet;
  const maxStep = o.maxStep ?? actions.spec.stepUp;
  const maxDrop = o.maxDrop ?? actions.spec.maxDrop;
  const wClear = o.wClear ?? 0.8;
  const clear = o.clear ?? clearanceField(wm);
  const { nx, nz, floor, cell } = wm;
  const N = nx * nz;
  const gScore = new Float32Array(N).fill(Infinity);
  const from = new Int32Array(N).fill(-1);
  const closed = new Uint8Array(N);
  const gx = (i) => i % nx, gz = (i) => (i / nx) | 0;
  const h = (i) => {
    const dx = Math.abs(gx(i) - gx(g)), dz = Math.abs(gz(i) - gz(g));
    return (dx + dz) + (Math.SQRT2 - 2) * Math.min(dx, dz);
  };
  /** 传给 ActionSet 的上下文（每帧只建一次，别放进内层循环） */
  // `cornerLevelEps` 透传给腿脚：MC 那边要"比我高 2 格的墙顶也算挡"（见 plan/actions.mjs）
  const ctx = { maxStep, maxDrop, wClear, clear, cornerLevelEps: o.cornerLevelEps };

  const heap = [s];
  const cost = [0];
  gScore[s] = 0;
  const push = (i, c) => {
    let k = heap.length;
    heap.push(i); cost.push(c);
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (cost[p] <= cost[k]) break;
      [heap[p], heap[k]] = [heap[k], heap[p]];
      [cost[p], cost[k]] = [cost[k], cost[p]];
      k = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const li = heap.pop(), lc = cost.pop();
    if (heap.length) {
      heap[0] = li; cost[0] = lc;
      let k = 0;
      for (;;) {
        const l = 2 * k + 1, r = l + 1;
        let m = k;
        if (l < heap.length && cost[l] < cost[m]) m = l;
        if (r < heap.length && cost[r] < cost[m]) m = r;
        if (m === k) break;
        [heap[m], heap[k]] = [heap[k], heap[m]];
        [cost[m], cost[k]] = [cost[k], cost[m]];
        k = m;
      }
    }
    return top;
  };

  let expanded = 0;
  for (let it = 0; it < N; it++) {
    if (!heap.length) return null;
    const cur = pop();
    if (closed[cur]) continue;
    if (cur === g) break;
    closed[cur] = 1; expanded++;
    for (const edge of actions.neighbors(wm, cur, ctx)) {
      const nb = edge.to;
      if (closed[nb]) continue;
      const ng = gScore[cur] + actions.costS(edge);
      if (ng < gScore[nb]) {
        gScore[nb] = ng;
        from[nb] = cur;
        push(nb, ng + h(nb));
      }
    }
  }
  if (!Number.isFinite(gScore[g])) return null;

  // 🔴 航点一律 `[x, y, z]`（y 是世界高度）。写成 `[x, z, y]` 会让下游把高度当 z 用 ——
  //    实测就是这一条让"真值验收"报 69 个 no-ground（z 全是 72）。
  const path = [];
  for (let i = g; i >= 0; i = from[i]) {
    path.push([wm.x0 + gx(i) * cell, floor[i], wm.z0 + gz(i) * cell]);
    if (i === s) break;
  }
  path.reverse();
  return { path, cost: gScore[g], expanded, startCell: s, goalCell: g, clear };
}

/**
 * 平滑：先用"捷径"把格子的锯齿去掉（每段都逐格验可走），再按 `step` 重采样。
 *
 * 🔴 捷径必须**逐格验证**。只验证两端点会让路线穿过墙 —— 在格子上看是"直线更短"，
 * 在真值方块上就是一条穿墙的路。
 */
export function smoothPath(wm, path, o = {}) {
  if (!path || path.length < 3) return path ?? [];
  const step = o.step ?? 0.25;
  const { nx, nz, cell, walk, floor } = wm;
  const at = (x, z) => {
    const ix = Math.round((x - wm.x0) / cell), iz = Math.round((z - wm.z0) / cell);
    if (ix < 0 || iz < 0 || ix >= nx || iz >= nz) return null;
    const i = iz * nx + ix;
    return walk[i] ? floor[i] : null;
  };
  /** 两点之间逐格走一遍：都可走，且台阶不超限 */
  const freeLine = (p, q) => {
    const L = Math.hypot(q[0] - p[0], q[2] - p[2]);
    const n = Math.max(2, Math.ceil(L / (cell * 0.75)));
    let prevY = p[2];
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      const x = p[0] + (q[0] - p[0]) * t, z = p[2] + (q[2] - p[2]) * t;
      const y = at(x, z);
      if (y === null) return false;
      if (Math.abs(y - prevY) > 0.62) return false;
      prevY = y;
    }
    return true;
  };

  // 贪心捷径
  const out = [path[0]];
  let i = 0;
  while (i < path.length - 1) {
    let j = path.length - 1;
    while (j > i + 1 && !freeLine(path[i], path[j])) j--;
    out.push(path[j]);
    i = j;
  }
  // 重采样
  const res = [out[0]];
  for (let k = 1; k < out.length; k++) {
    const p = out[k - 1], q = out[k];
    const L = Math.hypot(q[0] - p[0], q[2] - p[2]);
    const n = Math.max(1, Math.round(L / step));
    for (let m = 1; m <= n; m++) {
      const t = m / n;
      res.push([
        p[0] + (q[0] - p[0]) * t,
        p[1] + (q[1] - p[1]) * t,
        p[2] + (q[2] - p[2]) * t,
      ]);
    }
  }
  return res;
}

/**
 * 航点 → 给控制器/LLM 用的形状：朝向 + 段长 + 累计里程。
 * 🔴 **不给 LLM 坐标**（交接里的纪律）：它拿到的是"往左前方 12°、走 2.3 m"。
 */
export function toWaypoints(path, o = {}) {
  const out = [];
  let cum = 0;
  for (let i = 0; i < path.length; i++) {
    const p = path[i];
    let yaw = null, seg = 0;
    if (i + 1 < path.length) {
      const q = path[i + 1];
      seg = Math.hypot(q[0] - p[0], q[2] - p[2]);
      cum += seg;
      yaw = (Math.atan2(-(q[0] - p[0]), q[2] - p[2]) * 180) / Math.PI;
    }
    out.push({ x: +p[0].toFixed(3), y: +p[1].toFixed(3), z: +p[2].toFixed(3), yaw: yaw === null ? null : +yaw.toFixed(1), seg: +seg.toFixed(3), cum: +cum.toFixed(3) });
  }
  return { points: out, length: +cum.toFixed(3), steps: out.length };
}

/**
 * **真值验收**：用真值方块检查这条路能不能真的走。
 *
 * 判据（和 MC 里的人形一致）：
 *  · 每个航点脚下 0.7 m 内要有实心地面；
 *  · 身体圆柱（同一列）从地面 +0.1 到 +1.7 之间不能有实心方块；
 *  · 相邻航点的高差 ≤ 0.62 m（自动上台阶）。
 *
 * @param {Array<[number,number,number]>} path 航点（x,y,z，y 是世界高度）
 * @param {(x:number,y:number,z:number)=>{solid:boolean,top?:number}} probe
 *   探针：`solid` = 这个格子实心；`top` = 这一列地表最高的实心 y
 */
export function validateOnGt(path, probe, o = {}) {
  const bodyH = o.bodyH ?? 1.7;
  const stepMax = o.maxStepUp ?? 0.62;
  let collisions = 0, noGround = 0, stepBad = 0, worstStep = 0;
  const bad = [];
  let prevY = null;
  for (const [x, y, z] of path) {
    const col = probe.column(x, z);
    if (col === null) { noGround++; bad.push({ x, z, why: 'no-ground' }); continue; }
    const feet = col;
    // 身体圆柱：从 feet+0.1 到 feet+bodyH
    let hit = false;
    for (let dy = 0.1; dy <= bodyH + 1e-6; dy += 0.25) {
      if (probe.solid(x, feet + dy, z)) { hit = true; break; }
    }
    // 头顶上方要留出到 bodyH 的空间，且脚下不能是悬空
    if (hit) { collisions++; bad.push({ x, z, why: 'body' }); }
    if (prevY !== null) {
      const d = feet - prevY;
      worstStep = Math.max(worstStep, Math.abs(d));
      if (d > stepMax) { stepBad++; bad.push({ x, z, why: `step ${d.toFixed(2)}` }); }
    }
    prevY = feet;
  }
  const n = path.length || 1;
  return {
    n,
    collisions, noGround, stepBad, worstStep: +worstStep.toFixed(3),
    ok: collisions === 0 && noGround === 0 && stepBad === 0,
    okFrac: +((n - collisions - noGround - stepBad) / n).toFixed(3),
    bad: bad.slice(0, 12),
  };
}

// ── 接口层：重规划 + 航点 → 速度指令（T3 的"最后一公里"） ─────────────────
//
// 分工（这是和 LLM 之间的边界，别混）：
//   LLM 只定"去哪"（目标点 / affordance），规划器算路，控制器 20~50 Hz 闭环。
//   坐标和点云**不进** LLM 上下文。

/**
 * 把角度差归一化到 (-180, 180]。
 * @param {number} d 度
 */
export function wrapDeg(d) {
  let x = ((d + 180) % 360 + 360) % 360 - 180;
  if (x === -180) x = 180;
  return x;
}

/**
 * 航点列表 → 速度指令（差速/麦轮都能用的一版）。
 *
 * ## 三条约定
 *
 * 1. **朝向误差先转、再走**：`|err| > stopRotDeg` 时线速度为 0（原地转）。
 *    真实底盘原地转比"边走边转"稳，而且这一步不需要位姿精度。
 * 2. **前视点（lookahead）而不是"追最近点"**：追最近点会在弯道上抖（追到身后去了）。
 * 3. **到点判定看终点距离**，不看"第几个航点"—— 重规划会换一条路，索引会跳。
 *
 * @param {{pos:number[], yaw:number}} pose 当前位姿（yaw 用 `toWaypoints` 同一套口径）
 * @param {Array<{x:number,y:number,z:number}>} pts 航点（`toWaypoints().points` 或 path）
 * @param {object} [o]
 * @param {number} [o.lookahead=0.6]  前视距离（米）
 * @param {number} [o.vMax=1.0]       最大线速度（m/s）
 * @param {number} [o.wMax=90]        最大角速度（度/s）
 * @param {number} [o.kHeading=1.5]   朝向 → 角速度增益（1/s）
 * @param {number} [o.stopRotDeg=35]  朝向误差超过它就只转不走
 * @param {number} [o.slowDeg=60]     朝向误差越大线速度越低（到这个角度降到 0）
 * @param {number} [o.goalTol=0.25]   到点判定半径（米）
 * @param {number} [o.iPrev=0]        上一次追到的航点下标（单调前推，免得回头）
 * @returns {{v:number, w:number, headingErr:number, dist:number, goalDist:number,
 *            targetIdx:number, arrived:boolean}}
 */
export function speedCommand(pose, pts, o = {}) {
  const look = o.lookahead ?? 0.6;
  const vMax = o.vMax ?? 1.0;
  const wMax = o.wMax ?? 90;
  const kH = o.kHeading ?? 1.5;
  const stopRot = o.stopRotDeg ?? 35;
  const slowDeg = o.slowDeg ?? 60;
  const tol = o.goalTol ?? 0.25;
  const px = pose.pos[0], pz = pose.pos[2];

  if (!pts || !pts.length) {
    return { v: 0, w: 0, headingErr: 0, dist: 0, goalDist: Infinity, targetIdx: -1, arrived: false };
  }
  const gpt = pts[pts.length - 1];
  const goalDist = Math.hypot(gpt.x - px, gpt.z - pz);

  // 前视点：从上次的下标往后找第一个"离自己 ≥ lookahead"的点
  let idx = Math.max(0, o.iPrev ?? 0);
  let tgt = pts[idx];
  for (let i = idx; i < pts.length; i++) {
    const d = Math.hypot(pts[i].x - px, pts[i].z - pz);
    if (d >= look) { idx = i; tgt = pts[i]; break; }
    idx = i; tgt = pts[i];
  }
  const dist = Math.hypot(tgt.x - px, tgt.z - pz);
  const wantYaw = (Math.atan2(-(tgt.x - px), tgt.z - pz) * 180) / Math.PI;
  const err = wrapDeg(wantYaw - pose.yaw);

  let v = 0, w = 0;
  if (goalDist <= tol) {
    // 到点：只做最后的朝向对齐
    w = Math.max(-wMax, Math.min(wMax, kH * err));
  } else if (Math.abs(err) > stopRot) {
    v = 0;
    w = Math.max(-wMax, Math.min(wMax, kH * err));
  } else {
    const slow = slowDeg > 0 ? Math.max(0, 1 - Math.abs(err) / slowDeg) : 1;
    // 快到终点时也减速（不然会冲过头再绕回来）
    const near = Math.max(0.25, Math.min(1, goalDist / 1.0));
    v = vMax * slow * near;
    w = Math.max(-wMax, Math.min(wMax, kH * err));
  }
  return {
    v: +v.toFixed(3), w: +w.toFixed(1),
    headingErr: +err.toFixed(1), dist: +dist.toFixed(3), goalDist: +goalDist.toFixed(3),
    targetIdx: idx, arrived: goalDist <= tol,
  };
}

/**
 * **重规划器**：把"地图变了"和"路该不该重算"这两件事管起来。
 *
 * 频率目标 20~50 Hz：`speedCommand` 是纯算术（微秒级），`replan` 只在
 * `(位姿, 目标, 地图版本)` 变了才真的跑 A*（`trajopen` 320 档 ~1 ms）。
 *
 * @param {object} wm 走行图（`buildWalkmap` / `WalkmapBuilder.update()` 的结果）
 * @param {object} [o] `{ wClear, replanEveryM, replanMinMs, maxStepUp }`
 */
export class Navigator {
  constructor(wm, o = {}) {
    this.o = { wClear: 0.8, replanEveryM: 0.35, replanMinMs: 120, maxStepUp: 0.62, actions: grid8ActionSet, ...o };
    this.setMap(wm);
  }

  /** 换图（地图版本变了才重算净空场） */
  setMap(wm, version = null) {
    if (this.wm === wm && version === this.mapVersion) return;
    this.wm = wm;
    this.mapVersion = version ?? (wm.stats?.incremental?.version ?? this.mapVersion);
    this.clear = clearanceField(wm);
    this.path = null;
    this.pts = null;
    this.steps = null;
    this.iPrev = 0;
    this.lastPlanAt = -1e9;
    this.lastPlanPos = null;
    this.plans = 0;
    this.planMs = 0;
  }

  /**
   * 需要重规划吗（避免 20 Hz 地白跑 A*）。
   * @returns {boolean}
   */
  needsReplan(pose, goal, nowMs = Date.now()) {
    if (!this.path) return true;
    if (nowMs - this.lastPlanAt < this.o.replanMinMs) return false;
    if (!this.lastPlanPos) return true;
    const d = Math.hypot(pose.pos[0] - this.lastPlanPos[0], pose.pos[2] - this.lastPlanPos[2]);
    if (d > this.o.replanEveryM) return true;
    if (this.goal && Math.hypot(goal[0] - this.goal[0], goal[1] - this.goal[1]) > 0.1) return true;
    return false;
  }

  /**
   * 重规划（幂等：不需要重算时直接返回上一条）。
   * @param {{pos:number[],yaw:number}} pose
   * @param {number[]} goal `[x,z]`
   * @param {{force?:boolean, nowMs?:number}} [o]
   * @returns {{path:Array<number[]>, points:object[], length:number, replanned:boolean,
   *            navMs:number, planMs:number, version:number}|null}
   */
  replan(pose, goal, o = {}) {
    const t0 = performance.now();
    const now = o.nowMs ?? Date.now();
    let replanned = false;
    if (o.force || this.needsReplan(pose, goal, now)) {
      const r = planPath(this.wm, [pose.pos[0], pose.pos[2]], goal, { wClear: this.o.wClear, clear: this.clear });
      if (r) {
        this.path = smoothPath(this.wm, r.path, { step: 0.25 });
        this.pts = toWaypoints(this.path);
        // `steps` 与 `points` 是同一份路的两种投影（见 plan/steps.mjs）。
        // 执行层（T4）读 steps，旧下游读 points —— 谁也不许改谁。
        this.steps = toSteps(this.path, { actions: this.o.actions });
        this.iPrev = 0;
        this.clearPath = r.clear;
        this.plans++;
        this.planMs = performance.now() - t0;
      }
      this.goal = goal;
      this.lastPlanAt = now;
      this.lastPlanPos = [pose.pos[0], pose.pos[2]];
      replanned = true;
    }
    if (!this.path) return null;
    // 追上进度：把已经被甩在身后的航点跳掉（不然前视点会往回找）
    const cur = speedCommand(pose, this.pts.points, { iPrev: this.iPrev, lookahead: 0 });
    this.iPrev = Math.max(this.iPrev, cur.targetIdx);
    return {
      path: this.path, points: this.pts.points, steps: this.steps, length: this.pts.length,
      replanned, navMs: performance.now() - t0, planMs: this.planMs, version: this.mapVersion ?? null,
      plans: this.plans,
    };
  }

  /** 当前航点上该给什么速度（20~50 Hz 调这个） */
  command(pose, o = {}) {
    if (!this.pts) return speedCommand(pose, [], o);
    const c = speedCommand(pose, this.pts.points, { ...o, iPrev: this.iPrev });
    this.iPrev = Math.max(this.iPrev, c.targetIdx);
    return c;
  }
}
