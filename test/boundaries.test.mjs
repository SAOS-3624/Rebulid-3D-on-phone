import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * **边界门**：把"不要耦合在一起"变成一条会红的测试。
 *
 * 规划见 `docs/规划-四条线怎么分-20261204.md`，落地见 `docs/结构-三项目目录-20261204.md`。
 *
 * ## 三条硬规矩
 *
 * 1. **VISION 不认识任何游戏**，也不认识 SERVO（只吐几何）
 * 2. **SERVO 不 await、不读网络、不做语义**（只吃 `AgentState`、只吐 `Command`）
 * 3. **MCNOW / PLAYNOW 都不知道对方存在**（只通过 BENCH 的判据被同一把尺子量）
 *
 * ## 🔴 2026-12-04 搬家时学到的：门会"空过"
 *
 * 旧版门检查的是 `src/scene/`、`space3d/mc/`。目录一搬走，`walk()` 拿到空数组，
 * 五条门**全部通过** —— 一条违规都没查，却显示全绿。这是最坏的一种测试：
 * 它不报错，它骗你。
 *
 * 所以现在每条门前面都先跑 `assertLayer()`：**目录必须存在、且必须真的有源文件**。
 * 空目录 = 红，不是绿。
 *
 * 另一半是**回潮门**（最后一条）：`src/` 和 `space3d/` 下不许再出现 `.js/.mjs`。
 * 搬家不是"搬完就算了"，是"以后也不许搬回去"。
 *
 * ## 为什么用解析后的绝对路径判
 *
 * 不靠字符串匹配：`packages/visual/scan.mjs` 和 `packages/visual/scene/scan.js` 同名同姓，
 * 字符串匹配会互相误判。这里一律 `resolve(dirname(file), spec)` 再比目录前缀。
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

/**
 * 五层 + 三个应用（2026-12-04 重排后的归属地）。
 *
 * ```
 * 基础层   packages/visual   视觉内核（几何 + 语义：看到什么）
 *          packages/plan     路径规划（走行图/规划/小地图/导航/伺服）
 *          packages/core     通用栈（抓帧/出图/LLM/工具）—— 谁都能用，它谁都不认识
 *          packages/bench    判据（纯函数，只许 node:）
 * 应用层   apps/mc-now       MC（当前重点）
 *          apps/play-now     任意游戏
 *          apps/robot        现实小车
 * ```
 *
 * **依赖只许从上往下**：plan 可以 import visual（走行图从 TSDF 长出来），
 * visual **绝不**能 import plan（它不认识"走"）。两个基础包是**同级**，不是包含关系。
 */
const LAYERS = [
  'packages/visual',
  'packages/plan',
  'packages/core',
  'packages/bench',
  'apps/robot',
  'apps/play-now',
  'apps/mc-now',
];

function walk(dir, out = []) {
  let names = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    const p = join(dir, n);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) {
      /** 跳过产物目录：`out/` 是跑测输出，`attic/` 是历史死代码 */
      if (n === 'out' || n === 'attic' || n === 'node_modules' || n === 'runs') continue;
      walk(p, out);
    } else if (/\.(mjs|js)$/.test(n)) {
      out.push(p);
    }
  }
  return out;
}

/**
 * 抓一个文件里所有**相对路径**的 import/export-from/dynamic import。
 *
 * 🔴 第三种（`import 'x.js'` 副作用导入）不能漏：反向验证时故意塞了一条裸导入，
 *    前两种正则都没命中 —— 门显示全绿，其实那条越界就在文件里。
 */
function importSpecs(text) {
  const out = [];
  const re = /(?:import|export)\s[^'"]*from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|^[ \t]*import\s*['"]([^'"]+)['"]/gm;
  let m;
  while ((m = re.exec(text))) out.push(m[1] ?? m[2] ?? m[3]);
  return out.filter(Boolean);
}

/**
 * `abs` 是否落在 `rel` 目录里。
 *
 * 🔴 这里必须用 `path.sep`，不能写死 `'/'`。Windows 上 `resolve()` 给的是一串 `\`，
 *    写死 `'/'` 会让 `startsWith` 永远为假 —— 门就永远是绿的。
 *    2026-12-04 反向验证时抓到的：塞一条越界 import 进门，门照样全绿。
 *    也就是说搬家前那版"5 条边界门"在这台机器上**从来没生效过**。
 */
const under = (abs, rel) => abs === resolve(ROOT, rel) || abs.startsWith(resolve(ROOT, rel) + sep);

/**
 * @param {string[]} targets 要检查的目录/文件（相对 ROOT）
 * @param {string[]} forbidden 禁止进入的路径（相对 ROOT）
 * @returns {string[]} 违规描述（空数组 = 通过）
 */
function violations(targets, forbidden) {
  const bad = [];
  for (const t of targets) {
    for (const file of walk(resolve(ROOT, t))) {
      const text = readFileSync(file, 'utf8');
      for (const spec of importSpecs(text)) {
        if (!spec.startsWith('.')) continue;   // 只查相对路径（node: 内置不管）
        const abs = resolve(dirname(file), spec);
        const hit = forbidden.find((f) => under(abs, f));
        if (hit) {
          bad.push(`${relative(ROOT, file).replace(/\\/g, '/')} → ${spec}（落进了 ${hit}）`);
        }
      }
    }
  }
  return bad;
}

/**
 * 🔴 防"空过"：这一层必须真的存在、且真的有源文件。
 * 没有这个断言，把目录一删所有门就自动全绿了。
 */
function assertLayer(rel, min = 1) {
  const abs = resolve(ROOT, rel);
  assert.ok(existsSync(abs), `${rel} 不存在 —— 是搬走了还是被误删了？门不能对着空目录通过`);
  const files = walk(abs);
  assert.ok(
    files.length >= min,
    `${rel} 下只有 ${files.length} 个源文件（至少要 ${min}）—— 门会"空过"，等于没设`,
  );
  return files;
}

// ---------------------------------------------------------------- 1. 视觉内核

test('边界：VISUAL 只回答"看到什么" —— 不认识规划/通用栈/任何 app', () => {
  assertLayer('packages/visual', 40);
  const bad = violations(['packages/visual'], [
    'packages/plan', 'packages/core', 'packages/bench', 'apps',
  ]);
  assert.deepEqual(bad, [], `视觉内核被上层污染了：\n${bad.join('\n')}`);
});

/**
 * 🔴 **方向门**：视觉与规划是**同级**，但依赖必须单向（规划 → 视觉）。
 *
 * 反过来长出来的东西一定是个坑：`pipeline.mjs` 曾经直接 import 走行图去算"能不能走"，
 * 结果"看"这件事跟"走"绑死了 —— 换一个不会走的身体（比如飞行），视觉包也得跟着改。
 * 现在走行图那一步是**注入**的（`run(scene, opts, { walkPlan })`），这里守着它。
 */
test('边界：VISUAL 不认识 PLAN —— 走行图必须是注入的，不是 import 的', () => {
  const bad = violations(['packages/visual'], ['packages/plan']);
  assert.deepEqual(bad, [], `视觉包直接 import 了规划包（应该由调用方注入）：\n${bad.join('\n')}`);
});

// ---------------------------------------------------------------- 2. 规划

test('边界：PLAN 只许往下看（可以 import visual），不许碰通用栈/判据/任何 app', () => {
  assertLayer('packages/plan', 8);
  const bad = violations(['packages/plan'], [
    'packages/core', 'packages/bench', 'apps',
  ]);
  assert.deepEqual(bad, [], `规划层被上层污染了：\n${bad.join('\n')}`);
});

/**
 * 🔴 **内环不许 await 世界**：伺服（`plan/servo/`）跑在 20~50 Hz 上，
 * 它一旦开网络/拉进程，整条控制链就跟着网络抖。这条门原来守着 `packages/plan/servo`，
 * 2026-12-04 伺服并进规划包之后，改成守 `packages/plan/servo`。
 */
test('边界：SERVO 不许自己开网络/拉进程（内环不 await 世界）', () => {
  assertLayer('packages/plan/servo', 4);
  const bad = [];
  for (const file of walk(resolve(ROOT, 'packages/plan/servo'))) {
    const text = readFileSync(file, 'utf8');
    for (const spec of importSpecs(text)) {
      if (/^(node:)?(net|http|https|dgram|child_process)$/.test(spec)) {
        bad.push(`${relative(ROOT, file).replace(/\\/g, '/')} → ${spec}`);
      }
    }
  }
  assert.deepEqual(bad, [], `内环里出现了对外通道（它会卡住整条控制链）：\n${bad.join('\n')}`);
});

// ---------------------------------------------------------------- 4. 通用栈

test('边界：CORE 是"谁都能用的那套" —— 不许沾视觉/语义/伺服，更不许沾 app', () => {
  assertLayer('packages/core', 25);
  const bad = violations(['packages/core'], [
    'packages/visual', 'packages/plan', 'packages/bench', 'apps',
  ]);
  assert.deepEqual(bad, [], `通用栈被某一个项目污染了（那样它就不再通用）：\n${bad.join('\n')}`);
});

// ---------------------------------------------------------------- 5. 判据

test('边界：BENCH 是纯函数 —— 只许 node: 内置，一个自家包都不许 import', () => {
  const files = assertLayer('packages/bench', 1);
  const bad = [];
  for (const file of files) {
    for (const spec of importSpecs(readFileSync(file, 'utf8'))) {
      if (!spec.startsWith('node:')) bad.push(`${relative(ROOT, file).replace(/\\/g, '/')} → ${spec}`);
    }
  }
  assert.deepEqual(bad, [], `判据层必须能被任何地方引用而不带依赖，现在它引了：\n${bad.join('\n')}`);
});

// ---------------------------------------------------------------- 6. 两个 app 互不知道

test('边界：PLAYNOW 不许碰 MC 的任何东西（它卖的就是"谁都能接"）', () => {
  assertLayer('apps/play-now', 1);
  const bad = violations(['apps/play-now'], ['apps/mc-now', 'apps/robot']);
  assert.deepEqual(bad, [], `任意游戏版偷用了 MC 那一侧：\n${bad.join('\n')}`);
});

test('边界：ROBOT 不许反向依赖 MC（底盘不能靠 MC 的真相活着）', () => {
  assertLayer('apps/robot', 3);
  const bad = violations(['apps/robot'], ['apps/mc-now', 'apps/play-now', 'packages/core']);
  assert.deepEqual(bad, [], `底盘反向依赖了 MC 侧：\n${bad.join('\n')}`);
});

test('边界：MCNOW 和 PLAYNOW 互不知道对方存在（只通过 BENCH 的判据被同一把尺子量）', () => {
  assertLayer('apps/mc-now', 30);
  const bad = violations(['apps/mc-now'], ['apps/play-now']);
  assert.deepEqual(bad, [], `MC 评测台反向依赖了任意游戏版：\n${bad.join('\n')}`);
});

test('结构：app 的入口就是 main.mjs（不许再搞转发壳）', () => {
  /**
   * 🔴 2026-12-04 之前 `apps/mc-now/main.mjs` 是个 `spawn` 壳，真正跑的是 `bin/play-now.mjs`：
   *    名字叫入口、其实是跳板，`bin/` 这个"第四个地方"也就一直拆不掉。现在壳删了。
   *
   * `apps/robot` 故意**没有** main.mjs —— 它现在只有原语（exec/actions/reach），
   * 还没有"走完一条路线"的入口。这是项目① 最大的欠账，不拿空壳糊过去。
   */
  for (const app of ['mc-now', 'play-now']) {
    assert.ok(existsSync(resolve(ROOT, 'apps', app, 'main.mjs')), `apps/${app}/main.mjs 不见了`);
  }
  const text = readFileSync(resolve(ROOT, 'apps/mc-now/main.mjs'), 'utf8');
  assert.ok(
    !/spawn\(\s*process\.execPath/.test(text),
    'apps/mc-now/main.mjs 又在 spawn 别的入口了 —— 那说明它变回转发壳了',
  );
});

// ---------------------------------------------------------------- 7. 结构：搬完不许回潮

test('结构：src/、space3d/、bin/ 下不许再有源文件（搬家完成，不是搬一半）', () => {
  const leftovers = [];
  for (const d of ['src', 'space3d', 'bin']) {
    const abs = resolve(ROOT, d);
    if (!existsSync(abs)) continue;
    for (const f of walk(abs)) leftovers.push(relative(ROOT, f).replace(/\\/g, '/'));
  }
  assert.deepEqual(
    leftovers, [],
    `这些文件还在旧位置（要么搬漏了，要么有人把新代码又写回去了）：\n${leftovers.join('\n')}`,
  );
});

test('结构：每一层都有户主（package.json 写明名字和职责）', () => {
  const missing = [];
  for (const layer of LAYERS) {
    const pkgPath = resolve(ROOT, layer, 'package.json');
    if (!existsSync(pkgPath)) { missing.push(`${layer}/package.json（没有它就没人负责）`); continue; }
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (!pkg.name) missing.push(`${layer}/package.json 缺 name`);
    if (!pkg.description) missing.push(`${layer}/package.json 缺 description（一句话说清这层管什么）`);
  }
  assert.deepEqual(missing, [], `这些层还没上户口：\n${missing.join('\n')}`);
});
