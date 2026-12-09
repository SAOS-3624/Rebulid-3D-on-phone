#!/usr/bin/env node
/**
 * mc-plan-precheck.mjs — **接 MC 寻路的预实验**（离线，不开服）。
 *
 * ## 它回答的三个问题（这也是"能不能接"的全部内容）
 *
 * | 问题 | 怎么看 |
 * |---|---|
 * | 我们从深度图长出来的路，在 MC 里**每一步都合法**吗 | `checkLegality`：逐步验"脚位可站 / 不跨格 / 不爬 >1 / 不掉 >3 / 斜走不蹭角" |
 * | 我们的航点能**直接喂给 `bot.goto`** 吗 | 每个航点能不能落在一个合法**脚位**（整数 y = 方块顶面） |
 * | 我们的路和 **MC 自己会选的路**差多少 | 同在真值方块世界上跑 MC 合法 A*（`mcpath.mjs`），比路长 / 绕路比 / 横向偏差 |
 *
 * ## 为什么用 `world.json` 的真值方块，不用开服
 *
 * "MC 里能不能走"这件事完全由方块决定，不需要服务器。开服只解决"**真的走过去**"
 * （键鼠注入 + 卡住时怎么办），那是第二步。先把"路对不对"这件事离线钉死，
 * 开服那一趟才不会变成"到底是路错了还是我操作错了"。
 *
 * ## 用法
 *
 * ```bash
 * "$N" apps/mc-now/tools/mc-plan-precheck.mjs --scene trajopen --depth gt  --res 320 --cell 0.25
 * "$N" apps/mc-now/tools/mc-plan-precheck.mjs --scene trajopen --depth sgm --res 320 --cell 0.25
 * ```
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseOpts } from '../../../packages/visual/tools/args.mjs';
import { components, snapToWalkable } from '../../../packages/plan/walkmap.js';
import { validateOnGt } from '../../../packages/plan/planner.mjs';
import { planFromScene } from '../../../packages/plan/sceneplan.mjs';
import { blockWorld, mcAstar, snapFeet, toFeet, checkLegality, pathToSteps } from '../world/mcpath.mjs';
import { stepHistogram, stepTotals } from '../../../packages/plan/plan/steps.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

const SCENE = String(arg('scene', 'trajopen'));
const DIR = path.join(ROOT, 'data', SCENE);
const opts = parseOpts(process.argv);
const CELL = Number(arg('cell', 0.25));
const GOAL_FRAME = Number(arg('goal-frame', 25));
/**
 * 上一格台阶的上限（米）。
 * 🔴 这是"MC 能走"和"底盘能走"的分界线：MC 的人**能跳上 1 格**（1.0 m），
 *    轮式底盘只能上 0.6。`planner.mjs` 的默认 0.62 是给底盘的；
 *    要让 MC 走过去就得给到 1.05，否则台阶房整片被切掉（A* 直接无路）。
 */
const STEP_UP = Number(arg('step', 0.62));

const GOAL_XZ = arg('goal', null);
// 🔴 重建→走行图→规划这条链在 `mc/sceneplan.mjs`（实跑入口也要用同一份）。
const R = await planFromScene(DIR, opts, {
  cell: CELL,
  step: STEP_UP,
  goalFrame: GOAL_FRAME,
  wClear: 0.8,
  goal: GOAL_XZ && GOAL_XZ !== true ? String(GOAL_XZ).split(',').map(Number) : null,
});
const { wm, our, ourSmooth, ourWp, goal, views } = R;
const s0 = R.start;
console.log(`场景 ${SCENE} · 深度 ${opts.depth} · res ${opts.res} · 走行图格 ${CELL} m · ${views.length} 视角`);
console.log(`走行图 ${wm.nx}×${wm.nz} 可走 ${wm.walk.reduce((a, b) => a + b, 0)} 格`);
if (!our) {
  /**
   * "无路"必须**说清是哪种无路**：地图碎了（连通块）还是目标被吸附错了。
   * 这两件事的修法完全不同 —— 前者要补观测/换前端，后者是吸附半径的事。
   */
  const comp = components(wm);
  const cs = snapToWalkable(wm, s0[0], s0[2]);
  const cg = snapToWalkable(wm, goal[0], goal[1]);
  const labS = cs >= 0 ? comp.labels[cs] : -1;
  const labG = cg >= 0 ? comp.labels[cg] : -1;
  console.error(`我们的规划器无路：连通块 ${comp.n} 个（最大 ${comp.sizes.length ? Math.max(...comp.sizes) : 0} 格）`);
  console.error(`  起点格 ${cs}（块 ${labS}）· 目标格 ${cg}（块 ${labG}）⇒ ${labS === labG ? '同块！那就是 A* 的台阶/净空判死' : '不同块 ⇒ 地图碎了'}`);
  console.error(`  可走 ${wm.walk.reduce((a, b) => a + b, 0)} 格 / ${wm.walk.length}`);
  process.exit(2);
}

const straight = Math.hypot(goal[0] - s0[0], goal[1] - s0[2]);
console.log(`我们的路 ${ourWp.length} m（直线 ${straight.toFixed(2)}，绕路 ×${(ourWp.length / straight).toFixed(2)}）· ${ourSmooth.length} 个航点`);

// ── 2. MC 的那一套：真值方块 + MC 合法 A* ────────────────────────────────
const boxes = JSON.parse(fs.readFileSync(path.join(DIR, 'world.json'), 'utf8'));
const W = blockWorld(boxes);
console.log(`真值方块 ${W.size} 个`);
const gsrc = views[Math.min(GOAL_FRAME, views.length - 1)];   // 目标视角（取它的眼位吸附脚位）
const fStart = snapFeet(W, [s0[0], s0[1] - 1.62, s0[2]]);   // 相机眼位 → 脚位
const fGoal = snapFeet(W, [gsrc.a.pos[0], gsrc.a.pos[1] - 1.62, gsrc.a.pos[2]]);
if (!fStart || !fGoal) { console.error(`脚位吸附失败：start=${fStart} goal=${fGoal}`); process.exit(3); }
const mc = mcAstar(W, fStart, fGoal, { maxFall: Number(arg('maxfall', 3)) });
if (!mc) { console.error(`MC A* 无路（${JSON.stringify(fStart)} → ${JSON.stringify(fGoal)}）`); process.exit(4); }
let mcLen = 0;
for (let i = 1; i < mc.path.length; i++) {
  const a = mc.path[i - 1], b = mc.path[i];
  mcLen += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
}
console.log(`MC 合法 A* ${mc.path.length} 步 / ${mcLen.toFixed(2)} m（展开 ${mc.expanded} 个节点，${mc.ms} ms）`);

// ── 3. 我们的航点能不能落成 MC 脚位 ──────────────────────────────────────
const feet = ourSmooth.map((p) => toFeet(W, p));
const nFeet = feet.filter(Boolean).length;
const leg = checkLegality(W, feet, { maxFall: Number(arg('maxfall', 3)) });

/**
 * ── 3b. `Step` 反推（T2 的验收）────────────────────────────────────────
 *
 * `bot.goto` 实际吃的不是 0.25 m 的密集航点，而是**按 1.5 m 以上间隔抽稀过的点**
 * （`doGoto` 的到点容差是 1.5 格）。所以这里先按 `--stride-m` 抽稀，再反推动作标签：
 * 反推出来的 `kind` 分布要能和人工看地形得出的结论对上（mcroom5 大概是
 * 16 walk + 1 stepUp + 1 drop 这个量级）。
 */
const STRIDE = Number(arg('stride-m', 0));          // 0 = 不抽稀（每个航点算一步）
const stridePts = [];
for (const p of ourWp.points) {
  const last = stridePts[stridePts.length - 1];
  if (!last || STRIDE <= 0 || Math.hypot(p.x - last.x, p.z - last.z) >= STRIDE) stridePts.push(p);
}
// 0.3 m 的密集航点会好几个落进同一格 —— 合并掉，否则反推出一堆 0 长度步
const uniqFeet = [];
for (const f of stridePts.map((p) => toFeet(W, [p.x, p.y, p.z]))) {
  if (!f) continue;
  const last = uniqFeet[uniqFeet.length - 1];
  if (!last || last[0] !== f[0] || last[1] !== f[1] || last[2] !== f[2]) uniqFeet.push(f);
}
const steps = pathToSteps(W, uniqFeet);

// ── 4. 真值验收（身体圆柱 / 地面 / 台阶），和 plan-demo 同一口径 ─────────
const solid = new Set();
const topOf = new Map();
for (const b of boxes) {
  const [x, y, z] = b.c;
  solid.add(`${Math.round(x)},${Math.round(y)},${Math.round(z)}`);
  const ck = `${Math.round(x)},${Math.round(z)}`;
  const cur = topOf.get(ck);
  if (cur === undefined || y > cur) topOf.set(ck, y);
}
const probe = {
  solid: (x, y, z) => solid.has(`${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`),
  column: (x, z) => {
    const t = topOf.get(`${Math.floor(x)},${Math.floor(z)}`);
    return t === undefined ? null : t + 1;
  },
};
const gt = validateOnGt(ourSmooth, probe);

// ── 5. 两条路的偏差（每个 MC 节点到我们那条折线的水平距离） ──────────────
function distToPolylineXZ(p, path) {
  let best = Infinity;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i];
    const vx = b[0] - a[0], vz = b[2] - a[2];
    const L2 = vx * vx + vz * vz;
    let t = L2 > 1e-12 ? ((p[0] - a[0]) * vx + (p[2] - a[2]) * vz) / L2 : 0;
    t = Math.max(0, Math.min(1, t));
    const dx = p[0] - (a[0] + vx * t), dz = p[2] - (a[2] + vz * t);
    best = Math.min(best, Math.hypot(dx, dz));
  }
  return best;
}
const devs = mc.path.map((n) => distToPolylineXZ([n[0] + 0.5, n[1], n[2] + 0.5], ourSmooth)).sort((a, b) => a - b);
const devMed = devs[devs.length >> 1];
const devP90 = devs[Math.floor(devs.length * 0.9)];

const summary = {
  scene: SCENE, depth: opts.depth, res: opts.res, cell: CELL,
  our: {
    lengthM: ourWp.length, straightM: +straight.toFixed(2),
    detour: +(ourWp.length / straight).toFixed(2),
    waypoints: ourWp.steps, minClearM: null,
    gt,
  },
  mc: {
    steps: mc.path.length, lengthM: +mcLen.toFixed(2),
    detour: +(mcLen / straight).toFixed(2),
    expanded: mc.expanded, ms: mc.ms,
    startFeet: fStart, goalFeet: fGoal,
  },
  feet: { total: feet.length, landed: nFeet, frac: +(nFeet / feet.length).toFixed(3), legality: leg },
  steps: { strideM: STRIDE, feet: uniqFeet.length, n: steps.length, hist: stepHistogram(steps), totals: stepTotals(steps) },
  deviation: { medM: +devMed.toFixed(2), p90M: +devP90.toFixed(2) },
};
fs.mkdirSync(path.join(ROOT, 'out'), { recursive: true });
const outJson = path.join(ROOT, 'out', `mc-precheck-${SCENE}-${opts.depth}-${opts.res}.json`);
fs.writeFileSync(outJson, JSON.stringify(summary, null, 1));

// ── 6. 打印 ─────────────────────────────────────────────────────────────
const pct = (v) => `${(100 * v).toFixed(1)}%`;
console.log('');
console.log('════ 预实验：我们的路 vs MC 自己的路 ════');
console.log(`起点脚位 ${JSON.stringify(fStart)} → 目标脚位 ${JSON.stringify(fGoal)}`);
console.log(`  我们的路   ${ourWp.length.toFixed(2)} m（绕路 ×${summary.our.detour}）· 航点 ${ourWp.steps} 个`);
console.log(`  MC 的路    ${mcLen.toFixed(2)} m（绕路 ×${summary.mc.detour}）· ${mc.path.length} 步`);
console.log(`  长度比     ${(ourWp.length / mcLen).toFixed(2)}（<1 = 我们更短，可能抄了近路 = 危险）`);
console.log(`  横向偏差   中位 ${summary.deviation.medM} m / P90 ${summary.deviation.p90M} m`);
console.log('');
console.log(`航点 → MC 脚位：${nFeet}/${feet.length} 落地（${pct(summary.feet.frac)}）`);
console.log(`逐步合法性：${leg.ok ? '✓ 全部合法（可以直接喂 bot.goto）' : `✗ ${leg.nBad}/${leg.n} 处不合法`}`);
console.log(`Step 反推：${uniqFeet.length} 个不同脚位 → ${steps.length} 步  ${JSON.stringify(stepHistogram(steps))}`);
if (!leg.ok) {
  const byWhy = {};
  for (const b of leg.bad) byWhy[b.why] = (byWhy[b.why] ?? 0) + 1;
  console.log(`  前几处：${JSON.stringify(leg.bad.slice(0, 5))}`);
  console.log(`  分类：${JSON.stringify(byWhy)}`);
}
console.log('');
console.log(`真值验收（身体圆柱/地面/台阶）：碰撞 ${gt.collisions} · 没地面 ${gt.noGround} · 台阶超限 ${gt.stepBad} ⇒ ${gt.ok ? '✓ 可走' : '✗ 不可走'}`);
console.log(`→ ${path.relative(ROOT, outJson)}`);
