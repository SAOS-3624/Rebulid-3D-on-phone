import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * **完整性门**：全仓每一条相对 import 都要指到真实文件。
 *
 * 为什么单独一条：边界门管"许不许连"，这条管"连得上吗"。
 * 搬家（244 个文件）最容易出的不是逻辑错，是**漏改一条相对路径** ——
 * 而漏掉的那条往往在探针/脚本里，测试套件跑不到，等到真机上才炸。
 *
 * 判据只有一条：`resolve(dirname(文件), spec)` 加上常见的扩展名补全后，
 * 必须存在一个真实文件。不存在就是红的，没有例外。
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SKIP = new Set(['node_modules', '.git', 'out', 'runs', 'data', 'datasets', '_bak_', '.tmp', '.workbuddy', 'attic']);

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

function exists(base) {
  for (const t of [base, `${base}.js`, `${base}.mjs`, join(base, 'index.js'), join(base, 'index.mjs')]) {
    try { if (statSync(t).isFile()) return true; } catch { /* 继续试 */ }
  }
  return false;
}

/**
 * 三种 import 形态都要抓（含副作用导入 —— 边界门在这一点上踩过坑）。
 *
 * 文档里的示例代码也会被扫到。**不因此放宽规则**，而是要求那一行显式写
 * `import-check-ignore`（后面跟一句为什么）。这样"漏改一条真 import"永远是红的，
 * 而"文档里举了个从仓库根跑的示例"能被人工豁免，且豁免痕迹留在代码里。
 */
function specs(text) {
  const out = [];
  const re = /(?:import|export)\s[^'"]*from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|^[ \t]*import\s*['"]([^'"]+)['"]/gm;
  let m;
  while ((m = re.exec(text))) {
    const spec = m[1] ?? m[2] ?? m[3];
    if (!spec) continue;
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    const lineEnd = text.indexOf('\n', m.index);
    const line = text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
    if (line.includes('import-check-ignore')) continue;
    out.push(spec);
  }
  return out;
}

test('完整性：每一条相对 import 都指得到真实文件（搬家没搬断）', () => {
  const bad = [];
  for (const file of walk(ROOT)) {
    const text = readFileSync(file, 'utf8');
    for (const spec of specs(text)) {
      if (!spec.startsWith('.')) continue;
      if (!exists(resolve(dirname(file), spec))) {
        bad.push(`${relative(ROOT, file).replace(/\\/g, '/')} → ${spec}`);
      }
    }
  }
  assert.deepEqual(bad, [], `这些 import 指不到文件（搬家漏改，或文件被删）：\n${bad.join('\n')}`);
});

/**
 * 第二条：**按 `HERE` 拼出来的兄弟文件**也要存在。
 *
 * 为什么不只查 import：`spawn(process.execPath, [path.join(HERE,'x.mjs')])` 这一类是 （import-check-ignore：示例）
 * **字符串**，import 检查一条都抓不到。搬家时它坑了三次 ——
 * `batch-run` 找不到 `vision-combat.mjs`、两个 `mc-capture` 找不到 `check-calib.mjs`、
 * `probe-strafe` 找不到 mineflayer。全都是"文件搬走了，字符串还指着原地"。
 *
 * 只查**最后一个字符串片段的扩展名是文件**的表达式，命中率够、误报低。
 */
test('完整性：按 HERE 拼的兄弟文件（侧车/模板/被 spawn 的脚本）都存在', () => {
  const bad = [];
  const RE = /path\.(?:join|resolve)\(\s*HERE\b([^)]*)\)/g;
  for (const file of walk(ROOT)) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(RE)) {
      const parts = [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
      if (!parts.length) continue;
      const last = parts[parts.length - 1];
      if (!/\.(mjs|js|cjs|html|py|json|ps1)$/.test(last)) continue;
      // `HERE` 在所有文件里都等于"本文件所在目录"，所以直接拿 dirname(file) 代进去
      const lineStart = text.lastIndexOf('\n', m.index) + 1;
      const lineEnd = text.indexOf('\n', m.index);
      if (text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).includes('import-check-ignore')) continue;
      const target = resolve(dirname(file), ...parts);
      if (!exists(target) && !statSyncSafe(target)) {
        bad.push(`${relative(ROOT, file).replace(/\\/g, '/')} → HERE/${parts.join('/')}`);
      }
    }
  }
  assert.deepEqual(bad, [], `这些兄弟文件指不到（搬走了但字符串没改）：\n${bad.join('\n')}`);
});

function statSyncSafe(p) {
  try { return statSync(p).isFile(); } catch { return false; }
}
