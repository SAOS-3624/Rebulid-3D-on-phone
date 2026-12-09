#!/usr/bin/env node
/**
 * dump-crops.mjs — 把门报出来的"那块变化"裁下来存盘，给零样本分类做实验。
 *
 * 为什么存 .raw 不存 png：编码 PNG 要多写一套代码，而 Python 那边 `Image.frombytes`
 * 一行就能读。试验阶段少一层转换少一个 bug。
 *
 * 用法：
 *   node scripts/dump-crops.mjs --file ../footage/field.mp4 --out out/crops-normal
 *   node scripts/dump-crops.mjs --file ../footage/events.mp4 --out out/crops-events
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createPlayPipeline } from '../packages/core/pipeline.js';
import { decodeAndFeed } from './eval-wake.mjs';

const W = 800;
const H = 450;

function parseArgs(argv) {
  const a = { file: null, out: null, limit: 400, pad: 0.3, minPx: 32, window: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--file') a.file = argv[++i];
    else if (k === '--out') a.out = argv[++i];
    else if (k === '--limit') a.limit = Number(argv[++i]);
    else if (k === '--pad') a.pad = Number(argv[++i]);
    else if (k === '--min-px') a.minPx = Number(argv[++i]);
    else if (k === '--window') a.window = Number(argv[++i]);
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new Error(`不认识的参数：${k}`);
  }
  return a;
}

/**
 * 按归一化 bbox 裁一块。
 *
 * `window > 0` 时改成**以块中心为中心、边长固定**的窗口（原生分辨率，不放大）：
 * 门给的 bbox 是 64×36 网格上的"变化格"，本身只有几十像素，直接放大喂 CLIP 是糊的；
 * 给它一圈上下文（真实像素）才能认出东西。
 */
function crop(buf, e, pad, minPx, window = 0) {
  if (window > 0) {
    const side = Math.min(window, W, H);
    const cx = Math.round((e.x + e.w / 2) * W);
    const cy = Math.round((e.y + e.h / 2) * H);
    const x = Math.max(0, Math.min(W - side, cx - (side >> 1)));
    const y = Math.max(0, Math.min(H - side, cy - (side >> 1)));
    const out = Buffer.allocUnsafe(side * side * 3);
    for (let r = 0; r < side; r += 1) {
      const from = ((y + r) * W + x) * 3;
      buf.copy(out, r * side * 3, from, from + side * 3);
    }
    return { buf: out, w: side, h: side };
  }
  let x = Math.round((e.x - e.w * pad) * W);
  let y = Math.round((e.y - e.h * pad) * H);
  let w = Math.round(e.w * (1 + 2 * pad) * W);
  let h = Math.round(e.h * (1 + 2 * pad) * H);
  // ⚠️ 先夹"最小边"，再夹"不超出画面"：反过来的话 `Math.max(minPx, H-y)` 会把
  // "不超出"那一步覆盖掉，复制时越过 buffer 末尾（ERR_OUT_OF_RANGE）。
  x = Math.max(0, Math.min(W - minPx, x));
  y = Math.max(0, Math.min(H - minPx, y));
  w = Math.min(W - x, Math.max(minPx, w));
  h = Math.min(H - y, Math.max(minPx, h));
  const out = Buffer.allocUnsafe(w * h * 3);
  for (let r = 0; r < h; r += 1) {
    const from = ((y + r) * W + x) * 3;
    buf.copy(out, r * w * 3, from, from + w * 3);
  }
  return { buf: out, w, h };
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help || !a.file || !a.out) {
    console.log('用法：node scripts/dump-crops.mjs --file <视频> --out <目录> [--limit 400] [--pad 0.3]');
    process.exit(a.help ? 0 : 1);
  }
  const dir = resolve(a.out);
  mkdirSync(dir, { recursive: true });

  const pipeline = createPlayPipeline({});
  const items = [];
  await decodeAndFeed({
    file: resolve(a.file), fps: 12, width: W, height: H,
    onFrame: (buf, t) => {
      const out = pipeline.push({ t, wall: t * 1000, buf });
      for (const e of out.events ?? []) {
        if (items.length >= a.limit) return;
        const c = crop(buf, e, a.pad, a.minPx, a.window);
        const id = `${String(items.length).padStart(4, '0')}`;
        writeFileSync(join(dir, `${id}.raw`), c.buf);
        items.push({ id, t: +t.toFixed(2), w: c.w, h: c.h, cells: e.cells });
      }
    },
  });

  writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify({ source: basename(a.file), size: [W, H], items }, null, 1)}\n`);
  console.log(`${basename(a.file)} → ${dir}  裁块 ${items.length} 个（${items.filter((i) => i.cells).length} 个带格数）`);
}

main().catch((e) => {
  console.error(e?.stack || String(e));
  process.exit(1);
});
