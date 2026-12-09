/**
 * 把代码注释/文档字符串里的旧命令路径改成新位置。
 *
 * 为什么单独一步：搬家引擎只认 `import`，不认注释里写的
 * `node space3d/tools/regress.mjs`。搬家后这类注释有 100 多条，
 * 而交接文档 §10 就是一张"命令速查" —— 注释骗人比代码出错更贵。
 *
 * 只改 `.js/.mjs`（代码里的用法注释）。`docs/*.md` 不动：那些是带日期的历史记录，
 * 它们描述的本来就是搬家前的布局，改了反而自相矛盾。
 *
 * 用法：node tools/migrate/fix-doc-paths.mjs [--dry]
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dry = process.argv.includes('--dry');
const rel = (p) => relative(ROOT, p).split(sep).join('/');

const SKIP = new Set(['node_modules', '.git', 'out', 'runs', 'data', 'datasets', '_bak_', '.tmp', '.workbuddy']);
function walk(dir, out = []) {
  let names = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (SKIP.has(n)) continue;
    const p = join(dir, n);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) walk(p, out);
    else if (/\.(mjs|js)$/.test(n)) out.push(p);
  }
  return out;
}

/** 汇总两张搬家表：旧路径 → 新路径（只留工具类，因为注释里写的是"怎么敲"） */
const pairs = [];
for (const f of ['tools/migrate/map.json', 'tools/migrate/map2.json']) {
  let map;
  try { map = JSON.parse(readFileSync(resolve(ROOT, f), 'utf8')); } catch { continue; }
  for (const m of map.moves ?? map) pairs.push([m.from, m.to]);
}

// 长路径优先，避免 `tools/x` 先命中把 `space3d/tools/x` 拆坏
pairs.sort((a, b) => b[0].length - a[0].length);

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 一次扫描替换所有旧路径（单趟，不会二次替换） */
const RE = new RegExp(pairs.map(([old]) => esc(old)).join('|'), 'g');
const dict = new Map(pairs);

let files = 0;
let hits = 0;
for (const abs of walk(ROOT)) {
  if (rel(abs).startsWith('tools/migrate/')) continue;
  const text = readFileSync(abs, 'utf8');
  let n = 0;
  const out = text.replace(RE, (m) => { n += 1; return dict.get(m) ?? m; });
  if (n && out !== text) {
    files += 1;
    hits += n;
    if (!dry) writeFileSync(abs, out);
  }
}
console.log(`注释里的旧路径：改了 ${files} 个文件的 ${hits} 处${dry ? '（演练）' : ''}`);
