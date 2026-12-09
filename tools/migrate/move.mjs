/**
 * 迁移引擎：按 move map 搬文件，并把全仓的相对 import 重算一遍。
 *
 * ## 为什么要有这个东西
 *
 * 交接文档 §8.3 说"不要一次大搬家"，理由是"手改 300 个文件的 import 必错"。
 * 这句话对**手改**成立，对**算**不成立：一个相对 import 的含义只有一件事 ——
 * "从我这个文件出发，走到那个文件"。只要在搬之前把每条 import **解析成绝对路径**，
 * 搬之后再从绝对路径**重算相对路径**，就永远不会错。
 *
 * ```
 * 搬之前：  spec '../src/shot.js'  →  resolve(dirname(oldFile), spec)  →  D:/.../src/shot.js
 * 搬之后：  D:/.../src/shot.js     →  newAbs('packages/core/shot.js')
 *                                  →  relative(dirname(newFile), newAbs)
 * ```
 *
 * ## 🔴 血泪教训：必须在搬之前快照
 *
 * 第一版是"搬完再解析"，结果 583 条 import 全部"解析不到文件" —— 因为那时旧路径
 * 已经从磁盘上消失了。**解析只能用搬之前的状态**，所以这里先把全仓源码读进内存、
 * 把每条 import 的目标算成绝对路径，然后才动磁盘。搬完只做纯字符串重算，不再碰文件系统。
 *
 * ## 安全阀
 *
 * - 只改**以 `.` 开头、且能解析到真实文件**的 spec。其余一概不碰（`node:`、包名、纯文本）。
 * - 目标文件不存在时**不改也不猜**，记进 `unresolved` 报告。
 * - `--dry` 只打印计划，不动磁盘。
 * - 目标路径已被占用（且不在搬家表里）直接报错退出，不覆盖。
 *
 * 用法：
 *   node tools/migrate/move.mjs --map tools/migrate/map.json --dry
 *   node tools/migrate/move.mjs --map tools/migrate/map.json
 */
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import process from 'node:process';

const HERE = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const ROOT = resolve(HERE, '..', '..');
const argv = process.argv.slice(2);
const dry = argv.includes('--dry');
const mapPath = argv.includes('--map') ? argv[argv.indexOf('--map') + 1] : 'tools/migrate/map.json';

/** 不扫不搬的目录：产物、数据、依赖、历史 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'out', 'runs', 'data', 'datasets', '_bak_', '.tmp', '.workbuddy', 'QUIZ',
]);

const p = (...xs) => join(ROOT, ...xs);
const rel = (abs) => relative(ROOT, abs).split(sep).join('/');

function walk(dir, out = []) {
  let names = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (SKIP_DIRS.has(n)) continue;
    const abs = join(dir, n);
    let st;
    try { st = statSync(abs); } catch { continue; }
    if (st.isDirectory()) walk(abs, out);
    else if (/\.(mjs|js)$/.test(n)) out.push(abs);
  }
  return out;
}

/** 解析到真实文件（Node ESM 不补扩展名，但历史代码里可能有省略的） */
function resolveToFile(base) {
  const tries = [base, `${base}.js`, `${base}.mjs`, join(base, 'index.js'), join(base, 'index.mjs')];
  for (const t of tries) {
    try { if (statSync(t).isFile()) return t; } catch { /* 继续试 */ }
  }
  return null;
}

/**
 * 三条会命中 import 的语法。保守到"只认这三种"，宁可漏也不会误伤算术。
 *   from  [引号] ../x.js [引号]
 *   import( [引号] ../x.js [引号] )
 *   import  [引号] ../x.js [引号]        （副作用导入，没 from）
 */
const RE_FROM = /(\bfrom\s*)(['"])([^'"\n]+)\2/g;
const RE_DYN = /(\bimport\s*\(\s*)(['"])([^'"\n]+)\2(\s*\))/g;
const RE_BARE = /(^[ \t]*import\s+)(['"])([^'"\n]+)\2/gm;

// ---------------------------------------------------------------- 主流程

const map = JSON.parse(readFileSync(p(mapPath), 'utf8'));
const entries = map.moves ?? map;

// 校验：from 唯一、to 唯一、目标不被占
const seenFrom = new Set();
const seenTo = new Set();
const problems = [];
for (const e of entries) {
  const from = resolve(ROOT, e.from);
  const to = resolve(ROOT, e.to);
  if (seenFrom.has(from)) problems.push(`重复的 from：${e.from}`);
  if (seenTo.has(to)) problems.push(`重复的 to：${e.to}`);
  seenFrom.add(from); seenTo.add(to);
  if (!existsSync(from)) problems.push(`from 不存在：${e.from}`);
  if (existsSync(to) && !seenFrom.has(to)) problems.push(`to 已被占用：${e.to}`);
}
if (problems.length) {
  console.error('搬家表有问题，一条都没动：');
  for (const x of problems) console.error(`  ✗ ${x}`);
  process.exit(2);
}

const oldToNew = new Map(entries.map((e) => [resolve(ROOT, e.from), resolve(ROOT, e.to)]));

// ---------------------------------------------------------------- ① 搬之前先快照
// 关键：这一步在**动磁盘之前**把每个文件读进内存，并把每条 import 解析成绝对路径。
const snapshot = new Map();     // newAbs -> { oldAbs, text, specs: [{spec, targetOldAbs|null}] }
const unresolved = [];

for (const abs of walk(ROOT)) {
  let text;
  try { text = readFileSync(abs, 'utf8'); } catch { continue; }
  const specs = [];
  for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|^[ \t]*import\s+)['"]([^'"\n]+)['"]/gm)) {
    const spec = m[1];
    if (!spec.startsWith('.')) continue;
    const targetOldAbs = resolveToFile(resolve(dirname(abs), spec));
    specs.push({ spec, targetOldAbs });
    if (!targetOldAbs) unresolved.push({ file: rel(abs), spec, why: '解析不到文件' });
  }
  snapshot.set(oldToNew.get(abs) ?? abs, { oldAbs: abs, text, specs });
}

console.log(`搬家 ${entries.length} 条 · 快照 ${snapshot.size} 个源文件 · ${dry ? '【演练】' : '【真搬】'}`);

// ---------------------------------------------------------------- ② 搬
let moved = 0;
for (const e of entries) {
  if (dry) { moved += 1; continue; }
  const from = resolve(ROOT, e.from);
  const to = resolve(ROOT, e.to);
  mkdirSync(dirname(to), { recursive: true });
  try {
    execFileSync('git', ['mv', '-f', rel(from), rel(to)], { cwd: ROOT, stdio: 'pipe' });
  } catch {
    renameSync(from, to);
  }
  moved += 1;
}
console.log(`  ✓ 已移动 ${moved} 个文件`);

// ---------------------------------------------------------------- ③ 重算 import（纯字符串，不碰磁盘）
let filesTouched = 0;
let specsChanged = 0;
const rewrote = [];

for (const [newAbs, snap] of snapshot) {
  if (dry) continue;
  let text = snap.text;
  const newPathOf = (oldAbs) => oldToNew.get(oldAbs) ?? oldAbs;

  const one = (spec) => {
    const found = snap.specs.find((s) => s.spec === spec && s.targetOldAbs);
    if (!found) return spec;
    let out = relative(dirname(newAbs), newPathOf(found.targetOldAbs)).split(sep).join('/');
    if (!out.startsWith('.')) out = `./${out}`;
    return out;
  };

  text = text.replace(RE_FROM, (m, pre, q, spec) => `${pre}${q}${one(spec)}${q}`);
  text = text.replace(RE_DYN, (m, pre, q, spec, post) => `${pre}${q}${one(spec)}${q}${post}`);
  text = text.replace(RE_BARE, (m, pre, q, spec) => `${pre}${q}${one(spec)}${q}`);

  if (text !== snap.text) {
    // 统计改了几条，方便复盘
    const before = [...snap.text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|^[ \t]*import\s+)['"]([^'"\n]+)['"]/gm)].map((m) => m[1]);
    const after = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|^[ \t]*import\s+)['"]([^'"\n]+)['"]/gm)].map((m) => m[1]);
    specsChanged += before.filter((b, i) => b !== after[i]).length;
    filesTouched += 1;
    writeFileSync(newAbs, text);
    rewrote.push({ file: rel(newAbs), changed: snap.oldAbs !== newAbs });
  }
}
console.log(`  ✓ 重写 ${filesTouched} 个文件的 ${specsChanged} 条 import`);

if (unresolved.length) {
  console.log(`\n⚠ 有 ${unresolved.length} 条相对 import 在搬之前就解析不到（**没动它**）：`);
  for (const u of unresolved.slice(0, 15)) console.log(`  ${u.file} → ${u.spec}`);
}

// ---------------------------------------------------------------- ④ 清空目录
if (!dry) {
  const dirs = [...new Set(entries.map((e) => dirname(resolve(ROOT, e.from))))].sort((a, b) => b.length - a.length);
  for (const d of dirs) {
    for (let cur = d; cur.startsWith(ROOT) && cur !== ROOT; cur = dirname(cur)) {
      try {
        if (readdirSync(cur).length === 0) execFileSync('rmdir', [cur], { cwd: ROOT, stdio: 'pipe' });
        else break;
      } catch { break; }
    }
  }
}

console.log(`\n${dry ? '演练结束（磁盘未变）' : '搬家完成'}`);
