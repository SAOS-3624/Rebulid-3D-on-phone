#!/usr/bin/env node
/**
 * metrics.mjs — **视觉内核指标表的唯一来源**。
 *
 * `packages/visual/METRICS.md` 里那些数字不许手抄，全部由这个命令跑出来。
 * 为什么较真：手抄的表永远会漂 —— 改了一行代码，表还是上次的数，然后拿它去汇报。
 *
 * ## 用法
 *
 * ```bash
 * node tools/metrics.mjs             # 跑全部用例，打印 markdown 表
 * node tools/metrics.mjs --json      # 同上，但输出机器可读的 JSON
 * node tools/metrics.mjs --one <id>  # 内部用：只跑一个，给父进程读
 * node tools/metrics.mjs --list      # 看有哪些用例
 * ```
 *
 * ## 两条设计决定
 *
 * 1. **每个用例单独起子进程**。`process.resourceUsage().maxRSS` 是**整进程峰值**，
 *    同一个进程连跑 7 个用例，第一个之后的内存就再也降不回去了 —— 那样量到的是
 *    "最大的那个场景"，不是"每个场景各要多少"。子进程隔离才能一行一个数。
 * 2. **用例是固定的、覆盖四种难度的**：合成房间 / 自然地形 / 真帧数据集 / 翻倍分辨率，
 *    外加一条**弄脏位姿**的。交接 §4.1 的规矩是"不许挑场景"，所以表里没有"挑出来的好看数"。
 *
 * ## 口径（写在表头，别让它含糊）
 *
 * - **前端 ms/视角**：SGM 双目匹配，CPU 时间 ÷ 视角数。这是"一帧画面进来要多久"的主成本。
 * - **融合 p50 / p95**：TSDF 积分每一关键帧的耗时（墙钟，单帧）。
 * - **单帧合计** = 前端 + 融合。§4.1 的"≤30 ms @ CPU"按这一列判。
 * - **深度 P50/P90/P99**：重建顶点到真值表面的距离（米）。P99 是尾巴 —— 小车上看的是这一档。
 * - **覆盖率**：真值可见采样点里被重建覆盖的比例。
 * - **峰值内存**：该用例子进程的 maxRSS。
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import process from 'node:process';

import { run, OUT } from '../pipeline.mjs';
import { parseOpts } from './args.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * 固定用例。**新增只能往上加，不许为了好看删难的。**
 * `why` 是给人看的：这个用例在守什么。
 */
const CASES = [
  {
    id: 'room-gt320', scene: 'room', argv: ['--depth', 'gt', '--res', '320'],
    why: '合成房间 + 真值深度：几何上限（把前端误差摘掉，只看融合/表面/走行图）',
  },
  {
    id: 'room-sgm320', scene: 'room', argv: ['--depth', 'sgm', '--res', '320', '--consensus', '1'],
    why: '合成房间 + 真 SGM：日常口径，指标表的主行',
  },
  {
    id: 'room-sgm640', scene: 'room', argv: ['--depth', 'sgm', '--res', '640', '--consensus', '1'],
    why: '同一场景分辨率翻倍：用来看"精度换时间"的斜率（4 倍像素）',
  },
  {
    id: 'natopen-gt373', scene: 'natopen', argv: ['--depth', 'gt', '--res', '373'],
    why: '自然地形 + 真值：最不友好的形状（树叶、斜坡、纹理弱），覆盖率那一档容易掉',
  },
  {
    id: 'natopen-sgm373', scene: 'natopen', argv: ['--depth', 'sgm', '--res', '373', '--consensus', '1'],
    why: '自然地形 + 真 SGM：**最差的一档**，表里必须留着它',
  },
  {
    id: 'mcroom5-gt373', scene: 'mcroom5', argv: ['--depth', 'gt', '--res', '373'],
    why: '真帧数据集（MC 客户区 747×405）+ BlockGT：守真实内参与坐标约定',
  },
  {
    id: 'mcroom5-sgm373-dirty', scene: 'mcroom5', argv: [
      '--depth', 'sgm', '--res', '373', '--consensus', '1',
      '--pose', 'yawBias=1.5,yawPerM=0.2,scalePct=1.5,posStepPct=3',
    ],
    why: '真帧 + 弄脏位姿（陀螺零偏 + 尺度误差 + 位置游走）：看数字脏了之后还站不站得住',
  },
];

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);

if (has('--list')) {
  for (const c of CASES) console.log(`${c.id.padEnd(24)} ${c.scene.padEnd(9)} ${c.why}`);
  process.exit(0);
}

/** 从 stats 里抽出要进表的那几列（集中在一处，改口径只改这里） */
function pick(stats) {
  const ru = process.resourceUsage();
  const a = stats.accuracy ?? {};
  const d = stats.pose?.drift ?? null;
  const travelled = d?.travelledM ?? 0;
  return {
    id: null,
    scene: stats.scene,
    depth: stats.source,
    res: stats.res,
    views: stats.views,
    // 前端：SGM 每视角 CPU ms（gt 跑法没有前端，记 null）
    frontMs: stats.sgmMsPerFrame,
    // 融合：每关键帧
    fuseP50: stats.frames?.med ?? null,
    fuseP95: stats.frames?.p95 ?? null,
    fuseMax: stats.frames?.max ?? null,
    // 精度（米）
    accP50: a.med ?? null,
    accP90: a.p90 ?? null,
    accP99: a.p99 ?? null,
    coverage: stats.coverage?.ratio ?? null,
    verts: stats.mesh?.nv ?? null,
    // 走行图
    cell: stats.walkmap?.cell ?? null,
    // 位姿（只有脏化跑法才有；每 10 m 的漂移）
    driftMaxM: d?.maxPosM ?? null,
    travelledM: travelled || null,
    driftPer10m: d && travelled > 0 ? +((d.maxPosM / travelled) * 10).toFixed(3) : null,
    driftMaxYawDeg: d?.maxYawDeg ?? null,
    /** 单进程峰值（MB）。子进程里量，所以是这个用例自己的 */
    peakRssMb: +(ru.maxRSS / 1024).toFixed(0),
  };
}

// ---------------------------------------------------------------- 子进程模式
if (has('--one')) {
  const id = argv[argv.indexOf('--one') + 1];
  const c = CASES.find((x) => x.id === id);
  if (!c) { console.error(`没有这个用例：${id}`); process.exit(2); }
  const opts = parseOpts(['node', 'metrics.mjs', ...c.argv]);
  const stats = await run(c.scene, { ...opts, eval: 1 });
  const row = { ...pick(stats), id };
  process.stdout.write(`__METRICS__${JSON.stringify(row)}\n`);
  process.exit(0);
}

// ---------------------------------------------------------------- 父进程模式
const rows = [];
const t0 = Date.now();
for (const c of CASES) {
  process.stderr.write(`${c.id} … `);
  const r = spawnSync(process.execPath, [join(HERE, 'metrics.mjs'), '--one', c.id], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env },
  });
  const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('__METRICS__'));
  if (!line) {
    process.stderr.write('✗ 失败\n');
    console.error((r.stderr ?? '').split('\n').slice(-12).join('\n'));
    continue;
  }
  const row = JSON.parse(line.slice('__METRICS__'.length));
  row.why = c.why;
  rows.push(row);
  const ms = row.frontMs != null ? `${row.frontMs}ms/视角` : '—';
  process.stderr.write(`✓ 前端 ${ms} · 融合 p95 ${row.fuseP95}ms · P50 ${fmtM(row.accP50)}\n`);
}

function fmtM(v) { return v == null ? '—' : `${(v * 100).toFixed(1)}cm`; }
function fmtMs(v) { return v == null ? '—' : `${Number(v).toFixed(1)}`; }
function fmtPct(v) { return v == null ? '—' : `${(v * 100).toFixed(1)}%`; }
function fmtOr(v, d = 1) { return v == null ? '—' : Number(v).toFixed(d); }

const machine = {
  cpu: (os.cpus()[0]?.model ?? '?').replace(/\s+/g, ' ').trim(),
  cores: os.cpus().length,
  memGb: +(os.totalmem() / 1024 ** 3).toFixed(1),
  os: `${os.platform()} ${os.release()}`,
  node: process.version,
  arch: process.arch,
};

const payload = {
  at: new Date().toISOString(),
  machine,
  elapsedSec: +((Date.now() - t0) / 1000).toFixed(1),
  cases: rows,
};

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, 'metrics.json'), JSON.stringify(payload, null, 1));

if (has('--json')) {
  console.log(JSON.stringify(payload, null, 1));
  process.exit(0);
}

// ---------------------------------------------------------------- markdown
const L = [];
L.push(`<!-- 这份表由 \`node tools/metrics.mjs\` 生成，别手改 -->`);
L.push('');
L.push(`测量时间：${payload.at} · 整轮耗时 ${payload.elapsedSec}s`);
L.push('');
L.push('## 机器');
L.push('');
L.push('| 项 | 值 |');
L.push('|---|---|');
L.push(`| CPU | ${machine.cpu}（${machine.cores} 核） |`);
L.push(`| 内存 | ${machine.memGb} GB |`);
L.push(`| 系统 / Node | ${machine.os} · ${machine.node} · ${machine.arch} |`);
L.push('');
L.push('## 几何（单帧成本 + 深度精度）');
L.push('');
L.push('| 用例 | 深度 | 分辨率 | 视角 | 前端 ms/视角 | 融合 p50 | 融合 p95 | **单帧合计** | 深度 P50 | P90 | P99 | 覆盖 | 顶点 | 峰值内存 |');
L.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of rows) {
  const total = r.frontMs != null ? r.frontMs + r.fuseP50 : null;
  L.push(`| \`${r.id}\` | ${r.depth} | ${r.res} | ${r.views} | ${fmtOr(r.frontMs)} | ${fmtMs(r.fuseP50)} | ${fmtMs(r.fuseP95)} | **${fmtOr(total)}** | ${fmtM(r.accP50)} | ${fmtM(r.accP90)} | ${fmtM(r.accP99)} | ${fmtPct(r.coverage)} | ${r.verts ?? '—'} | ${r.peakRssMb} MB |`);
}
L.push('');
const dirty = rows.filter((r) => r.driftPer10m != null);
if (dirty.length) {
  L.push('## 位姿（弄脏之后）');
  L.push('');
  L.push('| 用例 | 轨迹长度 | 最大位置误差 | **每 10 m 漂移** | 最大朝向误差 |');
  L.push('|---|---|---|---|---|');
  for (const r of dirty) {
    L.push(`| \`${r.id}\` | ${r.travelledM} m | ${fmtM(r.driftMaxM)} | **${(r.driftPer10m * 100).toFixed(1)} cm** | ${fmtOr(r.driftMaxYawDeg, 2)}° |`);
  }
  L.push('');
}
L.push('## 用例说明');
L.push('');
for (const r of rows) L.push(`- \`${r.id}\` —— ${r.why}`);
console.log(L.join('\n'));
