#!/usr/bin/env node
/**
 * batch-run.mjs — **连跑 N 次 `vision-combat`**，把每次的报告存成 `batch-<k>.json`。
 *
 * 为什么必须连跑：单次 PASS 说明不了任何问题（上一轮 30 次实验已经证明过）。
 * 交接文档 §7 的判据是"打死 + ≤20 s + 掉血 <8，连跑 20 次"，而且**不看 PASS 率单点**，
 * 看锁定耗时和假目标次数。
 *
 * ```
 * node tools/batch-run.mjs --n 10 --dist 8 --max 25 --model space3d/runs/mobs/mobs-v1/weights/best.onnx
 * node tools/batch-run.mjs --n 10 --dist 8 --max 25                        # 纯差分基线
 * node tools/batch-summary.mjs
 * ```
 *
 * 每次跑完就落盘（`batch-k.json`），中途挂了也不丢已跑的数据。
 * `--tag model` 会把报告写成 `batch-model-<k>.json`，用来把 A/B 两组分开汇总。
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// ROOT = 数据仓（`<repo>/space3d`），out/ 在那儿；vision-combat.mjs 现在和本文件同目录。
const ROOT = path.resolve(HERE, '..', '..', '..', 'space3d');
const OUT = path.join(ROOT, 'out', 'vision-combat');
const SCRIPT = path.join(HERE, 'vision-combat.mjs');

const argv = process.argv.slice(2);
const getArg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
/** 只从 `--n/--tag` 这类 runner 自己的参数里取，其余原样透传给 vision-combat */
const N = Number(getArg('n', 10));
const TAG = String(getArg('tag', ''));
const COOLDOWN = Number(getArg('cooldown', 2500));

const stripRunnerArgs = () => {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (['--n', '--tag', '--cooldown'].includes(k)) { i += 1; continue; }
    out.push(k);
  }
  return out;
};
const passArgs = stripRunnerArgs();

mkdirSync(OUT, { recursive: true });
const reportPath = path.join(OUT, 'report.json');
const nameOf = (k) => `batch-${TAG ? `${TAG}-` : ''}${k}.json`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const results = [];

for (let k = 1; k <= N; k += 1) {
  console.log(`\n════════ 第 ${k}/${N} 次 ════════`);
  const r = spawnSync(process.execPath, [SCRIPT, ...passArgs], {
    cwd: path.dirname(ROOT),
    stdio: 'inherit',
    env: process.env,
  });
  if (existsSync(reportPath)) {
    const json = readFileSync(reportPath, 'utf8');
    writeFileSync(path.join(OUT, nameOf(k)), json);
    const s = JSON.parse(json);
    const pass = s.killed && s.fightOk && s.wallMs <= 20000 && (s.hpLost === null || s.hpLost < 8) && !s.fellOff;
    results.push({ k, pass, ...s });
    console.log(`  → ${nameOf(k)}  打死=${s.killed} 用时=${(s.wallMs / 1000).toFixed(1)}s `
      + `锁定=${s.lockMs === null ? '—' : `${(s.lockMs / 1000).toFixed(1)}s`} 假目标=${s.falseTargets ?? 0}`);
  } else {
    console.log(`  ⚠ 第 ${k} 次没产出 report.json（退出码 ${r.status}）`);
    results.push({ k, failed: true });
  }
  if (k < N) await sleep(COOLDOWN);
}

const done = results.filter((r) => !r.failed);
const pop = (f) => done.filter(f).length;
const med = (a) => { const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
const locks = done.filter((r) => Number.isFinite(r.lockMs)).map((r) => r.lockMs / 1000);
console.log(`\n════════ 汇总 ${done.length}/${N} 次（用了 ${((Date.now() - t0) / 60000).toFixed(1)} 分钟）════════`);
console.log(`  PASS ${pop((r) => r.killed && r.fightOk && r.wallMs <= 20000 && (r.hpLost === null || r.hpLost < 8) && !r.fellOff)}/${done.length}`
  + `  打死 ${pop((r) => r.killed)}/${done.length}  掉血<8 ${pop((r) => r.hpLost === null || r.hpLost < 8)}/${done.length}`);
if (locks.length) console.log(`  锁定耗时 中位 ${med(locks).toFixed(1)} s（${Math.min(...locks).toFixed(1)} ~ ${Math.max(...locks).toFixed(1)}）`);
console.log(`  假目标 合计 ${done.reduce((a, r) => a + (r.falseTargets ?? 0), 0)} 次`);
console.log(`  报告 → ${path.relative(ROOT, OUT)}/${TAG ? `batch-${TAG}-*` : 'batch-*'}.json`);
