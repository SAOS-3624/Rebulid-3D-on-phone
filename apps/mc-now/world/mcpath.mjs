/**
 * mc/mcpath.mjs — **MC 合法**的 3D A*：在真值方块世界上规划一条"人形真的能走"的路。
 *
 * ## 它是什么（不是什么）
 *
 * 它是 **mineflayer-pathfinder 那套移动规则的代理**，不是它的替代品：
 * 同一张方块世界、同样的"脚踩哪一格、身体占两格、能上 1 格台阶、能掉 3 格"。
 * 用它来回答一个具体问题：**我们那条（从深度图长出来的）路，在 MC 里到底走不走得通、
 * 和 MC 自己会选的路差多少**。
 *
 * 为什么不在离线实验里直接用 `mineflayer-pathfinder`：它的 A* 绑在 `bot` 实例
 * （`bot.world`/`bot.registry`）上，没有服务器就得伪造一个 bot。这里把规则抄过来
 * 反而更干净，也能直接对着 `world.json` 跑。
 *
 * ## 移动规则（对齐 pathfinder 的默认 `Movements`）
 *
 * | 动作 | 条件 | 代价 |
 * |---|---|---|
 * | 平走（8 邻域） | 目标格脚位可站；**斜走要求两个正交邻格都能过**（和 MC 一致，不然会卡墙角） | 1 / √2 |
 * | 上台阶 | 脚位 y+1，需要 y+1、y+2 两格空，且 y 格是实心（这就是"自动上台阶"） | +1.0 |
 * | 跳一格 | 同"上台阶"，但额外要头顶 3 格空（MC 跳高 1.25，实际只够上 1 格） | +1.5 |
 * | 下落 | 落到下面最近的实心面上，落差 ≤ 3 | +0.5·落差 |
 * | 涉水 / 梯子 / 门 | **不支持**（`trajopen` 是露天平台，没有这些；真需要时在这里加） | — |
 *
 * ## 一个反直觉的点：脚位是**整数 y**，不是地面高度浮点
 *
 * 我们的走行图给的是 `floor`（世界高度，浮点，比如 72.03）。MC 里"人能站"是
 * **方块顶面**，也就是整数 `72 + 1 = 73`。两者差一个常数，而且**每个方块不同**。
 * 把 `floor` 直接当 `goto` 的 y 喂给 bot，人会卡在地里 3 cm ——
 * `bot.goto` 的到达判定有 1.5 格容差所以看不出来，但 pathfinder 的起点吸附会把它
 * 甩到相邻格，路就歪了。所以这里统一用**方块的脚位 y**。
 */

const K = (x, y, z) => `${x},${y},${z}`;

/**
 * 方块集合 → 可站性查询。
 * @param {Iterable<{c:number[]}>} boxes `world.json` 的方块列表
 */
export function blockWorld(boxes) {
  const solidSet = new Set();
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const b of boxes) {
    const [x, y, z] = b.c;
    solidSet.add(K(x, y, z));
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    if (z < z0) z0 = z; if (z > z1) z1 = z;
  }
  const solid = (x, y, z) => solidSet.has(K(x, y, z));
  /**
   * 脚位 (x,y,z) 能不能站：脚下实心、脚位与头位都空。
   * 注意 `y` 是**脚位**（站在方块顶面 ⇒ y = 方块 y + 1）。
   */
  const standable = (x, y, z) => solid(x, y - 1, z) && !solid(x, y, z) && !solid(x, y + 1, z);
  /** 脚位到头顶两格都空（起跳/穿门的最小净空） */
  const headClear2 = (x, y, z) => !solid(x, y, z) && !solid(x, y + 1, z);
  /** 头顶第 3 格空（`airAbove2`）：能起跳的必要条件 */
  const airAbove2 = (x, y, z) => !solid(x, y + 2, z);
  return { solid, standable, headClear2, airAbove2, solidSet, bounds: { x0, x1, y0, y1, z0, z1 }, size: solidSet.size };
}

/** 极小二叉堆：存 (节点, 优先级)，节点是 `[x,y,z]`。 */
function heap() {
  const ns = [], ks = [];
  const swap = (a, b) => { [ns[a], ns[b]] = [ns[b], ns[a]]; [ks[a], ks[b]] = [ks[b], ks[a]]; };
  const push = (n, k) => {
    ns.push(n); ks.push(k);
    let c = ns.length - 1;
    while (c > 0) {
      const p = (c - 1) >> 1;
      if (ks[p] <= ks[c]) break;
      swap(p, c); c = p;
    }
  };
  const pop = () => {
    const n = ns[0];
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
    return n;
  };
  return { push, pop, get len() { return ns.length; } };
}

/**
 * 在方块世界上跑 A*（脚位节点）。
 *
 * @param {ReturnType<typeof blockWorld>} W
 * @param {number[]} start 脚位 `[x,y,z]`（整数）
 * @param {number[]} goal  脚位 `[x,y,z]`（整数）
 * @param {object} [o]
 * @param {number} [o.maxFall=3]   最大下落格数
 * @param {number} [o.maxExpand=200000]
 * @returns {{path:number[][], cost:number, expanded:number, ms:number}|null}
 */
export function mcAstar(W, start, goal, o = {}) {
  const maxFall = o.maxFall ?? 3;
  const maxExpand = o.maxExpand ?? 200000;
  const t0 = performance.now();
  const s = snapFeet(W, start), g = snapFeet(W, goal);
  if (!s || !g) return null;

  const nodeKey = (x, y, z) => K(x, y, z);
  const gScore = new Map([[nodeKey(...s), 0]]);
  const from = new Map();
  const closed = new Set();
  const h = (x, y, z) => Math.hypot(g[0] - x, g[2] - z) + 0.6 * Math.abs(g[1] - y);
  const H = heap();
  const push = (n, k) => H.push(n, k);
  push(s, h(...s));

  let expanded = 0;
  while (H.len) {
    const n = H.pop();
    const nk = nodeKey(...n);
    if (closed.has(nk)) continue;
    closed.add(nk);
    if (n[0] === g[0] && n[1] === g[1] && n[2] === g[2]) {
      const path = [];
      let cur = n;
      for (;;) {
        path.push(cur);
        const p = from.get(nodeKey(...cur));
        if (!p) break;
        cur = p;
      }
      path.reverse();
      return { path, cost: gScore.get(nk), expanded, ms: +(performance.now() - t0).toFixed(1) };
    }
    if (++expanded > maxExpand) break;
    const base = gScore.get(nk);

    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dz) continue;
        const nx = n[0] + dx, nz = n[2] + dz;
        // 斜走要求两个正交邻格都能过（MC 里否则会蹭墙角卡住）
        if (dx && dz && !(W.standable(n[0] + dx, n[1], n[2]) && W.standable(n[0], n[1], n[2] + dz))) continue;
        const stepCost = dx && dz ? Math.SQRT2 : 1;

        // ① 平走
        if (W.standable(nx, n[1], nz)) {
          relax([nx, n[1], nz], base + stepCost);
        }
        // ② 上台阶 / 跳一格（MC 的自动上台阶就是"脚抬高 1 格"）
        else if (W.standable(nx, n[1] + 1, nz) && !W.solid(nx, n[1] + 2, nz)) {
          relax([nx, n[1] + 1, nz], base + stepCost + 1.0);
        }
        // ③ 下落（落到下面最近的实心面上，≤ maxFall）
        for (let k = 1; k <= maxFall; k++) {
          if (W.standable(nx, n[1] - k, nz)) {
            relax([nx, n[1] - k, nz], base + stepCost + 0.5 * k);
            break;                       // 再往下就"跳崖"了，不算同一步
          }
          if (W.solid(nx, n[1] - k, nz)) break;
        }
      }
    }

    function relax(nn, ng) {
      const k = nodeKey(...nn);
      if (closed.has(k)) return;
      const old = gScore.get(k);
      if (old !== undefined && old <= ng) return;
      gScore.set(k, ng);
      from.set(k, n);
      push(nn, ng + h(...nn));
    }
  }
  return null;
}

/** 世界坐标 → 最近的"能站"脚位（附近 3×3×5 里找）。 */
export function snapFeet(W, p) {
  const bx = Math.floor(p[0]), bz = Math.floor(p[2]);
  const by = Math.floor(p[1]);
  let best = null, bestD = Infinity;
  for (let dy = 2; dy >= -5; dy--) {
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const x = bx + dx, y = by + dy, z = bz + dz;
        if (!W.standable(x, y, z)) continue;
        const d = Math.hypot(x + 0.5 - p[0], y - p[1], z + 0.5 - p[2]) + Math.abs(dy) * 0.1;
        if (d < bestD) { bestD = d; best = [x, y, z]; }
      }
    }
  }
  return best;
}

/** 我们的航点（`[x,y,z]` 浮点，y = 地面高度）→ MC 脚位（整数 y = 方块顶面）。 */
export function toFeet(W, wp) {
  const fx = Math.floor(wp[0]), fz = Math.floor(wp[2]);
  const yGuess = Math.round(wp[1]);
  for (let dy = 1; dy >= -2; dy--) {
    const y = yGuess + dy;
    if (W.standable(fx, y, fz)) return [fx, y, fz];
  }
  return null;
}

/**
 * 一条路在 MC 里**逐步**是否合法：每一步都得是上面那几种动作之一。
 * 返回第一处不合法（这条比"终点能到"重要得多 —— 路中间断一步，人就走不过去）。
 *
 * `o.allowJump` 打开后，横向 2~4 格（= 跨 1~3 格空）也算合法 —— 前提是飞行路径上
 * 两格净空、落点可站。默认**关**：老调用方（`mc-plan-precheck` 的 17/18 那组数）
 * 是按"只走不跳"算的，改默认值会让历史数字全变。
 */
export function checkLegality(W, feetPath, o = {}) {
  const maxFall = o.maxFall ?? 3;
  const allowJump = o.allowJump ?? false;
  const bad = [];
  for (let i = 0; i < feetPath.length; i++) {
    const p = feetPath[i];
    if (!p) { bad.push({ i, why: 'off-world' }); continue; }
    if (!W.standable(...p)) { bad.push({ i, why: 'not-standable', at: p }); continue; }
    if (i === 0) continue;
    const q = feetPath[i - 1];
    if (!q) continue;
    const dx = p[0] - q[0], dz = p[2] - q[2], dy = p[1] - q[1];
    const horiz = Math.hypot(dx, dz);
    if (horiz > 1.5) {
      // 跳跃：跨 1~3 格空，飞行路径要两格净空（原地不动的那一列也要）
      const steps = Math.round(Math.max(Math.abs(dx), Math.abs(dz)));
      let clear = true;
      for (let k = 1; k < steps; k++) {
        const mx = q[0] + Math.sign(dx) * k, mz = q[2] + Math.sign(dz) * k;
        if (!W.headClear2(mx, q[1], mz)) { clear = false; break; }
      }
      const okJump = allowJump && horiz <= 4.001 && clear && (dx === 0 || dz === 0);
      if (!okJump) { bad.push({ i, why: `gap ${horiz.toFixed(1)}`, at: p }); continue; }
    }
    if (dy > 1) { bad.push({ i, why: `climb ${dy}`, at: p }); continue; }
    if (dy < -maxFall) { bad.push({ i, why: `fall ${dy}`, at: p }); continue; }
    if (horiz <= 1.5 && dx && dz && !(W.standable(q[0] + dx, q[1], q[2]) && W.standable(q[0], q[1], q[2] + dz))) {
      bad.push({ i, why: 'diagonal-corner', at: p });
    }
  }
  return { ok: bad.length === 0, bad: bad.slice(0, 10), nBad: bad.length, n: feetPath.length };
}

/**
 * 脚位序列 → `Step[]`（**反推**动作标签）。
 *
 * 为什么是"反推"而不是"规划时就带上"：`mcAstar` 现在只输出格子。反推的代价是
 * 标签可能不准（比如"跳上 1 格"和"自动上台阶"在脚位上看不出来），所以
 * **推不出来就标 `unknown`，别猜** —— 猜错了执行器会按错的动作去做。
 *
 * 代价口径（§4.2，秒）：走 `dist/5.6`（冲刺）、上 1 格 0.35、
 * 掉 `0.15+0.05n`、跳远 `0.55+0.12·gap`。T3 会把这张表搬进 `mc/actions.mjs`。
 *
 * @param {ReturnType<typeof blockWorld>} W
 * @param {Array<number[]|null>} feetPath 脚位（整数 y = 方块顶面）
 */
export function pathToSteps(W, feetPath) {
  const out = [];
  for (let i = 1; i < (feetPath?.length ?? 0); i++) {
    const a = feetPath[i - 1];
    const b = feetPath[i];
    if (!a || !b) {
      out.push({ kind: 'unknown', from: a ? [...a] : null, to: b ? [...b] : null, costS: null });
      continue;
    }
    const dh = b[1] - a[1];
    const horiz = Math.hypot(b[0] - a[0], b[2] - a[2]);
    const gap = Math.max(0, Math.round(horiz) - 1);
    let kind, costS;
    if (dh >= 2) { kind = 'unknown'; costS = null; }                    // 2 格以上爬升，脚位上看不出是怎么上去的
    else if (dh === 1) { kind = horiz > 1.5 ? 'jumpUp' : 'stepUp'; costS = 0.65; }
    else if (dh <= -1) { kind = 'drop'; costS = +(0.15 + 0.05 * -dh).toFixed(3); }
    else if (horiz > 1.5) { kind = 'jumpGap'; costS = +(0.55 + 0.12 * gap).toFixed(3); }
    else { kind = 'walk'; costS = +(horiz / 5.6).toFixed(3); }
    const s = { kind, from: [...a], to: [...b], costS, dh, gap };
    if (kind === 'jumpGap' || kind === 'jumpUp') s.req = { sprint: gap >= 2 };
    out.push(s);
  }
  return out;
}
