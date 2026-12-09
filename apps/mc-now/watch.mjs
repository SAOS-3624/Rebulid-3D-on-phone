#!/usr/bin/env node
/**
 * apps/mc-now/watch.mjs — **自动巡检员**：把"看 AI 在干什么"变成一张图 + 一段文字。
 *
 * ## 为什么不让人盯着看
 *
 * 盯着看有两个问题：看久了会累（人），看久了会漏（人）。而"它是不是原地打转"
 * 这件事**根本不需要人眼** —— 有坐标就够了（`apps/mc-now/eye.mjs` 在采）。人眼要看的
 * 只有一件：**画面里到底是什么**（是墙？是水？是它自己的脚？）。
 *
 * 所以这里做的是"把需要人眼的那一小块，压到最小":
 *
 * | 产物 | 谁看 | 多久 |
 * |---|---|---|
 * | `out/watch/latest.png` | agent（看图判读） | 每 60 秒覆盖一次 |
 * | `out/watch/report.md` | agent / 人 | 每 60 秒覆盖一次 |
 * | `out/watch/alerts.jsonl` | 程序 | 实时（由 eye.mjs 写） |
 * | `out/watch/cards/*.png` | 回看 | 每 60 秒一张，最多留 120 张 |
 *
 * ## 巡检卡长什么样
 *
 * 横向三格，**都是第三人称的旁观画面**：
 *
 *     [ 90 秒前 ] [ 45 秒前 ] [ 现在 ]
 *
 * 一格看不出"动没动"，三格一眼就知道。每格左上角烧了时间偏移，
 * 底下烧了这一刻的坐标 —— 图和数字对得上，才判得动。
 *
 * ## 用法
 *
 *     node apps/mc-now/watch.mjs                                  # 每 60 秒出一张卡
 *     node apps/mc-now/watch.mjs --interval 20 --card-every 60
 *     node apps/mc-now/watch.mjs --once                           # 只抓一张就走（调试）
 */

import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';

import { grabFrame, reparkClient } from '../../packages/core/shot.js';
import { coverIntoAt } from '../../packages/core/frames/scale.js';
import { encodePng } from '../../packages/core/frames/png.js';

const USAGE = `用法：node apps/mc-now/watch.mjs [选项]

  --eye-dir <目录>   旁观客户端的游戏目录（默认 D:/Minecraft/.eye）
  --out <目录>       输出目录（默认 out/watch）
  --interval <秒>     多久抓一帧（默认 20）
  --card-every <秒>   多久出一张巡检卡（默认 60）
  --cells <n>         卡片几格（默认 3）
  --cell 640x360      每格尺寸（默认 640x360）
  --serve <url>       PlayNow 服务地址（默认 127.0.0.1:8931）
  --eye <url>         旁观者控制口（默认 127.0.0.1:8933）
  --keep <n>          卡片最多留几张（默认 120）
  --once              抓一张就退出
  --quiet
`;

function parseArgv(argv) {
  const a = {
    eyeDir: process.env.DSH_EYE_DIR || 'D:\\Minecraft\\.eye',
    out: 'out/watch',
    interval: 20,
    cardEvery: 60,
    cells: 3,
    cellW: 640,
    cellH: 360,
    serve: `http://127.0.0.1:${process.env.DSH_PLAY_PORT ?? 8931}`,
    eye: 'http://127.0.0.1:8933',
    keep: 120,
    once: false,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--eye-dir') a.eyeDir = next();
    else if (k === '--out') a.out = next();
    else if (k === '--interval') a.interval = Number(next());
    else if (k === '--card-every') a.cardEvery = Number(next());
    else if (k === '--cells') a.cells = Math.max(2, Number(next()));
    else if (k === '--cell') { const [w, h] = String(next()).split('x').map(Number); a.cellW = w; a.cellH = h; }
    else if (k === '--serve') a.serve = next();
    else if (k === '--eye') a.eye = next();
    else if (k === '--keep') a.keep = Number(next());
    else if (k === '--once') a.once = true;
    else if (k === '--quiet') a.quiet = true;
    else if (k === '-h' || k === '--help') { process.stdout.write(USAGE); process.exit(0); }
    else if (k.startsWith('--')) { process.stderr.write(`不认识的参数：${k}\n\n${USAGE}`); process.exit(1); }
  }
  return a;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const hhmmss = (t = Date.now()) => new Date(t).toTimeString().slice(0, 8);

/** 4x6 的极简数字点阵：图上烧时间/坐标用，不要字体文件。 */
const GLYPHS = {
  0: ['1111', '1001', '1001', '1001', '1001', '1111'],
  1: ['0010', '0110', '0010', '0010', '0010', '0111'],
  2: ['1111', '0001', '1111', '1000', '1000', '1111'],
  3: ['1111', '0001', '1111', '0001', '0001', '1111'],
  4: ['1001', '1001', '1111', '0001', '0001', '0001'],
  5: ['1111', '1000', '1111', '0001', '0001', '1111'],
  6: ['1111', '1000', '1111', '1001', '1001', '1111'],
  7: ['1111', '0001', '0010', '0100', '0100', '0100'],
  8: ['1111', '1001', '1111', '1001', '1001', '1111'],
  9: ['1111', '1001', '1111', '0001', '0001', '1111'],
  '-': ['0000', '0000', '1111', '0000', '0000', '0000'],
  '.': ['0000', '0000', '0000', '0000', '0000', '0010'],
  ',': ['0000', '0000', '0000', '0000', '0010', '0100'],
  ':': ['0000', '0010', '0000', '0010', '0000', '0000'],
  '/': ['0001', '0001', '0010', '0100', '1000', '1000'],
  'x': ['1001', '1001', '0110', '0110', '1001', '1001'],
  's': ['0111', '1000', '0110', '0001', '1110', '0000'],
  '+': ['0000', '0010', '1111', '0010', '0000', '0000'],
  'Y': ['1001', '1001', '0110', '0010', '0010', '0010'],
  'N': ['1001', '1101', '1111', '1011', '1001', '1001'],
  'P': ['1111', '1001', '1111', '1000', '1000', '1000'],
  'H': ['1001', '1001', '1111', '1001', '1001', '1001'],
  'A': ['0110', '1001', '1111', '1001', '1001', '1001'],
  'I': ['1111', '0110', '0110', '0110', '0110', '1111'],
  ' ': ['0000', '0000', '0000', '0000', '0000', '0000'],
};

/** 在 RGB 缓冲上写一串字（黑底 + 白字描边，亮暗背景都看得清）。 */
function burnText(buf, width, height, x0, y0, text, { scale = 2, color = [255, 255, 255], shadow = [0, 0, 0] } = {}) {
  const px = (x, y, c) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const i = (y * width + x) * 3;
    buf[i] = c[0]; buf[i + 1] = c[1]; buf[i + 2] = c[2];
  };
  let cx = x0;
  for (const ch of String(text)) {
    const g = GLYPHS[ch] ?? GLYPHS[ch.toUpperCase()] ?? GLYPHS[' '];
    for (let r = 0; r < 6; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        if (g[r][c] !== '1') continue;
        for (let dy = 0; dy < scale; dy += 1) {
          for (let dx = 0; dx < scale; dx += 1) {
            // 先画一圈影子（偏移 1px），再画本体
            px(cx + c * scale + dx + 1, y0 + r * scale + dy + 1, shadow);
            px(cx + c * scale + dx + 1, y0 + r * scale + dy - 1, shadow);
            px(cx + c * scale + dx - 1, y0 + r * scale + dy + 1, shadow);
            px(cx + c * scale + dx + 1, y0 + r * scale + dy + 1, shadow);
            px(cx + c * scale + dx, y0 + r * scale + dy, color);
          }
        }
      }
    }
    cx += (4 * scale) + scale; // 字距 1 个点
  }
  return cx;
}

/**
 * 把 n 帧拼成一张横向巡检卡。
 * @param {Array<{buf:Buffer,width:number,height:number,t:number,label:string,sub:string}>} frames
 * @param {number} cw 每格宽
 * @param {number} ch 每格高
 */
function composeCard(frames, cw, ch, gap = 4) {
  const n = frames.length;
  const W = n * cw + (n - 1) * gap;
  const H = ch;
  const out = Buffer.alloc(W * H * 3, 12);
  frames.forEach((f, i) => {
    const dx = i * (cw + gap);
    coverIntoAt(f.buf, f.width, f.height, out, W, dx, 0, cw, ch);
    // 边框：区分格子（最后一格描红边 = "现在"）
    const edge = i === n - 1 ? [235, 70, 60] : [70, 70, 70];
    for (let x = dx; x < dx + cw; x += 1) {
      for (let k = 0; k < 2; k += 1) {
        const a = (k * W + x) * 3; const b = ((H - 1 - k) * W + x) * 3;
        out[a] = edge[0]; out[a + 1] = edge[1]; out[a + 2] = edge[2];
        out[b] = edge[0]; out[b + 1] = edge[1]; out[b + 2] = edge[2];
      }
    }
    for (let y = 0; y < H; y += 1) {
      for (const xx of [dx, dx + cw - 1, dx + cw - 2]) {
        const i2 = (y * W + xx) * 3;
        out[i2] = edge[0]; out[i2 + 1] = edge[1]; out[i2 + 2] = edge[2];
      }
    }
    // 烧字：左上角时间标签，左下角副标题（坐标/血量）
    burnText(out, W, H, dx + 8, 8, f.label, { scale: 2 });
    if (f.sub) burnText(out, W, H, dx + 8, H - 24, f.sub, { scale: 2, color: [200, 240, 190] });
  });
  return { buf: out, width: W, height: H };
}

/** 读 tool.jsonl 的尾巴（只 seek 到尾部读，几万行的文件整读会越来越慢）。 */
function tailJsonl(file, maxRows = 400, maxBytes = 512 * 1024) {
  let fd = null;
  try {
    const st = statSync(file);
    const want = Math.min(st.size, maxBytes);
    const start = Math.max(0, st.size - want);
    const buf = Buffer.allocUnsafe(want);
    fd = openSync(file, 'r');
    readSync(fd, buf, 0, want, start);
    let lines = buf.toString('utf8').split('\n').filter(Boolean);
    // 起点不在行首时，第一条是半行，丢掉
    if (start > 0 && lines.length) lines.shift();
    const rows = [];
    for (const l of lines.slice(-maxRows)) {
      try { rows.push(JSON.parse(l)); } catch { /* 半行 */ }
    }
    return rows;
  } catch {
    return [];
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* 已关 */ } }
  }
}

async function getJson(url, ms = 1500) {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    const r = await fetch(url, { signal: ctl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

function actionsSummary(rows) {
  const dist = {};
  for (const r of rows) {
    const k = r.action ?? r.reason ?? '?';
    dist[k] = (dist[k] ?? 0) + 1;
  }
  const top = Object.entries(dist).sort((a, b) => b[1] - a[1]);
  return { dist, top };
}

/** 连续相同动作的最长长度（判断"在一件事上打转"）。 */
function longestRun(rows, key = 'action') {
  let best = 0; let bestName = '';
  let run = 0; let prev = null;
  for (const r of rows) {
    const v = r[key] ?? null;
    if (v && v === prev) run += 1; else { run = 1; prev = v; }
    if (run > best) { best = run; bestName = v ?? ''; }
  }
  return { len: best, name: bestName };
}

async function main() {
  const a = parseArgv(process.argv.slice(2));
  const outDir = resolve(a.out);
  const cardsDir = join(outDir, 'cards');
  mkdirSync(cardsDir, { recursive: true });
  const say = (m) => { if (!a.quiet) process.stdout.write(`${m}\n`); };

  const latestPng = join(outDir, 'latest.png');
  const reportFile = join(outDir, 'report.md');
  const historyFile = join(outDir, 'frames.jsonl');

  /** 环形缓冲：最近 `cells * 3` 帧（够挑"90 秒前"）。 */
  const ring = [];
  const RING_MAX = Math.max(a.cells * 3, 6);
  let frames = 0;
  let misses = 0;
  let consecutiveMiss = 0;
  let lastCardAt = 0;
  let cardCount = 0;
  let startedAt = Date.now();
  let lastGrabMs = 0;

  async function snap() {
    const t0 = Date.now();
    const f = await grabFrame({ camDir: a.eyeDir, backend: 'window' });
    lastGrabMs = Date.now() - t0;
    if (!f) {
      misses += 1;
      consecutiveMiss += 1;
      if (consecutiveMiss === 1) say(`⚠️ [${hhmmss()}] 抓不到 eye 的画面（窗口最小化/被压小/客户端没起？）`);
      /**
       * **连续抓不到 → 救窗口**（复现过一次：客户区被压成 0×0）。
       *
       * 症状：进程活着、日志还在写、DWM 还在合成，但客户区是 `0 × 0` ——
       * 因为窗口被压成了 237×39 那种"最小尺寸"。GPU 对 0 面积的表面不渲染，
       * PrintWindow 拿到的就是空。这不修会一直瞎下去（实测瞎了 9 分钟）。
       *
       * `reparkClient` 会先 SW_RESTORE 再给客户区尺寸**下限**（1280×720）。
       */
      if (consecutiveMiss === 3) {
        const ok = reparkClient({ camDir: a.eyeDir, width: 1280, height: 720 });
        say(`   ${ok ? '🔧 已经把 eye 的窗口修复到 1280×720' : '⚠️ 窗口修复失败（进程是不是没了？）'}`);
      }
      if (consecutiveMiss === 6) say('   ⚠️ 连续 6 次抓不到 —— 这张卡先不出，避免拿旧帧冒充现在');
      return null;
    }
    consecutiveMiss = 0;
    frames += 1;
    const item = { ...f, at: Date.now() };
    ring.push(item);
    while (ring.length > RING_MAX) ring.shift();
    try {
      appendFileSync(historyFile, `${JSON.stringify({ at: item.at, w: f.width, h: f.height, backend: f.backend, ms: lastGrabMs })}\n`);
    } catch { /* 非关键 */ }
    return item;
  }

  async function makeCard(allowStale = false) {
    if (ring.length < 2) return null;
    /**
     * **画面已经瞎了就别出卡。**
     *
     * 原来 `lastCardAt` 取的是"最后一帧的时间"，抓不到帧时它不前进 →
     * 每一轮循环都判定"该出卡了"，于是拿同一批旧帧刷出 14 张一模一样的卡，
     * report 里的时间戳也停在旧值（13:05:36 连着 14 条）。看起来"巡检在跑"，
     * 实际上**它盯的是一具尸体**。现在用墙钟，且瞎了就不出。
     */
    if (consecutiveMiss >= 3 && !allowStale) return null;
    const now = ring.at(-1);
    const span = a.cardEvery * 1000;
    // 从环形缓冲里按"距今多久"挑格子（最新的永远在最后一格）
    const picks = [];
    for (let i = a.cells - 1; i >= 0; i -= 1) {
      if (i === 0) { picks.push(now); continue; }
      const wantAt = now.at - (span * i) / (a.cells - 1);
      let best = ring[0];
      for (const r of ring) {
        if (Math.abs(r.at - wantAt) < Math.abs(best.at - wantAt)) best = r;
      }
      picks.push(best);
    }
    const ai = await getJson(`${a.eye}/ai`);
    const frames2 = picks.map((f) => {
      const ago = Math.round((now.at - f.at) / 1000);
      return {
        buf: f.buf,
        width: f.width,
        height: f.height,
        label: ago === 0 ? 'NOW' : `-${ago}s`,
        sub: '',
      };
    });
    // 只在最后一格烧坐标（历史格的坐标得回溯 pos.jsonl，不值当）
    if (ai?.x != null) {
      frames2[frames2.length - 1].sub = `${ai.x.toFixed(0)} , ${ai.y.toFixed(0)} , ${ai.z.toFixed(0)}  HP${ai.hp == null ? '?' : Math.round(ai.hp)}`;
    }
    const card = composeCard(frames2, a.cellW, a.cellH);
    const png = encodePng(card.buf, card.width, card.height, { level: 5 });

    const name = `${hhmmss(now.at).replace(/:/g, '')}.png`;
    const file = join(cardsDir, name);
    writeFileSync(file, png);
    // latest.png 用 rename 原子替换，避免 agent 读到半个文件
    const tmp = join(outDir, `.latest-${process.pid}.png`);
    writeFileSync(tmp, png);
    try { renameSync(tmp, latestPng); } catch { writeFileSync(latestPng, png); }
    cardCount += 1;
    // 注意：`lastCardAt` 由调用方用**墙钟**设置，这里不要动它（见循环里的注释）

    // 清理旧卡
    try {
      const list = readdirSync(cardsDir).filter((n) => n.endsWith('.png')).sort();
      while (list.length > a.keep) {
        const old = list.shift();
        try { unlinkSync(join(cardsDir, old)); } catch { /* 别人删了 */ }
      }
    } catch { /* 清理失败不影响巡检 */ }

    // ── 报告 ──
    const rows = tailJsonl(join('out', 'play', 'tool.jsonl'), 400).slice(-40);
    const { top } = actionsSummary(rows);
    const run = longestRun(rows);
    const status = await getJson(`${a.serve}/status`);
    const st = ai?.stats ?? {};
    const md = [
      `# AI 巡检 · ${new Date(now.at).toLocaleString('zh-CN')}`,
      '',
      '## 位置 / 状态（每秒采一次，来自服务器 RCON）',
      ai?.online
        ? `- 坐标 \`${ai.x}, ${ai.y}, ${ai.z}\` · 朝向 yaw=${ai.yaw} pitch=${ai.pitch} · 血 ${ai.hp ?? '?'}`
        : '- ⚠️ **不在服务器里**（掉线 / 死亡等待重生）',
      `- 到旁观者距离 ${ai?.distFromEye ?? '?'} 格 · 采样 ${st.samples ?? 0} 次 · 掉线 ${st.misses ?? 0} 次`,
      `- 卡住：现在 ${st.stuckNowSec ?? 0}s · 累计 ${st.stuckCount ?? 0} 次 / 共 ${st.stuckTotalSec ?? 0}s · 最长 ${st.maxStuckSec ?? 0}s`,
      `- 总位移 ${(st.travel ?? 0).toFixed(1)} 格 · 死亡 ${st.deaths ?? 0} 次 · 最低血 ${st.minHealth ?? '?'}`,
      '',
      '## 最近 40 轮决策（out/play/tool.jsonl）',
      `- 动作分布：${top.map(([k, v]) => `${k}×${v}`).join(' · ') || '（还没有数据）'}`,
      `- 最长连续同一动作：**${run.len} 次 ${run.name}**${run.len >= 4 ? '  ⚠️ 在一件事上打转' : ''}`,
      `- blind（没图）：${rows.filter((r) => r.blind).length}/${rows.length} · cells 中位数 ${(() => {
        const cs = rows.map((r) => r.cells).filter(Number.isFinite).sort((x, y) => x - y);
        return cs.length ? cs[Math.floor(cs.length / 2)] : '-';
      })()}`,
      status ? `- 服务：frames ${status.frames} · sheets ${status.sheets} · blind ${status.blind} · frozenWarns ${status.frozenWarns} · pending ${status.pool?.pending}` : '- 服务：连不上 /status',
      '',
      '## 最近 10 轮明细',
      '```',
      ...rows.slice(-10).map((r) => `${String(r.at ?? '').slice(11, 19)} ${String(r.action ?? r.reason).padEnd(7)} ${String(r.reason ?? '').padEnd(13)} ${String(r.elapsedMs ?? '').padStart(5)}ms cells=${r.cells ?? '-'}${r.blind ? ' BLIND' : ''}`),
      '```',
      '',
      `> 图：\`out/watch/latest.png\`（${a.cells} 格横排，跨度 ${a.cardEvery} 秒；最后一格描红边 = 现在）`,
      `> 抓帧 ${frames} 次 / 失败 ${misses} 次 / 单帧 ${lastGrabMs}ms`,
      '',
    ].join('\n');
    writeFileSync(reportFile, md);
    say(`📸 [${hhmmss(now.at)}] 巡检卡 #${cardCount}  帧${frames} 缺${misses} 抓${lastGrabMs}ms`
      + `  位置 ${ai?.online ? `${ai.x},${ai.y},${ai.z}` : '离线'}  卡住${st.stuckNowSec ?? 0}s`);
    return { file, png };
  }

  say(`👁  巡检 ${a.eyeDir} → ${outDir}（每 ${a.interval}s 抓一帧，每 ${a.cardEvery}s 一张卡）`);

  if (a.once) {
    const f = await snap();
    if (!f) { process.stderr.write('抓不到画面\n'); process.exit(1); }
    await sleep(300);
    await snap();
    const c = await makeCard();
    process.stdout.write(`${c ? c.file : '（只有一帧，没做卡）'}\n`);
    process.exit(0);
  }

  let stopped = false;
  (async () => {
    while (!stopped) {
      await snap();
      // 墙钟判定：抓不到帧时也要按节奏试，不能因为 now.at 不前进就狂刷
      if (Date.now() - lastCardAt >= a.cardEvery * 1000 - 200) {
        const c = await makeCard();
        if (c) lastCardAt = Date.now();
      }
      await sleep(a.interval * 1000);
    }
  })().catch((e) => { process.stderr.write(`巡检挂了：${e?.stack || e}\n`); process.exit(1); });

  const bye = () => { stopped = true; setTimeout(() => process.exit(0), 200); };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}

main().catch((e) => {
  process.stderr.write(`${e?.stack || e}\n`);
  process.exit(1);
});
