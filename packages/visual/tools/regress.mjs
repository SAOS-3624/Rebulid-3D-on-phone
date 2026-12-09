#!/usr/bin/env node
/**
 * regress.mjs — **验收回归**：跑固定几个配置，和 `test/golden/*.json` 比确定性字段。
 *
 * 这是整个 space3d 唯一能"证明没改坏"的东西。所有"我改了 X，数字逐位不变"的说法，
 * 都得能在这里复现，否则就是印象。
 *
 * ```bash
 * node tools/regress.mjs              # 全部跑一遍（约 80 s）
 * node tools/regress.mjs --list       # 只列有哪些用例
 * node tools/regress.mjs --only natopen-gt373
 * node tools/regress.mjs --update     # 确认新数字是对的之后，重新写黄金
 * ```
 *
 * ## 什么算"确定性字段"
 *
 * 跳过所有**时间**（`timing` / `lastMs` / `ms` / `msTotal` / `msPerFrame` /
 * `sgmMsPerFrame` / `frames`）、`files`（目录内容跟跑过的配置有关）和
 * `sgmDeduped`（去重命中次数，取决于求解顺序，不影响结果）。
 * 其余一律逐位比较 —— 包括覆铜每档的分子分母、走行图每个连通块、三态每档 P。
 *
 * ## 加一个用例的规矩
 *
 * 只在"**它守着一条别人容易改坏的不变式**"时才加。纯粹的重复配置不算用例。
 * 每个用例必须在 `why` 里写清守什么，否则半年后没人敢改它。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, DATA } from '../pipeline.mjs';
import { defaultOpts, parseOpts } from './args.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 黄金文件跟着测试走，在仓库根的 `test/golden/`（原来在 `space3d/test/golden/`）。
const GOLD = path.resolve(HERE, '..', '..', '..', 'test', 'golden');

/** 判定"会变但不算错"的字段（按叶子名匹配） */
const VOLATILE = new Set([
  'timing', 'files', 'frames',
  'lastMs', 'ms', 'msTotal', 'msPerFrame', 'sgmMsPerFrame', 'sgmDeduped',
]);

const CASES = [
  {
    name: 'room-gt320',
    scene: 'room',
    opts: { depth: 'gt', res: 320 },
    why: '合成场景最短的一条：守融合 + 表面 + 走行图的基本形状（改 tsdf/surface/walkmap 先看它）',
  },
  {
    name: 'natopen-gt373',
    scene: 'natopen',
    args: '--scene natopen --depth gt --res 373',
    opts: { depth: 'gt', res: 373 },
    why: '自然地形 + 真值上限：守走格子边界（截断带完整性）、块池淘汰、覆盖率 82.4% 这组基准数',
  },
  {
    name: 'mcroom5-gt373',
    scene: 'mcroom5',
    opts: { depth: 'gt', res: 373 },
    why: '真帧数据集（747×405 客户区）+ BlockGT：守内参/坐标约定，改 dataset/gt 先看它',
  },
  {
    name: 'room-sgm320-c',
    scene: 'room',
    opts: { depth: 'sgm', res: 320, consensus: true },
    why: '守 SGM 前端：双基线共识检验、census 窗口、唯一性约束（改 sgm-extra/depthsrc 先看它）',
  },
  {
    name: 'room-sgm320-2pass',
    scene: 'room',
    opts: { depth: 'sgm', res: 320, consensus: true, twopass: true },
    why: '守两趟融合（草图 → 一致性门）。这条曾经因为 integrate 有 5 个调用点而漏改过一次',
  },
  {
    name: 'natopen-sgm373-best',
    scene: 'natopen',
    args: '--scene natopen --depth sgm --res 373 --consensus 1 --allpairs 1 --fill 1 --maxblocks 8000',
    opts: { depth: 'sgm', res: 373, consensus: true, allpairs: true, fill: true, maxBlocks: 8000 },
    why: '当前最好的一档（30.8%）。守 `--allpairs` 的几何对去重：去掉重复解必须逐位不变',
  },
];

function prune(v) {
  // NaN / Infinity 存进 JSON 会变 null，所以这里先统一成 null 再比，
  // 否则每次比对都会报一串 "null → null" 的假差异。
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (Array.isArray(v)) return v.map(prune);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) {
      if (VOLATILE.has(k)) continue;
      o[k] = prune(v[k]);
    }
    return o;
  }
  return v;
}

/** 逐字段比较，返回差异列表（`a → b`）。 */
function diff(a, b, at = '') {
  const out = [];
  if (typeof a === 'number' && typeof b === 'number') {
    if (!(a === b || (Number.isNaN(a) && Number.isNaN(b)))) out.push(`${at}: ${a} → ${b}`);
    return out;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    if (a !== b) out.push(`${at}: ${JSON.stringify(a)} → ${JSON.stringify(b)}`);
    return out;
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) out.push(...diff(a?.[k], b?.[k], at ? `${at}.${k}` : k));
  return out;
}

function fmt(st) {
  const pc = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '-');
  return `覆盖 ${pc(st.coverage?.ratio)}  P90 ${st.accuracy ? (st.accuracy.p90 * 100).toFixed(1) + 'cm' : '-'}`
    + `  顶点 ${st.mesh.nv}  幽灵 ${st.accuracy?.ghost ?? '-'}`;
}

// ─────────────────────────────────────────────── main
const argv = process.argv;
const doUpdate = argv.includes('--update');
const onlyArg = argv.indexOf('--only');
const only = onlyArg > 0 ? argv[onlyArg + 1] : null;

if (argv.includes('--list')) {
  for (const c of CASES) console.log(`${c.name.padEnd(24)} ${c.scene.padEnd(10)} ${c.why}`);
  process.exit(0);
}

const picked = only ? CASES.filter((c) => c.name === only) : CASES;
if (!picked.length) { console.error(`没有这个用例：${only}`); process.exit(2); }
fs.mkdirSync(GOLD, { recursive: true });

let bad = 0, skipped = 0;
for (const c of picked) {
  if (!fs.existsSync(path.join(DATA, c.scene, 'meta.json'))) {
    console.log(`SKIP ${c.name.padEnd(24)} 没数据集：data/${c.scene}/`);
    skipped++;
    continue;
  }
  const opts = { ...defaultOpts(), ...c.opts };
  const t0 = performance.now();
  const st = await run(c.scene, opts);
  const sec = ((performance.now() - t0) / 1000).toFixed(1);
  const got = prune(st);
  const file = path.join(GOLD, `${c.name}.json`);

  if (doUpdate) {
    fs.writeFileSync(file, JSON.stringify({ _case: c.name, _why: c.why, _cmd: c.args ?? `--scene ${c.scene} ${JSON.stringify(c.opts)}`, stats: got }, null, 1));
    console.log(`WRITE ${c.name.padEnd(24)} ${sec}s  ${fmt(st)}`);
    continue;
  }
  if (!fs.existsSync(file)) {
    console.log(`NEW   ${c.name.padEnd(24)} ${sec}s  ${fmt(st)}   还没有黄金（用 --update 生成）`);
    bad++;
    continue;
  }
  const gold = JSON.parse(fs.readFileSync(file, 'utf8')).stats;
  const d = diff(gold, got);
  if (d.length) {
    bad++;
    console.log(`FAIL  ${c.name.padEnd(24)} ${sec}s  ${fmt(st)}`);
    for (const line of d.slice(0, 12)) console.log(`        ${line}`);
    if (d.length > 12) console.log(`        … 还有 ${d.length - 12} 处`);
  } else {
    console.log(`PASS  ${c.name.padEnd(24)} ${sec}s  ${fmt(st)}`);
  }
}

console.log('');
if (doUpdate) console.log(`黄金已更新（${picked.length} 个用例）。改算法前后各跑一次 --update 才能看出差异。`);
else if (bad) console.log(`❌ ${bad} 个用例不一致${skipped ? `，${skipped} 个跳过` : ''}`);
else console.log(`✅ 全部一致${skipped ? `（${skipped} 个跳过）` : ''}`);
process.exit(bad ? 1 : 0);
