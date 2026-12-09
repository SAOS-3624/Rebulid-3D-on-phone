/**
 * mc/actions.mjs — **MC 的腿脚**（方块级 3D）：走 / 上 1 格 / 掉 / 跳 / 挖 / 放。
 *
 * 它和 `plan/actions.mjs::grid8ActionSet` 是**同一个接口的两份实现**：
 * `{id, spec, neighbors(node, ctx) → edges, costS(edge)}`。换掉它，同一个规划器
 * 就从"2.5D 走行图上的底盘"变成"3D 方块世界里的 MC 人"。
 *
 * ## 三条从实测来的硬约束（别在这儿"调参调过去"）
 *
 * 1. **跳跃高度 1.252 格** ⇒ `dh=2` 的坎**跳不上去**，只能挖/放（`tools/action-probe.mjs`）。
 * 2. **冲刺跳位移 3.63 格**（真实起跳点→落点）⇒ `gap=3` 是极限，`gap=4` 必掉 ——
 *    这也是 pathfinder `d ≤ 4` 的真实原因（不是保守）。
 * 3. **挖的时间必须带工具**：手挖一块石头 7.5 s（等于"别挖，绕路"），铁镐 0.4 s
 *    （比绕 2 格还便宜）。没有工具参数的 `digCost` 是不可能选对路的。
 *
 * ## 代价口径：**秒**
 *
 * 表见 §4.2 / §6-T3。所有边都回报 `costS`，A* 只比这一个数 —— 这样
 * "挖穿一堵石墙"和"绕 5 格"才可比。
 */

// ── 挖：MC 内部公式（§5.2）──────────────────────────────────────────────
//
// 每 tick 伤害 = 工具速度 / 硬度 / (能收获 ? 30 : 100)，除到 1 就破。
// 手挖石头 = 1/1.5/100 = 0.00667/tick → 150 tick = 7.5 s ✓ 和实测一致。
// 别抄 pathfinder 的 `1 + 3·digTime/1000`，那是个模糊加权不是真实耗时。

/** 方块硬度（只列本项目会遇到的；默认 1.5 = 石头） */
export const HARDNESS = {
  dirt: 0.5, grass_block: 0.6, gravel: 0.6, sand: 0.5,
  stone: 1.5, cobblestone: 2, sandstone: 0.8, bricks: 2,
  stone_bricks: 1.5, deepslate: 3, deepslate_tiles: 3.5, tuff: 1.5,
  oak_planks: 2, oak_log: 2, glowstone: 0.3,
};

/** 工具速度（镐类） */
export const TOOL_SPEED = {
  hand: 1, wooden_pickaxe: 2, stone_pickaxe: 4, iron_pickaxe: 6,
  diamond_pickaxe: 8, netherite_pickaxe: 9,
};

/**
 * 挖一块要几秒。
 * @param {string} [block='stone'] 方块名（不带 `minecraft:`）
 * @param {string} [tool='hand']   手里的工具
 */
export function digTimeS(block = 'stone', tool = 'hand') {
  const h = HARDNESS[block] ?? 1.5;
  const sp = TOOL_SPEED[tool] ?? 1;
  const canHarvest = sp > 1;
  const perTick = sp / h / (canHarvest ? 30 : 100);
  return Math.ceil(1 / perTick) / 20;
}

// ── 走 / 跳 / 掉 ────────────────────────────────────────────────────────

/** `spec` 里的常数，全部有实测出处（见文件头） */
export const MC_SPEC = {
  radius: 0.30,
  height: 1.80,
  stepUp: 1,          // MC 自动上台阶 = 1 格
  maxDrop: 4,         // pathfinder 的 maxDropDown
  jumpUp: 1,
  jumpGap: 3,         // 跨 3 格空（= pathfinder 的 d ≤ 4）
  canDig: true,
  canPlace: true,
  speed: 5.6,         // 冲刺速度 m/s
  reach: 4.5,         // 手够得着几格（挖/放）
};

const K = (x, y, z) => `${x},${y},${z}`;
const CARD = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];

/**
 * 一个脚位出发能走的所有边。
 *
 * @param {object} W 需要 `solid(x,y,z)` / `standable(x,y,z)` / `headClear2(...)` / `airAbove2(...)`
 * @param {number[]} feet 脚位 `[x,y,z]`（整数）
 * @param {object} ctx `{maxFall, caps, tool, blocks, blockName(pos)}`
 *   `caps = {jump, dig, bridge, diag}` —— 关掉哪个就没有哪类边（普查和"无方块模式"用）
 * @returns {Array<{kind:string,to:number[],costS:number,need?:number,blocks?:number,effects?:object,req?:object}>}
 */
export function mcNeighbors(W, feet, ctx = {}) {
  const [x, y, z] = feet;
  const maxFall = ctx.maxFall ?? MC_SPEC.maxDrop;
  const caps = { jump: true, dig: true, bridge: true, diag: false, ...(ctx.caps ?? {}) };
  const tool = ctx.tool ?? 'hand';
  const blockName = ctx.blockName ?? (() => 'stone');
  const E = [];
  const add = (kind, to, costS, extra) => E.push({ kind, to, costS, ...extra });
  const canJump = W.airAbove2(x, y, z);

  for (const [dx, dz] of [...CARD, ...DIAG]) {
    const nx = x + dx, nz = z + dz;
    const diag = dx !== 0 && dz !== 0;
    const horiz = diag ? Math.SQRT2 : 1;
    // 斜走/斜跳要两个正交邻格都能过（MC 里否则会蹭墙角）
    const orthoOk = !diag || (W.standable(x + dx, y, z) && W.standable(x, y, z + dz));

    if (!orthoOk) {
      if (caps.diag && canJump) {
        if (W.standable(nx, y, nz)) add('diagJump', [nx, y, nz], +(0.55 + 0.2 * horiz).toFixed(3));
        else if (W.standable(nx, y + 1, nz)) add('diagJump', [nx, y + 1, nz], 0.75);
      }
      continue;
    }

    if (W.standable(nx, y, nz)) { add('walk', [nx, y, nz], +(horiz / MC_SPEC.speed).toFixed(3)); continue; }
    if (W.standable(nx, y + 1, nz)) { add('stepUp', [nx, y + 1, nz], 0.35, { req: { stepUp: 1 } }); continue; }

    // 掉：落到下面最近的可站面（中途撞到实心就停）
    for (let k = 1; k <= maxFall; k++) {
      if (W.standable(nx, y - k, nz)) { add('drop', [nx, y - k, nz], +(0.15 + 0.05 * k).toFixed(3), { req: { drop: k } }); break; }
      if (W.solid(nx, y - k, nz)) break;
    }

    // 挖：目标列"脚位/头位都实心、上方两格空" ⇒ 挖掉头位那格，高差从 2 变 1（§5.1）
    if (caps.dig
      && W.solid(nx, y, nz) && W.solid(nx, y + 1, nz)
      && !W.solid(nx, y + 2, nz) && !W.solid(nx, y + 3, nz)) {
      const t = digTimeS(blockName([nx, y + 1, nz]), tool);
      add('dig', [nx, y + 1, nz], +(0.15 + t).toFixed(3), {
        effects: { break: [[nx, y + 1, nz]] },
        req: { tool, headClear: 2 },
      });
    }

    // 放：前方脚下是空的（且脚/头都空）⇒ 垫 1 块（桥/台阶）
    if (caps.bridge && (ctx.blocks ?? 0) > 0
      && !W.solid(nx, y - 1, nz) && !W.solid(nx, y, nz) && !W.solid(nx, y + 1, nz)) {
      add('place', [nx, y, nz], 0.75, {
        need: 1, blocks: 1,
        effects: { place: [[nx, y - 1, nz]] },
        req: { blocks: 1 },
      });
    }
  }

  // 冲刺跳：只走正交（pathfinder 的 parkour 也只被 4 个 cardinal 调用）
  if (caps.jump && canJump) {
    for (const [dx, dz] of CARD) {
      for (let d = 2; d <= 4; d++) {
        const mx = x + dx * (d - 1), mz = z + dz * (d - 1);
        if (!W.headClear2(mx, y, mz)) break;      // 飞行路径被挡
        const nx = x + dx * d, nz = z + dz * d;
        const gap = d - 1;
        let landY = null;
        if (W.standable(nx, y, nz)) landY = y;
        else if (d !== 4 && W.standable(nx, y + 1, nz)) landY = y + 1;
        else for (let k = 1; k <= 3; k++) if (W.standable(nx, y - k, nz)) { landY = y - k; break; }
        if (landY !== null) {
          const kind = landY > y ? 'jumpUp' : 'jumpGap';
          if (kind === 'jumpUp') add('jumpUp', [nx, landY, nz], 0.65, { req: { sprint: gap >= 2 } });
          else {
            const c = 0.55 + 0.12 * gap;
            add('jumpGap', [nx, landY, nz], +((gap >= 3 ? c * 1.3 : c)).toFixed(3), { req: { sprint: gap >= 2, gap } });
          }
          break;
        }
        if (W.solid(nx, y, nz) || W.solid(nx, y + 1, nz)) break;   // 撞墙，飞不过去
      }
    }
  }

  // 挖穿 1~2 格厚的墙（1×2 通道），墙后必须已经可站
  if (caps.dig) {
    for (const [dx, dz] of CARD) {
      for (let t = 1; t <= 2; t++) {
        const wx = x + dx * t, wz = z + dz * t;
        if (!(W.solid(wx, y, wz) && W.solid(wx, y + 1, wz))) break;
        const lx = wx + dx, lz = wz + dz;
        if (W.standable(lx, y, lz)) {
          let ts = 0;
          const brk = [];
          for (let k = 1; k <= t; k++) {
            const bx = x + dx * k, bz = z + dz * k;
            for (const by of [y, y + 1]) { ts += digTimeS(blockName([bx, by, bz]), tool); brk.push([bx, by, bz]); }
          }
          add('dig', [lx, y, lz], +(0.15 + ts).toFixed(3), { effects: { break: brk }, req: { tool, headClear: 2 } });
          break;
        }
      }
    }
  }

  return E;
}

/** 给规划器用的 ActionSet 外壳（节点是 `[x,y,z]`，不是格子索引）。 */
export const mcActionSet = {
  id: 'mc',
  spec: MC_SPEC,
  neighbors: mcNeighbors,
  costS: (e) => e.costS,
};

// ── 3D A*（脚位节点）────────────────────────────────────────────────────

function heap() {
  const ns = [], ks = [];
  const swap = (a, b) => { [ns[a], ns[b]] = [ns[b], ns[a]]; [ks[a], ks[b]] = [ks[b], ks[a]]; };
  return {
    push(n, k) {
      ns.push(n); ks.push(k);
      let c = ns.length - 1;
      while (c > 0) {
        const p = (c - 1) >> 1;
        if (ks[p] <= ks[c]) break;
        swap(p, c); c = p;
      }
    },
    pop() {
      const top = ns[0];
      const ln = ns.pop(), lk = ks.pop();
      if (ns.length) {
        ns[0] = ln; ks[0] = lk;
        let c = 0;
        for (;;) {
          const l = 2 * c + 1, r = l + 1;
          let m = c;
          if (l < ns.length && ks[l] < ks[m]) m = l;
          if (r < ns.length && ks[r] < ks[m]) m = r;
          if (m === c) break;
          swap(m, c); c = m;
        }
      }
      return top;
    },
    get len() { return ns.length; },
  };
}

/**
 * 在方块世界上规划一条 `Step[]`（带挖/放）。
 *
 * 🔴 **不做世界状态建模**（§4.2）：挖/放算成"边的代价 + 副作用清单"，搜索时假设
 * "挖了就通了"，执行时真去挖、失败就重规划。把"改过的世界"放进状态会让状态空间爆炸，
 * 而收益很小（挖 1 格通道很少改变后续连通性）。
 *
 * @param {object} W 方块世界（`solid/standable/headClear2/airAbove2`）
 * @param {number[]} start 脚位 `[x,y,z]`
 * @param {number[]} goal  脚位 `[x,y,z]`
 * @param {object} [o]
 * @param {number} [o.blocks=0]     背包可用方块数（0 = 不许搭桥）
 * @param {string} [o.tool='hand']  手里的镐
 * @param {boolean} [o.dig=true]    允不允许挖
 * @param {boolean} [o.parkour=true] 允不允许冲刺跳
 * @param {number} [o.maxFall=4]
 * @param {number} [o.maxExpand=400000]
 * @returns {{steps:object[], path:number[][], costS:number, expanded:number,
 *            toBreak:number[][], toPlace:number[][]}|null}
 */
export function planMcSteps(W, start, goal, o = {}) {
  const caps = { jump: o.parkour !== false, dig: o.dig !== false, bridge: (o.blocks ?? 0) > 0, diag: false };
  const ctx = {
    maxFall: o.maxFall ?? MC_SPEC.maxDrop,
    caps,
    tool: o.tool ?? 'hand',
    blocks: o.blocks ?? 0,
    blockName: o.blockName ?? (() => 'stone'),
  };
  const key = (p) => K(...p);
  const h = (p) => Math.hypot(goal[0] - p[0], goal[2] - p[2]) / MC_SPEC.speed + 0.1 * Math.abs(goal[1] - p[1]);
  const g = new Map([[key(start), 0]]);
  const from = new Map();       // key → {prev, edge}
  const closed = new Set();
  const H = heap();
  H.push(start, h(start));
  let expanded = 0;
  const maxExpand = o.maxExpand ?? 400000;

  while (H.len) {
    const n = H.pop();
    const nk = key(n);
    if (closed.has(nk)) continue;
    closed.add(nk);
    if (n[0] === goal[0] && n[1] === goal[1] && n[2] === goal[2]) {
      const steps = [];
      let cur = n;
      for (;;) {
        const rec = from.get(key(cur));
        if (!rec) break;
        steps.push({ ...rec.edge, from: rec.prev, to: cur });
        cur = rec.prev;
      }
      steps.reverse();
      const toBreak = [], toPlace = [];
      for (const s of steps) {
        for (const b of s.effects?.break ?? []) toBreak.push(b);
        for (const b of s.effects?.place ?? []) toPlace.push(b);
      }
      return { steps, path: [start, ...steps.map((s) => s.to)], costS: +g.get(nk).toFixed(3), expanded, toBreak, toPlace };
    }
    if (++expanded > maxExpand) break;
    const base = g.get(nk);
    for (const e of mcNeighbors(W, n, ctx)) {
      const ek = key(e.to);
      if (closed.has(ek)) continue;
      const ng = base + e.costS;
      const old = g.get(ek);
      if (old !== undefined && old <= ng) continue;
      g.set(ek, ng);
      from.set(ek, { prev: n, edge: e });
      H.push(e.to, ng + h(e.to));
    }
  }
  return null;
}
