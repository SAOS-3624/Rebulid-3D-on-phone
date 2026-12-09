#!/usr/bin/env node
/**
 * eval-wake.mjs — 唤醒评估协议。**这个文件的存在意义是：没有它的数字，不许调参。**
 *
 * 输出三个数，别的都不算成绩：
 *   ① 误报/小时   —— 正常素材里每小时的唤醒次数（越低越好）
 *   ② 召回        —— 事件素材里被唤醒的比例（越高越好）
 *   ③ 平均延迟    —— 事件标注时刻 → 第一次唤醒（中位数，毫秒）
 *
 * ## 「一次唤醒」的判定
 *
 * **只认 `r.sheet?.outcome === 'event'`** —— 也就是"真的攒够了一张图、可以发请求给模型了"。
 * 不用 `novelty.push()` 返回的事件数：像素门可能在同帧报 3 个块，那只叫"一次决策"，
 * 也不含"出图那 34ms 没跑完"的情况。口径必须和产品一致，否则优化的是一串不存在的数字。
 *
 * ## 时钟
 *
 * 喂给 pipeline 的 `t/wall` 是**按帧号折算的合成时钟**（`t = n / fps`），不是真实耗时。
 * 这样同一段素材在任何机器、任何负载下结果逐字节相同；真实耗时另开一列（`costUs`）。
 *
 * ## 用法
 *
 *   node scripts/eval-wake.mjs --normal out/wake-corpus/normal.mp4 \
 *                              --events out/wake-corpus/events
 *   node scripts/eval-wake.mjs --normal eval/normal/ --events eval/corpus.json --out out/eval.json
 *   node scripts/eval-wake.mjs --normal ... --events ... --set gate.tau=22
 *
 * 事件素材的标注（按优先级）：
 *   1. `--events <corpus.json>`：`{ clips: [{ file, eventAtSec, kind }] }`
 *   2. 事件目录里的 `manifest.json`：同上
 *   3. 每个片段旁边 `<名字>.json`：`{ "eventAtSec": 3.2 }`
 *   4. 都没有 → 用 `--event-at`（默认 3 秒），并打一条 warning（说明这批数字不严谨）
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPlayPipeline } from '../packages/core/pipeline.js';
import { parseAssignments, resolveParams } from '../packages/core/params.js';

/* ------------------------------------------------------------------ *
 * 纯函数：指标计算（可单测，不碰 ffmpeg）
 * ------------------------------------------------------------------ */

/**
 * 泊松 CDF：P(X ≤ k | λ)。
 * 误报是"稀有计数"，用正态近似在 k 小的时候会给出负数下界，所以老老实实算。
 */
function poissonCdf(k, lambda) {
  if (lambda <= 0) return 1;
  let term = Math.exp(-lambda);
  let sum = term;
  for (let i = 1; i <= k; i += 1) {
    term *= lambda / i;
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return Math.min(1, sum);
}

/** 解 cdf(k, λ) = q（cdf 随 λ 单调递减）。用来反推置信上下界。 */
function poissonSolve(k, q) {
  if (k < 0) return 0;
  let lo = 0;
  let hi = Math.max(8, (k + 1) * 6);
  while (poissonCdf(k, hi) > q) hi *= 2;
  for (let i = 0; i < 60; i += 1) {
    const mid = (lo + hi) / 2;
    if (poissonCdf(k, mid) > q) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * 观测到 `wakes` 次、共 `seconds` 秒，折算成每小时，并给出**单侧 95% 区间**。
 *
 * 为什么要这个：10 分钟里 0 次报警，不等于"0 次/小时" —— 它只说明
 * "真值大概不超过 18 次/小时"。不带区间的 0 会把人骗得很高兴。
 * k=0 时上界 = 3/T，就是常说的"三次法则"。
 */
export function rateCi(wakes, seconds, conf = 0.95) {
  if (!(seconds > 0)) return { perHour: 0, lo: 0, hi: 0 };
  const alpha = 1 - conf;
  const hours = seconds / 3600;
  const upper = poissonSolve(wakes, alpha);            // cdf(k, λ) = 0.05
  const lower = wakes === 0 ? 0 : poissonSolve(wakes - 1, 1 - alpha);
  return {
    perHour: +(wakes / hours).toFixed(1),
    lo: +(lower / hours).toFixed(1),
    hi: +(upper / hours).toFixed(1),
  };
}

/** 零报警时，要录多久才能把 95% 上界压到 `target` 以下。 */
export function minutesForUpper(targetPerHour, wakes = 0, conf = 0.95) {
  const lam = poissonSolve(wakes, 1 - conf);
  return Math.round((lam / targetPerHour) * 60 * 10) / 10;
}

/** 误报率。`seconds` 是这批正常素材的总时长。 */
export function summarizeNormal(wakes, seconds) {
  const hours = seconds / 3600;
  const ci = rateCi(wakes, seconds);
  return {
    wakes,
    seconds: +seconds.toFixed(2),
    hours: +hours.toFixed(4),
    // 素材不足 1 小时时别四舍五入成 0，保留一位小数
    perHour: ci.perHour,
    // 单侧 95%：汇报这个数时必须带上，否则 10 分钟的 0 会被当成"0 次/小时"
    ci95: { lo: ci.lo, hi: ci.hi },
  };
}

/**
 * 事件匹配。
 *
 * @param {Array<{id:string, file:string, eventAtSec:number, kind?:string, wakes:number[]}>} clips
 * @param {{windowSec?:number, preSec?:number}} opts
 *        `windowSec`：事件发生后多久之内的唤醒算"命中"（默认 3 秒）
 *        `preSec`：事件前这段时间的唤醒记为"早报"（不算命中，但单独统计）
 */
export function scoreEvents(clips, opts = {}) {
  const windowSec = opts.windowSec ?? 3;
  const preSec = opts.preSec ?? 0;
  const rows = clips.map((c) => {
    const inWin = c.wakes.filter((w) => w >= c.eventAtSec && w <= c.eventAtSec + windowSec);
    const pre = c.wakes.filter((w) => w < c.eventAtSec && w >= c.eventAtSec - preSec);
    const hit = inWin.length > 0;
    const latencyMs = hit ? Math.round((inWin[0] - c.eventAtSec) * 1000) : null;
    return {
      id: c.id,
      file: c.file,
      kind: c.kind ?? null,
      // 'gate' = 像素门该抓的；'hud' = 太大/整屏，按设计归 P1 的 hud.js 管
      expect: c.expect ?? 'gate',
      eventAtSec: +c.eventAtSec.toFixed(3),
      wakes: c.wakes.map((w) => +w.toFixed(3)),
      hit,
      latencyMs,
      preWakes: pre.length,
      extraWakes: Math.max(0, inWin.length - 1),
      miss: hit ? null : (c.wakes.length ? 'out-of-window' : 'no-wake'),
    };
  });
  const hitRows = rows.filter((r) => r.hit);
  const lat = hitRows.map((r) => r.latencyMs);
  // 分层召回：GUI/全屏红闪被尺寸带和运动闸挡掉是**设计**，不是漏报，
  // 但也不能从总分里消失 —— 两个数都摆出来。
  const byExpect = {};
  for (const r of rows) {
    const k = r.expect;
    byExpect[k] ??= { total: 0, recalled: 0 };
    byExpect[k].total += 1;
    if (r.hit) byExpect[k].recalled += 1;
  }
  return {
    total: rows.length,
    recalled: hitRows.length,
    recall: rows.length ? +(hitRows.length / rows.length).toFixed(3) : 0,
    latencyMs: {
      median: median(lat),
      p90: pctile(lat, 90),
      max: lat.length ? Math.max(...lat) : null,
    },
    // 事件窗口之外的唤醒（事件前 / 命中后多出来的）都算噪声，但单独列，别混进误报率
    extraWakes: rows.reduce((a, r) => a + r.extraWakes, 0),
    preWakes: rows.reduce((a, r) => a + r.preWakes, 0),
    byExpect,
    clips: rows,
  };
}

/**
 * 按场景拆开统计。
 *
 * 为什么要拆：一个全局阈值在 A 房间能用、到 B 房间就废（`docs/TRANSFER.md` §3）。
 * 把两段混成一个"误报/小时"，等于把"这个场景干净"和"门不吵"混为一谈。
 * 所以这里**不给混合数当结论**，只给分场景的表 —— 混合数照样输出，但只作参考。
 *
 * 场景 id 从文件名来：去掉扩展名、去掉开头的序号、去掉结尾的 `-数字`。
 * 例：`01-house.mp4` → `house`；`cave-2.mp4` → `cave`；`mc-1101-0714.mp4` → `mc-1101-0714`。
 */
export function summarizeScenes(perFile) {
  const map = new Map();
  for (const f of perFile) {
    const scene = String(f.file)
      .replace(/\.[^.]+$/, '')
      .replace(/^\d+[-_]/, '')
      .replace(/[-_]\d+$/, '');
    const cur = map.get(scene) ?? { scene, files: 0, seconds: 0, wakes: 0, suppressed: 0 };
    cur.files += 1;
    cur.seconds += f.seconds;
    cur.wakes += f.wakes;
    cur.suppressed += f.suppressed ?? 0;
    map.set(scene, cur);
  }
  return [...map.values()].map((s) => {
    const ci = rateCi(s.wakes, s.seconds);
    return {
      ...s,
      seconds: +s.seconds.toFixed(1),
      perHour: ci.perHour,
      ci95: { lo: ci.lo, hi: ci.hi },
    };
  });
}

const median = (arr) => {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const pctile = (arr, p) => {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))];
};


/* ------------------------------------------------------------------ *
 * ffmpeg：按固定帧率解码成 rgb24
 * ------------------------------------------------------------------ */

function ffmpegArgs({ file, fps, width, height, limitSec }) {
  const base = ['-hide_banner', '-v', 'error', '-nostdin'];
  const dur = limitSec > 0 ? ['-t', String(limitSec)] : [];
  return [
    ...base, ...dur,
    '-i', file,
    '-an', '-sn',
    '-vf', `scale=${width}:${height}:flags=area,fps=${fps}`,
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
  ];
}

/**
 * 解一段视频，逐帧回调。**同步回调**，调用方在里面跑 pipeline（和采集路径一致）。
 *
 * @returns {Promise<{frames:number, seconds:number, costUs:number[], stderr:string}>}
 */
export function decodeAndFeed({ file, fps, width, height, limitSec = 0, onFrame }) {
  const ffmpegPath = process.env.DSH_FFMPEG_PATH || 'ffmpeg';
  const child = spawn(ffmpegPath, ffmpegArgs({ file, fps, width, height, limitSec }), {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const need = width * height * 3;
  let acc = null;
  let filled = 0;
  let n = 0;        // 已处理完的帧数
  let seq = 0;      // 已派发的帧数（时间戳按它算，不能按 n —— n 在异步链里才加）
  let stderr = '';
  const costUs = [];

  child.stderr.on('data', (d) => { stderr = `${stderr}${d}`.slice(-2000); });

  // onFrame 可以返回 Promise：那就暂停 ffmpeg 的 stdout，等它跑完再继续。
  // 这样语义编码（110ms/次）能塞进同一遍解码，又不把整段帧攒在内存里。
  let chain = Promise.resolve();
  let paused = false;
  function feed(buf, t) {
    chain = chain.then(async () => {
      const s0 = process.hrtime.bigint();
      const r = onFrame(buf, t, n);
      costUs.push(Number(process.hrtime.bigint() - s0) / 1000);
      n += 1;
      if (r && typeof r.then === 'function') {
        if (!paused) { child.stdout.pause(); paused = true; }
        await r;
        paused = false;
        child.stdout.resume();
      }
    });
  }

  return new Promise((res, rej) => {
    child.on('error', rej);
    child.on('close', async (code) => {
      await chain;
      // ffmpeg 被杀（--limit）退出码不是 0，别当失败
      if (code !== 0 && !n) {
        rej(new Error(`ffmpeg 退出 ${code}：${basename(file)}\n${stderr.trim()}`));
        return;
      }
      res({ frames: n, seconds: n / fps, costUs, stderr });
    });

    child.stdout.on('data', (chunk) => {
      let off = 0;
      while (off < chunk.length) {
        if (filled === 0 && chunk.length - off >= need) {
          // 整帧在一个 chunk 里：零拷贝喂进去，pipeline 自己会拷贝它要留的帧
          feed(chunk.subarray(off, off + need), seq / fps);
          seq += 1;
          off += need;
          continue;
        }
        if (filled === 0) acc = Buffer.allocUnsafe(need);
        const take = Math.min(chunk.length - off, need - filled);
        chunk.copy(acc, filled, off, off + take);
        filled += take;
        off += take;
        if (filled === need) {
          const b = acc;
          const tt = seq / fps;
          acc = null;
          filled = 0;
          seq += 1;
          feed(b, tt);
        }
      }
    });


  });
}

/* ------------------------------------------------------------------ *
 * 语料发现
 * ------------------------------------------------------------------ */

const VIDEO_EXT = new Set(['.mp4', '.mkv', '.mov', '.webm', '.avi']);

function listVideos(path) {
  const p = resolve(path);
  if (!existsSync(p)) throw new Error(`路径不存在：${p}`);
  if (statSync(p).isFile()) return [p];
  return readdirSync(p)
    .filter((f) => VIDEO_EXT.has(extname(f).toLowerCase()))
    .sort()
    .map((f) => join(p, f));
}

/**
 * 读事件标注。三种来源，见文件头的优先级说明。
 * @returns {Array<{file:string, eventAtSec:number|null, kind:string|null}>}
 */
export function loadEventSpec(eventsPath, defaultAt = null) {
  const p = resolve(eventsPath);
  const warn = [];

  // 形式 1/2：一个 json 清单
  const isJson = extname(p).toLowerCase() === '.json';
  let manifestPath = null;
  if (isJson) manifestPath = p;
  else if (existsSync(join(p, 'manifest.json'))) manifestPath = join(p, 'manifest.json');

  const fresh = statSync(p);
  const baseDir = isJson ? dirname(p) : (fresh.isDirectory() ? p : dirname(p));

  const files = isJson ? [] : listVideos(p);
  const specs = [];

  if (manifestPath) {
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const list = Array.isArray(raw) ? raw : (raw.clips ?? raw.events ?? []);
    for (const it of list) {
      const file = resolve(baseDir, it.file ?? it.path ?? '');
      // 一段长素材里有多件事：`{ file, events: [{ atSec, kind, expect }] }`
      // —— 一次解码，多个事件共用同一条管线（更接近真实：状态是连续的）
      if (Array.isArray(it.events) && it.events.length) {
        const stem = basename(file).replace(/\.[^.]+$/, '');
        it.events.forEach((e, i) => specs.push({
          file,
          id: `${stem}#${i + 1}`,
          eventAtSec: e.atSec ?? e.eventAtSec ?? null,
          kind: e.kind ?? null,
          expect: e.expect ?? it.expect ?? null,
        }));
        continue;
      }
      specs.push({
        file,
        eventAtSec: it.eventAtSec ?? it.atSec ?? it.eventAt ?? null,
        kind: it.kind ?? null,
        expect: it.expect ?? null,
      });
    }
  }

  // 形式 3：每个片段旁边的同名 json
  for (const f of files) {
    if (specs.some((s) => s.file === f)) continue;
    const side = f.replace(/\.[^.]+$/, '.json');
    let at = null;
    let kind = null;
    let expect = null;
    if (existsSync(side)) {
      const j = JSON.parse(readFileSync(side, 'utf8'));
      at = j.eventAtSec ?? j.atSec ?? null;
      kind = j.kind ?? null;
      expect = j.expect ?? null;
    }
    specs.push({ file: f, eventAtSec: at, kind, expect });
  }

  // 形式 4：兜底
  for (const s of specs) {
    if (s.eventAtSec == null) {
      if (defaultAt == null) {
        warn.push(`${basename(s.file)} 没有 eventAtSec 标注，且在窗口内找不到它 —— 跳过`);
        s.skip = true;
      } else {
        s.eventAtSec = defaultAt;
        warn.push(`${basename(s.file)} 没有标注，用 --event-at=${defaultAt}s 兜底（这批数字不严谨）`);
      }
    }
  }
  return { specs: specs.filter((s) => !s.skip), warn };
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */

const fmt = (v, d = 0) => (v == null ? '—' : Number(v).toFixed(d));

async function runNormal(files, ctx) {
  const perFile = [];
  let wakes = 0;
  let seconds = 0;
  let suppressed = 0;
  let frames = 0;
  const costs = [];

  for (const file of files) {
    // 每个文件一条新管线：换场景不该继承上一段的参照环和冷却表
    const pipeline = createPlayPipeline(ctx.pipelineOpts);
    let fileWakes = 0;
    const r = await decodeAndFeed({
      file, fps: ctx.fps, width: ctx.width, height: ctx.height, limitSec: ctx.limitSec,
      onFrame: (buf, t) => {
        const out = pipeline.push({ t, wall: t * 1000, buf });
        if (out.sheet?.outcome === 'event' && t >= ctx.skipSec) fileWakes += 1;
      },
    });
    const st = pipeline.stats();
    suppressed += st.novelty?.suppressed ?? 0;
    frames += r.frames;
    costs.push(...r.costUs);
    wakes += fileWakes;
    const effSec = Math.max(1, r.seconds - Math.min(ctx.skipSec, r.seconds - 1));
    seconds += effSec;
    perFile.push({
      file: basename(file),
      seconds: +effSec.toFixed(2),
      wakes: fileWakes,
      suppressed: st.novelty?.suppressed ?? 0,
      motion: +(st.novelty?.motion ?? 0).toFixed(3),
    });
    if (!ctx.quiet) {
      console.log(`  · ${basename(file)}  ${fmt(r.seconds / 60, 1)} 分钟  ${fileWakes} 次唤醒`
        + `  （运动抑制 ${st.novelty?.suppressed ?? 0} 帧）`);
    }
  }

  return { summary: summarizeNormal(wakes, seconds), perFile, frames, suppressed, costUs: costs };
}

async function runEvents(specs, ctx) {
  const clips = [];
  const costs = [];

  // 同一个文件里的多个事件共用一次解码 + 一条管线：状态连续，跟真实一致
  const byFile = new Map();
  for (const s of specs) {
    if (!byFile.has(s.file)) byFile.set(s.file, []);
    byFile.get(s.file).push(s);
  }

  for (const [file, group] of byFile) {
    const pipeline = createPlayPipeline(ctx.pipelineOpts);
    const wakes = [];
    const r = await decodeAndFeed({
      file, fps: ctx.fps, width: ctx.width, height: ctx.height, limitSec: ctx.limitSec,
      onFrame: (buf, t) => {
        const out = pipeline.push({ t, wall: t * 1000, buf });
        if (out.sheet?.outcome === 'event') wakes.push(out.sheet.t1 ?? t);
      },
    });
    costs.push(...r.costUs);
    for (const s of group) {
      clips.push({
        id: s.id ?? basename(file).replace(/\.[^.]+$/, ''), file,
        kind: s.kind, expect: s.expect, eventAtSec: s.eventAtSec, wakes,
      });
    }
    if (!ctx.quiet) {
      console.log(`  · ${basename(file)}  ${fmt(r.seconds, 1)}s  ${group.length} 个事件  唤醒 ${wakes.length} 次`);
      for (const c of clips.filter((x) => x.file === file)) {
        const row = scoreEvents([c], { windowSec: ctx.windowSec, preSec: ctx.preSec }).clips[0];
        const tag = row.hit ? `✅ +${row.latencyMs}ms` : `❌ ${row.miss}`;
        console.log(`      ${String(c.id).padEnd(22)} @${fmt(c.eventAtSec, 1)}s  ${tag}`
          + `  (窗内唤醒 ${row.wakes.filter((w) => w >= c.eventAtSec && w <= c.eventAtSec + ctx.windowSec).length})`);
      }
    }
  }
  return { summary: scoreEvents(clips, { windowSec: ctx.windowSec, preSec: ctx.preSec }), costUs: costs };
}

function parseArgs(argv) {
  const a = {
    normals: [], events: null, fps: 12, width: 800, height: 450, skipSec: 0,
    windowSec: 3, preSec: 0, eventAt: null, limitSec: 0, target: 4,
    out: null, json: false, quiet: false, check: false,
    sets: [], paramsFile: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--normal') a.normals.push(next());
    else if (k === '--events') a.events = next();
    else if (k === '--fps') a.sets.push(`capture.fps=${Number(next())}`);
    else if (k === '--size') { const [w, h] = String(next()).split('x').map(Number); a.width = w; a.height = h; }
    else if (k === '--window-sec') a.windowSec = Number(next());
    else if (k === '--pre-sec') a.preSec = Number(next());
    else if (k === '--event-at') a.eventAt = Number(next());
    else if (k === '--limit-sec') a.limitSec = Number(next());
    else if (k === '--skip-sec') a.skipSec = Number(next());
    else if (k === '--target') a.target = Number(next());
    else if (k === '--out') a.out = next();
    else if (k === '--set') a.sets.push(...next().split(','));
    else if (k === '--params') a.paramsFile = next();
    else if (k === '--json') a.json = true;
    else if (k === '--quiet') a.quiet = true;
    else if (k === '--check') a.check = true;
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new Error(`不认识的参数：${k}`);
  }
  return a;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help || (!a.normals.length && !a.events)) {
    console.log(`用法：
  node scripts/eval-wake.mjs --normal <视频|目录> [--normal ...] --events <目录|corpus.json> [选项]

输出：误报/小时、召回、平均延迟（中位数/p90）。

选项：
  --window-sec 3      事件发生后多少秒内的唤醒算命中
  --pre-sec 0         事件前多少秒内的唤醒单独记成"早报"，不算误报
  --event-at 3        片段没有标注时的兜底事件时刻（秒）；不给就跳过未标注片段
  --fps 12            采集帧率（同时写进报告）
  --size 800x450      处理分辨率
  --limit-sec N       只跑每段前 N 秒（调试）
  --skip-sec N        统计误报时**跳过每段开头 N 秒**（给速率预算的热身期用：
                      热身期用固定 tau、不受预算约束，算进来会虚高。秒数从"seconds"里也扣掉）
  --target 4          验收目标（次/小时）。零报警时会告诉你样本够不够
  --set k=v,...       任意参数，见 --print-params
  --params p.json     参数文件
  --out 路径          把结果写成 JSON
  --json              只打 JSON，不打人读的表
  --check             只校验素材/标注，不跑

口径：一次"唤醒" = pipeline 产出一张 outcome=event 的图（可以发请求给模型了）。
`);
    process.exit(a.help ? 0 : 1);
  }

  // 参数：文件打底 + --set 覆盖
  let fileParams = {};
  if (a.paramsFile) {
    const raw = JSON.parse(readFileSync(resolve(a.paramsFile), 'utf8'));
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [k2, v2] of Object.entries(v)) fileParams[`${k}.${k2}`] = v2;
      } else fileParams[k] = v;
    }
  }
  const overrides = { ...fileParams, ...parseAssignments(a.sets) };
  const resolved = resolveParams(overrides);
  for (const w of resolved.warnings) console.warn(`⚠️  ${w}`);
  const fps = resolved.values.capture.fps;

  // 语料
  const normalFiles = a.normals.flatMap((p) => listVideos(p));
  let eventSpecs = [];
  let eventWarn = [];
  if (a.events) {
    const loaded = loadEventSpec(a.events, a.eventAt);
    eventSpecs = loaded.specs;
    eventWarn = loaded.warn;
  }
  for (const w of eventWarn) console.warn(`⚠️  ${w}`);

  if (a.check) {
    console.log(`正常素材 ${normalFiles.length} 段：`);
    for (const f of normalFiles) console.log(`  · ${f}`);
    console.log(`事件素材 ${eventSpecs.length} 段：`);
    for (const s of eventSpecs) console.log(`  · ${basename(s.file)}  @${fmt(s.eventAtSec, 2)}s  ${s.kind ?? ''}`);
    return;
  }

  const ctx = {
    fps, width: a.width, height: a.height, limitSec: a.limitSec, skipSec: a.skipSec,
    windowSec: a.windowSec, preSec: a.preSec, quiet: a.quiet,
    pipelineOpts: { width: a.width, height: a.height, params: overrides },
  };

  if (!a.quiet) {
    console.log(`eval-wake · ${a.width}×${a.height} @${fps}fps`
      + ` · 命中窗 ${a.windowSec}s · 参数 ${JSON.stringify(overrides) || '默认'}`);
    console.log('口径：一次唤醒 = 产出一张 outcome=event 的图\n');
  }


  const t0 = Date.now();
  const normal = normalFiles.length ? await runNormal(normalFiles, ctx) : null;
  const events = eventSpecs.length ? await runEvents(eventSpecs, ctx) : null;
  const wallMs = Date.now() - t0;

  const report = {
    generatedAt: new Date().toISOString(),
    size: `${a.width}x${a.height}`,
    fps,
    params: resolved.values,
    overrides,
    windowSec: a.windowSec,
    preSec: a.preSec,
    target: a.target,
    normal: normal && {
      ...normal.summary,
      // 分场景的表才是结论；上面那个 perHour 是混合数，只作参考
      scenes: summarizeScenes(normal.perFile),
      files: normal.perFile,
      frames: normal.frames,
      suppressedFrames: normal.suppressed,
    },
    events: events && events.summary,
    costUs: {
      p50: +(pctile([...(normal?.costUs ?? []), ...(events?.costUs ?? [])], 50) ?? 0).toFixed(1),
      p95: +(pctile([...(normal?.costUs ?? []), ...(events?.costUs ?? [])], 95) ?? 0).toFixed(1),
    },
    wallMs,
  };

  if (a.out) {
    const out = resolve(a.out);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  }

  if (a.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log('\n' + '='.repeat(64));
  if (normal) {
    const n = report.normal;
    const mins = fmt(n.seconds / 60, 1);
    console.log(`误报   ${n.wakes} 次 / ${mins} 分钟 = ${n.perHour} 次/小时`
      + `  单侧95% [${n.ci95.lo}, ${n.ci95.hi}]（混合数，别当结论）`);
    if (n.wakes === 0 && n.ci95.hi > a.target) {
      console.log(`       ⚠️ 样本不够：零报警要说"≤${a.target}/h"，至少要 `
        + `${minutesForUpper(a.target, 0)} 分钟（现在 ${mins} 分钟，上界还有 ${n.ci95.hi}）`);
    }
    if (n.scenes.length > 1) {
      console.log('       按场景拆：');
      for (const sc of n.scenes) {
        console.log(`         ${sc.scene.padEnd(18)} ${fmt(sc.seconds / 60, 1).padStart(5)} 分钟  `
          + `${String(sc.wakes).padStart(4)} 次  ${String(sc.perHour).padStart(7)} /h`
          + `  上界 ${sc.ci95.hi}`);
      }
      console.log('       ⚠️ 某一段特别干净不代表门不吵 —— 换场景要重标定（docs/TRANSFER.md §3）');
    }
  }
  if (events) {
    const e = report.events;
    console.log(`召回   ${e.recalled}/${e.total} = ${fmt(e.recall * 100, 0)}%`);
    for (const [k, v] of Object.entries(e.byExpect)) {
      if (k === 'gate' && Object.keys(e.byExpect).length === 1) continue;
      console.log(`       其中 ${k === 'gate' ? '像素门该抓的' : '归 P1(HUD) 的'}：${v.recalled}/${v.total}`);
    }
    console.log(`延迟   中位 ${fmt(e.latencyMs.median)}ms · p90 ${fmt(e.latencyMs.p90)}ms · 最大 ${fmt(e.latencyMs.max)}ms`);
    if (e.preWakes) console.log(`       （另有 ${e.preWakes} 次早报、${e.extraWakes} 次重复，未计入上面两项）`);
    const miss = e.clips.filter((c) => !c.hit);
    if (miss.length) {
      console.log(`未召回 ${miss.length} 段：${miss.map((m) => `${m.id}(${m.miss})`).join(', ')}`);
    }
  }
  console.log(`每帧管线 p50 ${fmt(report.costUs.p50, 0)}µs · p95 ${fmt(report.costUs.p95, 0)}µs`
    + ` · 墙钟 ${fmt(wallMs / 1000, 1)}s`);
  if (a.out) console.log(`→ ${resolve(a.out)}`);
}

// 只有被当成脚本跑才执行；被 import（单测）时只导出纯函数。
// 否则 `import { scoreEvents }` 会顺手跑一遍评估，单测里直接卡死。
const invokedDirectly = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main().catch((e) => {
    console.error(e?.stack || String(e));
    process.exit(1);
  });
}
