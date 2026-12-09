#!/usr/bin/env node
/**
 * probe-pose.mjs — **位姿脏化**消融：同一个场景、同一批帧，只把位姿弄脏。
 *
 * ## 这个工具要回答的三个问题
 *
 * 1. 位姿脏了，**精度 / 覆盖 / 走行图**各掉多少？（这是甲方会问的那句）
 * 2. 脏到什么程度**开始崩**？崩在哪一环（SGM 有效率？融合？还是全局错位）？
 * 3. 崩的原因里，有多少是"算法不行"，有多少是"没做整流"这种**本可避免**的？
 *
 * ## 为什么按"抓帧顺序"漂移而不是每帧独立加噪
 *
 * 一个视角的 a/b/c 是同一秒内拍的。真实 VIO 在这三帧上的误差**高度相关**；
 * 独立同分布会把双目基线误差放大成物理上不存在的量级，量出来的东西没有意义。
 * 所以模型是"沿轨迹累积"的（见 `mc/pose.mjs`），噪声档用**段**描述：
 * 常值偏置 / 累积漂移 / 随机游走 / 独立抖动。
 *
 * ## 用法
 *
 *   node tools/probe-pose.mjs --scene mcroom5 --res 373 --fill 1 --jobs 5
 *   node tools/probe-pose.mjs --scene mcroom5 --levels bias1,rw2 --rectify 0
 *   node tools/probe-pose.mjs --scene mcroom5 --list
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA = path.join(ROOT, 'data');

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

/**
 * 噪声档。
 *
 * 参数含义见 `mc/pose.mjs::POSE_SPEC_DEFAULTS`。挑这些档的理由：
 *  - `bias*`：**最善意的**脏法 —— 整段轨迹同一个朝向偏差，等于"世界转了 1°"，
 *    几何本身没变形。如果连这个都扛不住，说明问题在别处（比如对齐口径）。
 *  - `rw*` / `step*`：**最恶意的**脏法 —— 帧间独立，直接砍断双目基线。
 *  - `mix*`：接近真实 VIO：有个小角度零偏，加上随距离增长的漂移。
 */
const LEVELS = {
  clean: {},
  // ① 常值偏置：整段轨迹同一个朝向误差 = 整个世界被转了一下，几何不变形
  bias05: { yawBias: 0.5 },
  bias1: { yawBias: 1 },
  bias3: { yawBias: 3 },
  // ② 帧间独立抖动：最伤双目（基线与朝向一起错，且 a/b/c 三帧互不相关）
  jit005: { jitterDeg: 0.05 },
  jit02: { jitterDeg: 0.2 },
  jit05: { jitterDeg: 0.5 },
  // ③ 位置随机游走：朝向对、位置错
  pos05: { posStepPct: 0.5 },
  pos2: { posStepPct: 2 },
  pos5: { posStepPct: 5 },
  // ④ 速度尺度错（单目 SLAM 的经典失效）
  scale1: { scalePct: 1 },
  scale3: { scalePct: 3 },
  // ⑤ 陀螺零偏：每走一米累积多少度（这条轨迹总长 ~145 m）
  gyro01: { yawPerM: 0.01 },
  gyro02: { yawPerM: 0.02 },
  gyro05: { yawPerM: 0.05 },
  // ⑥ 空间相关漂移场（最像真 VIO 的失效形态：近处一致、远处偏开）
  field1: { fieldDeg: 1, fieldM: 0.03 },
  field3: { fieldDeg: 3, fieldM: 0.1 },
  field6: { fieldDeg: 6, fieldM: 0.25 },
  // ⑦ 混合（三档"真实感"）
  mix_easy: { fieldDeg: 0.5, fieldM: 0.02, jitterDeg: 0.02, scalePct: 0.5, yawPerM: 0.005 },
  mix_mid: { fieldDeg: 1.5, fieldM: 0.05, jitterDeg: 0.05, scalePct: 1, yawPerM: 0.01 },
  mix_hard: { fieldDeg: 4, fieldM: 0.15, jitterDeg: 0.15, scalePct: 3, yawPerM: 0.03 },
};

const SCENE = arg('scene', 'mcroom5');
const RES = Number(arg('res', 373));
const FILL = arg('fill', '1') !== '0';
const VIEWS = arg('views', null);
const JOBS = Number(arg('jobs', 4));
const TEXMIN = arg('texmin', null);
const EXTRA = arg('extra', '');         // 直接拼到 step1 的额外参数（例如 --carve 0）
const RECT = String(arg('rectify', 'both'));   // both | 1 | 0
const OUT_MD = arg('out', path.join(ROOT, 'out', `probe-pose-${SCENE}.md`));

if (arg('list', false)) {
  console.log('可用档位：');
  for (const [k, v] of Object.entries(LEVELS)) console.log(`  ${k.padEnd(12)} ${JSON.stringify(v)}`);
  process.exit(0);
}

const pick = arg('levels', null);
const names = pick ? String(pick).split(',').map((s) => s.trim()).filter(Boolean) : Object.keys(LEVELS);
for (const n of names) if (!LEVELS[n]) { console.error(`没有这个档位：${n}`); process.exit(2); }

const specs = [];
for (const n of names) {
  for (const r of (RECT === 'both' ? ['1', '0'] : [RECT])) {
    specs.push({ level: n, spec: LEVELS[n], rectify: r });
  }
}

function specStr(obj) {
  const e = Object.entries(obj).map(([k, v]) => `${k}=${v}`).join(',');
  return e || 'none';
}

function runOne(job) {
  return new Promise((resolve) => {
    const outTag = `${SCENE}-${job.level}${job.rectify === '0' ? '-norc' : ''}`;
    const args = [
      // step1 是**装配层**的 CLI（视觉管线 + 注入走行图），2026-12-04 挪到了仓库根 tools/
      path.resolve(HERE, '..', '..', '..', 'tools', 'step1.mjs'),
      '--scene', SCENE, '--depth', 'sgm', '--res', String(RES),
      ...(FILL ? ['--fill', '1'] : []),
      ...(VIEWS ? ['--views', String(VIEWS)] : []),
      ...(TEXMIN !== null ? ['--texmin', String(TEXMIN)] : []),
      '--pose', specStr(job.spec),
      '--rectify', job.rectify,
      ...(EXTRA ? String(EXTRA).split(/\s+/).filter(Boolean) : []),
    ];
    const t0 = Date.now();
    const p = spawn(process.execPath, args, { cwd: path.resolve(ROOT, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
    let txt = '';
    p.stdout.on('data', (d) => { txt += d; });
    p.stderr.on('data', (d) => { txt += d; });
    p.on('close', (code) => {
      // step1 的产物目录名是 `<scene>-<tag>`，tag 里没有 level 名 —— 直接读 stdout 更稳
      const grab = (re) => { const m = re.exec(txt); return m ? Number(m[1]) : NaN; };
      const row = {
        level: job.level, rectify: job.rectify === '1', spec: job.spec, code,
        secs: +((Date.now() - t0) / 1000).toFixed(1),
        maxYaw: grab(/最大 yaw ([\d.]+)°/),
        maxPos: grab(/平移 ([\d.]+) m/),
        med: grab(/精度 中位 ([\d.]+) cm/),
        p90: grab(/P90 ([\d.]+) cm\s+>5cm/),
        bad5: grab(/>5cm (\d+)\//),
        aMed: grab(/对齐后 中位 ([\d.]+) cm/),
        aP90: grab(/对齐后 中位 [\d.]+ cm\s+P90 ([\d.]+) cm/),
        alignYaw: grab(/重定位解掉 yaw (-?[\d.]+)°/),
        alignScale: grab(/尺度 ([\d.]+)/),
        trajRms: grab(/轨迹残差 ([\d.]+) m/),
        nv: grab(/网格 (\d+) 顶点/),
        ghost: grab(/幽灵\(>10cm且离地\) (\d+)/),
        visible: grab(/GT可见 (\d+)\/\d+ 点/),
        gtSamples: grab(/GT可见 \d+\/(\d+) 点/),
        covered: grab(/重建出 (\d+)\s/),
        cover: grab(/→ ([\d.]+)%/),
        up: grab(/地面 ([\d.]+)%/),
        side: grab(/竖直面 ([\d.]+)%/),
        walkable: grab(/走行图 (\d+)\/\d+ 格空地/),
        astar: /A\* 路长 ([\d.]+) m/.exec(txt) ? Number(/A\* 路长 ([\d.]+) m/.exec(txt)[1]) : (txt.includes('A* 无路') ? null : NaN),
        astarOK: txt.includes('A* 路长') ? true : (txt.includes('A* 无路') ? false : null),
        log: txt,
      };
      resolve(row);
    });
  });
}

// ── 并发执行（SGM 是单线程 JS，多开几路能线性提速）
const rows = [];
let next = 0;
async function worker() {
  for (;;) {
    const i = next++;
    if (i >= specs.length) return;
    const job = specs[i];
    process.stdout.write(`· ${job.level}${job.rectify === '0' ? ' (不整流)' : ''} … `);
    const r = await runOne(job);
    process.stdout.write(`${Number.isFinite(r.med) ? `${r.med} cm / ${r.cover}%` : `失败(code ${r.code})`}  ${r.secs}s\n`);
    rows.push(r);
  }
}
await Promise.all(Array.from({ length: Math.max(1, JOBS) }, worker));

// ── 出表
const order = (a, b) => (names.indexOf(a.level) - names.indexOf(b.level)) || (a.rectify === b.rectify ? 0 : a.rectify ? -1 : 1);
rows.sort(order);

const f = (v, d = 1, suf = '') => (Number.isFinite(v) ? v.toFixed(d) + suf : '—');
const lines = [];
lines.push(`# 位姿脏化消融 — ${SCENE}（res ${RES}${FILL ? ' + fill' : ''}${VIEWS ? `, ${VIEWS} 视角` : ''}）`);
lines.push('');
lines.push('「对齐后」= 用轨迹拟合 yaw+尺度+平移把地图搬进真值坐标系后再量（相当于重定位/回环成功）。');
lines.push('两个数一起看：raw 掉得多而 aligned 掉得少 ⇒ 只是世界歪了；两个都掉 ⇒ 几何真的糊了。');
lines.push('');
lines.push('| 档位 | 整流 | 最大 yaw | 最大平移 | 覆盖 | 中位 | P90 | 对齐后 中位 | 对齐后 P90 | >5cm | 幽灵 | 走行 | A* | 用时 |');
lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of rows) {
  lines.push(`| ${r.level} | ${r.rectify ? '开' : '**关**'} | ${f(r.maxYaw, 2, '°')} | ${f(r.maxPos, 3, ' m')} |`
    + ` ${f(r.cover, 1, '%')} | ${f(r.med, 1, ' cm')} | ${f(r.p90, 1, ' cm')}`
    + ` | ${f(r.aMed, 1, ' cm')} | ${f(r.aP90, 1, ' cm')} | ${f(r.bad5, 0)} |`
    + ` ${f(r.ghost, 0)} | ${f(r.walkable, 0)} | ${r.astarOK === true ? '通' : r.astarOK === false ? '**断**' : '—'} | ${r.secs}s |`);
}
const md = lines.join('\n') + '\n';
fs.mkdirSync(path.dirname(OUT_MD), { recursive: true });
fs.writeFileSync(OUT_MD, md);
fs.writeFileSync(OUT_MD.replace(/\.md$/, '.json'), JSON.stringify(rows, null, 1));
console.log('\n' + md);
console.log(`→ ${OUT_MD}`);
