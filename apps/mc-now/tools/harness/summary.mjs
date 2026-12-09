#!/usr/bin/env node
/**
 * tools/harness/summary.mjs — **多组汇总 + 判定**（现在不只认打怪了）。
 *
 * 老的 `tools/batch-summary.mjs` 只会读 `out/vision-combat/batch-<tag>-<k>.json`，
 * 而且指标是写死给打怪用的。这一版：
 *
 * ```
 * node tools/harness/summary.mjs combat --tags v2e,v3a
 * node tools/harness/summary.mjs nav --tags pit-on,pit-off
 * node tools/harness/summary.mjs v2e            # 老写法（= combat + 那个 tag）
 * ```
 *
 * ## 两件事它必须做到（交接文档 §2 的纪律）
 *
 * 1. **能读旧数据**：`out/vision-combat/batch-v2e-*.json` 是凌晨那 12 次的基线，
 *    新的 harness 要和它**并排比**。
 * 2. **只出表、不改判据**：PASS 的定义（打死 + ≤20 s + 掉血 <8 + 没掉台）写在下边一处，
 *    `run.mjs` 也从这里 import，免得两边各判一次。
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 数据仓（`<repo>/space3d`）：`out/` 在那儿；本文件在 apps/mc-now/tools/harness/ */
export const ROOT = path.resolve(HERE, '..', '..', '..', '..', 'space3d');
export const OUT_ROOT = path.join(ROOT, 'out');
export const LEGACY = path.join(OUT_ROOT, 'vision-combat');

/**
 * **PASS 的唯一权威定义**（`batch-run` / `batch-summary` / `run.mjs` / 这个文件都靠它）。
 *
 * 五个条件缺一不可：打死了、策略自己认为成功、≤20 s、没被打掉 8 血以上、没掉下台子。
 */
export function isPass(r) {
  return !!r.killed && !!r.fightOk && r.wallMs <= 20000
    && (r.hpLost === null || r.hpLost === undefined || r.hpLost < 8) && !r.fellOff;
}

/**
 * 一次运行的指标（缺字段一律 `—`，**不许**用 0 冒充 —— 0 和"没测"是两件事）。
 */
export function metricsOf(r) {
  const rows = r.rows ?? [];
  const med = (a) => {
    if (!a.length) return null;
    const s = a.slice().sort((x, y) => x - y);
    return s[s.length >> 1];
  };
  return {
    pass: isPass(r),
    killed: !!r.killed,
    ms: Number.isFinite(r.wallMs) ? r.wallMs : null,
    hits: r.hits ?? null,
    hpLost: r.hpLost ?? null,
    fellOff: !!r.fellOff,
    reason: r.reason ?? '',
    lockMs: Number.isFinite(r.lockMs) ? r.lockMs : null,
    firstSeenMs: Number.isFinite(r.firstSeenMs) ? r.firstSeenMs : null,
    falseTargets: r.falseTargets ?? 0,
    modelRows: r.modelRows ?? 0,
    detects: rows.length,
    track: rows.filter((x) => x.src === 'track').length,
    close: rows.filter((x) => x.src === 'close').length,
    stereo: rows.filter((x) => x.src === 'stereo').length,
    model: rows.filter((x) => x.src === 'model' || x.src === 'model-w').length,
    /** 内环的周期统计（M3 之后才有） */
    periodP50: med(rows.map((x) => x.periodMs).filter(Number.isFinite)),
    periodP95: (() => {
      const a = rows.map((x) => x.periodMs).filter(Number.isFinite).sort((x, y) => x - y);
      return a.length ? a[Math.min(a.length - 1, Math.floor(a.length * 0.95))] : null;
    })(),
    /** M4 的挥击节拍 */
    attackGaps: rows.map((x) => x.attackGapMs).filter(Number.isFinite),
  };
}

/** 在 `out/<exp>/` 和 `out/vision-combat/`（旧）里找 `<tag>-<k>.json` / `batch-<tag>-<k>.json` */
export function listRuns(exp, tag) {
  const dirs = [path.join(OUT_ROOT, exp)];
  if (exp === 'combat') dirs.push(LEGACY);
  const pats = [
    new RegExp(`^${tag}-(\\d+)\\.json$`),
    new RegExp(`^batch-${tag}-(\\d+)\\.json$`),
    new RegExp(`^${tag}\\.json$`),
  ];
  const out = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const m = pats.map((p) => name.match(p)).find(Boolean);
      if (!m) continue;
      out.push({ file: path.join(dir, name), k: Number(m[1] ?? 1) || 1, name });
    }
  }
  out.sort((a, b) => a.k - b.k);
  return out;
}

const fmt = (v, digits = 1) => (Number.isFinite(v) ? v.toFixed(digits) : '—');
const med = (a) => {
  if (!a.length) return null;
  const s = a.slice().sort((x, y) => x - y);
  return s[s.length >> 1];
};

/** 一组 → 几行字。返回 `{text, stats}`，方便 `run.mjs` 直接打。 */
export function reportTag(exp, tag) {
  const files = listRuns(exp, tag);
  if (!files.length) return { text: `  ${tag}: 没有数据（out/${exp}/${tag}-*.json）\n`, stats: null };
  const rows = files.map((f) => ({ ...metricsOf(JSON.parse(readFileSync(f.file, 'utf8'))), name: f.name }));
  const n = rows.length;
  const cnt = (f) => rows.filter(f).length;
  const lines = [];
  lines.push(`  ${tag}  ${n} 次（${path.basename(path.dirname(files[0].file))}/）`);
  lines.push('    #  PASS 打死  用时s  挥击 掉血 掉台  检测  跟踪  模型  锁定s  感知ms  假目标');
  for (const [i, r] of rows.entries()) {
    lines.push(`    ${String(i + 1).padStart(2)}   ${r.pass ? ' ✓ ' : ' ✗ '}  ${r.killed ? ' ✓ ' : ' ✗ '}  `
      + `${fmt(r.ms === null ? null : r.ms / 1000).padStart(6)}  ${String(r.hits ?? '—').padStart(4)} `
      + `${String(r.hpLost ?? '—').padStart(4)} ${r.fellOff ? ' ✓ ' : ' — '} `
      + `${String(r.detects).padStart(5)} ${String(r.track).padStart(5)} ${String(r.model).padStart(5)} `
      + `${(r.lockMs === null ? '  —' : fmt(r.lockMs / 1000)).padStart(5)} `
      + `${String(r.firstSeenMs ?? '—').padStart(6)} ${String(r.falseTargets).padStart(6)}`);
  }
  const kills = rows.filter((r) => r.killed).map((r) => r.ms / 1000);
  const stats = {
    n,
    pass: cnt((r) => r.pass),
    killed: cnt((r) => r.killed),
    fellOff: cnt((r) => r.fellOff),
    hpOk: cnt((r) => r.hpLost === null || r.hpLost < 8),
    msMed: med(kills),
    lockMed: med(rows.map((r) => r.lockMs).filter(Number.isFinite)),
    periodP50: med(rows.map((r) => r.periodP50).filter(Number.isFinite)),
    falseTargets: rows.reduce((a, r) => a + r.falseTargets, 0),
  };
  lines.push('');
  lines.push(`    PASS ${stats.pass}/${n}   打死 ${stats.killed}/${n}   掉台 ${stats.fellOff}/${n}   掉血<8 ${stats.hpOk}/${n}`);
  if (stats.msMed !== null) lines.push(`    打死用时 中位 ${fmt(stats.msMed)} s`);
  if (stats.lockMed !== null) lines.push(`    锁定耗时 中位 ${fmt(stats.lockMed / 1000)} s`);
  if (stats.periodP50 !== null) lines.push(`    内环周期 中位 ${fmt(stats.periodP50)} ms`);
  lines.push(`    假目标 合计 ${stats.falseTargets} 次`);
  return { text: `${lines.join('\n')}\n`, stats, rows };
}

/**
 * @param {string} exp
 * @param {string[]} tags
 */
export function summarize(exp, tags) {
  const out = [];
  const all = [];
  out.push(`\n══ 汇总 exp=${exp} ══`);
  for (const tag of tags) {
    const r = reportTag(exp, tag);
    out.push(r.text);
    if (r.stats) all.push({ tag, ...r.stats });
  }
  if (all.length > 1) {
    out.push('  ── 并排比 ──');
    out.push(`    ${'tag'.padEnd(10)} ${'PASS'.padStart(7)} ${'打死'.padStart(7)} ${'用时s'.padStart(7)} ${'锁定s'.padStart(7)} ${'周期ms'.padStart(7)} ${'假目标'.padStart(7)}`);
    for (const s of all) {
      out.push(`    ${s.tag.padEnd(10)} ${`${s.pass}/${s.n}`.padStart(7)} ${`${s.killed}/${s.n}`.padStart(7)} `
        + `${fmt(s.msMed).padStart(7)} ${fmt(s.lockMed === null ? null : s.lockMed / 1000).padStart(7)} `
        + `${fmt(s.periodP50).padStart(7)} ${String(s.falseTargets).padStart(7)}`);
    }
  }
  return out.join('\n');
}

// ── CLI
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  /** 已知的实验名（`--exp` 缺省时用来区分"实验名"和"tag"） */
  const KNOWN_EXP = ['combat', 'nav', 'range', 'mob', 'focus'];
  const argv = process.argv.slice(2);
  const getArg = (n) => {
    const i = argv.indexOf(`--${n}`);
    return i < 0 ? null : argv[i + 1];
  };
  const pos = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--exp' || a === '--tags') { i += 1; continue; }
    if (a.startsWith('--')) continue;
    pos.push(a);
  }
  let exp = getArg('exp');
  if (!exp) exp = KNOWN_EXP.includes(pos[0]) ? pos[0] : 'combat';
  const rest = exp && pos[0] === exp ? pos.slice(1) : pos;
  const tagsArg = getArg('tags');
  const tags = tagsArg
    ? String(tagsArg).split(',').map((s) => s.trim()).filter(Boolean)
    : (rest.length ? rest : ['v2e']);
  console.log(summarize(exp, tags));
}
