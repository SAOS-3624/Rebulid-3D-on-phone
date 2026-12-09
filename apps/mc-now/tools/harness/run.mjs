#!/usr/bin/env node
/**
 * tools/harness/run.mjs — **统一"跑一次实验"**：跑 K 次 → 每次落盘 → 末尾自汇总。
 *
 * 老 `tools/batch-run.mjs` 只覆盖打怪，而且 tag 写死在文件名里。这一版：
 *
 * ```
 * node tools/harness/run.mjs --exp combat --tag v3a --n 12 -- --dist 8 --max 25 \
 *      --model space3d/runs/mobs/mobs-v2b/weights/best.onnx
 * node tools/harness/summary.mjs combat --tags v2e,v3a
 * ```
 *
 * ## 三条纪律（交接文档 §2）
 *
 * 1. **每次跑完就落盘**（`out/<exp>/<tag>-<k>.json`）——中途挂了也不丢已跑的数据。
 * 2. **`report.json` 是合同**：这里只**复制**，不改一个字段。
 * 3. **建场交给被测脚本**（`vision-combat.mjs` 每次自己 `buildArena`）——
 *    只建一次会让第二场带着上一场的怪和残血开跑，那是 A/B 里最隐蔽的偏差源。
 *
 * 为什么每次都要重建：`--no-setup` 是给探针用的（一次性），连跑 N 次**不能**用它。
 */

import { spawnSync } from 'node:child_process';
import {
  readFileSync, writeFileSync, mkdirSync, existsSync, statSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { ROOT, OUT_ROOT, summarize, isPass } from './summary.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 每个实验各自的入口脚本（`--exp` 选）。都在 `apps/mc-now/tools/` 下，和本目录同一层 */
const SCRIPTS = {
  combat: path.resolve(HERE, '..', 'vision-combat.mjs'),
  nav: path.resolve(HERE, '..', 'probes', 'nav-probe.mjs'),
  range: path.resolve(HERE, '..', 'probes', 'range-probe.mjs'),
  mob: path.resolve(HERE, '..', 'probes', 'mob-probe.mjs'),
  focus: path.resolve(HERE, '..', 'probes', 'focus-probe.mjs'),
};
/** 只认 `vision-combat` 的那份（别的实验没有 report 合同） */
const REPORT = path.resolve(ROOT, 'out', 'vision-combat', 'report.json');

const argv = process.argv.slice(2);
const OWN = new Set(['--exp', '--tag', '--n', '--cooldown', '--script', '--report']);
const getArg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

/** `--` 之后原样透传；没有 `--` 就按老规矩剔掉 runner 自己的参数 */
function passthrough() {
  const sep = argv.indexOf('--');
  if (sep >= 0) return argv.slice(sep + 1);
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (OWN.has(argv[i])) { i += 1; continue; }
    out.push(argv[i]);
  }
  return out;
}

const exp = String(getArg('exp', 'combat'));
const tag = String(getArg('tag', 'run'));
const N = Number(getArg('n', 10));
const COOLDOWN = Number(getArg('cooldown', 2500));
const script = String(getArg('script', SCRIPTS[exp] ?? ''));
const reportPath = String(getArg('report', REPORT));
const passArgs = passthrough();

if (!script || !existsSync(script)) {
  console.error(`没有这个实验：${exp}（已知：${Object.keys(SCRIPTS).join('/')}；也可以 --script <path>）`);
  process.exit(2);
}

const outDir = path.join(OUT_ROOT, exp);
mkdirSync(outDir, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

async function main() {
  const t0 = Date.now();
  const results = [];

  console.log(`\n════ ${exp} · tag=${tag} · ${N} 次 · ${path.relative(ROOT, script)} ════`);
  for (let k = 1; k <= N; k += 1) {
    console.log(`\n──────── 第 ${k}/${N} 次 ────────`);
    /**
     * 🔴 **必须先记时间戳再跑**。
     *
     * `out/vision-combat/report.json` 是**上一场**留下的（脚本挂了就不会更新），
     * 老 `batch-run` 只判 `existsSync` —— 于是"这一场崩了"会被记成上一场的成绩。
     * 这种脏数据进了 A/B 就再也洗不掉了。
     */
    const tRun = Date.now();
    const r = spawnSync(process.execPath, [script, ...passArgs], {
      cwd: path.dirname(ROOT),
      stdio: 'inherit',
      env: process.env,
    });
    const fresh = existsSync(reportPath) && statSync(reportPath).mtimeMs >= tRun - 1000;
    if (fresh) {
      const json = readFileSync(reportPath, 'utf8');
      const name = `${tag}-${k}.json`;
      writeFileSync(path.join(outDir, name), json);
      const s = JSON.parse(json);
      results.push({ k, pass: isPass(s), ...s });
      console.log(`  → ${name}  打死=${s.killed} 用时=${(s.wallMs / 1000).toFixed(1)}s `
        + `锁定=${s.lockMs === null || s.lockMs === undefined ? '—' : `${(s.lockMs / 1000).toFixed(1)}s`} `
        + `假目标=${s.falseTargets ?? 0}`);
    } else {
      console.log(`  ⚠ 第 ${k} 次没产出**新的** report.json（退出码 ${r.status}）`);
      results.push({ k, failed: true });
    }
    if (k < N) await sleep(COOLDOWN);
  }

  const done = results.filter((r) => !r.failed);
  const pop = (f) => done.filter(f).length;
  const med = (a) => { const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
  const locks = done.filter((r) => Number.isFinite(r.lockMs)).map((r) => r.lockMs / 1000);
  console.log(`\n════════ 汇总 ${done.length}/${N} 次（用了 ${((Date.now() - t0) / 60000).toFixed(1)} 分钟）════════`);
  console.log(`  PASS ${pop((r) => r.pass)}/${done.length}`
    + `  打死 ${pop((r) => r.killed)}/${done.length}`
    + `  掉血<8 ${pop((r) => r.hpLost === null || r.hpLost === undefined || r.hpLost < 8)}/${done.length}`
    + `  掉台 ${pop((r) => r.fellOff)}/${done.length}`);
  if (locks.length) console.log(`  锁定耗时 中位 ${med(locks).toFixed(1)} s（${Math.min(...locks).toFixed(1)} ~ ${Math.max(...locks).toFixed(1)}）`);
  console.log(`  假目标 合计 ${done.reduce((a, r) => a + (r.falseTargets ?? 0), 0)} 次`);
  console.log(`  报告 → ${path.relative(ROOT, outDir)}/${tag}-*.json`);
  console.log(summarize(exp, [tag]));
  return done.length === N ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().then((code) => process.exit(code), (e) => {
    console.error(e?.stack ?? e);
    process.exit(2);
  });
}
