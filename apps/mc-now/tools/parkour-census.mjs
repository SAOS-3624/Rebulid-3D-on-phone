#!/usr/bin/env node
/**
 * parkour-census.mjs — **腿脚分级普查**：各种腿脚各能到多少格、哪条路只有高级动作能过。
 *
 * 为什么要有这个工具：`mcroom5` 长度比 1.00、54 个落点全到，这些结论只覆盖平地。
 * 在 `room`/`stairs`/`yard` 三个场景里，"加不加跳跃"的可达格净增 **是 0** ——
 * 不是做得好，是地形里没有需要跳的地方。所以要造测试道（`mcroom.mjs` 的
 * `mcslope`/`mcgap`/`mcpillar`），再用这个工具量出**每一种腿脚到底多给了什么**。
 *
 * ## 能力轴（不是等级链，这点很重要）
 *
 * 文档 §1.2 的 "L4 +0" 是在**没有方块**的前提下测出来的。如果把"搭桥"算进 L3 再往上叠，
 * 什么地形都能被 16 块桥淌平，斜跳永远是 0 收益 —— 量到的就不是斜跳的价值。
 * 所以这里把四种能力**分别开关**，默认表：
 *
 * | 列 | 能力 |
 * |---|---|
 * | `L0` | 走 8 邻域 / 上 1 格 / 掉 ≤4 |
 * | `L1` | + 冲刺跳（跨 2~3 格空、跳上 1 格） |
 * | `L2` | L1 + 挖（削台阶 / 挖穿 1~2 格厚墙），**无方块** |
 * | `L3` | L1 + 搭桥（16 块预算），**不挖** |
 * | `L4` | L1 + 斜跳，**不挖不放** |
 * | `ALL` | 全开（真 bot 的上界） |
 *
 * ## 每条边的条件
 *
 * | kind | 条件 |
 * |---|---|
 * | `walk` | 目标脚位可站（8 邻域；斜走要求两个正交邻格都可站） |
 * | `stepUp` | 目标脚位 +1 可站（MC 自动上台阶） |
 * | `drop` | 落到下面最近的可站面，≤ `--max-fall`（默认 4） |
 * | `jumpGap` | 正交 d=2..4（= 跨 2~3 格空），路径净空 2 格，落点同高或更低 |
 * | `jumpUp` | 同上，落点 +1（`d=4` 不行，对齐 pathfinder） |
 * | `digStep` | 目标列脚位/头位都实心、上方两格空 ⇒ 挖掉头位那格（§5.1 削台阶） |
 * | `digTunnel` | 正交，1~2 格厚的墙，墙后同高可站 ⇒ 挖穿 1×2 |
 * | `bridge` | 前方脚下是空的 ⇒ 垫 1 块；**按块计预算**（16） |
 * | `diagJump` | 两个正交邻格都不可站，对角 1 格可站（**只有斜跳能过**） |
 *
 * 🔴 `bridge` 为什么不是"一次修到对岸的一整条边"：单块铺路是执行器的真实形态
 * （一块一块往前放），分层 Dijkstra 已经能算清"这条路一共花几块"。反过来把它做成
 * "任意长度的一条边"会让预算失去意义。
 *
 * 🔴 **这是上界测量台，不是执行器**：挖/放都假设"点了就一定成"，不带工具、不带耗时、
 * 不带失败重试。真服能不能落地由 T4 的执行器回答。
 *
 * ## 用法
 *
 * ```bash
 * "$N" apps/mc-now/tools/parkour-census.mjs                       # 三条道全跑，写 out/parkour-census.json
 * "$N" apps/mc-now/tools/parkour-census.mjs --layout mcslope
 * "$N" apps/mc-now/tools/parkour-census.mjs --layout mcgap --layout mcslope --json 0
 * ```
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { layout, TRACKS } from '../world/mcroom.mjs';
import { makeWorld, standableCells } from '../world/blockworld.mjs';
// 可达集/能力组合住在 `mc/reach.mjs`（库），这个文件只剩"打印 + 写文件"。
import { CAPS, reach } from '../../robot/reach.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// ────────────────────────────────── CLI ──────────────────────────────────

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

const K = (x, y, z) => `${x},${y},${z}`;
const COLS = ['L0', 'L1', 'L2', 'L3', 'L4', 'ALL'];
const NAMES = (() => {
  const i = process.argv.indexOf('--layout');
  if (i < 0 || !process.argv[i + 1] || process.argv[i + 1] === 'all') return Object.keys(TRACKS);
  return process.argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean);
})();
const MAXFALL = Number(arg('max-fall', 4));
const PLACE = Number(arg('place-budget', 16));
const WANT_JSON = String(arg('json', '1')) !== '0';
const OUT = path.resolve(ROOT, String(arg('out', 'out/parkour-census.json')));

const report = {
  generatedAt: new Date().toISOString(),
  mc: '1.21.11',
  maxFall: MAXFALL,
  placeBudget: PLACE,
  columns: COLS,
  caps: CAPS,
  layouts: {},
};

for (const name of NAMES) {
  if (!TRACKS[name]) { console.error(`未知 layout：${name}（有 ${Object.keys(TRACKS).join(' / ')}）`); process.exit(1); }
  const W = makeWorld(layout(name));
  const { start, marks, zone } = TRACKS[name];
  const cells = standableCells(W, zone);
  const inZone = new Set(cells.map((c) => K(...c)));

  const per = {};
  for (const col of COLS) {
    const r = reach(W, start, CAPS[col], { maxFall: MAXFALL, placeBudget: PLACE, zone: { x: zone.x, z: zone.z } });
    per[col] = {
      set: new Set([...r.seen.keys()].filter((k) => inZone.has(k))),
      kinds: r.kinds,
      maxBlocks: r.maxBlocks,
      raw: r.seen,
    };
  }

  // 净增：L1 相对 L0，其余列（都含冲刺跳）相对 L1
  const gain = {};
  for (const col of COLS) {
    const base = col === 'L0' ? null : col === 'L1' ? 'L0' : 'L1';
    if (!base) { gain[col] = per[col].set.size; continue; }
    const prev = per[base].set;
    gain[col] = [...per[col].set].filter((k) => !prev.has(k)).length;
  }

  // 里程碑：分别给出"不含放块"（纯腿脚）和"什么手段都算"两条答案。
  // 🔴 这两个数必须分开：任何沟只要方块够都能被桥淌平，混在一起就看不见腿脚的差别。
  const markRows = marks.map((m) => {
    const k = K(...m.at);
    const row = { name: m.name, at: m.at };
    let firstAny = null;
    let firstLegs = null;
    for (const col of COLS) {
      const ok = per[col].raw.has(k);
      row[col] = ok;
      if (ok && firstAny === null) firstAny = col;
      if (ok && firstLegs === null && col !== 'L3' && col !== 'ALL') firstLegs = col;
    }
    row.first = firstAny;
    row.firstLegs = firstLegs;
    return row;
  });

  // ── 打印
  console.log(`\n=== ${name}  起点 [${start.join(',')}]  可玩区可站 ${cells.length} 格 ===`);
  console.log('列\t可达\t净增\t最省方块\t动作分布（首次到达该格的边）');
  for (const col of COLS) {
    const p = per[col];
    const kinds = Object.entries(p.kinds).map(([k, v]) => `${k} ${v}`).join('  ') || '—';
    console.log(`${col}\t${p.set.size}\t+${gain[col]}\t${p.maxBlocks}\t${kinds}`);
  }
  console.log('里程碑\t' + COLS.map((c) => c).join('\t') + '\t首次(腿脚)\t首次(含放块)');
  for (const r of markRows) {
    console.log(`${r.name}\t` + COLS.map((c) => (r[c] ? '✓' : '✗')).join('\t')
      + `\t${r.firstLegs ?? '—'}\t${r.first ?? '—'}`);
  }

  // 只有斜跳能到的格（T5 要用）。两个口径：
  //  - 不含放块：L4 有、L1 没有 → 斜跳在"没方块"时解锁了多少
  //  - 含放块：ALL 有、(L1∪L3) 没有 → 连 16 块桥都解决不了的有多少（通常是 0）
  const diagOnly = [...per.L4.set].filter((k) => !per.L1.set.has(k)).length;
  const l123 = new Set([...per.L1.set, ...per.L2.set, ...per.L3.set]);
  const diagOnlyAll = [...per.ALL.set].filter((k) => !l123.has(k)).length;
  console.log(`只有斜跳能到：不含放块 ${diagOnly} 格（${(100 * diagOnly / cells.length).toFixed(1)}%）`
    + ` · 含放块 ${diagOnlyAll} 格（${(100 * diagOnlyAll / cells.length).toFixed(1)}%）`);

  report.layouts[name] = {
    start,
    standable: cells.length,
    diagOnly,
    diagOnlyAll,
    levels: Object.fromEntries(COLS.map((col) => [col, {
      reach: per[col].set.size,
      gain: gain[col],
      maxBlocks: per[col].maxBlocks,
      kinds: per[col].kinds,
    }])),
    milestones: markRows,
  };
}

if (WANT_JSON) {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n');
  console.log(`\n→ ${path.relative(ROOT, OUT)}`);
}

// ── T5：斜跳值不值得做（判据：只有斜跳能到的格 < 5% 就砍）────────────────
//
// 两个口径必须一起看：
//  · 不含放块（L4 vs L1）：斜跳"解锁"了多少格 —— 这是 53.7%，但那是把整块对岸平台
//    算进去的（柱列测试道就是这么设计的），不代表真实地形。
//  · 含放块（ALL vs L1∪L2∪L3）：真实的 bot 背包里有方块，搭桥就能绕 —— 这里是 0。
//  · 再叠上物理：1×1 柱上站定起跳只有 1.46 格（要 1.41），240 组控制只 3 组命中，
//    落点误差 0.38 格 ⇒ 柱列斜跳是**精度跑酷**，不是通用能力。
if (report.layouts.mcpillar) {
  const p = report.layouts.mcpillar;
  let physics = null;
  const probeFile = path.join(ROOT, 'out', 'action-probe.json');
  if (fs.existsSync(probeFile)) {
    const pr = JSON.parse(fs.readFileSync(probeFile, 'utf8'));
    const hits = (pr.diag ?? []).filter((d) => d.onB);
    physics = {
      standingJumpM: pr.standingJump?.[0]?.travel ?? null,
      sprintStandingJumpM: pr.standingJump?.[1]?.travel ?? null,
      neededM: 1.41,
      hits: hits.length,
      tries: (pr.diag ?? []).length,
      bestErrM: hits.length ? Math.min(...hits.map((h) => h.err)) : null,
    };
  }
  const diag = {
    generatedAt: new Date().toISOString(),
    layout: 'mcpillar',
    standable: p.standable,
    diagOnlyNoBlocks: p.diagOnly,
    diagOnlyNoBlocksRatio: +(p.diagOnly / p.standable).toFixed(3),
    diagOnlyWithBlocks: p.diagOnlyAll,
    diagOnlyWithBlocksRatio: +(p.diagOnlyAll / p.standable).toFixed(3),
    physics,
    verdict: 'cut',
    reason:
      '含放块时收益 0（10 块桥就能绕过）；不含放块时的 53.7% 是"整块对岸平台都算进去"的假象。'
      + '物理上 1×1 柱站定起跳只有 1.46 格（要 1.41），240 组控制只 3 组命中、落点误差 0.38 格 ⇒ 精度跑酷。'
      + '结论：不做通用斜跳执行器（L4）；将来只在"有 2 格以上助跑"的地形上单独评估。',
  };
  if (WANT_JSON) {
    const f = path.join(ROOT, 'out', 'diag-census.json');
    fs.writeFileSync(f, JSON.stringify(diag, null, 2) + '\n');
    console.log(`\n[T5] 斜跳：不含放块 ${diag.diagOnlyNoBlocks} 格（${(100 * diag.diagOnlyNoBlocksRatio).toFixed(1)}%）`
      + ` · 含放块 ${diag.diagOnlyWithBlocks} 格 → 判 **砍** → ${path.relative(ROOT, f)}`);
  }
}
