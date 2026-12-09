#!/usr/bin/env node
/**
 * gt-natural.mjs — 给自然地形数据集补**真值**（深度图 + world.json），完全离线。
 *
 * ## 为什么要单独一步、而且要能重跑
 *
 * 抓帧的时候不碰真值，真值事后从 region 算。这样：
 *  1. 抓帧脚本对地形**一无所知**（除了选点），不存在"看着真值调抓帧"；
 *  2. 真值口径改了（比如水面算不算表面）不用重抓；
 *  3. 数据集和存档**解耦**，存档改坏了不影响已经落盘的数据集。
 *
 * 🔴 读的是**存档当时的方块**。如果抓完之后有人在这片地上挖/建过，
 *    重跑 `gt-natural` 得到的真值就和帧对不上了 —— 所以 meta 里记了抓帧时刻
 *    的 area，也只允许重跑（不会自己去改帧）。
 *
 * 用法：
 *   node apps/mc-now/tools/gt-natural.mjs --scene natvalley
 *   node apps/mc-now/tools/gt-natural.mjs --scene natvalley --water 0      # 水面不算表面
 *   node apps/mc-now/tools/gt-natural.mjs --scene natvalley --step 0.25    # 覆盖率采样步长
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { loadArea, makeKeep } from '../world/anvil.mjs';
import { renderVoxelDepth, encodeDepthU16, buildBlockGrid } from '../world/voxdepth.mjs';
import { BlockGT } from '../../../packages/visual/blockgt.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]);
  return acc;
}, []));

const SCENE = args.scene ?? 'natvalley';
const DIR = path.join(ROOT, 'data', SCENE);
const meta = JSON.parse(fs.readFileSync(path.join(DIR, 'meta.json'), 'utf8'));
if (!meta.natural) { console.error(`${SCENE} 不是自然地形数据集（meta 里没有 natural）`); process.exit(2); }

const nat = meta.natural;
const REGION = args.region ?? nat.region;
const WATER = args.water === '0' ? false : (nat.water !== false);
// 草丛/花/藤蔓算不算表面。见 anvil.mjs::makeKeep 的说明 —— 两套口径互斥，用数据选
const EVERYTHING = args.all === '1' || args.all === true;
const AREA = nat.area;
// 真值要覆盖所有帧能看到的范围（16 m 工作距离），所以在选点区外扩一圈
const PAD = Number(args.pad ?? 18);
const area = {
  x0: Math.floor(AREA.x0 - PAD), z0: Math.floor(AREA.z0 - PAD),
  x1: Math.floor(AREA.x1 + PAD), z1: Math.floor(AREA.z1 + PAD),
  y0: -64, y1: 200,
};

console.log(`读地形 ${REGION}  x ${area.x0}..${area.x1}  z ${area.z0}..${area.z1}  水=${WATER ? '算表面' : '不算'}`);
const { blocks, stats } = loadArea(REGION, { ...area, keep: makeKeep({ water: WATER, everything: EVERYTHING }) });
console.log(`  chunk ${stats.chunks}  section ${stats.sections}  原始方块 ${stats.blocks}  表面 ${stats.surface}  ${stats.ms} ms`);
if (!stats.surface) { console.error('没读到任何方块'); process.exit(3); }
if (stats.missingChunks.length) console.log(`  ⚠️ 缺 ${stats.missingChunks.length} 个 chunk`);

// world.json：只写表面方块（GT 的并集完全一样，但小一个数量级）
const boxes = [];
for (const [k, t] of blocks) {
  const [x, y, z] = k.split(',').map(Number);
  boxes.push({ c: [x, y, z, x + 1, y + 1, z + 1], t });
}
fs.writeFileSync(path.join(DIR, 'world.json'), JSON.stringify(boxes));

// depth/：逐帧体素光栅
fs.mkdirSync(path.join(DIR, 'depth'), { recursive: true });
const zMax = Number(args.zmax ?? 64);
// 🔴 稠密网格：字符串 Map 每走一格拼一次 key，实测 2.9 s/帧；网格 0.06 s/帧（50×）。
//    轨迹数据集 300 帧，这一步决定是 15 分钟还是 20 秒。逐位结果一致（见 test/voxdepth.test）。
const grid = buildBlockGrid(blocks, area);
console.log(`  网格 ${grid.nx}×${grid.ny}×${grid.nz} = ${grid.mib} MiB，${grid.n} 个实心格`);
const t0 = performance.now();
let done = 0;
const occl = [];
for (const f of meta.frames) {
  const cam = { pos: f.pos, yaw: f.yaw, pitch: f.pitch, f: meta.f, cx: meta.cx, cy: meta.cy };
  const d = renderVoxelDepth(blocks, cam, meta.w, meta.h, { zMax, grid });
  fs.writeFileSync(path.join(DIR, 'depth', `${f.id}.u16.z`), zlib.deflateSync(encodeDepthU16(d), { level: 6 }));
  // 顺带记一个"这帧有多少像素是真几何"——天空占比是自然地形最重要的一个数
  let v = 0;
  for (let i = 0; i < d.length; i++) if (d[i] === d[i]) v++;
  occl.push(+(v / d.length).toFixed(3));
  done++;
  if (done % 20 === 0) process.stdout.write(`  ${done}/${meta.frames.length}\r`);
}
console.log(`  深度 ${done} 帧，${((performance.now() - t0) / 1000).toFixed(1)} s`);
// 天空占比（median）：这是"自然地形比房间里差多少"的第一个直接证据
const sorted = [...occl].sort((a, b) => a - b);
console.log(`  有几何的像素占比：min ${(sorted[0] * 100).toFixed(0)}%  中位 ${(sorted[sorted.length >> 1] * 100).toFixed(0)}%`
  + `  max ${(sorted[sorted.length - 1] * 100).toFixed(0)}%`);

// meta 回填
meta.gtKind = 'blocks';
meta.waterAsSurface = WATER;
meta.allBlocks = EVERYTHING;
meta.gtStep = Number(args.step ?? 0.25);
meta.gt = { surfaceBlocks: blocks.size, zMax, skyRatio: occl, allBlocks: EVERYTHING };
fs.writeFileSync(path.join(DIR, 'meta.json'), JSON.stringify(meta, null, 1));
console.log(`✓ ${SCENE} 真值就绪（${blocks.size} 个表面方块）`);
