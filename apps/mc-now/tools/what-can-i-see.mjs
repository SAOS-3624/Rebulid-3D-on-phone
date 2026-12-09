#!/usr/bin/env node
/**
 * apps/mc-now/tools/what-can-i-see.mjs — **它是眼睛看见的东西**，不是地图上有的东西。
 *
 * 读存档拿到真值方块，但只保留**视锥内 + 射线可达**的那部分（`apps/mc-now/world/visible.mjs`）。
 * 墙后面的、地底下的、背后的 —— 一律不出现。这条纪律见 `visible.test.mjs`。
 *
 * ```
 * node apps/mc-now/tools/what-can-i-see.mjs                     # 位置/朝向从 RCON 读
 * node apps/mc-now/tools/what-can-i-see.mjs --pos 0.5,101.62,2.5 --yaw 0 --pitch 0
 * node apps/mc-now/tools/what-can-i-see.mjs --radius 48 --max 40 --json
 * ```
 *
 * 输出示例：
 * ```
 * 眼睛 (0.5, 101.6, 2.5)  yaw 0° pitch 0°  可见 137 格 / 表面 4821 格  38 ms
 * 视野里：正前方 8.2 m：oak tree（37 格）；右侧 12.4 m：stone（112 格）
 * ```
 */

import process from 'node:process';

import { connectRcon, parsePos } from '../rcon.js';
import { loadArea, makeKeep } from '../world/anvil.mjs';
import { visibleBlocks, clusterVisible, describeVisible } from '../world/visible.mjs';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

const REGION = String(arg('region', 'D:\\Minecraft\\server\\world\\region'));
const RADIUS = Number(arg('radius', 32));
const MAXDIST = Number(arg('max', 32));
const Y0 = Number(arg('y0', 60));
const Y1 = Number(arg('y1', 140));

let eye;
let yaw;
let pitch;

const posArg = arg('pos', null);
if (posArg && posArg !== true) {
  const [x, y, z] = String(posArg).split(',').map(Number);
  eye = [x, y, z];
  yaw = Number(arg('yaw', 0));
  pitch = Number(arg('pitch', 0));
} else {
  const rcon = await connectRcon({ port: 25575, password: 'dsh-play-now-2026' });
  const rc = async (c) => (await rcon.cmd(c)).trim();
  /** 先落盘：服务端还没 flush 时 region 文件是旧的（表现是"刚放的树看不见"） */
  await rc('save-all flush');
  const p = parsePos(await rc('data get entity ai Pos'));
  const rot = await rc('data get entity ai Rotation');
  const m = rot.match(/\[([-\d.]+)f?,\s*([-\d.]+)f?\]/);
  if (!p) throw new Error('读不到 ai 的位置（它在世界里吗？）');
  eye = [p.x, p.y + 1.62, p.z];
  yaw = m ? Number(m[1]) : 0;
  pitch = m ? Number(m[2]) : 0;
  rcon.close();
}

const t0 = Date.now();
/** 视锥最远只看 `MAXDIST`，但区域要留出余量给"墙后判定" */
const r = Math.ceil(Math.max(RADIUS, MAXDIST + 4));
const { blocks, stats } = loadArea(REGION, {
  x0: Math.floor(eye[0] - r), z0: Math.floor(eye[2] - r),
  x1: Math.floor(eye[0] + r), z1: Math.floor(eye[2] + r),
  y0: Math.floor(eye[1] - 24), y1: Math.min(Y1, Math.floor(eye[1] + 24)),
  keep: makeKeep({ water: false }),
});
const tRead = Date.now() - t0;

const t1 = Date.now();
const vis = visibleBlocks({
  blocks, eye, yaw, pitch, maxDist: MAXDIST,
});
const clusters = clusterVisible(vis, undefined, 1, blocks);
const tVis = Date.now() - t1;

const line = describeVisible(clusters, { maxItems: 8, maxDist: MAXDIST });

console.log(`眼睛 (${eye[0].toFixed(1)}, ${eye[1].toFixed(1)}, ${eye[2].toFixed(1)})  `
  + `yaw ${yaw}° pitch ${pitch}°`);
console.log(`读存档 ${stats.blocks} 个表面方块（${stats.chunks} 区块，${tRead} ms）`
  + ` → 可见 ${vis.length} 格（${tVis} ms）`);
console.log(`\n视野里：${line}`);

if (arg('json', false)) {
  console.log(`\n${JSON.stringify({ eye, yaw, pitch, visible: vis.length, clusters }, null, 2)}`);
}

void Y0;
process.exit(0);
