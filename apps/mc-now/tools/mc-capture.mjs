#!/usr/bin/env node
/**
 * mc-capture.mjs — 在 MC 里搭真值场景、抓立体帧、写成 `space3d/data/<名字>/`。
 *
 * 产出的目录和合成数据集**格式完全一样**（`meta.json` / `rgb/` / `gray/` / `world.json`），
 * 所以 `step1.mjs --depth sgm` 和 `measure.mjs` 一行都不用改就能跑 —— 这是这一步的核心目的：
 * **让真渲染帧和合成帧走同一条链、同一套指标、同一张真值表。**
 *
 * 不产出 `depth/`（真帧没有真值深度），所以只能用 `--depth sgm`。
 *
 * ## 用法
 *
 *   node apps/mc-now/tools/mc-capture.mjs --scene mcroom --views 16
 *   node apps/mc-now/tools/mc-capture.mjs --scene mcroom --views 2 --keep-world   # 快速试
 *
 * 前提：MC 服务端在跑（RCON）、渲染客户端已进服（`apps/mc-now/tools/launch-ai.mjs`）。
 * 客户端需要**已按 F1 关掉 HUD**（本脚本会自己按一次）。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { connectRcon } from '../rcon.js';
import { grabFrame, camInfo, pressClientKey, reparkClient, closeCapture, sleep } from '../../../packages/core/shot.js';
import { encodePNG } from '../../../packages/visual/png.mjs';
import { lumaOf, decodePNG } from '../../../packages/visual/pngread.mjs';
import { layout, expandFills, stereoViews, FLOOR_Y, EYE_H } from '../world/mcroom.mjs';
import { renderVoxelDepth, encodeDepthU16 } from '../world/voxdepth.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]);
  return acc;
}, []));

const SCENE = args.scene ?? 'mcroom';
const USER = args.user ?? 'dsh';
const RCON_PORT = Number(args.rcon ?? 25575);
const RCON_PASS = args.pass ?? 'dsh-play-now-2026';
const MAX_VIEWS = Number(args.views ?? 999);
const OUT_DIR = path.join(ROOT, 'data', SCENE);
const SETTLE_MS = Number(args.settle ?? 420);      // /tp 之后等几帧再抓
const VFOV = Number(args.vfov ?? 70);
const DRY = !!args.dry;
// native = F2（framebuffer 原图，慢 ~400ms，且会被 GUI 挡）；window = PrintWindow 客户区（快 20ms）
const BACKEND = args.backend ?? 'window';
const SKIP_BUILD = !!args['no-build'];

const r3 = (v) => Math.round(v * 1000) / 1000;

if (camInfo().alive !== true) {
  console.error('渲染客户端没在跑：先 node apps/mc-now/tools/launch-ai.mjs --mc 127.0.0.1:25565');
  process.exit(2);
}

// ── 场景展开 ────────────────────────────────────────────────
const LAYOUT = args.layout ?? (String(args.scene ?? '').includes('stair') ? 'stairs' : 'room');
const { blocks, boxes } = expandFills(layout(LAYOUT));
const droppedViews = [];
const views = stereoViews(blocks, { side: Number(args.side ?? 1.0), short: Number(args.short ?? 0.31), want: Number(args.want ?? 20) }, droppedViews);
console.log(`场景 ${SCENE}（布局 ${LAYOUT}）：${blocks.size} 个方块，${views.length} 个视角（取前 ${Math.min(MAX_VIEWS, views.length)}）`);
if (!views.length) { console.error('没有一个视角放得下基线'); process.exit(3); }

// ── 逐方块清单 → 尽量少的 /fill（同一行里连续同方块合成一条） ──
function fillCommands() {
  const cmds = [];
  const byRow = new Map();       // key = y,z → [{x, block}]
  for (const [k, b] of blocks) {
    const [x, y, z] = k.split(',').map(Number);
    const rk = `${y},${z}`;
    if (!byRow.has(rk)) byRow.set(rk, []);
    byRow.get(rk).push({ x, b });
  }
  for (const [rk, list] of byRow) {
    const [y, z] = rk.split(',').map(Number);
    list.sort((a, b) => a.x - b.x);
    let start = list[0].x, cur = list[0].b, prev = list[0].x;
    for (let i = 1; i <= list.length; i++) {
      const it = list[i];
      if (it && it.b === cur && it.x === prev + 1) { prev = it.x; continue; }
      cmds.push(`fill ${start} ${y} ${z} ${prev} ${y} ${z} minecraft:${cur}`);
      if (it) { start = it.x; cur = it.b; prev = it.x; }
    }
  }
  return cmds;
}

const fills = fillCommands();
console.log(`合成 ${fills.length} 条 /fill`);

if (DRY) {
  for (const c of fills.slice(0, 8)) console.log('  ', c);
  console.log('   …');
  console.log('视角表：');
  for (const v of views) {
    console.log(`  (${v.pos.a[0].toFixed(1)}, ${v.pos.a[2].toFixed(1)}) yaw ${v.yaw.toFixed(0).padStart(4)} pitch ${v.pitch.toFixed(0).padStart(3)}  ${v.sgn > 0 ? '+' : '−'}right`);
  }
  if (droppedViews.length) {
    console.log('丢掉的视角：');
    for (const d of droppedViews) console.log(`  (${d.eye[0].toFixed(1)}, ${d.eye[2].toFixed(1)}) → ${d.why}`);
  }
  process.exit(0);
}

// ── 建场景 ──────────────────────────────────────────────────
const rcon = await connectRcon({ port: RCON_PORT, password: RCON_PASS, timeoutMs: 10000 });
const cmd = async (c, quiet = true) => {
  const r = await rcon.cmd(c);
  if (!quiet) console.log(`  ${c} → ${String(r).slice(0, 80)}`);
  return String(r);
};

// 🔴 窗口最小化 = 客户区 0×0 = 抓帧静默失败。
// 🔴 但 `repark` 会把窗口挪到 (-6000,-6000)，**挪到屏幕外反而更容易被系统 cloaking**，
//    所以默认不主动挪（`--park 0`），只在抓帧失败时救一次。
const PARK = args.park !== '0';
if (!PARK) {
  console.log('不主动挪窗口（--park 0）：留在屏幕上');
} else if (reparkClient()) {
  console.log('窗口已复位（尺寸按实际抓到的帧走）');
} else {
  console.log('⚠️ 复位窗口失败（capture.py park）—— 继续试，但很可能抓不到');
}
await sleep(500);

console.log('准备世界…');
await cmd('forceload add -24 -24 24 24');
await cmd(`gamerule send_command_feedback false`);
await cmd(`gamerule advance_time false`);
await cmd(`gamerule advance_weather false`);
await cmd(`gamerule spawn_mobs false`);
await cmd(`gamerule random_tick_speed 0`);
await cmd(`time set noon`);
await cmd(`weather clear`);
await cmd(`gamemode spectator ${USER}`);
// 清场（分块，单条 /fill 上限 32768 方块）
for (const [x0, x1] of [[-12, 6], [7, 21]]) {
  await cmd(`fill ${x0} 96 -9 ${x1} 110 9 air`);
}
if (!SKIP_BUILD) {
  console.log(`搭 ${fills.length} 条 fill…`);
  for (const c of fills) await cmd(c);
}
await cmd(`tp ${USER} ${views[0].pos.a[0]} ${FLOOR_Y + 1} ${views[0].pos.a[2]} ${r3(views[0].yaw)} ${r3(views[0].pitch)}`, false);


// 🔴 内参**必须按实际抓到的帧算**，不能假设窗口是 1280×720。
//    实测这台机器客户区是 1495×810，按 1280×720 假设会让 f 偏 13%，
//    整条链的深度全差一个比例（表现为"重心/精度都还行、但 P90 全崩"）。
let CAP = null;   // {w,h} 全分辨率
// texmin 写进 meta：真 MC 帧的贴图和合成集不一样，天空/磨光石这类"没纹理"的区域
// 会让 SGM 给出**很有自信的错值**（实测户外 P90 279 cm）。数据集自带这个默认值，
// step1 不用每次手打参数。
const meta = {
  scene: SCENE, w: 0, h: 0, f: 0, cx: 0, cy: 0, vfov: VFOV, views: 0, frames: [],
  texmin: Number(args.texmin ?? 1.5), layout: LAYOUT,
};

// 关 HUD：准星/聊天/手持物都不能进图。
// 🔴 F1 是**开关**，盲按会把 HUD 又打开 —— 所以先抓一帧看中心有没有十字，
// 按完再抓一帧确认真的没了（不然第二次跑脚本就悄悄把准星带进图里）。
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
{
  const before = await grabFrame({ backend: 'window' });
  if (before && centerPlus(before)) {
    console.log('检测到准星 → 按 F1 关 HUD');
    pressClientKey({ key: 'f1' });
    await sleep(450);
    const after = await grabFrame({ backend: 'window' });
    if (after && centerPlus(after)) {
      pressClientKey({ key: 'f1' });
      console.log('  ⚠️ 按完还有十字（可能是场景里恰好有个亮块），已再按一次 F1 —— 请人工看一眼首帧');
      await sleep(450);
    }
  } else {
    console.log('HUD 已经是关的（中心没有准星），不按 F1');
  }
}

// 探针帧：定下真实分辨率与内参
{
  const p = await grabFrame({ backend: BACKEND });
  if (!p) { console.error(`探针帧抓不到（${BACKEND} 通道）`); process.exit(4); }
  await sleep(300);
  const p2 = await grabFrame({ backend: BACKEND });
  if (p2 && (p2.width !== p.width || p2.height !== p.height)) {
    console.error(`探针两帧尺寸不一致（${p.width}×${p.height} vs ${p2.width}×${p2.height}），窗口不稳，先别抓`);
    process.exit(4);
  }
  CAP = { w: p.width, h: p.height };
  meta.w = CAP.w >> 1;
  meta.h = CAP.h >> 1;
  meta.f = (meta.h / 2) / Math.tan((VFOV * Math.PI) / 360);
  meta.cx = (meta.w - 1) / 2;
  meta.cy = (meta.h - 1) / 2;
  console.log(`帧尺寸 ${CAP.w}×${CAP.h} → 数据集 ${meta.w}×${meta.h}，f=${meta.f.toFixed(2)}`);
}

// ── 抓帧 ────────────────────────────────────────────────────
fs.mkdirSync(path.join(OUT_DIR, 'rgb'), { recursive: true });
fs.mkdirSync(path.join(OUT_DIR, 'gray'), { recursive: true });
fs.mkdirSync(path.join(OUT_DIR, 'depth'), { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, 'world.json'), JSON.stringify(boxes, null, 0));


/** 2×2 盒式降采样（1280×720 → 640×360）。降采样顺便消一点锯齿，对 SGM 是好事。 */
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

const used = views.slice(0, MAX_VIEWS);
let idx = 0;
for (const v of used) {
  const pad = String(idx).padStart(2, '0');
  for (const side of ['a', 'b', 'c']) {
    const eye = v.pos[side];
    const feetY = eye[1] - EYE_H;
    await cmd(`tp ${USER} ${r3(eye[0])} ${r3(feetY)} ${r3(eye[2])} ${r3(v.yaw)} ${r3(v.pitch)}`);
    await sleep(SETTLE_MS);

    // 校验人真的在那儿（/tp 偶尔因为 chunk 没加载不生效）
    const posTxt = await cmd(`data get entity ${USER} Pos`);
    const m = /\[\s*(-?[\d.]+)d?\s*,\s*(-?[\d.]+)d?\s*,\s*(-?[\d.]+)d?\s*\]/.exec(posTxt);
    if (!m) { console.log(`  ! ${pad}${side} 读不到位姿：${posTxt.slice(0, 60)}`); continue; }
    const got = [Number(m[1]), Number(m[2]), Number(m[3])];
    const off = Math.hypot(got[0] - eye[0], got[2] - eye[2]);
    // ⚠️ 这个检查只当提醒：RCON 的 `data get` 偶发会串回包（同一条回两遍），
    //    实测会报"偏了 0.5 m"而实际位置完全正确。真伪由 check-calib 兜底。
    if (off > 0.2) console.log(`  ? ${pad}${side} 读到位置偏 ${off.toFixed(2)} m（可能是 RCON 串包）`);

    let f = await grabFrame({ backend: BACKEND });
    if (!f) {
      // 两个原因都会让抓帧永久失败：
      //  ① 窗口被最小化（客户区 0×0）→ repark 救回来
      //  ② 常驻的捕获进程（capture.py serve）自己挂了 → **必须 closeCapture 重启**，
      //     不然之后每一帧都失败（实测抓到第 15 个视角就全挂，看起来像"游戏坏了"）
      for (let attempt = 1; attempt <= 3 && !f; attempt++) {
        closeCapture();
        reparkClient();
        await sleep(500 * attempt);
        f = await grabFrame({ backend: BACKEND });
      }
      if (!f) { console.log(`  ! ${pad}${side} 抓帧失败（复位重试 3 次仍失败）`); continue; }
    }
    if (f.width !== CAP.w || f.height !== CAP.h) {
      // 🔴 中途改内参 = 一个数据集里混两种内参 = 深度整体错一个比例，而且**自洽地错**。
      //    宁可这批不要，也不能产出"看起来跑完了"的脏数据。
      console.log(`\n✗ 抓帧中途尺寸变了：${f.width}×${f.height} ≠ ${CAP.w}×${CAP.h}`);
      console.log(`  已写出的 ${meta.frames.length} 帧作废 —— 重跑一次（窗口尺寸不稳定时多试几次）`);
      rcon.close();
      process.exit(6);
    }
    const hs = half(f.buf, CAP.w, CAP.h);
    fs.writeFileSync(path.join(OUT_DIR, 'rgb', `${pad}${side}.png`), encodePNG(hs.rgb, hs.w, hs.h, 'rgb'));
    const gray = lumaOf({ w: hs.w, h: hs.h, channels: 3, data: hs.rgb });
    fs.writeFileSync(path.join(OUT_DIR, 'gray', `${pad}${side}.u8.z`), zlib.deflateSync(gray, { level: 6 }));

    // 真值深度：直接从方块网格光栅（和合成集 `depth/` 同一个约定）
    const cam = { pos: [eye[0], eye[1], eye[2]], yaw: v.yaw, pitch: v.pitch, f: meta.f, cx: meta.cx, cy: meta.cy };
    const gd = renderVoxelDepth(blocks, cam, hs.w, hs.h, { zMax: Number(args.zmax ?? 64) });
    fs.writeFileSync(path.join(OUT_DIR, 'depth', `${pad}${side}.u16.z`),
      zlib.deflateSync(encodeDepthU16(gd), { level: 6 }));
    meta.frames.push({
      id: `${pad}${side}`, view: idx, side,
      pos: [r3(eye[0]), r3(eye[1]), r3(eye[2])],
      yaw: r3(v.yaw), pitch: r3(v.pitch), offset: r3(v.offsets[side]),
    });
  }
  console.log(`  ${pad} (${v.pos.a[0].toFixed(1)}, ${v.pos.a[2].toFixed(1)}) yaw ${v.yaw.toFixed(0)} · ${v.sgn > 0 ? '+' : '−'}right`);
  idx++;
  meta.views = idx;
}

fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta, null, 1));
console.log(`\n写出 ${meta.frames.length} 帧 → ${OUT_DIR}`);
console.log(`分辨率 ${meta.w}×${meta.h}，f = ${meta.f.toFixed(2)}（vfov ${VFOV}）`);
rcon.close();

// ── 体检：内参不对的话，后面所有数字都是错的（而且是自洽地错） ──
console.log('\n内参体检：');
const chk = spawnSync(process.execPath, [path.resolve(HERE, '..', '..', '..', 'packages', 'visual', 'tools', 'check-calib.mjs'), '--scene', SCENE, '--views', '6'], {
  encoding: 'utf8', timeout: 300000,
});
process.stdout.write(chk.stdout || '');
process.stderr.write(chk.stderr || '');
if (chk.status !== 0) {
  console.log('\n⚠️ 内参没过 —— 这批数据只能用来调流程，不能用来报数字。');
}
process.exit(chk.status === 0 ? 0 : 5);
