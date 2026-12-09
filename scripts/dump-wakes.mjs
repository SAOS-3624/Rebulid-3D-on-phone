#!/usr/bin/env node
/**
 * dump-wakes.mjs — 把「待机时每次报警」那张 9 格图存下来，人工/肉眼过一遍。
 *
 * 为什么需要：`eval-wake` 只给计数，不给"这次报的到底是什么"。而待机素材里的报警
 * 并不都是噪声 —— field 的 27 次里有 10 次是远处走过一只动物，那是**真事件**，
 * 只是被当成了误报。要把它们分开，只能看图。
 *
 * 用法：
 *   node scripts/dump-wakes.mjs --file ../footage/field.mp4 --out out/wakes-field
 *   node scripts/dump-wakes.mjs --file ../footage/night.mp4 --out out/wakes-night --set gate.tau=26
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createPlayPipeline } from '../packages/core/pipeline.js';
import { decodeAndFeed } from './eval-wake.mjs';
import { parseAssignments, resolveParams } from '../packages/core/params.js';

const W = 800;
const H = 450;

function parseArgs(argv) {
  const a = { file: null, out: null, fps: 12, sets: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--file') a.file = argv[++i];
    else if (k === '--out') a.out = argv[++i];
    else if (k === '--fps') a.fps = Number(argv[++i]);
    else if (k === '--set') a.sets.push(...String(argv[++i]).split(','));
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new Error(`不认识的参数：${k}`);
  }
  return a;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help || !a.file || !a.out) {
    console.log('用法：node scripts/dump-wakes.mjs --file <视频> --out <目录> [--fps 12] [--set k=v]');
    process.exit(a.help ? 0 : 1);
  }
  const dir = resolve(a.out);
  mkdirSync(dir, { recursive: true });

  const overrides = parseAssignments(a.sets);
  const { warnings } = resolveParams(overrides);
  for (const w of warnings) console.warn(`⚠️  ${w}`);

  const pipeline = createPlayPipeline({ width: W, height: H, params: overrides });
  const list = [];

  await decodeAndFeed({
    file: resolve(a.file), fps: a.fps, width: W, height: H,
    onFrame: (buf, t) => {
      const out = pipeline.push({ t, wall: t * 1000, buf });
      if (out.sheet?.outcome !== 'event') return;
      const name = `w${String(list.length).padStart(3, '0')}_t${t.toFixed(1)}.png`;
      writeFileSync(join(dir, name), out.sheet.png);
      const ev = (out.events ?? [])[0];
      list.push({
        name, t: +t.toFixed(2),
        bbox: ev ? { x: +ev.x.toFixed(3), y: +ev.y.toFixed(3), w: +ev.w.toFixed(3), h: +ev.h.toFixed(3) } : null,
        cells: ev?.cells ?? null,
        trackId: ev?.trackId ?? null,
        strength: ev ? +ev.strength.toFixed(1) : null,
        hsv: ev?.hsv ? ev.hsv.map((v) => Math.round(v)) : null,
      });
    },
  });

  writeFileSync(join(dir, 'manifest.json'),
    `${JSON.stringify({ source: basename(a.file), size: [W, H], count: list.length, wakes: list }, null, 1)}\n`);
  console.log(`${basename(a.file)} → ${dir}  报警 ${list.length} 次（每张 9 格图 = 报警前后约 0.5 秒）`);
}

main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
