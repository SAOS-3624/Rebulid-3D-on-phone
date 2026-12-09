#!/usr/bin/env node
/**
 * plan-replay.mjs — **边走 / 边建图 / 边重规划**的离线回放（T3 的验收）。
 *
 * ## 它回答的三个问题（缺一个都不能算"能接底盘"）
 *
 * | 数字 | 含义 | 合格线 |
 * |---|---|---|
 * | 增量 vs 全量 逐格差 | 增量走行图是不是"同一个东西" | ≤ 0.5%（而且每处差异要能解释） |
 * | 单次增量更新 | 主循环里这一刀花多久 | < 20 ms（320 档 / 0.25 m 格） |
 * | 相邻两次路长的抖动 | 重规划会不会让路"跳来跳去" | < 15% |
 *
 * ## 为什么用真值位姿
 *
 * 这一份要测的是**规划器 + 增量地图**，不是定位。定位漂移对这两个数的影响
 * 已经在 `traj-eval` 里单列了；混进来只会让"路为什么抖"变成一笔糊涂账。
 * 换成真 VO 位姿只改一行（`--pose vo` 留给下一步）。
 *
 * ## 用法
 *
 * ```bash
 * "$N" packages/visual/tools/plan-replay.mjs --scene trajopen --depth gt --res 320 --cell 0.25
 * "$N" packages/visual/tools/plan-replay.mjs --scene trajopen --depth sgm --res 320 --cell 0.25
 * ```
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadScene } from '../packages/visual/dataset.mjs';
import { Tsdf } from '../packages/visual/tsdf.js';
import { makeFront } from '../packages/visual/steps/front.mjs';
import { parseOpts } from '../packages/visual/tools/args.mjs';
import { buildWalkmap, WalkmapBuilder } from '../packages/plan/walkmap.js';
import { Navigator, speedCommand } from '../packages/plan/planner.mjs';
import { encodePNG } from '../packages/visual/png.mjs';
import { walkmapImage } from '../packages/plan/walkmap.js';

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
const TICK = Number(arg('tick', 1));            // 每几个位姿算一次控制周期
const DT = Number(arg('dt', 0.1));              // 一个控制周期多少秒（默认 10 Hz）
const GOAL_FRAME = Number(arg('goal-frame', 25));
const CHECK = String(arg('check', '20,50,80,100')).split(',').map(Number);

const scene = loadScene(DIR);
const traj = scene.meta.traj;
if (!traj) { console.error(`${SCENE} 不是轨迹数据集`); process.exit(2); }
const frames = scene.frames.filter((f) => (f.side ?? 'a') === 'a').sort((a, b) => a.view - b.view);

// ── 观测（和管线同一套前端；逐帧喂，模拟"边走边建"） ─────────────────────
const front = makeFront(scene, scene, { ...opts, consensus: opts.depth === 'sgm', fill: opts.depth === 'sgm' });
const obsByView = new Map();
for await (const o of front.observations()) {
  const fr = scene.frame(o.refId);
  if (fr && !obsByView.has(fr.view)) obsByView.set(fr.view, o);
}
front.close();
const obs = frames.map((f) => obsByView.get(f.view));
const nOk = obs.filter(Boolean).length;
console.log(`场景 ${SCENE} · 深度 ${opts.depth} · res ${opts.res} · 格 ${CELL} m · ${nOk}/${frames.length} 帧`);

// ── 目标点：第 GOAL_FRAME 帧相机站的位置（地图里一定可达的"远处"） ────────
const gsrc = frames[Math.min(GOAL_FRAME, frames.length - 1)];
const goal = [gsrc.pos[0], gsrc.pos[2]];
console.log(`目标点 (${goal[0].toFixed(2)}, ${goal[1].toFixed(2)})（第 ${GOAL_FRAME} 帧站的位置）`);

// ── 主循环 ────────────────────────────────────────────────────────────────
const tsdf = new Tsdf({ trunc: 0.30, carve: true, zMax: opts.zmax, maxBlocks: 8000 });
const builder = new WalkmapBuilder(tsdf, { cell: CELL });
let nav = null;

const updMs = [], planMs = [], lens = [], jitter = [], jitterAbs = [], rawJitter = [], dirtyArr = [], scanArr = [];
const devMed = [], devMax = [];
let prevPos = null, prevPath = null;

/** 点到折线的最短距离（只用 x,z；航点是 [x,y,z]） */
function distToPolyline(p, path) {
  let best = Infinity;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i];
    const vx = b[0] - a[0], vz = b[2] - a[2];
    const L2 = vx * vx + vz * vz;
    let t = L2 > 1e-12 ? ((p[0] - a[0]) * vx + (p[2] - a[2]) * vz) / L2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const dx = p[0] - (a[0] + vx * t), dz = p[2] - (a[2] + vz * t);
    const d = dx * dx + dz * dz;
    if (d < best) best = d;
  }
  return Math.sqrt(best);
}
let arrivals = 0, planFails = 0, ticks = 0;
let diffCells = null;

for (let i = 0; i < frames.length; i++) {
  const o = obs[i];
  if (!o) continue;
  tsdf.integrate(o.depth, o.w, o.h, o.cam, {
    mask: o.mask, oblique: true, obliqueMin: opts.obliqueMin, stride: opts.stride,
  });

  if (i % TICK !== 0) continue;
  ticks++;
  const tU = performance.now();
  const wm = builder.update();
  updMs.push(performance.now() - tU);
  dirtyArr.push(builder.stats.dirtyBlocks);
  scanArr.push(builder.stats.lastScanMs);

  if (!nav) nav = new Navigator(wm, { wClear: Number(arg('wclear', 0.8)), replanMinMs: DT * 1000 * 0.9 });
  else nav.setMap(wm, builder.version);

  const pose = { pos: frames[i].pos, yaw: frames[i].yaw };
  const tP = performance.now();
  const r = nav.replan(pose, goal, { force: true });
  planMs.push(performance.now() - tP);
  if (!r) { planFails++; continue; }

  const cmd = nav.command(pose);
  /**
   * **路径抖动的正身**：新路和上一条路的**几何偏差**（当前路上的点到上一条路的中位/最大距离）。
   *
   * 🔴 别用"相邻两次路长差"当抖动：机器人在走，路长本来就该变；从目标点旁边过去的
   * 时候路还会"先归零再长回来"，那也不是抖。实测拿路长量，P90 能到 20%+ 全是这两种
   * 正常变化。几何偏差才是"路有没有换一条"。
   */
  if (prevPath && r.path.length > 1) {
    const ds = [];
    for (const q of r.path) ds.push(distToPolyline(q, prevPath));
    ds.sort((x, y) => x - y);
    devMed.push(ds[ds.length >> 1]);
    devMax.push(ds[ds.length - 1]);
  }
  prevPath = r.path;
  if (lens.length) {
    const a = lens[lens.length - 1], b = r.length;
    // 上一步到这一步机器人自己走了多远（米）—— 路长本来就该缩短这么多
    const prev = prevPos ? Math.hypot(pose.pos[0] - prevPos[0], pose.pos[2] - prevPos[2]) : 0;
    /**
     * 抖动的口径（三个都踩过坑，所以写死）：
     * 1. **扣掉正常前进**：机器人每步走 0.565 m，路长本来就该缩短 0.565 m。
     *    直接比 |ΔL|/L 会把"我在往前走"记成抖动（P90 24%，其实全是正常缩短）。
     * 2. **只看到点窗口之外**（`goalDist > 3 m`）：快到时路长本来就从 0.75 归零再长回来，
     *    相对量会爆(70%+)，那不是抖，是到点了。
     * 3. **只看已经建出路的阶段**（`a, b > 1.5 m`）：刚开始地图还没盖到目标，
     *    路长只会在"没路→有路"之间跳。
     */
    // 4. **开局那几拍不算**：地图还没盖到目标，路长只会在"没路→有路"之间长出来
    const warm = i > Number(arg('warmup', 10));
    const steady = warm && a > 1.5 && b > 1.5 && cmd.goalDist > 3;
    if (steady) {
      rawJitter.push(Math.abs(b - a) / Math.max(a, b));
      jitter.push(Math.abs((a - b) - prev) / Math.max(a, b));
      jitterAbs.push(Math.abs((a - b) - prev));
    }
  }
  prevPos = pose.pos;
  lens.push(r.length);
  if (cmd.arrived) arrivals++;

  // 增量 vs 全量：逐格比（floor 用 NaN-aware，walk 用相等）
  if (CHECK.includes(i)) {
    const tF = performance.now();
    const full = buildWalkmap(tsdf, { cell: CELL });
    const fullMs = performance.now() - tF;
    const n = Math.min(full.walk.length, wm.walk.length);
    let walkDiff = 0, floorDiff = 0, both = 0;
    for (let k = 0; k < n; k++) {
      if (full.walk[k] !== wm.walk[k]) walkDiff++;
      const fa = full.floor[k], fb = wm.floor[k];
      const na = fa === fa, nb = fb === fb;
      if (na && nb) { both++; if (Math.abs(fa - fb) > 1e-6) floorDiff++; } else if (na !== nb) floorDiff++;
    }
    diffCells = diffCells ?? [];
    diffCells.push({
      frame: i, cells: n,
      walkDiff, floorDiff, both,
      walkPct: +(100 * walkDiff / n).toFixed(3),
      floorPct: +(100 * floorDiff / n).toFixed(3),
      fullMs: +fullMs.toFixed(1),
      incrMs: +builder.stats.lastMs.toFixed(1),
      sameGeom: full.nx === wm.nx && full.nz === wm.nz,
    });
    if (nav) nav.setMap(wm, builder.version);   // 别让全量结果扰动增量这一路
  }
}

// ── 出图（最后一帧的地图 + 路） ───────────────────────────────────────────
{
  const wm = builder.wm;
  const img = walkmapImage(wm, { cell: CELL });
  const { rgb, w, h } = img;
  const px = (x) => Math.round((x - wm.x0) / CELL);
  const pz = (z) => Math.round((z - wm.z0) / CELL);
  const put = (x, z, r, g, b) => {
    const ix = px(x), iz = pz(z);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = ix + dx, zz = iz + dy;
      if (xx < 0 || zz < 0 || xx >= w || zz >= h) continue;
      const q = (zz * w + xx) * 3;
      rgb[q] = r; rgb[q + 1] = g; rgb[q + 2] = b;
    }
  };
  for (let i = 1; i < frames.length; i++) put(frames[i].pos[0], frames[i].pos[2], 90, 200, 255);
  put(goal[0], goal[1], 90, 255, 120);
  const S = 3;
  const big = new Uint8Array(w * S * h * S * 3);
  for (let y = 0; y < h * S; y++) {
    const sy = (y / S) | 0;
    for (let x = 0; x < w * S; x++) {
      const sx = (x / S) | 0;
      const si = (sy * w + sx) * 3, di = (y * w * S + x) * 3;
      big[di] = rgb[si]; big[di + 1] = rgb[si + 1]; big[di + 2] = rgb[si + 2];
    }
  }
  fs.mkdirSync(path.join(ROOT, 'out'), { recursive: true });
  const f = path.join(ROOT, 'out', `replay-${SCENE}-${opts.depth}-${opts.res}.png`);
  fs.writeFileSync(f, encodePNG(big, w * S, h * S, 'rgb'));
  console.log(`图 → ${path.relative(ROOT, f)}（${w * S}×${h * S}）`);
}

const pct = (arr, p) => {
  const s = arr.slice().sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null;
};
const med = (arr) => pct(arr, 0.5);
const last = lens.length ? lens[lens.length - 1] : null;
const summary = {
  scene: SCENE, depth: opts.depth, res: opts.res, cell: CELL, tick: TICK, dt: DT,
  frames: nOk, ticks,
  incremental: {
    msMed: +med(updMs).toFixed(2), msP90: +pct(updMs, 0.9).toFixed(2), msMax: +Math.max(...updMs).toFixed(1),
    dirtyMed: med(dirtyArr), dirtyMax: Math.max(...dirtyArr),
    scanMsMed: +med(scanArr).toFixed(1),
  },
  replan: {
    msMed: +med(planMs).toFixed(2), msP90: +pct(planMs, 0.9).toFixed(2), msMax: +Math.max(...planMs).toFixed(1),
    fails: planFails,
  },
  path: {
    lenMed: +med(lens).toFixed(2), lenMin: +Math.min(...lens).toFixed(2), lenMax: +Math.max(...lens).toFixed(2),
    jitterMed: jitter.length ? +(100 * med(jitter)).toFixed(1) : null,
    jitterP90: jitter.length ? +(100 * pct(jitter, 0.9)).toFixed(1) : null,
    jitterMax: jitter.length ? +(100 * Math.max(...jitter)).toFixed(1) : null,
    rawJitterMed: rawJitter.length ? +(100 * med(rawJitter)).toFixed(1) : null,
    rawJitterP90: rawJitter.length ? +(100 * pct(rawJitter, 0.9)).toFixed(1) : null,
    devMedM: devMed.length ? +med(devMed).toFixed(3) : null,
    devMedP90: devMed.length ? +pct(devMed, 0.9).toFixed(3) : null,
    devMaxMed: devMax.length ? +med(devMax).toFixed(3) : null,
    devMaxP90: devMax.length ? +pct(devMax, 0.9).toFixed(3) : null,
    jitterAbsMed: jitterAbs.length ? +med(jitterAbs).toFixed(3) : null,
    jitterAbsP90: jitterAbs.length ? +pct(jitterAbs, 0.9).toFixed(3) : null,
    steadyTicks: jitter.length,
    arrivals,
    series: lens.map((v) => +v.toFixed(2)),
  },
  incrVsFull: diffCells,
};
fs.mkdirSync(path.join(ROOT, 'out'), { recursive: true });
const outJson = path.join(ROOT, 'out', `replay-${SCENE}-${opts.depth}-${opts.res}.json`);
fs.writeFileSync(outJson, JSON.stringify(summary, null, 1));

console.log('');
console.log(`控制周期 ${ticks} 次（${DT} s/次 ≈ ${(1 / DT).toFixed(0)} Hz）· 到点 ${arrivals} 次 · 规划失败 ${planFails} 次`);
console.log(`增量更新 中位 ${summary.incremental.msMed} ms / P90 ${summary.incremental.msP90} ms / 最大 ${summary.incremental.msMax} ms`
  + `（脏块中位 ${summary.incremental.dirtyMed} 个）`);
console.log(`重规划     中位 ${summary.replan.msMed} ms / P90 ${summary.replan.msP90} ms / 最大 ${summary.replan.msMax} ms（${summary.replan.plans} 次真算）`);
console.log(`路长     中位 ${summary.path.lenMed} m（${summary.path.lenMin}~${summary.path.lenMax}）`
  + ` · 抖动 中位 ${summary.path.jitterMed}% / P90 ${summary.path.jitterP90}% / 最大 ${summary.path.jitterMax}%`
  + `（${summary.path.steadyTicks} 个稳态周期）`);
console.log(`路径抖动（新旧两条路的几何偏差） 中位 ${summary.path.devMedM} m / P90 ${summary.path.devMedP90} m`
  + ` · 最大点偏差 中位 ${summary.path.devMaxMed} m / P90 ${summary.path.devMaxP90} m`);
console.log(`  扣掉前进后 ${summary.path.jitterAbsMed} m / P90 ${summary.path.jitterAbsP90} m`
  + ` · 未扣前进量的原始 |ΔL|/L：中位 ${summary.path.rawJitterMed}% / P90 ${summary.path.rawJitterP90}%`);
if (diffCells) {
  console.log('');
  console.log('增量 vs 全量（逐格）');
  for (const d of diffCells) {
    console.log(`  第 ${String(d.frame).padStart(3)} 帧：可走格差 ${d.walkDiff}/${d.cells}（${d.walkPct}%）`
      + ` 高度差 ${d.floorDiff} 格（${d.floorPct}%）· 全量 ${d.fullMs} ms / 增量 ${d.incrMs} ms${d.sameGeom ? '' : ' ⚠️ 栅格尺寸不同'}`);
  }
}
console.log(`→ ${path.relative(ROOT, outJson)}`);
