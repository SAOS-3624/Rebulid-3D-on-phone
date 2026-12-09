/**
 * 依赖普查：把"谁 import 谁"变成数据。
 *
 * 目的不是好看，是搬家前先知道：
 *   1. 一个目录是不是真的只依赖自己（干净才能整体搬）
 *   2. 哪些文件是"被谁都引用的底座"（搬它影响面最大）
 *   3. 哪些地方在用 `new URL('../data', import.meta.url)` 这种**相对磁盘位置**的写法（搬家必炸）
 *
 * 用法：
 *   node tools/migrate/census.mjs                 # 全量报告
 *   node tools/migrate/census.mjs --dir src/scene # 只看一个目录
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP = new Set(['node_modules', '.git', 'out', 'attic', 'runs', 'data', 'datasets', '_bak_']);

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

/** 抓 import / export-from / import() 的 spec，附带它是不是动态/静态 */
function specs(text) {
  const out = [];
  const re = /(?:^|[\s;}])(?:import|export)\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(text))) out.push({ spec: m[1] ?? m[2], dynamic: Boolean(m[2]) });
  return out.filter((x) => x.spec);
}

/** 抓"按文件位置算磁盘路径"的写法：这一类搬家必炸，必须单独列出来 */
function pathTricks(text) {
  const out = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (/new URL\(\s*['"]\.\.?\//.test(line) || /fileURLToPath\(import\.meta\.url\)/.test(line)) {
      out.push({ line: i + 1, text: line.trim() });
    }
  });
  return out;
}

const files = walk(ROOT);
const graph = new Map();       // abs -> { rel, imports: [{abs, spec}], tricks }
const importers = new Map();   // abs -> Set(abs)

for (const f of files) {
  const text = readFileSync(f, 'utf8');
  const imports = [];
  for (const { spec } of specs(text)) {
    if (!spec.startsWith('.')) continue;
    let abs;
    try { abs = resolve(dirname(f), spec); } catch { continue; }
    imports.push({ abs, spec });
    if (!importers.has(abs)) importers.set(abs, new Set());
    importers.get(abs).add(f);
  }
  graph.set(f, { rel: relative(ROOT, f).replace(/\\/g, '/'), imports, tricks: pathTricks(text) });
}

const filter = process.argv.includes('--dir') ? process.argv[process.argv.indexOf('--dir') + 1] : null;

console.log(`# 源文件 ${files.length} 个\n`);

if (!filter) {
  // 1) 目录之间的依赖矩阵
  const dirOf = (rel) => {
    const parts = rel.split('/');
    if (parts[0] === 'space3d' && parts[1] === 'mc') return 'space3d/mc';
    if (parts[0] === 'space3d') return 'space3d/*';
    return parts[0];
  };
  const edges = new Map();
  for (const [, node] of graph) {
    const from = dirOf(node.rel);
    for (const im of node.imports) {
      const targetRel = relative(ROOT, im.abs).replace(/\\/g, '/');
      const to = dirOf(targetRel);
      if (to === from) continue;
      const key = `${from} → ${to}`;
      edges.set(key, (edges.get(key) || 0) + 1);
    }
  }
  console.log('## 目录级依赖（跨目录才列，数字=import 条数）');
  for (const [k, v] of [...edges].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(v).padStart(4)}  ${k}`);
  }

  console.log('\n## 被引用最多的底座（前 25）');
  const fanIn = [...graph.values()]
    .map((n) => ({ rel: n.rel, n: (importers.get(resolve(ROOT, n.rel)) || new Set()).size }))
    .sort((a, b) => b.n - a.n)
    .slice(0, 25);
  for (const f of fanIn) console.log(`  ${String(f.n).padStart(4)}  ${f.rel}`);

  console.log('\n## 按磁盘位置算路径的文件（搬家必炸，共 ' +
    [...graph.values()].filter((n) => n.tricks.length).length + ' 个）');
  for (const [, n] of graph) {
    if (!n.tricks.length) continue;
    console.log(`  ${n.rel}`);
    for (const t of n.tricks.slice(0, 4)) console.log(`      L${t.line}: ${t.text}`);
  }
} else {
  const pre = resolve(ROOT, filter);
  let cross = 0;
  for (const [, node] of graph) {
    const abs = resolve(ROOT, node.rel);
    if (!abs.startsWith(pre)) continue;
    const outside = node.imports.filter((im) => !im.abs.startsWith(pre));
    if (outside.length) {
      cross += outside.length;
      console.log(`  ${node.rel}`);
      for (const o of outside) {
        console.log(`      → ${relative(ROOT, o.abs).replace(/\\/g, '/')}   (${o.spec})`);
      }
    }
  }
  console.log(`\n${filter}: 出圈 import ${cross} 条`);
}
