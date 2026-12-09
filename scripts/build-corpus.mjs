#!/usr/bin/env node
/**
 * build-corpus.mjs — 按 `eval/corpus.json` 把素材切成评估语料。
 *
 * 为什么不把 mp4 提交进仓库：30 分钟 12fps 的素材一两百 MB，而**切法**才是要留住的东西。
 * 只要 `corpus.json`（谁、从第几秒、切多久、事件在第几秒）在，换台机器重新切一遍即可。
 *
 * 用法：
 *   node scripts/build-corpus.mjs                  # 用 eval/corpus.json → out/wake-corpus/
 *   node scripts/build-corpus.mjs --only events    # 只切事件片段（改标注后重跑很快）
 *   node scripts/build-corpus.mjs --force          # 重切已存在的
 *
 * 输出：
 *   out/wake-corpus/normal/NN-<名前缀>.mp4
 *   out/wake-corpus/events/<id>.mp4 + <id>.json   ← 标注跟着片段走，eval-wake 直接认
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

function parseArgs(argv) {
  const a = { corpus: join(ROOT, 'eval/corpus.json'), out: join(ROOT, 'out/wake-corpus'), only: null, force: false, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--corpus') a.corpus = argv[++i];
    else if (k === '--out') a.out = argv[++i];
    else if (k === '--only') a.only = argv[++i];
    else if (k === '--force') a.force = true;
    else if (k === '--quiet') a.quiet = true;
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new Error(`不认识的参数：${k}`);
  }
  return a;
}

/** 从一段素材里切一段，重编码到统一的 800×450 / 12fps。 */
function cut({ src, startSec, durSec, out, fps, width, height }) {
  const ffmpegPath = process.env.DSH_FFMPEG_PATH || 'ffmpeg';
  // -ss 放在 -i 前面：解码器直接跳到目标点附近再精确丢帧（重编码时是准确的），
  // 比放在后面快一个数量级 —— 源头是 4GB 的录屏，这个差别很要命。
  const args = [
    '-hide_banner', '-v', 'error', '-nostdin', '-y',
    '-ss', String(startSec), '-t', String(durSec),
    '-i', src,
    '-an', '-sn',
    '-vf', `scale=${width}:${height}:flags=area,fps=${fps}`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    out,
  ];
  return new Promise((res, rej) => {
    const p = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => { err = `${err}${d}`.slice(-1500); });
    p.on('error', rej);
    p.on('close', (code) => (code === 0 ? res() : rej(new Error(`ffmpeg ${code}：${basename(src)}\n${err.trim()}`))));
  });
}

const slug = (s) => String(s).replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help) {
    console.log('用法：node scripts/build-corpus.mjs [--corpus eval/corpus.json] [--out out/wake-corpus] [--only normal|events] [--force]');
    return;
  }

  const cfg = JSON.parse(readFileSync(resolve(a.corpus), 'utf8'));
  const fps = cfg.fps ?? 12;
  const [width, height] = String(cfg.size ?? '800x450').split('x').map(Number);
  const root = resolve(cfg.sourceRoot ?? '.');
  const outRoot = resolve(a.out);

  const jobs = [];
  if (!a.only || a.only === 'normal') {
    // 文件名 = <scene>-<序号>.mp4：eval-wake 按「去掉尾部 -数字」归场景，
    // 同一个 scene 的多段会自动合并成一行。序号放最后，别让 03-/04- 这种前缀混进场景名。
    cfg.normal.forEach((n, i) => {
      const scene = slug(n.scene ?? n.id ?? basename(n.src, '.mp4'));
      const name = `${scene}-${i + 1}.mp4`;
      jobs.push({
        kind: 'normal', name, out: join(outRoot, 'normal', name),
        src: resolve(root, n.src), startSec: n.startSec ?? 0, durSec: n.durSec,
      });
    });
  }
  if (!a.only || a.only === 'events') {
    for (const e of cfg.events) {
      jobs.push({
        kind: 'events', name: `${slug(e.id)}.mp4`, out: join(outRoot, 'events', `${slug(e.id)}.mp4`),
        src: resolve(root, e.src), startSec: e.startSec ?? 0, durSec: e.durSec,
        sidecar: { id: e.id, eventAtSec: e.eventAtSec, kind: e.kind ?? null, note: e.note ?? null, src: e.src, startSec: e.startSec ?? 0 },
      });
    }
  }

  // 两个目录都建出来：一条事件都没标的时候，`--events <空目录>` 也该是合法输入
  mkdirSync(join(outRoot, 'normal'), { recursive: true });
  mkdirSync(join(outRoot, 'events'), { recursive: true });

  for (const j of jobs) {
    if (!existsSync(j.src)) throw new Error(`源文件不存在：${j.src}`);
    if (existsSync(j.out) && !a.force) {
      if (!a.quiet) console.log(`· 跳过（已存在）${j.name}`);
    } else {
      mkdirSync(dirname(j.out), { recursive: true });
      await cut({ ...j, fps, width, height });
      if (!a.quiet) console.log(`✓ ${j.name}  ${j.startSec}s +${j.durSec}s`);
    }
    if (j.sidecar) writeFileSync(j.out.replace(/\.mp4$/, '.json'), `${JSON.stringify(j.sidecar, null, 2)}\n`);
  }

  const normalSec = cfg.normal.reduce((s, n) => s + n.durSec, 0);
  console.log(`\n语料 → ${outRoot}`);
  console.log(`  正常 ${cfg.normal.length} 段 / ${(normalSec / 60).toFixed(1)} 分钟`);
  console.log(`  事件 ${cfg.events.length} 段`);
  console.log(`\n跑评估：node scripts/eval-wake.mjs --normal ${join(outRoot, 'normal')} --events ${join(outRoot, 'events')} --out out/eval.json`);
}

main().catch((e) => {
  console.error(e?.stack || String(e));
  process.exit(1);
});
