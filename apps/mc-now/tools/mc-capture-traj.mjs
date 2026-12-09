#!/usr/bin/env node
/**
 * mc-capture-traj.mjs — 抓**连续轨迹**（≥100 个位姿的闭环），这是「尺子」的数据来源。
 *
 * ## 为什么要有它（和 `mc-capture-natural.mjs` 的分工）
 *
 * `mc-capture-natural` 抓的是 **20 个互不相干的眼位**，撒在 36×36 m 上。
 * 它能回答"这一帧重建得准不准"，**回答不了**下面三个问题 —— 而这三个才是
 * 真机上最先坏掉的：
 *
 * 1. **漂移**：位姿是估出来的，误差沿轨迹累积。互不相干的眼位没有"沿"。
 * 2. **回环闭合**：走一圈回到原地，地图/位姿能不能对上。
 * 3. **同一块地方两次重建的互差**：同一面墙被两趟看到，两次结果差多少。
 *
 * 所以这里抓的是**一条真走出来的闭环**：圆环走两圈 + 最后精确回到起点那一帧。
 *   · 第 1 圈 = pass A，第 2 圈 = pass B，同一批几何被看两遍（互差可测）；
 *   · 末帧是**起点的精确复现**（同一 pos/yaw/pitch）→ 回环闭合误差可测；
 *   · 相邻位姿只差 0.5 m，朝向沿切线 → 可以跑真 VO（尺度来自双目，不用单目猜）。
 *
 * ## 三个硬约定（都踩过）
 *
 * 1. **`/tp` 会把整数 x/z 吸到格心 +0.5**（y 不吸）⇒ 基线静默减半。用 `noSnap()`。
 * 2. **区块要预热**：tp 完立刻抓 = 整屏天空。抓之前先看底部天空占比。
 * 3. **yaw 是度、`f = (h/2)/tan(vfov/2)`**，内参按**实际抓到的帧**算。
 *
 * ## 用法
 *
 * ```bash
 * # 先看会走成什么样（不动游戏）
 * node apps/mc-now/tools/mc-capture-traj.mjs --scene trajopen --ox -654 --oz 154 --dry
 *
 * # 真抓（服务端 + 渲染客户端都要在跑）
 * node apps/mc-now/tools/mc-capture-traj.mjs --scene trajopen --ox -654 --oz 154
 *
 * # 真值（离线）
 * node apps/mc-now/tools/gt-natural.mjs --scene trajopen
 * ```
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { connectRcon } from '../rcon.js';
import { grabFrame, camInfo, pressClientKey, reparkClient, closeCapture, sleep } from '../../../packages/core/shot.js';
import { encodePNG } from '../../../packages/visual/png.mjs';
import { lumaOf } from '../../../packages/visual/pngread.mjs';
import { naturalScene, standable } from '../world/natural.mjs';
import { EYE_H, isSolid } from '../world/mcroom.mjs';
import { basisOf } from '../../../packages/visual/scene/depth.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]);
  return acc;
}, []));

const SCENE = args.scene ?? 'trajopen';
const USER = args.user ?? 'dsh';
const RCON_PORT = Number(args.rcon ?? 25575);
const RCON_PASS = args.pass ?? 'dsh-play-now-2026';
const REGION = args.region ?? 'D:/Minecraft/server/world/region';
const OX = Number(args.ox ?? -654);
const OZ = Number(args.oz ?? 154);
const RADIUS = Number(args.radius ?? 4.0);
const PER_LAP = Number(args.perlap ?? 50);
const LAPS = Number(args.laps ?? 2);
/**
 * 🔴 **MC 的 pitch 是"低头为正"**（`/tp` 和 `Rotation` 都是这个口径：
 * 90 = 正下，−90 = 正上）。这一条踩过一次：第一版写 `-12` 以为是"低头 12°"，
 * 实际是**抬头 12°** —— 抓出来的帧 70% 是天空，真值有几何的像素只有 30%，
 * 而且 VO 的平移方向在相机系里带了 0.117 m 的竖直分量，整条链都在解一个歪的几何。
 * 12° = 低头看地面（眼高 1.62 m，地面大约在画面下半）。
 */
const PITCH = Number(args.pitch ?? 12);
const SIDE = Number(args.side ?? 0.5);
const SHORT = Number(args.short ?? 0.16);
const SIDES = String(args.sides ?? 'abc').split('');
const SETTLE_MS = Number(args.settle ?? 520);
const VFOV = Number(args.vfov ?? 70);
const BACKEND = args.backend ?? 'window';
const DRY = !!args.dry;
const WATER = args.water !== '0';
const OUT_DIR = path.join(ROOT, 'data', SCENE);
const PROBE_RADIUS = Number(args.probe ?? 16);

const r3 = (v) => Math.round(v * 1000) / 1000;
const noSnap = (v) => (Number.isInteger(v) ? v + 0.0013 : v);

// ── 1. 离线读地形 ────────────────────────────────────────────────────────
console.log(`读地形（离线）：${REGION}  区域 ${OX}±${PROBE_RADIUS} / ${OZ}±${PROBE_RADIUS}`);
const sc = naturalScene(REGION, { ox: OX, oz: OZ, radius: PROBE_RADIUS, water: WATER });
console.log(`  表面方块 ${sc.stats.surface}  耗时 ${sc.stats.ms} ms`);
if (sc.stats.missingChunks.length) console.log(`  ⚠️ 缺 ${sc.stats.missingChunks.length} 个 chunk`);

/**
 * 🔴 参考地面高度 = 理想圆周上各地表高度的**中位**。
 *
 * 不加这条约束时，`placeAt` 会在圆周正好压到一个洞口的地方找到"站得住的洞穴地板"
 * （实测 -650,150 那列地表是 -16，比周围低 88 格）—— 闭环会突然掉进洞里再爬上来，
 * 那条轨迹既不像机器人走的，SGM 也会因为整屏换景而全废。
 */
let REF_G = null;
const MAXDY = Number(args.maxdy ?? 4);

/** 每列最高实心 y（地表）。 */
const topOf = new Map();
for (const k of sc.solid.keys()) {
  const [x, y, z] = k.split(',').map(Number);
  const ck = x * 100000 + z;
  const cur = topOf.get(ck);
  if (cur === undefined || y > cur) topOf.set(ck, y);
}
const groundTop = (x, z) => topOf.get(Math.floor(x) * 100000 + Math.floor(z));

{
  const gs = [];
  for (let k = 0; k < PER_LAP * 8; k++) {
    const a = (2 * Math.PI * k) / (PER_LAP * 8);
    const g = groundTop(OX + Math.cos(a) * RADIUS, OZ + Math.sin(a) * RADIUS);
    if (g !== undefined) gs.push(g);
  }
  gs.sort((a, b) => a - b);
  REF_G = gs.length ? gs[gs.length >> 1] : 0;
  console.log(`  参考地面 y = ${REF_G}（理想圆周 ${gs.length} 列的中位；容差 ±${MAXDY}）`);
}

/**
 * 在理想圆周附近找一个**站得住**的点。
 *
 * 为什么不能只用理想圆：自然地形不是平的，圆上总会有几列是树干/斜坡/水。
 * 逐点沿半径方向微调（±1.6 m，步长 0.2）直到站得住 —— 这是"选点在用地图先验"，
 * 和 `naturalViews` 的纪律一样：**只用来别把相机放进石头里**，不参与位姿/深度。
 */
function placeAt(angle) {
  const ca = Math.cos(angle), sa = Math.sin(angle);
  let best = null;
  for (let dr = 0; dr <= 1.6; dr += 0.2) {
    for (const s of dr === 0 ? [0] : [-1, 1]) {
      const r = RADIUS + s * dr;
      const x = OX + ca * r, z = OZ + sa * r;
      const g = groundTop(x, z);
      if (g === undefined || Math.abs(g - REF_G) > MAXDY) continue;
      const eye = [x, g + 1 + EYE_H, z];
      if (!standable(sc.solid, eye)) continue;
      const score = dr;                       // 越接近理想圆越好
      if (!best || score < best.score) best = { eye, score, r, ground: g };
      if (dr === 0) break;
    }
    if (best && best.score === 0) break;
  }
  return best;
}

// ── 2. 生成闭环 ─────────────────────────────────────────────────────────
/** 位姿 = {pos:[x,y,z], yaw, pitch, tag}，tag 标明它属于哪一圈 / 是不是回环帧。 */
const poses = [];
const nTotal = PER_LAP * LAPS;
for (let i = 0; i < nTotal; i++) {
  const lap = Math.floor(i / PER_LAP);
  const j = i % PER_LAP;
  const a = (2 * Math.PI * j) / PER_LAP;
  const pl = placeAt(a);
  if (!pl) { console.error(`第 ${i} 个位姿（角度 ${(a * 180 / Math.PI).toFixed(0)}°）附近站不住`); process.exit(3); }
  // 朝向 = 切线（沿运动方向）。fwd = (-sin yaw, 0, cos yaw) ⇒ yaw = atan2(-dx, dz)
  const dx = -Math.sin(a), dz = Math.cos(a);
  const yaw = (Math.atan2(-dx, dz) * 180) / Math.PI;
  poses.push({ eye: pl.eye, yaw, pitch: PITCH, tag: `lap${lap + 1}`, ground: pl.ground, r: pl.r });
}
// 回环帧：**精确复现第 0 个位姿**（同一 pos/yaw/pitch），这样闭合误差才有定义
poses.push({ ...poses[0], tag: 'loop' });
// 快速试跑：只抓前 N 个位姿（`--maxpose`），用来验通路，不要用来报数字
const MAXPOSE = Number(args.maxpose ?? 0);
if (MAXPOSE > 0) poses.length = Math.min(poses.length, MAXPOSE);

// 相邻间距（诊断用：太大说明地形把圆挤变形了）
const steps = poses.slice(1, -1).map((p, i) => Math.hypot(p.eye[0] - poses[i].eye[0], p.eye[2] - poses[i].eye[2]));
const stepSorted = [...steps].sort((a, b) => a - b);
console.log(`闭环：${LAPS} 圈 × ${PER_LAP} 位姿 + 1 回环帧 = ${poses.length} 个位姿`
  + `（间距 中位 ${(stepSorted[stepSorted.length >> 1] ?? 0).toFixed(2)} m / 最小 ${(stepSorted[0] ?? 0).toFixed(2)} / 最大 ${(stepSorted[stepSorted.length - 1] ?? 0).toFixed(2)}）`);
const flat = poses.slice(0, -1).map((p) => p.ground);
console.log(`  地面高度 ${Math.min(...flat)} ~ ${Math.max(...flat)}（落差 ${Math.max(...flat) - Math.min(...flat)} 格）`);

// 双目几何：a 在基准，b/c 沿相机 right 偏移
let badBase = 0;
for (const p of poses) {
  const { right } = basisOf(p.yaw, p.pitch);
  p.pos = {
    a: p.eye,
    b: [p.eye[0] + right[0] * SIDE, p.eye[1] + right[1] * SIDE, p.eye[2] + right[2] * SIDE],
    c: [p.eye[0] + right[0] * SHORT, p.eye[1] + right[1] * SHORT, p.eye[2] + right[2] * SHORT],
  };
  p.free = {};
  for (const s of ['a', 'b', 'c']) {
    const e = p.pos[s];
    p.free[s] = !isSolid(sc.solid, e[0], e[1], e[2]) && !isSolid(sc.solid, e[0], e[1] - 1.5, e[2]);
    if (!p.free[s]) badBase++;
  }
}

if (DRY) {
  // ASCII 俯视图：看闭环落在哪儿（`#` 实心 / `.` 地面 / `O` 眼位 / `X` 眼位放不下基线）
  const S = 1.0;
  const W = Math.ceil((PROBE_RADIUS * 2) / S) + 1;
  const grid = Array.from({ length: W }, () => Array(W).fill(' '));
  for (let iz = 0; iz < W; iz++) {
    for (let ix = 0; ix < W; ix++) {
      const x = OX - PROBE_RADIUS + ix * S, z = OZ - PROBE_RADIUS + iz * S;
      const g = groundTop(x, z);
      grid[iz][ix] = g === undefined ? ' ' : '.';
    }
  }
  for (const [i, p] of poses.entries()) {
    const ix = Math.round((p.eye[0] - (OX - PROBE_RADIUS)) / S);
    const iz = Math.round((p.eye[2] - (OZ - PROBE_RADIUS)) / S);
    if (ix < 0 || iz < 0 || ix >= W || iz >= W) continue;
    const okBase = p.free.a && p.free.b && p.free.c;
    grid[iz][ix] = i === poses.length - 1 ? '@' : (okBase ? 'O' : 'X');
  }
  for (const row of grid) console.log('  ' + row.join(''));
  console.log(`\n  眼位/基线放不下：${badBase} 个（共 ${poses.length * 3} 个相机位）`);
  for (const [i, p] of poses.entries()) {
    if (i % 10 === 0 || i === poses.length - 1) {
      console.log(`  ${String(i).padStart(3, '0')} (${p.eye[0].toFixed(2)}, ${p.eye[2].toFixed(2)}) y ${p.eye[1].toFixed(2)} yaw ${p.yaw.toFixed(1).padStart(6)}  ${p.tag}`);
    }
  }
  process.exit(0);
}

// ── 3. 抓帧 ──────────────────────────────────────────────────────────────
if (camInfo().alive !== true) {
  console.error('渲染客户端没在跑：先 node apps/mc-now/tools/launch-ai.mjs --mc 127.0.0.1:25565 --no-park');
  process.exit(2);
}

const rcon = await connectRcon({ port: RCON_PORT, password: RCON_PASS, timeoutMs: 10000 });
const cmd = async (c, quiet = true) => {
  const r = await rcon.cmd(c);
  if (!quiet) console.log(`  ${c} → ${String(r).slice(0, 80)}`);
  return String(r);
};

const PARK = args.park !== '0';
if (!PARK) console.log('不主动挪窗口（--park 0）');
else if (reparkClient()) console.log('窗口已复位');
else console.log('⚠️ 复位窗口失败');
await sleep(400);

console.log('准备世界…');
await cmd(`forceload add ${Math.floor(OX - PROBE_RADIUS)} ${Math.floor(OZ - PROBE_RADIUS)} ${Math.ceil(OX + PROBE_RADIUS)} ${Math.ceil(OZ + PROBE_RADIUS)}`);
for (const g of ['send_command_feedback false', 'advance_time false', 'advance_weather false',
  'spawn_mobs false', 'doFireTick false', 'random_tick_speed 0']) await cmd(`gamerule ${g}`);
await cmd('time set noon');
await cmd('weather clear');
await cmd(`gamemode spectator ${USER}`);

/** 底部 20% 里"像天空"的像素占比（区块没下发时是整屏天空）。 */
function skyFraction(f) {
  const { width: w, height: h, buf } = f;
  let sky = 0, n = 0;
  for (let y = Math.floor(h * 0.8); y < h; y += 2) {
    for (let x = 0; x < w; x += 4) {
      const i = (y * w + x) * 3;
      const r = buf[i], g = buf[i + 1], b = buf[i + 2];
      n++;
      if (b > r + 24 && b > 120) sky++;
    }
  }
  return n ? sky / n : 1;
}

// 预热：先站到起点把区块拉下来
{
  const p0 = poses[0];
  await cmd(`tp ${USER} ${r3(noSnap(p0.eye[0]))} ${r3(p0.eye[1] - EYE_H)} ${r3(noSnap(p0.eye[2]))} ${r3(p0.yaw)} ${r3(p0.pitch)}`);
  let warm = 0;
  for (let i = 0; i < 40; i++) {
    await sleep(300); warm += 300;
    const f = await grabFrame({ backend: BACKEND });
    if (f && skyFraction(f) < 0.6) break;
  }
  console.log(`区块预热 ${(warm / 1000).toFixed(1)} s`);
}

// HUD（F1 是开关，盲按会把 HUD 打开）
const lum = (rgb, w, x, y) => {
  const i = (y * w + x) * 3;
  return (77 * rgb[i] + 150 * rgb[i + 1] + 29 * rgb[i + 2]) >> 8;
};
function centerPlus(f) {
  const { width: w, height: h, buf } = f;
  const cx = w >> 1, cy = h >> 1;
  const arm = Math.min(lum(buf, w, cx - 1, cy), lum(buf, w, cx + 1, cy), lum(buf, w, cx, cy - 1), lum(buf, w, cx, cy + 1));
  const diag = Math.max(lum(buf, w, cx - 3, cy - 3), lum(buf, w, cx + 3, cy - 3), lum(buf, w, cx - 3, cy + 3), lum(buf, w, cx + 3, cy + 3));
  return arm >= 190 && diag < arm - 35;
}

const meta = {
  scene: SCENE, w: 0, h: 0, f: 0, cx: 0, cy: 0, vfov: VFOV, views: 0, frames: [],
  texmin: Number(args.texmin ?? 2.5),
  gtKind: 'blocks', layout: 'natural',
  natural: { ox: OX, oz: OZ, radius: PROBE_RADIUS, region: REGION, water: WATER, area: sc.area },
  traj: {
    kind: 'loop', radius: RADIUS, perLap: PER_LAP, laps: LAPS,
    poses: poses.length, loopPose: poses.length - 1, loopOf: 0,
    side: SIDE, short: SHORT, sides: SIDES, pitch: PITCH,
    spacingM: +(stepSorted[stepSorted.length >> 1] ?? 0).toFixed(3),
    loopLengthM: +steps.reduce((a, b) => a + b, 0).toFixed(2),
    /** 哪一帧是回环帧（帧 id），它复现的是哪一帧 */
    loopFrame: null, loopFrameOf: null,
  },
};

{
  const before = await grabFrame({ backend: 'window' });
  if (before && centerPlus(before)) {
    console.log('检测到准星 → 按 F1 关 HUD');
    pressClientKey({ key: 'f1' });
    await sleep(450);
    const after = await grabFrame({ backend: 'window' });
    if (after && centerPlus(after)) { pressClientKey({ key: 'f1' }); await sleep(450); }
  } else console.log('HUD 已经是关的');
}

let CAP = null;
{
  const p = await grabFrame({ backend: BACKEND });
  if (!p) { console.error('探针帧抓不到'); process.exit(4); }
  await sleep(250);
  const p2 = await grabFrame({ backend: BACKEND });
  if (p2 && (p2.width !== p.width || p2.height !== p.height)) {
    console.error(`探针两帧尺寸不一致（${p.width}×${p.height} vs ${p2.width}×${p2.height}）`);
    process.exit(4);
  }
  CAP = { w: p.width, h: p.height };
  meta.w = CAP.w >> 1; meta.h = CAP.h >> 1;
  meta.f = (meta.h / 2) / Math.tan((VFOV * Math.PI) / 360);
  meta.cx = (meta.w - 1) / 2; meta.cy = (meta.h - 1) / 2;
  console.log(`帧尺寸 ${CAP.w}×${CAP.h} → 数据集 ${meta.w}×${meta.h}，f=${meta.f.toFixed(2)}`);
}

fs.mkdirSync(path.join(OUT_DIR, 'rgb'), { recursive: true });
fs.mkdirSync(path.join(OUT_DIR, 'gray'), { recursive: true });

function half(rgb, w, h) {
  const w2 = w >> 1, h2 = h >> 1;
  const out = new Uint8Array(w2 * h2 * 3);
  for (let y = 0; y < h2; y++) {
    for (let x = 0; x < w2; x++) {
      const i = ((2 * y) * w + 2 * x) * 3;
      for (let c = 0; c < 3; c++) {
        out[(y * w2 + x) * 3 + c] = (rgb[i + c] + rgb[i + 3 + c] + rgb[i + w * 3 + c] + rgb[i + w * 3 + 3 + c]) >> 2;
      }
    }
  }
  return { rgb: out, w: w2, h: h2 };
}

const padLen = Math.max(2, String(poses.length - 1).length);
const padOf = (i) => String(i).padStart(padLen, '0');
const t0 = performance.now();
const bad = [];
for (const [i, p] of poses.entries()) {
  const pad = padOf(i);
  // 基准/长基线放不下 ⇒ 这个位姿废；只有短基线放不下 ⇒ 只丢 c（长基线就够了）
  if (!p.free.a || !p.free.b) { console.log(`  ! ${pad} 基准或长基线位在实心里，整帧丢弃`); bad.push(i); continue; }
  const sides = SIDES.filter((s) => p.free[s]);
  let ok = true;
  for (const side of sides) {
    const eye = p.pos[side];
    await cmd(`tp ${USER} ${r3(noSnap(eye[0]))} ${r3(eye[1] - EYE_H)} ${r3(noSnap(eye[2]))} ${r3(p.yaw)} ${r3(p.pitch)}`);
    await sleep(SETTLE_MS);

    // 位姿校验（RCON 偶发串包 → 复核一次；真不对就重 tp）
    const readPos = async () => {
      const t = await cmd(`data get entity ${USER} Pos`);
      const m = /\[\s*(-?[\d.]+)d?\s*,\s*(-?[\d.]+)d?\s*,\s*(-?[\d.]+)d?\s*\]/.exec(t);
      return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
    };
    let got = await readPos();
    let off = got ? Math.hypot(got[0] - noSnap(eye[0]), got[2] - noSnap(eye[2])) : 99;
    if (off > 0.05) {
      await sleep(140);
      const g2 = await readPos();
      off = g2 ? Math.hypot(g2[0] - noSnap(eye[0]), g2[2] - noSnap(eye[2])) : 99;
      if (off > 0.05) {
        await cmd(`tp ${USER} ${r3(noSnap(eye[0]))} ${r3(eye[1] - EYE_H)} ${r3(noSnap(eye[2]))} ${r3(p.yaw)} ${r3(p.pitch)}`);
        await sleep(SETTLE_MS);
        const g3 = await readPos();
        off = g3 ? Math.hypot(g3[0] - noSnap(eye[0]), g3[2] - noSnap(eye[2])) : 99;
        if (off > 0.05) { console.log(`  ! ${pad}${side} tp 三次仍偏 ${off.toFixed(2)} m`); ok = false; break; }
      }
    }

    let f = await grabFrame({ backend: BACKEND });
    if (!f) {
      for (let attempt = 1; attempt <= 3 && !f; attempt++) {
        closeCapture(); reparkClient(); await sleep(500 * attempt);
        f = await grabFrame({ backend: BACKEND });
      }
      if (!f) { console.log(`  ! ${pad}${side} 抓帧失败`); ok = false; break; }
    }
    for (let attempt = 0; attempt < 12 && f && skyFraction(f) >= 0.6; attempt++) {
      await sleep(320);
      f = await grabFrame({ backend: BACKEND });
    }
    if (f && skyFraction(f) >= 0.6) { console.log(`  ! ${pad}${side} 区块没到（底部还是天空）`); ok = false; break; }
    if (f.width !== CAP.w || f.height !== CAP.h) {
      console.log(`\n✗ 抓帧中途尺寸变了：${f.width}×${f.height} ≠ ${CAP.w}×${CAP.h}，整批作废`);
      rcon.close();
      process.exit(6);
    }
    const hs = half(f.buf, CAP.w, CAP.h);
    fs.writeFileSync(path.join(OUT_DIR, 'rgb', `${pad}${side}.png`), encodePNG(hs.rgb, hs.w, hs.h, 'rgb'));
    const gray = lumaOf({ w: hs.w, h: hs.h, channels: 3, data: hs.rgb });
    fs.writeFileSync(path.join(OUT_DIR, 'gray', `${pad}${side}.u8.z`), zlib.deflateSync(gray, { level: 6 }));
    meta.frames.push({
      id: `${pad}${side}`, view: i, side,
      pos: [r3(noSnap(eye[0])), r3(eye[1]), r3(noSnap(eye[2]))],
      yaw: r3(p.yaw), pitch: r3(p.pitch),
      offset: side === 'a' ? 0 : (side === 'b' ? SIDE : SHORT),
      trajTag: p.tag,
    });
  }
  if (ok) {
    meta.views = i + 1;
    if (p.tag === 'loop') { meta.traj.loopFrame = `${pad}a`; meta.traj.loopFrameOf = `${padOf(0)}a`; }
  } else bad.push(i);
  if (i % 5 === 0 || i === poses.length - 1) {
    const el = (performance.now() - t0) / 1000;
    process.stdout.write(`  ${pad}/${poses.length - 1}  ${el.toFixed(0)} s  (${(el / (i + 1)).toFixed(2)} s/位姿)\r`);
  }
}
console.log('');
fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta, null, 1));
console.log(`写出 ${meta.frames.length} 帧 → ${OUT_DIR}（失败位姿 ${bad.length}${bad.length ? '：' + bad.slice(0, 8).join(',') : ''}）`);
rcon.close();

// ── 4. 真值（离线，和抓帧解耦） ──────────────────────────────────────────
console.log('\n补真值：');
const gt = spawnSync(process.execPath, [path.join(HERE, 'gt-natural.mjs'), '--scene', SCENE], {
  encoding: 'utf8', timeout: 900000,
});
process.stdout.write(gt.stdout || '');
process.stderr.write(gt.stderr || '');
process.exit(gt.status === 0 ? 0 : 7);
