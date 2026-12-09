#!/usr/bin/env node
/**
 * ground-prior-eval.mjs — **地面先验到底救回多少**：三档对照，全部对真值深度算账。
 *
 * ## 五档（掩膜 × 参考面）
 *
 * | 档 | 掩膜来源 | 参考面 | 回答的问题 |
 * |---|---|---|---|
 * | `none` | 不修 | — | 现状是多少（基线） |
 * | `levels` | 真值标签 | 全局水位（水平面） | **旧路的上界**：只能处理水平地面 |
 * | `labels` | 真值标签 | 局部高度场 | **方法的上界**：标签 + 高度场都对，值多少 |
 * | `model` | `models/groundseg.onnx`（只看 RGB） | 局部高度场 | **端到端**：真模型够不够用 |
 * | `modelLevels` | 模型 | 全局水位 | 端到端旧口径（对照用） |
 * | `gtHeight` | 模型 | **真值高度场** | 只用来分清"方法不行"和"高度场不准" |
 *
 * `labels` / `model` / `gtHeight` 必须分开量。混在一起，数字不好就看不出是
 * "方法没用"、"模型不行"、还是"高度场不准"。
 *
 * ## 参考面从哪来
 *
 * · 水位：`estimateLevelsFromTsdf`（毫米级）。必须先建图再读水位 —— 单帧估的偏 6 cm，
 *   拿它去修会把好像素弄坏（变体 ① 的死法）。
 * · 高度场：`heightFieldFromTsdf`（`--height 1`，**端到端**）。
 *   真值高度场（`--height-gt 1`）只是上界，不许当成产品口径。
 *
 * ## 用法
 *
 * ```bash
 * "$N" packages/visual/tools/ground-prior-eval.mjs --scene trajopen --depth sgm --res 320 --views 24 --level 72.0
 * "$N" packages/visual/tools/ground-prior-eval.mjs --scene natopen --depth sgm --res 320
 * ```
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { loadScene, halfDepth } from '../packages/visual/dataset.mjs';
import { Tsdf } from '../packages/visual/tsdf.js';
import { makeFront } from '../packages/visual/steps/front.mjs';
import { parseOpts } from '../packages/visual/tools/args.mjs';
import { estimateLevelsFromTsdf } from '../packages/visual/planeprior.mjs';
import { applyGroundPrior } from '../packages/visual/groundprior.mjs';
import { heightFieldFromTsdf, heightFieldFromBoxes, fieldStats } from '../packages/plan/groundheight.mjs';
import { GroundSegmenter } from '../packages/visual/ground.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

const SCENE = String(arg('scene', 'trajopen'));
const DIR = path.join(ROOT, 'data', SCENE);
const opts = parseOpts(process.argv);
const NVIEW = Number(arg('views', 0)) || Infinity;
const THR = Number(arg('thr', 0.5));
const USE_MODEL = arg('model', '1') !== '0';
/** 局部地面高度场（T1）。`--height 0` 关掉就退回旧的三档（只有水平面）。 */
const USE_HEIGHT = arg('height', '1') !== '0';
const USE_HEIGHT_GT = arg('height-gt', '1') !== '0';
const HCELL = Number(arg('hcell', 0.25));
const HMODE = String(arg('hmode', 'lowest')) === 'highest' ? 'highest' : 'lowest';

const scene = loadScene(DIR);
const views = scene.views().slice(0, NVIEW);
console.log(`场景 ${SCENE}（${scene.w}×${scene.h}）· 深度 ${opts.depth} · res ${opts.res} · ${views.length} 视角`);

// ── 1. 前端：拿到每帧的深度（和管线同一套） ────────────────────────────────
const front = makeFront(scene, scene, { ...opts, consensus: opts.depth === 'sgm', fill: opts.depth === 'sgm' });
const obsByView = new Map();
for await (const o of front.observations()) {
  const fr = scene.frame(o.refId);
  if (fr && !obsByView.has(fr.view)) obsByView.set(fr.view, o);
}
front.close();
const obs = views.map((v) => obsByView.get(v.view)).filter(Boolean);
if (!obs.length) { console.error('没有观测'); process.exit(2); }
console.log(`观测 ${obs.length}`);

// ── 2. 建图 + 读水位（只在同一批观测上做一次） ─────────────────────────────
const tsdf = new Tsdf({ trunc: 0.30, carve: true, zMax: opts.zmax, maxBlocks: 8000 });
for (const o of obs) {
  tsdf.integrate(o.depth, o.w, o.h, o.cam, { mask: o.mask, oblique: true, obliqueMin: opts.obliqueMin, stride: opts.stride });
}
/**
 * 🔴 水位检测的 `minCount` 默认 400 是给 **60 帧 / 373 档** 的图调的。
 * 这里常常只喂 20~30 帧 320 档，整张图的**朝上零交叉只有不到 1000 个**，
 * 400 那个门槛永远过不去 —— 表现是"水位 []"，然后先验一个像素都不改
 * （第一次跑就是这么静默空转的）。所以这里按帧数给一个更小的绝对门槛。
 */
const LEV_MINCOUNT = Number(arg('mincount', 80));
const LEV_MINFRAC = Number(arg('minfrac', 0.02));
let lev = estimateLevelsFromTsdf(tsdf, { minCount: LEV_MINCOUNT, minFrac: LEV_MINFRAC });
/**
 * `--level 72.0` 直接给水位（**真值水位**）。
 *
 * 这是必要的一档：水位是从图里读的，而图本身有 8 cm 量级的系统偏差
 * （`trajopen` 读到 72.079，真值是 72.000）。拿真值水位跑一遍才能分清
 * "先验这个想法不行" 和 "水位读不准" 是两件事。
 */
const LEVEL_OVERRIDE = arg('level', null);
if (LEVEL_OVERRIDE) {
  const vs = String(LEVEL_OVERRIDE).split(',').map(Number);
  lev = { levels: vs, crossings: lev.crossings, support: lev.support, nValid: lev.nValid };
  console.log(`水位用 --level 强制指定：${JSON.stringify(vs)}（估计值是 ${lev.levels ? '' : ''}${JSON.stringify(estimateLevelsFromTsdf(tsdf, { minCount: LEV_MINCOUNT, minFrac: LEV_MINFRAC }).levels.map((v) => +v.toFixed(3)))}）`);
}
console.log(`水位 ${JSON.stringify(lev.levels.map((v) => +v.toFixed(3)))}（${lev.crossings} 个零交叉，支持 ${lev.support.toFixed(3)}）`);

// ── 2b. 局部地面高度场（T1） ─────────────────────────────────────────────
// 🔴 高度场也**从图里读**（TSDF 的朝上零交叉按列取）。真值高度场只当上界另列。
let field = null, gtField = null;
if (USE_HEIGHT) {
  const t0 = Date.now();
  field = heightFieldFromTsdf(tsdf, { cell: HCELL, floorMode: HMODE });
  const fs1 = fieldStats(field);
  console.log(`高度场（TSDF ${HCELL} m/${HMODE}）：${field.nx}×${field.nz} 有值 ${fs1.filled} 格（${(100 * fs1.frac).toFixed(1)}%）`
    + ` 高度 ${fs1.lo}~${fs1.hi}（中位 ${fs1.med}，MAD ${fs1.mad}） ${Date.now() - t0} ms`);
  if (USE_HEIGHT_GT) {
    const boxes = JSON.parse(fs.readFileSync(path.join(DIR, 'world.json'), 'utf8'));
    gtField = heightFieldFromBoxes(boxes, { like: field });
    const fs2 = fieldStats(gtField);
    console.log(`高度场（真值方块，只当上界）：有值 ${fs2.filled} 格 高度 ${fs2.lo}~${fs2.hi}（中位 ${fs2.med}）`);
  }
}

// ── 3. 各档掩膜 ──────────────────────────────────────────────────────────
const seg = USE_MODEL ? new GroundSegmenter({ threads: 4 }) : null;
if (seg) {
  try { await seg.ping(); } catch (e) { console.error(`模型起不来：${e.message}`); process.exit(3); }
}

function labelsOf(id) {
  const fpath = path.join(DIR, 'ground', `${id}.u8.z`);
  if (!fs.existsSync(fpath)) return null;
  const u = new Uint8Array(zlib.inflateSync(fs.readFileSync(fpath)));
  if (u.length !== scene.w * scene.h) return null;
  const m = new Uint8Array(u.length);
  for (let i = 0; i < u.length; i++) m[i] = u[i] === 1 ? 1 : 0;
  return m;
}

/** 掩膜降采样（取 OR，保守）。 */
function halfMaskOr(m, w, h) {
  const w2 = w >> 1, h2 = h >> 1;
  const o = new Uint8Array(w2 * h2);
  for (let y = 0; y < h2; y++) {
    for (let x = 0; x < w2; x++) {
      const i = (2 * y) * w + 2 * x;
      o[y * w2 + x] = (m[i] | m[i + 1] | m[i + w] | m[i + w + 1]) ? 1 : 0;
    }
  }
  return o;
}

/** 真值深度降到和观测同分辨率。 */
function gtAt(id, w) {
  let d = scene.depth(id), W = scene.w, H = scene.h;
  while (W > w && (W >> 1) >= w) { const r = halfDepth(d, W, H); d = r.depth; W = r.w; H = r.h; }
  return d;
}

/**
 * 每一档 = 掩膜 × 参考面。`ref` 为 null 表示不修。
 * 掩膜：`lab` = 真值标签；`mod` = 模型（只看 RGB）。
 */
const TAGS = [
  { tag: 'none', mask: null, ref: null, note: '基线' },
  { tag: 'levels', mask: 'lab', ref: 'levels', note: '旧路：水平面' },
  { tag: 'labels', mask: 'lab', ref: 'field', note: '方法上界：标签+高度场' },
  { tag: 'model', mask: 'mod', ref: 'field', note: '端到端：模型+高度场' },
  { tag: 'modelLevels', mask: 'mod', ref: 'levels', note: '端到端旧口径' },
  { tag: 'gtHeight', mask: 'mod', ref: 'gtField', note: '模型+真值高度场（上界）' },
].filter((t) => {
  if (t.ref === 'field' && !field) return false;
  if (t.ref === 'gtField' && !gtField) return false;
  if (t.mask === 'mod' && !USE_MODEL) return false;      // model 起不来时只跑标签档
  return true;
});

const rows = {};
for (const t of TAGS) rows[t.tag] = [];
let modelMs = 0, modelN = 0;

for (const o of obs) {
  const fr = scene.frame(o.refId);
  const gtD = gtAt(o.refId, o.w);
  const lab = labelsOf(o.refId);
  let labSmall = null;
  if (lab) labSmall = (o.w === scene.w) ? lab : halfMaskOr(lab, scene.w, scene.h);
  let modSmall = null;
  if (seg) {
    // 模型输出是 RGB 原图分辨率（= scene.w × scene.h）；观测可能已经降采样过
    const m = await seg.mask(path.join(DIR, 'rgb', `${o.refId}.png`), { thr: THR });
    modelMs += m.ms; modelN++;
    modSmall = (m.w === o.w) ? m.mask : halfMaskOr(m.mask, m.w, m.h);
  }

  for (const { tag, mask: mk, ref: rf } of TAGS) {
    const mask = mk === null ? null : (mk === 'lab' ? labSmall : modSmall);
    const ref = rf === null ? null : (rf === 'levels' ? lev.levels : (rf === 'field' ? field : gtField));
    let depth = o.depth;
    let st = null;
    if (mask && ref) {
      const r = applyGroundPrior(o.depth, o.w, o.h, o.cam, mask, ref, { zMax: opts.zmax });
      depth = r.depth; st = r.stats;
    }
    // 打分：只看两边都有效的像素的误差；覆盖率单独算
    let valid = 0, nErr = 0, sum = 0, bad15 = 0;
    const errs = [];
    for (let i = 0; i < depth.length; i++) {
      const z = depth[i];
      if (!(z === z)) continue;
      valid++;
      const g = gtD[i];
      if (!(g === g)) continue;
      const e = Math.abs(z - g);
      errs.push(e); nErr++; sum += e;
      if (e > 0.15) bad15++;
    }
    errs.sort((a, b) => a - b);
    // 地面像素单独算一份（先验只该管这一块；把墙/树也算进来会稀释掉效果）
    const gErrs = [];
    if (labSmall) {
      for (let i = 0; i < depth.length; i++) {
        if (!labSmall[i]) continue;
        const z = depth[i], g = gtD[i];
        if (!(z === z) || !(g === g)) continue;
        gErrs.push(Math.abs(z - g));
      }
      gErrs.sort((a, b) => a - b);
    }
    rows[tag].push({
      valid: valid / depth.length,
      med: nErr ? errs[nErr >> 1] : null,
      p90: nErr ? errs[Math.floor(nErr * 0.9)] : null,
      bad15: nErr ? bad15 / nErr : null,
      gMed: gErrs.length ? gErrs[gErrs.length >> 1] : null,
      gBad15: gErrs.length ? gErrs.filter((e) => e > 0.15).length / gErrs.length : null,
      gCov: 0,
      snapped: st ? st.snapped : 0,
    });
  }
}
if (seg) seg.close();

const agg = (arr) => {
  const med = (f) => {
    const s = arr.map(f).filter((x) => x !== null && Number.isFinite(x)).sort((a, b) => a - b);
    return s.length ? s[s.length >> 1] : null;
  };
  return {
    valid: med((x) => x.valid), med: med((x) => x.med), p90: med((x) => x.p90),
    bad15: med((x) => x.bad15), gMed: med((x) => x.gMed), gBad15: med((x) => x.gBad15),
    snapped: med((x) => x.snapped),
  };
};

const pctf = (v) => (v === null ? '-' : `${(100 * v).toFixed(1)}%`);
const cm = (v) => (v === null ? '-' : (100 * v).toFixed(1));
console.log('');
console.log('档            有效%   中位cm  P90cm   >15cm   修了几个像素/帧  说明');
for (const { tag, note } of TAGS) {
  const a = agg(rows[tag]);
  console.log(`${tag.padEnd(14)}${pctf(a.valid).padEnd(8)}${cm(a.med).padEnd(8)}${cm(a.p90).padEnd(8)}${pctf(a.bad15).padEnd(9)}${String(a.snapped ?? '-').padEnd(18)}${note}`);
}
if (modelN) console.log(`模型 ${(modelMs / modelN).toFixed(1)} ms/帧`);

// 地面像素单独看（这才是先验应该管的那一块）
console.log('');
console.log('只看地面像素（标签=1）:      中位cm   >15cm');
for (const { tag } of TAGS) {
  const a = agg(rows[tag]);
  console.log(`${tag.padEnd(28)}${cm(a.gMed).padEnd(9)}${pctf(a.gBad15)}`);
}
fs.mkdirSync(path.join(ROOT, 'out'), { recursive: true });
const out = path.join(ROOT, 'out', `ground-prior-${SCENE}-${opts.depth}-${opts.res}.json`);
const rowsOut = {};
for (const { tag } of TAGS) rowsOut[tag] = agg(rows[tag]);
fs.writeFileSync(out, JSON.stringify({
  scene: SCENE, depth: opts.depth, res: opts.res, views: obs.length,
  levels: lev.levels, crossings: lev.crossings,
  height: field ? { cell: HCELL, mode: HMODE, ...fieldStats(field) } : null,
  heightGt: gtField ? fieldStats(gtField) : null,
  rows: rowsOut,
  modelMsPerFrame: modelN ? +(modelMs / modelN).toFixed(1) : null,
}, null, 1));
console.log(`\n→ ${path.relative(ROOT, out)}`);
