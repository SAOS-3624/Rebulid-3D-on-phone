#!/usr/bin/env node
/**
 * mc-demo-patrol.mjs — **演示用**：让协议 bot 按我们规划出来的路线在 MC 里来回巡逻，
 * 同时把一个旁观者客户端（AI 那个窗口）摆到它身后当摄像机。
 *
 * 和 `mc-live-run.mjs` 的分工：那个是**做实验**（一次、计时、量偏差、写 json）；
 * 这个是**给人看**的（连着走很多圈、不测指标、断线重连、走完停留一会儿）。
 *
 * ## 三个为了"能看"做的决定
 *
 * 1. **路线是一整圈**：`plan(v0→v25) + plan(v25→v50)`。单段只有 2.4 秒，肉眼根本看不清。
 * 2. **来回走**：走完正向再反向走回来，中间不 tp —— tp 会让观众"人怎么瞬移了"。
 * 3. **摄像机每 350 ms 重摆一次**（身后 3.2 m、高 2.4 m、看向胸口）。
 *    固定机位只能看到一小段弯道。
 *
 * ## 用法
 *
 * ```bash
 * # 先起服 + 起 AI 客户端（--no-park 才有窗口）
 * "$N" apps/mc-now/tools/launch-ai.mjs --mc 127.0.0.1:25565 --no-park --no-subtitles
 * # 然后
 * "$N" apps/mc-now/tools/mc-demo-patrol.mjs --scene trajopen --laps 4 --follow ai --linger 15
 * ```
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadScene } from '../../../packages/visual/dataset.mjs';
import { Tsdf } from '../../../packages/visual/tsdf.js';
import { makeFront } from '../../../packages/visual/steps/front.mjs';
import { parseOpts } from '../../../packages/visual/tools/args.mjs';
import { buildWalkmap, seedWalkable } from '../../../packages/plan/walkmap.js';
import { planPath, smoothPath, clearanceField } from '../../../packages/plan/planner.mjs';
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

const SCENE = String(arg('scene', 'trajopen'));
const DIR = path.join(ROOT, 'data', SCENE);
const opts = parseOpts(process.argv);
const CELL = Number(arg('cell', 0.25));
const LAPS = Number(arg('laps', 4));
const STRIDE_M = Number(arg('stride-m', 2.5));
const FOLLOW = String(arg('follow', 'ai'));
/**
 * 摄像机视角：
 * · `fp`（默认）—— **第一人称**：把旁观者摆到机器人**眼睛的位置和朝向**，
 *   窗口里看到的就是"它眼里的画面"。这才是和重建时同一套视角。
 * · `third` —— 第三人称跟拍（身后 3.2 m）。只在"想看它整个人怎么走"时才用，
 *   和重建无关，别拿它当"机器人看到的"。
 */
const CAM = String(arg('cam', 'fp')) === 'third' ? 'third' : 'fp';
const LINGER = Number(arg('linger', 12));
const USER = String(arg('user', 'dsh'));
const [HOST, PORT] = String(arg('host', '127.0.0.1:25565')).split(':');
const RCP = Number(arg('rcon-port', 25575));
const RCPW = String(arg('rcon-pass', 'dsh-play-now-2026'));
/** 巡逻的两个端点（视角下标）：0 → 25 → 50 就是整整一圈 */
const MID = Number(arg('mid', 25));
const END = Number(arg('end', 50));

// ── 1. 规划：两段拼成一整圈 ──────────────────────────────────────────────
const scene = loadScene(DIR);
const views = scene.views();
console.log(`[1/3] 规划：${SCENE} · ${opts.depth} · res ${opts.res}`);
const front = makeFront(scene, scene, { ...opts, consensus: opts.depth === 'sgm', fill: opts.depth === 'sgm' });
const tsdf = new Tsdf({ trunc: 0.30, carve: true, zMax: opts.zmax, maxBlocks: 8000 });
for await (const o of front.observations()) {
  tsdf.integrate(o.depth, o.w, o.h, o.cam, {
    mask: o.mask, oblique: true, obliqueMin: opts.obliqueMin, stride: opts.stride,
  });
}
front.close();
const wm = buildWalkmap(tsdf, { cell: CELL });
seedWalkable(wm, views.map((v) => ({ x: v.a.pos[0], y: v.a.pos[1], z: v.a.pos[2] })));
const clear = clearanceField(wm);

const vAt = (k) => views[Math.min(k, views.length - 1)].a.pos;
const seg = (a, b) => {
  const p = planPath(wm, [a[0], a[2]], [b[0], b[2]], { wClear: 0.8, clear });
  return p ? smoothPath(wm, p.path, { step: 0.25 }) : null;
};
const s1 = seg(vAt(0), vAt(MID));
const s2 = seg(vAt(MID), vAt(END));
if (!s1 || !s2) { console.error('规划失败（某一圈不通）'); process.exit(2); }
const route = s1.concat(s2.slice(1));
let routeLen = 0;
for (let i = 1; i < route.length; i++) routeLen += Math.hypot(route[i][0] - route[i - 1][0], route[i][2] - route[i - 1][2]);
console.log(`      一圈 ${routeLen.toFixed(2)} m / ${route.length} 个点（0→${MID}→${END}）`);

// 抽稀成 goto 落点
const pick = (arr) => {
  const out = [];
  let acc = 0;
  for (let i = 1; i < arr.length; i++) {
    acc += Math.hypot(arr[i][0] - arr[i - 1][0], arr[i][2] - arr[i - 1][2]);
    if (acc >= STRIDE_M) { out.push(arr[i]); acc = 0; }
  }
  const lastP = arr[arr.length - 1];
  const q = out[out.length - 1];
  if (!q || Math.hypot(q[0] - lastP[0], q[2] - lastP[2]) > 0.3) out.push(lastP);
  return out;
};
const forward = pick(route);
const backward = pick(route.slice().reverse());
console.log(`      抽稀：正向 ${forward.length} 个落点、反向 ${backward.length} 个`);

// ── 2. RCON + 摄像机 ────────────────────────────────────────────────────
const rcon = await connectRcon({ port: RCP, password: RCPW });
const rc = async (cmd) => (await rcon.cmd(cmd)).trim();
const posOf = async (u) => {
  const t = await rc(`data get entity ${u} Pos`);
  const m = t.match(/\[([-\d.eEdDfF, ]+)\]/);
  return m ? m[1].split(',').map((v) => Number(v.replace(/[dDfF]/g, '').trim())) : null;
};
async function rotOf(u) {
  const t = await rc(`data get entity ${u} Rotation`);
  const m = t.match(/\[([-\d.eEdDfF, ]+)\]/);
  return m ? m[1].split(',').map((v) => Number(v.replace(/[dDfF]/g, '').trim())) : null;
}

/**
 * 摆摄像机。
 * `fp`：直接把旁观者放到机器人**眼睛**的位置（脚位 +1.62）并抄它的 yaw/pitch ——
 *       这样窗口里就是机器人看到的那一帧，和重建时抓帧的视角同源（都是第一人称）。
 * `third`：身后 3.2 m 俯看。
 */
async function followCam(at, prev) {
  if (!FOLLOW || !at) return;
  const r = await rotOf(USER);
  const [yaw0, pitch0] = r ?? [0, 0];
  if (CAM === 'fp') {
    await rc(`tp ${FOLLOW} ${at[0].toFixed(2)} ${(at[1] + 1.62).toFixed(2)} ${at[2].toFixed(2)} ${yaw0.toFixed(1)} ${pitch0.toFixed(1)}`);
    return;
  }
  const dx = prev ? at[0] - prev[0] : 0, dz = prev ? at[2] - prev[2] : 1;
  const L = Math.hypot(dx, dz) || 1;
  const cam = [at[0] - (dx / L) * 3.2, at[1] + 2.4, at[2] - (dz / L) * 3.2];
  const vx = at[0] - cam[0], vy = at[1] + 1.2 - cam[1], vz = at[2] - cam[2];
  const yaw = (Math.atan2(-vx, vz) * 180) / Math.PI;
  const pitch = (Math.atan2(-vy, Math.hypot(vx, vz)) * 180) / Math.PI;
  await rc(`tp ${FOLLOW} ${cam[0].toFixed(2)} ${cam[1].toFixed(2)} ${cam[2].toFixed(2)} ${yaw.toFixed(1)} ${pitch.toFixed(1)}`);
}
// 旁观者：第一人称时它就是个"眼睛"，不吃伤害、不碰撞、不挡路
await rc(`gamemode spectator ${FOLLOW}`);
await rc(`gamemode creative ${USER}`);
await rc('time set day');
await rc('weather clear');
await rc('gamerule sendCommandFeedback false');

// ── 3. bot 连上，来回巡逻 ────────────────────────────────────────────────
console.log(`[2/3] 连服 ${HOST}:${PORT}（${USER}）`);
const driver = createDriver({ live: true, host: HOST, port: Number(PORT), username: USER, auth: 'offline' });
await driver.init({});
await rc(`tp ${USER} ${route[0][0].toFixed(2)} ${route[0][1].toFixed(2)} ${route[0][2].toFixed(2)}`);
await new Promise((r) => setTimeout(r, 800));
console.log(`[3/3] 巡逻 ${LAPS} 圈（来回走，中间不 tp）· 摄像机 ${CAM === 'fp' ? '第一人称（机器人眼睛）' : '第三人称跟拍'}`);
await rc('say 自动寻路演示：dsh 会沿着重建出来的路走一圈再走回来');

let prev = await posOf(USER);
let sampling = true;
const camLoop = (async () => {
  while (sampling) {
    const q = await posOf(USER);
    if (q) { try { await followCam(q, prev); } catch { /* 摄像机掉了不影响走路 */ } prev = q; }
    await new Promise((r) => setTimeout(r, CAM === 'fp' ? 100 : 350));
  }
})();

let ok = 0, fail = 0;
for (let lap = 0; lap < LAPS; lap++) {
  const seq = lap % 2 === 0 ? forward : backward;
  const dir = lap % 2 === 0 ? '→' : '←';
  for (let i = 0; i < seq.length; i++) {
    const [x, y, z] = seq[i];
    const r = await driver.run('goto', { x, y, z }, { timeoutMs: 30000 });
    if (r.ok) ok++; else { fail++; console.log(`      第 ${lap + 1} 圈 ${dir} 第 ${i + 1} 个落点失败：${r.detail || r.reason}`); }
  }
  console.log(`      第 ${lap + 1}/${LAPS} 圈完成（${dir} ${seq.length} 个落点）`);
}
sampling = false;
await camLoop;
console.log(`巡逻结束：${ok} 个落点到达、${fail} 个失败`);

if (LINGER > 0) {
  console.log(`      停留 ${LINGER}s 给摄像机收尾`);
  await new Promise((r) => setTimeout(r, LINGER * 1000));
}
await driver.dispose?.();
rcon.close();
fs.writeFileSync(path.join(ROOT, 'out', 'mc-demo-last.json'), JSON.stringify({
  scene: SCENE, laps: LAPS, routeLenM: +routeLen.toFixed(2), ok, fail,
  at: new Date().toISOString(),
}, null, 1));
