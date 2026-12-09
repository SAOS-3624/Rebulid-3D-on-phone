#!/usr/bin/env node
/**
 * tools/batch-summary.mjs — 把 `out/vision-combat/batch-*.json` 汇成一张表。
 *
 * 交付文档 §7 的要求是"连跑 20 次"，但每次都要看一遍原始日志太费人。
 * 这个脚本只回答四件事：PASS 几次、打死几次、用时分布、掉血分布。
 *
 *   node tools/batch-summary.mjs
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 数据仓（`<repo>/space3d`）下的 out/vision-combat
const OUT = path.resolve(HERE, '..', '..', '..', 'space3d', 'out', 'vision-combat');

/**
 * `node batch-summary.mjs [tag]`：只看某一组。
 * `batch-1.json`（旧）和 `batch-v2b-1.json`（带 tag 的 A/B 组）都能读。
 */
const TAG = (process.argv[2] ?? '').replace(/^--tag=?/, '');
const re = TAG ? new RegExp(`^batch-${TAG}-\\d+\\.json$`) : /^batch-\d+\.json$/;

const files = readdirSync(OUT).filter((n) => re.test(n))
  .sort((a, b) => Number(a.match(/(\d+)\.json$/)[1]) - Number(b.match(/(\d+)\.json$/)[1]));
if (!files.length) { console.error(`没有 batch-*.json${TAG ? `（tag=${TAG}）` : ''}`); process.exit(2); }

const rows = files.map((f) => {
  const r = JSON.parse(readFileSync(path.join(OUT, f), 'utf8'));
  const track = (r.rows || []).filter((x) => x.src === 'track').length;
  const close = (r.rows || []).filter((x) => x.src === 'close').length;
  const pass = r.killed && r.fightOk && r.wallMs <= 20000 && (r.hpLost === null || r.hpLost < 8) && !r.fellOff;
  return {
    file: f, pass, killed: r.killed, ms: r.wallMs, hits: r.hits, hpLost: r.hpLost,
    fellOff: !!r.fellOff, track, close, detects: (r.rows || []).length, reason: r.reason ?? '',
    model: r.model ?? null,
    lockMs: Number.isFinite(r.lockMs) ? r.lockMs : null,
    falseTargets: r.falseTargets ?? 0,
    modelRows: r.modelRows ?? 0,
  };
});

const n = rows.length;
const cnt = (f) => rows.filter(f).length;
const med = (arr) => { const s = arr.slice().sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const fmt = (v) => (Number.isFinite(v) ? v.toFixed(1) : '—');

console.log(`\n共 ${n} 次（--dist 8 --max 25）`);
console.log('  #  PASS  打死  用时s  挥击  掉血  掉台  跟踪轮  差分轮  检测轮  模型  锁定s  假目标');
for (const [i, r] of rows.entries()) {
  console.log(`  ${String(i + 1).padStart(2)}   ${r.pass ? ' ✓ ' : ' ✗ '}   ${r.killed ? ' ✓ ' : ' ✗ '}  `
    + `${fmt(r.ms / 1000).padStart(6)}  ${String(r.hits).padStart(4)}  ${String(r.hpLost ?? '—').padStart(4)}  `
    + `${r.fellOff ? ' ✓ ' : ' — '}  ${String(r.track).padStart(6)}  ${String(r.close).padStart(6)}  ${String(r.detects).padStart(6)}`
    + `  ${String(r.modelRows).padStart(4)}  ${(r.lockMs === null ? '  —' : fmt(r.lockMs / 1000)).padStart(5)}  ${String(r.falseTargets).padStart(6)}`);
}
console.log(`\n  PASS      ${cnt((r) => r.pass)}/${n}`);
console.log(`  打死      ${cnt((r) => r.killed)}/${n}`);
console.log(`  掉下台子  ${cnt((r) => r.fellOff)}/${n}`);
console.log(`  掉血 <8   ${cnt((r) => r.hpLost === null || r.hpLost < 8)}/${n}`);
const locks = rows.filter((r) => r.lockMs !== null).map((r) => r.lockMs / 1000);
if (locks.length) {
  console.log(`  锁定耗时  中位 ${fmt(med(locks))} s（${fmt(Math.min(...locks))} ~ ${fmt(Math.max(...locks))}）`
    + `  判据 <3 s：${cnt((r) => r.lockMs !== null && r.lockMs <= 3000)}/${n}`);
}
const fake = rows.reduce((a, r) => a + r.falseTargets, 0);
console.log(`  假目标    合计 ${fake} 次（目标 0）`);
const ms = rows.filter((r) => r.killed).map((r) => r.ms / 1000);
if (ms.length) console.log(`  打死用时  中位 ${fmt(med(ms))} s（${fmt(Math.min(...ms))} ~ ${fmt(Math.max(...ms))}）`);
console.log(`  近身跟踪  合计 ${rows.reduce((a, r) => a + r.track, 0)} 轮 / 检测 ${rows.reduce((a, r) => a + r.detects, 0)} 轮`);
