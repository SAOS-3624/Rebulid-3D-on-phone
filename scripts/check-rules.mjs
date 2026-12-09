/**
 * check-rules.mjs — 确认 `src/rules/*.js` 和 see-now 的源文件没有跑偏。
 *
 * 为什么要有这个检查：那几个文件是**同步副本**（PlayNow 要能单独发包，不能 import see-now）。
 * 副本最大的风险不是"改错"，是"一边改了一边没改"—— 半年后没人知道哪份是对的。
 * 所以每次发版前跑一次：只比对**去掉文件头之后**的内容，对不上就退出码 1。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

/** 副本 → 上游。加新副本时在这里登记。 */
const PAIRS = [
  ['packages/core/rules/score.js', '../dsh-see-now/src/cuts.js'],
  ['packages/core/rules/png.js', '../dsh-see-now/src/png.js'],
  ['packages/core/rules/scale.js', '../dsh-see-now/src/scale.js'],
];

/** 砍掉**我们自己加的**那段文件头（一个 `/** ... *\/` 块）。上游原样保留。 */
function stripHeader(text) {
  const s = text.replace(/^\uFEFF/, '');
  if (!s.startsWith('/**')) return s;
  const end = s.indexOf('*/');
  if (end < 0) return s;
  return s.slice(end + 2);
}

/** 只对本地副本去头；上游一个字都不动 —— 否则两边各去一层，比的是不同的东西。 */
const normLocal = (s) => stripHeader(s).replace(/\r\n/g, '\n').trim();
const normUpstream = (s) => s.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();

let bad = 0;
for (const [local, upstream] of PAIRS) {
  const a = join(root, local);
  const b = join(root, upstream);
  let la;
  let lb;
  try {
    la = readFileSync(a, 'utf8');
    lb = readFileSync(b, 'utf8');
  } catch (e) {
    console.error(`✗ 读不到：${e.message}`);
    bad += 1;
    continue;
  }
  if (normLocal(la) === normUpstream(lb)) {
    console.log(`✓ ${local}`);
  } else {
    bad += 1;
    const A = normLocal(la).split('\n');
    const B = normUpstream(lb).split('\n');
    let i = 0;
    while (i < A.length && i < B.length && A[i] === B[i]) i += 1;
    console.error(`✗ ${local} 与 ${upstream} 不一致（第 ${i + 1} 行起）`);
    console.error(`   本地: ${JSON.stringify((A[i] ?? '').slice(0, 90))}`);
    console.error(`   上游: ${JSON.stringify((B[i] ?? '').slice(0, 90))}`);
  }
}

if (bad) {
  console.error(`\n${bad} 个副本对不上。要么把上游的改动同步过来，要么确认这边不该跟。`);
  process.exit(1);
}
console.log('\n全部对齐。');
