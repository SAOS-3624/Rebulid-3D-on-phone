#!/usr/bin/env node
/**
 * front-bench.mjs — **两条前端正面比**：JS 的 SGM vs OpenCV 的 StereoSGBM。
 *
 * ## 比什么（只看这五个数）
 *
 * | 指标 | 为什么看它 |
 * |---|---|
 * | `matchMs` | **纯匹配段**耗时（JS 的 `sgmDense` / CV 的一次 `compute`），不含后处理、不含 IPC |
 * | `totalMs` | 匹配 + 中值滤波 + 邻域支持 + 补洞 + 转深度（两条前端走的是**同一份** `sgmFinish`） |
 * | `valid%` | 有效像素率 —— 前端最大的问题从来不是"慢"，是"没数" |
 * | `err50/err90` | 对真值深度的误差（只在两边都有效的像素上算，否则是拿"有没有数"冒充"准不准"） |
 * | `bad15` | 误差 > 15 cm 的比例。交接 §6 说"地面像素里只有 33% 误差 < 15 cm"，就是这个口径 |
 *
 * ## 三条纪律
 *
 * 1. **两条前端共用 `depthsrc.preparePair`**：左右相机判定、基线、降采样、整流
 *    全在同一份代码里，所以差异只可能来自匹配本身。
 * 2. **后处理共用 `sgmFinish`**：中值滤波/补洞不重复实现，不然"快"可能是少做了事。
 * 3. **耗时用 `process.cpuUsage`**，不用墙钟（同一配置实测跑过 44 s 和 74 s）。
 *    CV 那边的 `compute` 在子进程里，报的是侧车自己的 `process_time` + 墙钟。
 *
 * ## 用法
 *
 * ```bash
 * "$N" packages/visual/tools/front-bench.mjs --scenes natopen,natforest,mcroom5 --res 640 --views 8
 * "$N" packages/visual/tools/front-bench.mjs --scenes trajopen --res 747 --views 6
 * ```
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadScene, halfDepth } from '../dataset.mjs';
import { preparePair, sgmFinish } from '../depthsrc.mjs';
import { sgmDense } from '../sgm-extra.mjs';
import { CvSgbm } from '../cvsgbm.mjs';
import { parseOpts } from './args.mjs';
import { pct } from '../measure.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, 'out');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

const opts = parseOpts(process.argv);
const SCENES = String(arg('scenes', 'natopen')).split(',').filter(Boolean);
const NVIEWS = Number(arg('views', 8));
const RES = opts.res;
const DELAY = Number(arg('delay', 0));      // 交错跑两条前端之间的等待（散热/降频控制）

const cpuNow = () => { const c = process.cpuUsage(); return (c.user + c.system) / 1000; };

/** 真值深度降到和 SGM 同分辨率（4 像素均值，和 `halfDepth` 一个口径）。 */
function gtAtRes(scene, id, w) {
  let d = scene.depth(id), W = scene.w, H = scene.h;
  while (W > w && (W >> 1) >= w) {
    const h = halfDepth(d, W, H);
    d = h.depth; W = h.w; H = h.h;
  }
  return d;
}

function score(depth, w, h, gtDepth) {
  const errs = [];
  let valid = 0;
  for (let i = 0; i < depth.length; i++) {
    const z = depth[i];
    if (!(z === z)) continue;
    valid++;
    const g = gtDepth[i];
    if (!(g === g)) continue;
    errs.push(Math.abs(z - g));
  }
  errs.sort((a, b) => a - b);
  const n = errs.length || 1;
  return {
    valid: valid / (w * h),
    err50: errs.length ? errs[n >> 1] : null,
    err90: errs.length ? pct(errs, 0.9) : null,
    bad15: errs.length ? errs.filter((e) => e > 0.15).length / errs.length : null,
    nErr: errs.length,
  };
}

const cv = new CvSgbm({ threads: opts.cvThreads, python: opts.python ?? undefined });
await cv.ping();

// ── `--sweep 1`：只扫 OpenCV 的 18 个参数组合，只回答一个问题 ──────────────
//
// "P90 能不能靠调参救回来？" 能 → 前端还有便宜的余地；不能 → 手机端换
// WASM SIMD / 原生 SGBM（那是换实现，不是调参）。
// 🔴 扫完就收，**不许在这上面开第二轮**（交接里写死的纪律）。
if (arg('sweep', '0') !== '0') {
  const scene = loadScene(path.join(ROOT, 'data', SCENES[0]));
  const views = scene.views().slice(0, NVIEWS);
  const cache = [];
  for (const v of views) {
    if (!v.b) continue;
    const p = preparePair(scene, v, { ...opts, res: RES });
    cache.push({ p, gt: gtAtRes(scene, p.leftId, p.w) });
  }
  const UNIQ = [4, 8, 16], LR = [1, 2], BLOCK = [3, 5, 7];
  const rowsS = [];
  const med = (arr, f) => {
    const s = arr.map(f).filter((x) => x !== null && Number.isFinite(x)).sort((a, b) => a - b);
    return s.length ? s[s.length >> 1] : null;
  };
  console.log(`扫参：${SCENES[0]} · res ${RES} · ${cache.length} 视角 · ${UNIQ.length * LR.length * BLOCK.length} 组`);
  for (const uniq of UNIQ) {
    for (const lr of LR) {
      for (const block of BLOCK) {
        const per = [];
        for (const { p, gt } of cache) {
          const r = await cv.sgbm(p.gL, p.gR, p.w, p.h, { dmax: p.dmax, block, uniq, lr, mode: opts.cvMode });
          const conf = new Uint8Array(p.w * p.h);
          for (let i = 0; i < conf.length; i++) if (r.disp[i] >= 0) conf[i] = 255;
          const solve = { disp: r.disp, conf, w: p.w, h: p.h, f: p.f, baseline: p.baseline, dmax: p.dmax, rect: p.rect, camFrame: p.camFrame, refId: p.leftId };
          const fin = sgmFinish(solve, { ...opts, fill: opts.fill });
          per.push({ ms: r.ms, ...score(fin.depth, p.w, p.h, gt) });
        }
        const row = {
          uniq, lr, block,
          ms: med(per, (x) => x.ms),
          valid: med(per, (x) => x.valid),
          err50: med(per, (x) => x.err50),
          err90: med(per, (x) => x.err90),
          bad15: med(per, (x) => x.bad15),
        };
        rowsS.push(row);
        const pc = (v) => (v === null ? '-' : (100 * v).toFixed(1));
        console.log(`  uniq ${String(uniq).padStart(2)} lr ${lr} block ${block}｜${row.ms.toFixed(0).padStart(4)} ms`
          + `  有效 ${pc(row.valid)}%  中位 ${pc(row.err50)} cm  P90 ${pc(row.err90)} cm  >15cm ${pc(row.bad15)}%`);
        if (DELAY) await new Promise((res2) => setTimeout(res2, DELAY));
      }
    }
  }
  const best = rowsS.slice().sort((a, b) => (a.err90 ?? 9) - (b.err90 ?? 9))[0];
  const base = rowsS.find((r) => r.uniq === 8 && r.lr === 1 && r.block === 5) ?? rowsS[0];
  cv.close();
  fs.mkdirSync(OUT, { recursive: true });
  const outFile = path.join(OUT, `front-bench-sweep-${RES}.json`);
  fs.writeFileSync(outFile, JSON.stringify({ scene: SCENES[0], res: RES, views: cache.length, rows: rowsS, best, base }, null, 1));
  console.log('');
  console.log(`最好一组：uniq ${best.uniq} / lr ${best.lr} / block ${best.block} → P90 ${(100 * best.err90).toFixed(1)} cm、有效 ${(100 * best.valid).toFixed(1)}%`);
  console.log(`默认一组：uniq ${base.uniq} / lr ${base.lr} / block ${base.block} → P90 ${(100 * base.err90).toFixed(1)} cm、有效 ${(100 * base.valid).toFixed(1)}%`);
  console.log(`P90 变化 ${(100 * (best.err90 - base.err90)).toFixed(1)} 个百分点`);
  console.log(`→ ${path.relative(ROOT, outFile)}`);
  process.exit(0);
}
console.log(`OpenCV ${cv.ver} · 线程 ${opts.cvThreads} · res ${RES} · 每场景 ${NVIEWS} 视角`);

const rows = [];
const perScene = {};

for (const name of SCENES) {
  const dir = path.join(ROOT, 'data', name);
  if (!fs.existsSync(path.join(dir, 'meta.json'))) { console.log(`  跳过 ${name}（没数据集）`); continue; }
  const scene = loadScene(dir);
  const views = scene.views().slice(0, NVIEWS);
  console.log(`\n── ${name}（${scene.w}×${scene.h}）${views.length} 个视角`);

  const acc = { js: [], cv: [] };
  for (const v of views) {
    if (!v.b) continue;
    const p = preparePair(scene, v, { ...opts, res: RES });
    const gtD = gtAtRes(scene, p.leftId, p.w);

    // ── JS ──
    const c0 = cpuNow();
    const t0 = performance.now();
    const jsDense = sgmDense(p.gL, p.gR, p.w, p.h, {
      dmax: p.dmax, paths: opts.paths ?? 4, lrTol: opts.lrTol ?? 1.5,
      ratio: opts.unique ?? 0.88, soft: opts.soft ?? 0,
      censusR: opts.censusR, wCensus: opts.wCensus, P1: opts.P1, P2: opts.P2,
    });
    const jsWall = performance.now() - t0;
    const jsCpu = cpuNow() - c0;
    const jsSolve = { disp: jsDense.disp, conf: jsDense.conf, w: p.w, h: p.h, f: p.f, baseline: p.baseline, dmax: p.dmax, rect: p.rect, camFrame: p.camFrame, refId: p.leftId };
    const c1 = cpuNow();
    const jsFin = sgmFinish(jsSolve, { ...opts, fill: opts.fill });
    const jsFinCpu = cpuNow() - c1;

    // ── OpenCV ──
    const c2 = cpuNow();
    const t2 = performance.now();
    const r = await cv.sgbm(p.gL, p.gR, p.w, p.h, {
      dmax: p.dmax, block: opts.cvBlock, uniq: opts.cvUniq, lr: opts.cvLr, mode: opts.cvMode,
    });
    const cvWall = performance.now() - t2;
    const cvCpu = cpuNow() - c2;
    const conf = new Uint8Array(p.w * p.h);
    for (let i = 0; i < conf.length; i++) if (r.disp[i] >= 0) conf[i] = 255;
    const cvSolve = { disp: r.disp, conf, w: p.w, h: p.h, f: p.f, baseline: p.baseline, dmax: p.dmax, rect: p.rect, camFrame: p.camFrame, refId: p.leftId };
    const c3 = cpuNow();
    const cvFin = sgmFinish(cvSolve, { ...opts, fill: opts.fill });
    const cvFinCpu = cpuNow() - c3;

    acc.js.push({ matchMs: jsCpu, totalMs: jsCpu + jsFinCpu, wall: jsWall, ...score(jsFin.depth, p.w, p.h, gtD) });
    acc.cv.push({ matchMs: r.ms, totalMs: r.ms + cvFinCpu, wall: cvWall, ipcMs: cvWall - r.ms, cpuSide: r.cpuMs, ...score(cvFin.depth, p.w, p.h, gtD) });
    if (DELAY) await new Promise((res2) => setTimeout(res2, DELAY));
  }

  const agg = (arr) => {
    if (!arr.length) return null;
    const med = (f) => { const s = arr.map(f).filter((x) => x !== null && Number.isFinite(x)).sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };
    return {
      n: arr.length,
      matchMs: med((x) => x.matchMs),
      totalMs: med((x) => x.totalMs),
      valid: med((x) => x.valid),
      err50: med((x) => x.err50),
      err90: med((x) => x.err90),
      bad15: med((x) => x.bad15),
    };
  };
  const a = agg(acc.js), b = agg(acc.cv);
  perScene[name] = { js: a, cv: b, views: acc.js.length };
  const fmt = (x) => x === null ? '-' : (Math.abs(x) < 1 && x !== 0 ? (x * 100).toFixed(0) + '%' : x.toFixed(x > 100 ? 0 : 1));
  console.log(`  ${''.padEnd(6)}${'匹配ms'.padEnd(10)}${'总ms'.padEnd(10)}${'有效%'.padEnd(9)}${'中位cm'.padEnd(10)}${'P90cm'.padEnd(10)}>15cm`);
  for (const [tag, s] of [['JS', a], ['OpenCV', b]]) {
    if (!s) continue;
    console.log(`  ${tag.padEnd(6)}${fmt(s.matchMs).padEnd(10)}${fmt(s.totalMs).padEnd(10)}${fmt(s.valid).padEnd(9)}${fmt(s.err50 === null ? null : s.err50 * 100).padEnd(10)}${fmt(s.err90 === null ? null : s.err90 * 100).padEnd(10)}${fmt(s.bad15)}`);
  }
  if (a && b) console.log(`  提速 ${(a.matchMs / Math.max(0.01, b.matchMs)).toFixed(1)}×（匹配段）  有效 ${fmt(a.valid)} → ${fmt(b.valid)}`);
  rows.push({ name, js: a, cv: b });
}

cv.close();
fs.mkdirSync(OUT, { recursive: true });
const file = path.join(OUT, `front-bench-${RES}.json`);
fs.writeFileSync(file, JSON.stringify({ res: RES, opts: { censusR: opts.censusR, wCensus: opts.wCensus, minz: opts.minz, fill: opts.fill }, scenes: perScene }, null, 1));
console.log(`\n→ ${path.relative(ROOT, file)}`);
