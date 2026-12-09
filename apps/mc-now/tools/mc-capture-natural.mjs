#!/usr/bin/env node
/**
 * mc-capture-natural.mjs — 抓**自然地形**的立体帧（不搭场景、不 /fill、不清场）。
 *
 * ## 和 `mc-capture.mjs` 的区别只有三处
 *
 * | | mc-capture | 这个 |
 * |---|---|---|
 * | 世界 | 自己 `/fill` 搭一个 | **原封不动**，只读 region 判断站哪儿 |
 * | 真值 | 抓帧时顺手体素光栅 | 抓完由 `gt-natural.mjs` 从 region 独立算 |
 * | 视角 | `autoViews`（房间包围盒） | 同算法，但地面高度逐列取、抬头就是天空 |
 *
 * 第三点最重要：**天空可见**。交接 §4 把"户外 + 天空"列为"还没验过"，这一版就是来验它的。
 *
 * ## 用法
 *
 * ```bash
 * # 先看一眼会抓到什么（不动游戏）
 * "$NODE" apps/mc-now/tools/mc-capture-natural.mjs --scene natvalley --ox -654 --oz 154 --dry
 *
 * # 真抓（服务端 + 渲染客户端都要在跑）
 * "$NODE" apps/mc-now/tools/mc-capture-natural.mjs --scene natvalley --ox -654 --oz 154 --want 20
 *
 * # 补真值（离线，随时可重跑）
 * "$NODE" apps/mc-now/tools/gt-natural.mjs --scene natvalley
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
import { naturalScene, naturalViews, standable } from '../world/natural.mjs';
import { EYE_H } from '../world/mcroom.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]);
  return acc;
}, []));

const SCENE = args.scene ?? 'natvalley';
const USER = args.user ?? 'dsh';
const RCON_PORT = Number(args.rcon ?? 25575);
const RCON_PASS = args.pass ?? 'dsh-play-now-2026';
const REGION = args.region ?? 'D:/Minecraft/server/world/region';
const OX = Number(args.ox ?? -654);
const OZ = Number(args.oz ?? 154);
const RADIUS = Number(args.radius ?? 20);
const WANT = Number(args.want ?? 20);
const SETTLE_MS = Number(args.settle ?? 620);
const VFOV = Number(args.vfov ?? 70);
const BACKEND = args.backend ?? 'window';
const DRY = !!args.dry;
const WATER = args.water !== '0';
const OUT_DIR = path.join(ROOT, 'data', SCENE);

const r3 = (v) => Math.round(v * 1000) / 1000;

/**
 * 🔴 MC 的 `/tp` 会把**恰好是整数**的 x/z 当成"方块坐标"并吸附到格心（+0.5），
 * 而 y 不会。实测（2026-12-01）：
 *
 * | 目标 | 实际落地 |
 * |---|---|
 * | `tp dsh -782 99 -288.366` | `-781.5, 99.0, -288.366`  ← x 被 +0.5 |
 * | `tp dsh 10 100 10`        | `10.5, 100.0, 10.5`      ← x、z 都被 +0.5 |
 * | `tp dsh 10.25 100 10.75`  | `10.25, 100.0, 10.75`    ← 非整数原样 |
 *
 * 后果是**静默的**：基线从 1.000 m 变成 0.5 m，深度整体错 2 倍，
 * 而画面上完全正常。原本一版自然地形抓帧就因为这条丢了 1/4 的视角
 * （yaw 120°/-60° 时 `right.x = ±0.5`，眼位 `.5` 一加正好落在整数上）。
 * 修法：给整数坐标加一个**远小于 1 mm** 的偏移，让它不再被当成方块坐标。
 */
const noSnap = (v) => (Number.isInteger(v) ? v + 0.0013 : v);

// ── 1. 离线读地形、挑眼位 ────────────────────────────────────────────────
console.log(`读地形（离线）：${REGION}  区域 ${OX}±${RADIUS} / ${OZ}±${RADIUS}`);
const sc = naturalScene(REGION, { ox: OX, oz: OZ, radius: RADIUS, water: WATER });
const waterCount = [...sc.blocks.values()].filter((n) => n === 'water').length;
console.log(`  表面方块 ${sc.stats.surface}（其中水面 ${waterCount} = ${(100 * waterCount / Math.max(1, sc.stats.surface)).toFixed(1)}%）`
  + `  耗时 ${sc.stats.ms} ms`);
if (sc.stats.missingChunks.length) {
  console.log(`  ⚠️ 缺 ${sc.stats.missingChunks.length} 个 chunk（未生成）：${sc.stats.missingChunks.slice(0, 3).join('；')}`);
}

const PITCHES = args.pitch ? String(args.pitch).split(',').map(Number) : undefined;
const { views, dropped, eyes } = naturalViews(sc, {
  want: WANT, side: Number(args.side ?? 1.0), short: Number(args.short ?? 0.31),
  pitches: PITCHES, perEyeCap: args.pereye === undefined ? undefined : Number(args.pereye),
  groundMode: args.ground,
});
console.log(`  候选眼位 ${eyes.length}，成对双目 ${views.length}（丢 ${dropped.length}）`);
if (!views.length) { console.error('没有一个视角放得下双目基线'); process.exit(3); }

// ── 可选：把立体对**真的弄歪**（不是"位姿说歪了"，是相机真的转了角度）
// 为什么需要：`--pose` 那种脏化只是让算法**以为**位姿错了，两张图本身还是完美对齐的
// —— 这时整流反而会按错的相对位姿把图拧歪，越修越差。要验"整流到底有没有用"，
// 必须让图像和位姿**一起**歪，也就是抓帧时就按歪掉的角度渲染。
const SKEW = Number(args.skew ?? 0);
if (SKEW > 0) {
  const srnd = (() => { let a = Number(args.skewseed ?? 424242) | 0; return () => {
    a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();
  for (const v of views) {
    // a 保持基准；b/c 各自歪一点（-SKEW..+SKEW 之间均匀）
    v.yaws = { a: v.yaw, b: v.yaw + (srnd() * 2 - 1) * SKEW, c: v.yaw + (srnd() * 2 - 1) * SKEW };
    v.pitches = { a: v.pitch, b: v.pitch + (srnd() * 2 - 1) * SKEW, c: v.pitch + (srnd() * 2 - 1) * SKEW };
  }
  console.log(`  立体对歪化：|Δyaw|、|Δpitch| ≤ ${SKEW}°（b/c 各自独立）`);
} else {
  for (const v of views) {
    v.yaws = { a: v.yaw, b: v.yaw, c: v.yaw };
    v.pitches = { a: v.pitch, b: v.pitch, c: v.pitch };
  }
}

if (DRY) {
  for (const [i, v] of views.entries()) {
    console.log(`  ${String(i).padStart(2, '0')} 眼 (${v.eye[0].toFixed(1)}, ${v.eye[1].toFixed(2)}, ${v.eye[2].toFixed(1)})`
      + ` yaw ${v.yaw.toFixed(0).padStart(4)} pitch ${v.pitch.toFixed(0).padStart(3)}`
      + ` ${v.sgn > 0 ? '+' : '−'}right  视线 ${v.hit?.toFixed?.(1) ?? '?'}m`);
  }
  if (dropped.length) {
    console.log('  丢掉的：');
    for (const d of dropped.slice(0, 20)) console.log(`    (${d.eye[0].toFixed(1)}, ${d.eye[2].toFixed(1)}) → ${d.why}`);
  }
  process.exit(0);
}

// ── 2. 抓帧 ────────────────────────────────────────────────────────────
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
await cmd('forceload add -24 -24 24 24');
await cmd('gamerule send_command_feedback false');
await cmd('gamerule advance_time false');
await cmd('gamerule advance_weather false');
await cmd('gamerule spawn_mobs false');
await cmd('gamerule doFireTick false');
await cmd('gamerule random_tick_speed 0');
await cmd('time set noon');
await cmd('weather clear');
await cmd('gamemode spectator ' + USER);
// 只把 forceload 到我们这片（别去清场：自然地形要原封不动）
const fx0 = Math.floor(OX - RADIUS) >> 4, fx1 = Math.floor(OX + RADIUS) >> 4;
const fz0 = Math.floor(OZ - RADIUS) >> 4, fz1 = Math.floor(OZ + RADIUS) >> 4;
await cmd(`forceload add ${fx0 * 16} ${fz0 * 16} ${fx1 * 16 + 15} ${fz1 * 16 + 15}`);

// 🔴 **区块不是 tp 完就有的**。第一版在这里踩了个大坑：forceload 触发的是服务端
//    生成 + 下发客户端，两者都异步。tp 过去 420 ms 就抓，拿到的是**整屏天空**
//    （第一批 00~09 全废，画面上只有云）。所以先传送到区域中心**预热**，
//    再逐帧检查"画面底部有没有地形"，没有就等。
/** 底部 20% 里"像天空"的像素占比。天空=蓝通道明显压过红通道。 */
function skyFraction(f) {
  const { width: w, height: h, buf } = f;
  let sky = 0, n = 0;
  for (let y = Math.floor(h * 0.8); y < h; y += 2) {
    for (let x = 0; x < w; x += 4) {
      const i = (y * w + x) * 3;
      const r = buf[i], g = buf[i + 1], b = buf[i + 2];
      n++;
      // 白天天空：明亮、蓝 > 红
      if (b > r + 24 && b > 120) sky++;
    }
  }
  return n ? sky / n : 1;
}
{
  const e0 = views[0].eye;
  await cmd(`tp ${USER} ${r3(noSnap(e0[0]))} ${r3(e0[1] - EYE_H)} ${r3(noSnap(e0[2]))} 0 -10`);
  let warm = 0;
  for (let i = 0; i < 40; i++) {
    await sleep(300); warm += 300;
    const f = await grabFrame({ backend: BACKEND });
    if (f && skyFraction(f) < 0.6) break;
  }
  console.log(`区块预热 ${(warm / 1000).toFixed(1)} s（底部天空占比 < 60% 才开始抓）`);
}

// ── HUD 检测（F1 是开关，盲按会把 HUD 又打开）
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
  natural: { ox: OX, oz: OZ, radius: RADIUS, region: REGION, water: WATER, area: sc.area },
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

let idx = 0;
const bad = [];
for (const v of views) {
  const pad = String(idx).padStart(2, '0');
  const feetY = v.eye[1] - EYE_H;
  // 抓之前再确认一次"人站得住"（地形表是离线的，可能和当时的游戏状态不一致）
  if (!standable(sc.solid, v.eye)) { console.log(`  ? ${pad} 眼位站不住，跳过`); idx++; continue; }
  let ok = true;
  for (const side of ['a', 'b', 'c']) {
    const eye = v.pos[side];
    const fy = v.yaws[side], fp = v.pitches[side];
    await cmd(`tp ${USER} ${r3(noSnap(eye[0]))} ${r3(eye[1] - EYE_H)} ${r3(noSnap(eye[2]))} ${r3(fy)} ${r3(fp)}`);
    await sleep(SETTLE_MS);

    const posTxt = await cmd(`data get entity ${USER} Pos`);
    const m = /\[\s*(-?[\d.]+)d?\s*,\s*(-?[\d.]+)d?\s*,\s*(-?[\d.]+)d?\s*\]/.exec(posTxt);
    if (!m) { console.log(`  ! ${pad}${side} 读不到位姿`); ok = false; break; }
    const got = [Number(m[1]), Number(m[2]), Number(m[3])];
    const off = Math.hypot(got[0] - noSnap(eye[0]), got[2] - noSnap(eye[2]));
    // 🔴 RCON 的 `data get` 会偶发串回包（回上一条），但**不能一律当噪声**：
    //    b/c 两帧的作用就是提供基线，位置错 0.2 m 就等于深度整体错 20%。
    //    所以既不信也不忽略 —— 复核一次，真不对就重 tp，还不对就丢掉这个视角。
    if (off > 0.05) {
      await sleep(160);
      const m2 = /\[\s*(-?[\d.]+)d?\s*,\s*(-?[\d.]+)d?\s*,\s*(-?[\d.]+)d?\s*\]/
        .exec(await cmd(`data get entity ${USER} Pos`));
      const g2 = m2 ? [Number(m2[1]), Number(m2[2]), Number(m2[3])] : got;
      const off2 = Math.hypot(g2[0] - noSnap(eye[0]), g2[2] - noSnap(eye[2]));
      if (off2 > 0.05) {
        // 真的没到 → 重 tp 一次
        await cmd(`tp ${USER} ${r3(noSnap(eye[0]))} ${r3(eye[1] - EYE_H)} ${r3(noSnap(eye[2]))} ${r3(fy)} ${r3(fp)}`);
        await sleep(SETTLE_MS);
        const m3 = /\[\s*(-?[\d.]+)d?\s*,\s*(-?[\d.]+)d?\s*,\s*(-?[\d.]+)d?\s*\]/
          .exec(await cmd(`data get entity ${USER} Pos`));
        const off3 = m3 ? Math.hypot(Number(m3[1]) - noSnap(eye[0]), Number(m3[3]) - noSnap(eye[2])) : 1;
        if (off3 > 0.05) {
          console.log(`  ! ${pad}${side} tp 三次仍偏 ${off3.toFixed(2)} m，丢掉这个视角`);
          ok = false; break;
        }
        console.log(`  · ${pad}${side} 重 tp 后到位（首次读偏 ${off.toFixed(2)} m，复核偏 ${off2.toFixed(2)} m）`);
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
    // 换到远处的新位置时，区块还在下发 → 画面底部是天空。等它长出来，别把空帧存进数据集。
    for (let attempt = 0; attempt < 12 && f && skyFraction(f) >= 0.6; attempt++) {
      await sleep(320);
      f = await grabFrame({ backend: BACKEND });
    }
    if (f && skyFraction(f) >= 0.6) {
      console.log(`  ! ${pad}${side} 等了 3.8 s 画面底部还是天空（区块没到），丢掉这个视角`);
      ok = false; break;
    }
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
      id: `${pad}${side}`, view: idx, side,
      pos: [r3(noSnap(eye[0])), r3(eye[1]), r3(noSnap(eye[2]))],
      yaw: r3(fy), pitch: r3(fp), offset: r3(v.offsets[side]),
    });
  }
  if (!ok) { bad.push(idx); }
  else {
    console.log(`  ${pad} (${v.eye[0].toFixed(1)}, ${v.eye[2].toFixed(1)}) y ${v.eye[1].toFixed(1)}`
      + ` yaw ${v.yaw.toFixed(0)} · ${v.sgn > 0 ? '+' : '−'}right`);
    meta.views = idx + 1;
  }
  idx++;
}

fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta, null, 1));
console.log(`\n写出 ${meta.frames.length} 帧 → ${OUT_DIR}（失败视角 ${bad.length}）`);
rcon.close();

// ── 3. 补真值（离线读 region，和抓帧完全解耦；也是 check-calib 的前置）
console.log('\n补真值：');
const gt = spawnSync(process.execPath, [path.join(HERE, 'gt-natural.mjs'), '--scene', SCENE], {
  encoding: 'utf8', timeout: 600000,
});
process.stdout.write(gt.stdout || '');
process.stderr.write(gt.stderr || '');
if (gt.status !== 0) {
  console.log(`✗ 真值生成失败（code ${gt.status}）—— 帧还在，重跑 gt-natural 即可`);
  process.exit(7);
}

// ── 4. 内参体检（图像反解 f·b；内参错一点，后面全部数字都错得自洽）
console.log('\n内参体检：');
const chk = spawnSync(process.execPath, [path.resolve(HERE, '..', '..', '..', 'packages', 'visual', 'tools', 'check-calib.mjs'), '--scene', SCENE, '--views', '6'], {
  encoding: 'utf8', timeout: 300000,
});
process.stdout.write(chk.stdout || '');
process.stderr.write(chk.stderr || '');
process.exit(chk.status === 0 ? 0 : 5);
