#!/usr/bin/env node
/**
 * mc-live-run.mjs — **接 MC 的实跑实验**：把离线规划出来的航点真的走进游戏里。
 *
 * ## 它测什么（和 `mc-plan-precheck.mjs` 的分工）
 *
 * `mc-plan-precheck` 离线回答"路对不对"（真值方块上逐步验）；
 * 这里回答"**真的能不能走完**"：连服 → tp 到起点 → 按我们的航点一段段 `goto`
 * → 量每段的耗时/成败 → 和"一次性 goto 到终点"（MC 自己的规划）对比。
 *
 * ## 三条设计
 *
 * 1. **航点要抽稀**。离线路径是 0.25 m 一个点（37 个），一个点一次 `goto` 既慢又蠢；
 *    按弧长每 `--stride-m`（默认 2 m）取一个，最后一定补上终点。
 * 2. **每段都量**。`goto` 自己会说"到达/走不到"，我们还要用 RCON 读真实坐标 ——
 *    它说到了不算，`/data get entity` 说到了才算。
 * 3. **两条腿都跑**：A = 我们的航点链，B = 直接 goto 终点（MC 原生规划）。
 *    只跑 A 分不清"我们的路好"还是"MC 的寻路本来就强"。
 *
 * ## 用法
 *
 * ```bash
 * "$N" apps/mc-now/tools/mc-live-run.mjs --scene trajopen --depth gt --res 320 --cell 0.25 \
 *     --host 127.0.0.1:25565 --user dsh --stride-m 2
 * ```
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

import { loadScene } from '../../../packages/visual/dataset.mjs';
import { Tsdf } from '../../../packages/visual/tsdf.js';
import { makeFront } from '../../../packages/visual/steps/front.mjs';
import { parseOpts } from '../../../packages/visual/tools/args.mjs';
import { buildWalkmap, seedWalkable } from '../../../packages/plan/walkmap.js';
import { planPath, smoothPath, toWaypoints, clearanceField } from '../../../packages/plan/planner.mjs';
import { connectRcon } from '../rcon.js';
import { createDriver } from '../drivers/mineflayer/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const DP = (ROOT, process.env.DSH_PY || 'D:/asr-local/.venv/Scripts/python.exe');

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
const STRIDE_M = Number(arg('stride-m', 2));
const [HOST, PORT] = String(arg('host', '127.0.0.1:25565')).split(':');
const USER = String(arg('user', 'dsh'));
const RC = {
  port: Number(arg('rcon-port', 25575)),
  password: String(arg('rcon-pass', 'dsh-play-now-2026')),
};
const ONLY = String(arg('only', 'ab'));     // a=我们的航点链 b=一次性 goto to=只 tp
/**
 * `--follow <用户名>`：让那个玩家（通常是旁观者模式的 AI 客户端）**当跟拍摄像机** ——
 * 每 350 ms 把它 tp 到机器人身后 3 m、高 2.5 m，并让它看向机器人。
 *
 * 为什么用"跟拍"而不是固定机位：路线是弯的，固定机位只能看到一小段；
 * 而且 tp 一个旁观者不会影响被拍的人（不碰撞、不挡视线）。
 */
const FOLLOW = String(arg('follow', ''));

// ── 1. 离线出计划（和 precheck 同一套） ──────────────────────────────────
const scene = loadScene(DIR);
const views = scene.views();
console.log(`[1/4] 计划：${SCENE} · ${opts.depth} · res ${opts.res} · 格 ${CELL} m`);
const front = makeFront(scene, scene, { ...opts, consensus: opts.depth === 'sgm', fill: opts.depth === 'sgm' });
const tsdf = new Tsdf({ trunc: 0.30, carve: true, zMax: opts.zmax, maxBlocks: 8000 });
for await (const o of front.observations()) {
  tsdf.integrate(o.depth, o.w, o.h, o.cam, {
    mask: o.mask, oblique: true, obliqueMin: opts.obliqueMin, stride: opts.stride,
  });
}
front.close();
const wm = buildWalkmap(tsdf, { cell: CELL });
seedWalkable(wm, views.map((v) => ({ x: v.a.pos[0], y: v.a.pos[1], z: v.a.pos[2] })), { maxStepUp: STEP_UP });
const s0 = views[0].a.pos;
const gsrc = views[Math.min(GOAL_FRAME, views.length - 1)];
const GOAL_XZ = arg('goal', null);
/** 终点（`[x,z]`）：默认第 `--goal-frame` 帧站的位置，`--goal x,z` 可以手动指定 */
const goalXZ = GOAL_XZ && GOAL_XZ !== true
  ? String(GOAL_XZ).split(',').map(Number)
  : [gsrc.a.pos[0], gsrc.a.pos[2]];
const clear = clearanceField(wm);
const plan = planPath(wm, [s0[0], s0[2]], goalXZ, { wClear: 0.8, clear, maxStepUp: STEP_UP });
if (!plan) { console.error('离线规划无路'); process.exit(2); }
const smooth = smoothPath(wm, plan.path, { step: 0.25 });
const wp = toWaypoints(smooth);
const gLast = smooth[smooth.length - 1];
const goalPt = [gLast[0], gLast[1], gLast[2]];      // 终点腿用**我们路上最后那个点**
console.log(`      我们的路 ${wp.length} m / ${smooth.length} 航点；终点腿 ${goalPt.map((v) => v.toFixed(2)).join(', ')}`);

// 按弧长抽稀（最后一定补终点）
const picked = [];
let acc = 0;
for (let i = 0; i < smooth.length; i++) {
  if (i === 0) { acc = 0; continue; }
  const a = smooth[i - 1], b = smooth[i];
  acc += Math.hypot(b[0] - a[0], b[2] - a[2]);
  if (acc >= STRIDE_M) { picked.push(b); acc = 0; }
}
if (picked.length && (smooth.length - 1) !== smooth.indexOf(picked[picked.length - 1])) picked.push(smooth[smooth.length - 1]);
if (!picked.length) picked.push(smooth[smooth.length - 1]);
console.log(`      抽稀到 ${picked.length} 个 goto 目标（每 ${STRIDE_M} m 一个）`);

// ── 2. RCON ─────────────────────────────────────────────────────────────
console.log(`[2/4] RCON 127.0.0.1:${RC.port}`);
const rcon = await connectRcon({ port: RC.port, password: RC.password });
const rc = async (cmd) => (await rcon.cmd(cmd)).trim();
const pos = async () => {
  const t = await rc(`data get entity ${USER} Pos`);
  // 🔴 值是 `[1.5d, 64.0d, -3.2d]` —— 带 **d 后缀**。字符类里漏掉 d 就整个匹配失败，
  //    表现是"坐标读不到"（第一次跑就是这样，所有偏差都是 ?）。
  const m = t.match(/\[([-\d.eEdDfF, ]+)\]/);
  if (!m) return null;
  return m[1].split(',').map((v) => Number(v.replace(/[dDfF]/g, '').trim()));
};
/** 世界和抓帧时是不是同一个（抽 24 个表面方块验：自己实心、上面空气） */
async function worldMatches() {
  /**
   * 抽验**计划路径上的脚位**（而不是随便抽 world.json 里的方块）：这才是我们真正
   * 要确认的事 ——"离线看到的这块地，服务器上还是不是能站"。
   * `world.json` 里既有地表也有地下几层，随机抽到地下的方块当然上面也是实心，
   * 那样验出来全是"不匹配"（第一次跑就是这么误判的）。
   */
  let ok = 0, bad = 0;
  const step = Math.max(1, Math.floor(smooth.length / 12));
  for (let i = 0; i < smooth.length; i += step) {
    const p = smooth[i];
    const fx = Math.floor(p[0]), fz = Math.floor(p[2]), fy = Math.round(p[1]);
    const feet = await rc(`execute if block ${fx} ${fy} ${fz} minecraft:air`);
    const head = await rc(`execute if block ${fx} ${fy + 1} ${fz} minecraft:air`);
    const under = await rc(`execute if block ${fx} ${fy - 1} ${fz} minecraft:air`);
    // 🔴 用 `execute if block ... air` 的 "Test passed/failed"，不要 `run say`：
    //    `/say` 是广播，**不回** RCON（实测空串），会把一切都判成"不是空气"。
    const good = feet.includes('passed') && head.includes('passed') && !under.includes('passed');
    if (good) ok++; else { bad++; if (bad <= 3) console.log(`      ✗ (${fx},${fy},${fz}) 脚/头/下 = ${feet.includes('passed')}/${head.includes('passed')}/${under.includes('passed')}`); }
  }
  return { ok, bad };
}
console.log(`[3/4] 世界一致性抽查`);
const wm2 = await worldMatches();
console.log(`      计划路径脚位抽检 ${wm2.ok} 对 / ${wm2.bad} 不对`);
if (wm2.bad > 2) console.log(`      ⚠️ 世界和抓帧时可能不一样了（${wm2.bad} 处脚位站不住），结论要打折`);

await rc('gamerule logAdminCommands false');
await rc('gamerule sendCommandFeedback false');
await rc('gamemode creative ' + USER);
await rc('time set day');
await rc('weather clear');

// ── 3. 连 bot ───────────────────────────────────────────────────────────
console.log(`[4/4] 连服 ${HOST}:${PORT}（user ${USER}）`);
const driver = createDriver({
  live: true, host: HOST, port: Number(PORT), username: USER, auth: 'offline',
});
// 🔴 必须先 `init()`：它负责 spawn sidecar → hello → connect。少了这一步
//    `run()` 只会看到 `connected=false`，报"还没连上服务器"（第一次跑就踩了）。
try {
  await driver.init({});
} catch (e) {
  console.error(`      init 失败：${e.message}`);
  process.exit(5);
}
const warm = await driver.run('wait', { sec: 0.5 }, { timeoutMs: 20000 });
console.log(`      wait → ${warm.ok ? 'ok' : `${warm.reason}: ${warm.detail}`}`);
const list = await rc('list');
console.log(`      /list → ${list.replace(/\n/g, ' | ')}`);

/** 点到折线的最短水平距离 */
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

/** 把 `FOLLOW` 那个玩家摆到机器人身后当摄像机（yaw/pitch 用 MC 口径） */
async function followCam(at, prev) {
  if (!FOLLOW || !at) return;
  const dx = prev ? at[0] - prev[0] : 0, dz = prev ? at[2] - prev[2] : 1;
  const L = Math.hypot(dx, dz) || 1;
  const hx = dx / L, hz = dz / L;
  const cam = [at[0] - hx * 3.2, at[1] + 2.4, at[2] - hz * 3.2];
  // 看向机器人胸口（脚位 +1.2）
  const vx = at[0] - cam[0], vy = (at[1] + 1.2) - cam[1], vz = at[2] - cam[2];
  const yaw = (Math.atan2(-vx, vz) * 180) / Math.PI;
  const pitch = (Math.atan2(-vy, Math.hypot(vx, vz)) * 180) / Math.PI;
  await rc(`tp ${FOLLOW} ${cam[0].toFixed(2)} ${cam[1].toFixed(2)} ${cam[2].toFixed(2)} ${yaw.toFixed(1)} ${pitch.toFixed(1)}`);
}

/** tp 到脚位并回读确认 */
async function tpTo(p) {
  await rc(`tp ${USER} ${p[0].toFixed(3)} ${p[1].toFixed(3)} ${p[2].toFixed(3)}`);
  await new Promise((r) => setTimeout(r, 700));
  return pos();
}

const legs = [];
let traveled = 0, lastPos = null;
let traceLenM = null, devActual = null;
const t0 = Date.now();

if (ONLY.includes('a')) {
  console.log('');
  console.log('══ A：按我们的航点一段段 goto ══');
  const land = await tpTo([s0[0], s0[1] - 1.62 + 0.0, s0[2]]);
  console.log(`      起点 tp → 实际脚位 ${land ? land.map((v) => v.toFixed(2)).join(', ') : '读不到'}`);
  if (FOLLOW && land) await followCam(land, null);
  /**
   * 🔴 **机器人真的走了哪条线**必须量，不然"A 段全部到达"会掩盖"它根本没按我们的路走"。
   * 每 120 ms 用 RCON 读一次坐标（goto 期间没有别的 RCON 命令，不会互相打断）。
   */
  const trace = [];
  let sampling = true;
  const sampler = (async () => {
    let prev = null;
    while (sampling) {
      const q = await pos();
      if (q) {
        trace.push(q);
        if (FOLLOW) { try { await followCam(q, prev); } catch { /* 摄像机掉了不影响主实验 */ } }
        prev = q;
      }
      await new Promise((r2) => setTimeout(r2, FOLLOW ? 350 : 120));
    }
  })();

  for (let i = 0; i < picked.length; i++) {
    const [x, y, z] = picked[i];
    const t = Date.now();
    const r = await driver.run('goto', { x, y, z }, { timeoutMs: 45000 });
    const ms = Date.now() - t;
    const at = await pos();
    const err = at ? Math.hypot(at[0] - x, at[1] - y, at[2] - z) : null;
    if (at && lastPos) traveled += Math.hypot(at[0] - lastPos[0], at[1] - lastPos[1], at[2] - lastPos[2]);
    if (at) lastPos = at;
    legs.push({ kind: 'chain', i, to: [x, y, z], ok: r.ok, ms, detail: r.detail, err: err === null ? null : +err.toFixed(2), at });
    console.log(`      #${String(i + 1).padStart(2)} → (${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)})`
      + `  ${r.ok ? '✓' : '✗ ' + (r.detail || r.reason)}  ${ms} ms  实测偏 ${err === null ? '?' : err.toFixed(2)} 格`);
    if (!r.ok) break;
  }
  sampling = false;
  await sampler;
  // 实际轨迹 vs 计划路线
  let traceLen = 0;
  for (let i = 1; i < trace.length; i++) {
    traceLen += Math.hypot(trace[i][0] - trace[i - 1][0], trace[i][1] - trace[i - 1][1], trace[i][2] - trace[i - 1][2]);
  }
  const devs = trace.map((q) => distToPolylineXZ([q[0], q[1], q[2]], smooth)).sort((a, b) => a - b);
  const dvMed = devs.length ? devs[devs.length >> 1] : null;
  const dvMax = devs.length ? devs[devs.length - 1] : null;
  console.log(`      实际轨迹：${trace.length} 个采样 / ${traceLen.toFixed(2)} m`
    + ` · 偏离计划路线 中位 ${dvMed === null ? '?' : dvMed.toFixed(2)} m / 最大 ${dvMax === null ? '?' : dvMax.toFixed(2)} m`);
  traceLenM = +traceLen.toFixed(2);
  devActual = { med: dvMed === null ? null : +dvMed.toFixed(2), max: dvMax === null ? null : +dvMax.toFixed(2) };
}

if (ONLY.includes('b')) {
  console.log('');
  console.log('══ B：一次性 goto 终点（MC 自己的规划） ══');
  const land = await tpTo([s0[0], s0[1] - 1.62, s0[2]]);
  console.log(`      起点 tp → 实际脚位 ${land ? land.map((v) => v.toFixed(2)).join(', ') : '读不到'}`);
  const t = Date.now();
  const r = await driver.run('goto', { x: goalPt[0], y: goalPt[1], z: goalPt[2] }, { timeoutMs: 60000 });
  const ms = Date.now() - t;
  const at = await pos();
  const err = at ? Math.hypot(at[0] - goalPt[0], at[1] - goalPt[1], at[2] - goalPt[2]) : null;
  legs.push({ kind: 'native', ok: r.ok, ms, detail: r.detail, err: err === null ? null : +err.toFixed(2) });
  console.log(`      → ${r.ok ? '✓' : '✗ ' + (r.detail || r.reason)}  ${ms} ms  实测偏 ${err === null ? '?' : err.toFixed(2)} 格`);
}

const totalMs = Date.now() - t0;
await driver.dispose?.();
rcon.close();

// ── 汇总 ────────────────────────────────────────────────────────────────
const chain = legs.filter((l) => l.kind === 'chain');
const native = legs.find((l) => l.kind === 'native');
const sum = {
  scene: SCENE, depth: opts.depth, res: opts.res, cell: CELL,
  plan: { lengthM: wp.length, waypoints: wp.steps, gotoTargets: picked.length },
  world: wm2,
  chain: chain.length ? {
    legs: chain.length, ok: chain.every((l) => l.ok),
    ms: chain.reduce((a, b) => a + b.ms, 0),
    lastErr: chain[chain.length - 1].err,
    traveledM: +traveled.toFixed(2),
    traceLenM, actualDeviation: devActual,
  } : null,
  native: native ? { ok: native.ok, ms: native.ms, err: native.err } : null,
  totalMs,
  legs,
};
fs.mkdirSync(path.join(ROOT, 'out'), { recursive: true });
const out = path.join(ROOT, 'out', `mc-live-${SCENE}-${opts.depth}-${opts.res}.json`);
fs.writeFileSync(out, JSON.stringify(sum, null, 1));

console.log('');
console.log('════ 实跑结果 ════');
if (sum.chain) {
  console.log(`A 航点链：${sum.chain.legs} 段 ${sum.chain.ok ? '全部到达 ✓' : '中途失败 ✗'}`
    + ` · 合计 ${(sum.chain.ms / 1000).toFixed(1)} s · 实走 ${sum.chain.traveledM} m`
    + `（计划 ${wp.length} m）· 终点偏差 ${sum.chain.lastErr} 格`);
  if (sum.chain.actualDeviation) {
    console.log(`  实际轨迹 ${sum.chain.traceLenM} m · 偏离我们的路线 中位 ${sum.chain.actualDeviation.med} m / 最大 ${sum.chain.actualDeviation.max} m`);
  }
}
if (sum.native) {
  console.log(`B 一次性 goto：${sum.native.ok ? '✓' : '✗'} · ${(sum.native.ms / 1000).toFixed(1)} s · 终点偏差 ${sum.native.err} 格`);
}
console.log(`→ ${path.relative(ROOT, out)}`);
void DP;
