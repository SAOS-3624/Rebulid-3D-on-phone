#!/usr/bin/env node
/**
 * make-synth-corpus.mjs — 生成一套**可以随时重建**的合成语料，用来验证评估协议本身。
 *
 * ## 它证明什么、不证明什么
 *
 * 证明：`eval-wake.mjs` 真的能量出召回和延迟 —— 已知第 3.0 秒冒出一个东西，
 *       它能不能报、报得晚不晚、安静画面会不会乱报。
 * 不证明：精度。合成画面比真实屏幕干净得多，这里的数字**不能当验收数字**，
 *       只能当"工具没坏"的证据。真实素材的数字见 `docs/BASELINE.md`。
 *
 * 为什么值得存在：真实语料要人工录 + 人工标，换台机器就没了。
 * 这一套任何机器上一条命令重建，永远是同一个结果（无随机数）。
 *
 * 用法：
 *   node scripts/make-synth-corpus.mjs                 # → out/synth-corpus/
 *   node scripts/make-synth-corpus.mjs --out 别处 --force
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

const FPS = 12;
const W = 800;
const H = 450;
const EVENT_AT = 3;      // 事件出现在第 3 秒（前面留 3 秒热身 ≥ lagSec）
const CLIP_SEC = 8;

/** 20 个事件：位置 / 大小 / 颜色都不同，覆盖"小东西""大东西""贴边的东西"。 */
const EVENTS = [
  { id: 'e01-mob-center', x: 370, y: 200, w: 60, h: 60, color: '0x5ad02a', kind: 'mob' },
  { id: 'e02-mob-left', x: 90, y: 240, w: 55, h: 55, color: '0x3fae2a', kind: 'mob' },
  { id: 'e03-mob-right', x: 640, y: 210, w: 55, h: 55, color: '0x2ab0a0', kind: 'mob' },
  { id: 'e04-mob-far', x: 400, y: 180, w: 25, h: 25, color: '0x8ad02a', kind: 'mob' },
  { id: 'e05-drop-item', x: 380, y: 300, w: 20, h: 20, color: '0x8a5a2a', kind: 'drop' },
  { id: 'e06-drop-stack', x: 300, y: 310, w: 35, h: 25, color: '0xc0a060', kind: 'drop' },
  // GUI / 全屏红闪**不是像素门该抓的**（太大 → 被判成"场景换了"），那是 P1 的 hud.js 的活。
  // 标成 expect:'hud' 是为了让自检报两个数，而不是把它们藏起来。
  { id: 'e07-gui-open', x: 250, y: 90, w: 300, h: 250, color: '0x9aa4b0', kind: 'ui', expect: 'hud' },
  { id: 'e08-hurt-flash', x: 0, y: 0, w: 800, h: 450, color: '0x7a1a1a', kind: 'hurt', expect: 'hud' },
  { id: 'e09-block-break', x: 350, y: 260, w: 45, h: 45, color: '0x6d6d6d', kind: 'block' },
  { id: 'e10-mob-topleft', x: 60, y: 60, w: 40, h: 40, color: '0x5ad02a', kind: 'mob' },
  { id: 'e11-mob-bottom', x: 400, y: 360, w: 50, h: 50, color: '0x3fae2a', kind: 'mob' },
  { id: 'e12-mob-big', x: 300, y: 150, w: 90, h: 90, color: '0x2a8a2a', kind: 'mob' },
  { id: 'e13-item-right', x: 700, y: 380, w: 22, h: 22, color: '0xd0b040', kind: 'drop' },
  { id: 'e14-door', x: 520, y: 160, w: 70, h: 120, color: '0x8a6a4a', kind: 'block' },
  { id: 'e15-torch', x: 180, y: 150, w: 18, h: 30, color: '0xffc040', kind: 'light' },
  { id: 'e16-mob-pair', x: 460, y: 250, w: 70, h: 40, color: '0x4ac02a', kind: 'mob' },
  // 暗色菜单面板：也是界面，归 P1（之前标成 gate 是标错了，2026-11-27 更正）
  { id: 'e17-menu', x: 300, y: 120, w: 200, h: 180, color: '0x2b2b33', kind: 'ui', expect: 'hud' },
  { id: 'e18-chest', x: 340, y: 300, w: 50, h: 40, color: '0x9a6a30', kind: 'block' },
  { id: 'e19-mob-edge', x: 20, y: 330, w: 45, h: 45, color: '0x5ad02a', kind: 'mob' },
  { id: 'e20-flash-green', x: 200, y: 180, w: 120, h: 80, color: '0x30ff30', kind: 'mob' },
];

/**
 * 一块"安静的屏幕"：底色 + 缓慢的明暗漂移 + 细噪点 + 一条静止的 HUD 条。
 * 刻意不加"缓慢平移的物体"—— 那种东西 2 秒差分也会算成新东西，属于设计内行为，
 * 拿它当误报会冤枉门。
 */
function quietSource(durSec, tint = '0x232a33') {
  return [
    `color=c=${tint}:s=${W}x${H}:r=${FPS}:d=${durSec}`,
    // 缓慢明暗（模拟光照/昼夜）—— 每秒变化远小于 tau，不该触发
    'geq=r=\'r(X,Y)+8*sin(2*PI*T/20)\':g=\'g(X,Y)+8*sin(2*PI*T/20)\':b=\'b(X,Y)+6*sin(2*PI*T/20)\'',
    // 静止的"准星 + 血条"，让画面不是纯色
    'drawbox=x=396:y=221:w=8:h=8:color=0xdddddd@0.7:t=fill',
    'drawbox=x=20:y=420:w=160:h=10:color=0xc03030@0.9:t=fill',
    'noise=alls=4:allf=t',
    'format=yuv420p',
  ].join(',');
}

function run(args) {
  const ffmpegPath = process.env.DSH_FFMPEG_PATH || 'ffmpeg';
  return new Promise((res, rej) => {
    const p = spawn(ffmpegPath, ['-hide_banner', '-v', 'error', '-nostdin', '-y', ...args], {
      stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    });
    let err = '';
    p.stderr.on('data', (d) => { err = `${err}${d}`.slice(-1200); });
    p.on('error', rej);
    p.on('close', (code) => (code === 0 ? res() : rej(new Error(`ffmpeg ${code}\n${err.trim()}`))));
  });
}

async function main() {
  const argv = process.argv.slice(2);
  let out = join(ROOT, 'out/synth-corpus');
  let force = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') out = argv[++i];
    else if (argv[i] === '--force') force = true;
    else if (argv[i] === '-h' || argv[i] === '--help') {
      console.log('用法：node scripts/make-synth-corpus.mjs [--out 目录] [--force]');
      return;
    }
  }

  const normalDir = join(out, 'normal');
  const eventDir = join(out, 'events');
  mkdirSync(normalDir, { recursive: true });
  mkdirSync(eventDir, { recursive: true });

  const enc = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-an'];

  // 正常素材：3 分钟安静画面（够跑出"每小时误报"，也不用等太久）
  const normalFile = join(normalDir, 'synth-quiet.mp4');
  if (!existsSync(normalFile) || force) {
    await run(['-f', 'lavfi', '-i', quietSource(180), ...enc, normalFile]);
    console.log('✓ normal/synth-quiet.mp4  180s');
  }

  for (const e of EVENTS) {
    const file = join(eventDir, `${e.id}.mp4`);
    if (!existsSync(file) || force) {
      const src = quietSource(CLIP_SEC);
      // 事件持续 2 秒（够确认 250ms、也够 2 秒差分看见）
      const box = `drawbox=x=${e.x}:y=${e.y}:w=${e.w}:h=${e.h}:color=${e.color}@0.95:t=fill`
        + `:enable='between(t,${EVENT_AT},${EVENT_AT + 2})'`;
      await run(['-f', 'lavfi', '-i', src, '-vf', box, ...enc, file]);
    }
    // 标注每次都写（改标注不该重编码）
    writeFileSync(file.replace(/\.mp4$/, '.json'), `${JSON.stringify({
      id: e.id, eventAtSec: EVENT_AT, kind: e.kind, expect: e.expect ?? 'gate', synth: true,
    }, null, 2)}\n`);
  }

  console.log(`✓ events/ ${EVENTS.length} 段（事件都在第 ${EVENT_AT}s）`);
  console.log(`\n语料 → ${out}`);
  console.log(`跑评估：node scripts/eval-wake.mjs --normal ${normalDir} --events ${eventDir} --out out/eval-synth.json`);
}

main().catch((e) => {
  console.error(e?.stack || String(e));
  process.exit(1);
});
