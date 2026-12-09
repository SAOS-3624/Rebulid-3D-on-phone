/**
 * mc/reach.mjs — **分级可达集**：给定"会哪几种腿脚"，从这个格能到哪些格。
 *
 * 它只是 `mc/actions.mjs::mcNeighbors` 上面的一层薄壳（BFS），**规则只有一份**。
 * （2026-12-03 之前这里有一份独立的 `edgesAt`，和 `mcNeighbors` 是两套实现 ——
 *  改一处忘一处就会"普查说能过、执行器说不能"，所以合并掉了。）
 *
 * 为什么要"分级"：判断动作集够不够，得知道每种能力**单独**多给多少格。
 * 全开（ALL）只能回答"最终能不能到"，回答不了"值不值得为它做执行器"。
 */

import { mcNeighbors } from './actions.mjs';

const K = (x, y, z) => `${x},${y},${z}`;

/** 能力组合。`place`（搭桥）打开时才吃 `placeBudget`。 */
export const CAPS = {
  L0: { jump: false, dig: false, bridge: false, diag: false },
  L1: { jump: true, dig: false, bridge: false, diag: false },
  L2: { jump: true, dig: true, bridge: false, diag: false },
  L3: { jump: true, dig: false, bridge: true, diag: false },
  L4: { jump: true, dig: false, bridge: false, diag: true },
  ALL: { jump: true, dig: true, bridge: true, diag: true },
};

/**
 * 可达集。**挖是 0 代价边，放块按块数计**（分层 Dijkstra）：
 * 先把当前块数层里所有不花方块的边展开完，再进入"多花 n 块"的那一层。
 *
 * @param {object} W 方块世界（`solid/standable/headClear2/airAbove2`）
 * @param {number[]} start 脚位 `[x,y,z]`
 * @param {{jump:boolean,dig:boolean,bridge:boolean,diag:boolean}} caps
 * @param {object} [o] `{maxFall=4, placeBudget=16, zone}`（zone 限制搭桥只在本区域内）
 * @returns {{seen:Map<string,{p:number,kind:string}>, kinds:Record<string,number>, maxBlocks:number}}
 */
export function reach(W, start, caps, o = {}) {
  const budget = o.placeBudget ?? 16;
  const k0 = K(...start);
  if (!W.standable(...start)) throw new Error(`起点不可站：${k0}`);

  // mcNeighbors 需要知道"背包里有几块"才肯给 place 边（0 块 = 不许搭桥）
  const ctx = { maxFall: o.maxFall ?? 4, caps, blocks: budget };
  /**
   * 搜索范围（只限 x/z）。为什么必须有：不限制的话"搭桥"会往虚空里无限铺，
   * 一次普查冒出上千个虚空格，把动作直方图冲得没法看（实测 540 个）。
   * ⚠️ 这是**搜索范围**，不是动作规则 —— 所以放在这里，不进 `mcNeighbors`。
   */
  const z = o.zone;
  const inside = (p) => !z || (p[0] >= z.x[0] && p[0] <= z.x[1] && p[2] >= z.z[0] && p[2] <= z.z[1]);
  const seen = new Map([[k0, { p: 0, kind: 'start' }]]);
  const kinds = {};
  const bucket = Array.from({ length: budget + 1 }, () => []);   // bucket[n] = 花了 n 块才到的格

  const closure = (seeds, p) => {
    const q = seeds.slice();
    while (q.length) {
      const c = q.pop();
      for (const e of mcNeighbors(W, c, ctx)) {
        if (!inside(e.to)) continue;
        const k = K(...e.to);
        if (seen.has(k)) continue;
        const cost = e.need ?? 0;
        if (cost) {
          if (p + cost <= budget) bucket[p + cost].push(e);
          continue;
        }
        seen.set(k, { p, kind: e.kind });
        kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
        q.push(e.to);
      }
    }
  };

  closure([start], 0);
  for (let p = 1; p <= budget; p++) {
    while (bucket[p].length) {
      const e = bucket[p].shift();
      const k = K(...e.to);
      if (seen.has(k)) continue;
      seen.set(k, { p, kind: e.kind });
      kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
      closure([e.to], p);
    }
  }
  let maxBlocks = 0;
  for (const v of seen.values()) if (v.p > maxBlocks) maxBlocks = v.p;
  return { seen, kinds, maxBlocks };
}

export { K as cellKey };
