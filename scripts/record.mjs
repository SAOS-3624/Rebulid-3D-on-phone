#!/usr/bin/env node
/**
 * record.mjs — 录素材 + **录完自检**。
 *
 * 为什么需要自检：第一版只会在 ffmpeg 退出码 0 时说"录好了"，
 * 结果用户中途关掉窗口 / 按 Ctrl+C，拿到一个 **打不开的 mp4**（moov 没写进去），
 * 屏幕上却什么都没提示。现在录完必须过三关：能解析、时长够、画面不是黑的。
 *
 * 为什么要碎片化 mp4：正常 mp4 的索引写在文件**末尾**，进程被硬杀就永远没有索引，
 * 整段报废。`empty_moov + frag_keyframe` 把索引放在开头、每秒一个关键帧，
 * 被砍掉也只剩最后不到 1 秒。
 *
 * 用法（命令行）：
 *   node scripts/record.mjs --out ../footage/normal.mp4 --minutes 10
 *
 * 不想用命令行？双击仓库根目录的「录制素材.cmd」，它走的就是这个文件里的 `record()`。
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FFMPEG = () => process.env.DSH_FFMPEG_PATH || 'ffmpeg';
const FFPROBE = () => process.env.DSH_FFPROBE_PATH || 'ffprobe';

/* ------------------------------------------------------------------ *
 * 录完自检
 * ------------------------------------------------------------------ */

/** 能不能解析出时长。解析不出 = 文件坏了（moov 没写完）。 */
export function probeSeconds(path) {
  const r = spawnSync(FFPROBE(), [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path,
  ], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  if (r.status !== 0) return null;
  const v = Number(String(r.stdout).trim());
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** 抽中段一帧缩到 64×36 灰度，返回平均亮度（0–255）。黑屏 ≈ 0–8。 */
export function meanLuma(path, atSec) {
  const r = spawnSync(FFMPEG(), [
    '-v', 'error', '-ss', String(Math.max(0, atSec)), '-i', path,
    '-frames:v', '1', '-vf', 'scale=64:36', '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
  ], { windowsHide: true, timeout: 20000, maxBuffer: 1 << 20 });
  const buf = r.stdout;
  if (!buf?.length) return null;
  let sum = 0;
  for (let i = 0; i < buf.length; i += 1) sum += buf[i];
  return Math.round(sum / buf.length);
}

/**
 * 抽一张预览图，让人**一眼看出录到了什么**。
 *
 * 为什么必须有：抓的是桌面，用户如果没把游戏切到前台，录到的就是别的窗口 ——
 * 文件不黑、自检也会过，但内容是错的。一张图能立刻暴露这种事。
 */
export function grabPreview(path, atSec, out) {
  const r = spawnSync(FFMPEG(), [
    '-v', 'error', '-ss', String(Math.max(0, atSec)), '-i', path,
    '-frames:v', '1', '-vf', 'scale=640:-2', '-y', out,
  ], { windowsHide: true, timeout: 20000 });
  return r.status === 0 && existsSync(out) ? out : null;
}

/**
 * 录完的验收。**没通过就不许说"录好了"。**
 * @returns {{ok:boolean, seconds:number|null, luma:number|null, problems:string[]}}
 */
export function verify(path) {
  const problems = [];
  if (!existsSync(path)) return { ok: false, seconds: null, luma: null, problems: ['文件不存在'] };
  const size = statSync(path).size;
  if (size < 1024) {
    return { ok: false, seconds: null, luma: null, problems: [`文件只有 ${size} 字节，说明 ffmpeg 根本没写东西`] };
  }
  const seconds = probeSeconds(path);
  if (seconds == null) {
    problems.push('文件打不开（mp4 的索引没写进去）—— 多半是录制中途被强行关掉/杀掉');
    return { ok: false, seconds: null, luma: null, problems };
  }
  const luma = meanLuma(path, seconds / 2);
  if (luma == null) problems.push('抽不出画面帧');
  else if (luma < 8) problems.push(`画面几乎是黑的（平均亮度 ${luma}/255）—— 游戏大概是独占全屏，改成窗口化/无边框`);
  return { ok: problems.length === 0, seconds, luma, problems };
}

/* ------------------------------------------------------------------ *
 * 录制
 * ------------------------------------------------------------------ */

/**
 * @param {object} o
 * @param {string} o.out         输出 mp4 绝对路径
 * @param {number} o.minutes     录多久
 * @param {number} [o.fps=12]    帧率（别改，所有阈值按秒折算）
 * @param {string} [o.scale='1280x720'] 输出尺寸（16:9）
 * @param {number} [o.waitSec=5] 开始前倒计时
 * @param {boolean} [o.verify=true] 录完是否自检
 * @returns {Promise<{path:string, seconds:number|null, luma:number|null, problems:string[], ok:boolean}>}
 */
export async function record(o) {
  const out = resolve(o.out);
  const minutes = Number(o.minutes) || 10;
  const fps = Number(o.fps) || 12;
  const waitSec = o.waitSec ?? 5;

  // `1280x720` 要拆成 w/h：**pad 只认 `w:h:x:y`，不认 `1280x720`**，
  // 直接塞进 pad 会得到 -22（Invalid argument），文件一个字节都不写。
  const [sw, sh] = String(o.scale ?? '1280x720').split(/[x:]/).map(Number);
  if (!(sw > 0 && sh > 0)) throw new Error(`scale 格式不对：${o.scale}（要 1280x720）`);

  mkdirSync(dirname(out), { recursive: true });

  // 注意**不要**加 `-nostdin`：要靠往 stdin 写 `q` 让 ffmpeg 优雅收尾。
  const args = [
    '-hide_banner', '-v', 'warning', '-y',
    '-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', '0', '-i', 'desktop',
    '-t', String(Math.round(minutes * 60)),
    // 保持比例、留黑边、不拉伸（桌面多半不是 16:9）。黑边每帧一样，不触发像素门。
    '-vf', `scale=${sw}:${sh}:force_original_aspect_ratio=decrease:flags=fast_bilinear`
      + `,pad=${sw}:${sh}:-1:-1:color=black`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
    // 每秒一个关键帧 + 碎片化：被硬杀也只剩最后不到 1 秒，不会整段报废
    '-g', String(fps), '-flush_packets', '1',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    out,
  ];

  for (let s = waitSec; s > 0; s -= 1) {
    process.stdout.write(`\r${s} 秒后开始，现在切到游戏窗口…   `);
    await sleep(1000);
  }
  process.stdout.write('\u0007');   // 开录提示音：切到游戏后看不见控制台，只能靠听
  process.stdout.write('\r● 正在录制中（游戏画面不会有任何变化，这是正常的）\n');

  const t0 = Date.now();
  const child = spawn(FFMPEG(), args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let err = '';
  child.stderr.on('data', (d) => { err = `${err}${d}`.slice(-1500); });

  // 停：先 `q` 让 ffmpeg 自己收尾；3 秒还不退再硬杀（有碎片化兜底，杀也不会坏）
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    try { child.stdin.write('q'); } catch { /* 管道已关 */ }
    setTimeout(() => { try { child.kill(); } catch { /* already gone */ } }, 3000).unref();
  };
  process.on('SIGINT', stop);

  const baseTitle = process.title;
  const mmss = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const timer = setInterval(() => {
    const sec = (Date.now() - t0) / 1000;
    const total = minutes * 60;
    process.title = `● 录制中 ${mmss(sec)} / ${mmss(total)}`;
    process.stdout.write(`\r● 已录 ${Math.floor(sec / 60)}分${String(Math.floor(sec % 60)).padStart(2, '0')}秒`
      + ` · 还剩 ${Math.floor(Math.max(0, total - sec) / 60)}分${String(Math.floor(Math.max(0, total - sec) % 60)).padStart(2, '0')}秒   `);
  }, 1000);

  const code = await new Promise((res) => {
    child.on('error', (e) => { console.log(`\n起不来：${e.message}`); res(-1); });
    child.on('close', (c) => res(c));
  });
  clearInterval(timer);
  process.removeListener('SIGINT', stop);
  process.title = baseTitle;
  process.stdout.write('\n\u0007\u0007\u0007');   // 结束提示音

  if (code !== 0 && !stopping) throw new Error(`ffmpeg 退出 ${code}\n${err.trim()}`);

  const report = o.verify === false
    ? { ok: true, seconds: null, luma: null, problems: [] }
    : verify(out);
  const preview = report.ok && report.seconds
    ? grabPreview(out, report.seconds / 2, out.replace(/\.mp4$/i, '.preview.png'))
    : null;
  return { path: out, ...report, preview };
}

/* ------------------------------------------------------------------ *
 * 命令行入口（被 import 时不执行）
 * ------------------------------------------------------------------ */

function parseArgs(argv) {
  const a = { out: null, minutes: 10, fps: 12, scale: '1280x720', wait: 5 };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--out') a.out = argv[++i];
    else if (k === '--minutes') a.minutes = Number(argv[++i]);
    else if (k === '--fps') a.fps = Number(argv[++i]);
    else if (k === '--scale') a.scale = argv[++i];
    else if (k === '--wait') a.wait = Number(argv[++i]);
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new Error(`不认识的参数：${k}`);
  }
  return a;
}

const here = resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === here;

if (invokedDirectly) {
  const a = parseArgs(process.argv.slice(2));
  if (a.help || !a.out) {
    console.log(`用法：
  node scripts/record.mjs --out <文件.mp4> --minutes 10

可选：--fps 12  --scale 1280x720  --wait 5（开始前的倒计时秒数）

不想用命令行：双击仓库根目录的「录制素材.cmd」。
`);
    process.exit(a.help ? 0 : 1);
  }
  record({ out: a.out, minutes: a.minutes, fps: a.fps, scale: a.scale, waitSec: a.wait })
    .then((r) => {
      if (!r.ok) {
        console.error(`\n录完了，但**这段不能用**：`);
        for (const p of r.problems) console.error(`  · ${p}`);
        console.error(`  文件留在：${r.path}`);
        process.exit(2);
      }
      console.log(`\n✓ 可用：${r.path}  ${r.seconds.toFixed(1)} 秒 · 亮度 ${r.luma}`);
      if (r.preview) console.log(`  预览图（打开看一眼，确认录的是游戏画面）：${r.preview}`);
    })
    .catch((e) => {
      console.error(`\n${e?.message || e}`);
      process.exit(1);
    });
}
