/**
 * 生成搬家表（`map.json`），并把归类结果打印出来供复核。
 *
 * ## 归类规则（不是拍脑袋，是"认不认游戏"）
 *
 * - **packages/visual**：只吐几何。不认识游戏，也不认识伺服。
 * - **packages/visual/semantic**：认物/认怪/测距。看的是像素，不是方块真值。
 * - **packages/plan/servo**：内环。只吃 `AgentState`、只吐 `Command`，不 await、不读网络。
 * - **packages/core**：抓帧/管线/出图/LLM/动作选择 —— 任何游戏都能用的那套（归项目②）。
 * - **packages/bench**：判据 + 归因，纯函数（归项目③）。
 * - **apps/robot**：底盘。`canDo` 的物理后端是 MC 的 prismarine-physics（要换，见文档）。
 * - **apps/mc-now**：MC 真值 / 驱动 / 动作 / 观测 / 考场工具。
 *
 * ## 三个"文件放错抽屉"的证据（不是我的口味，是依赖逼出来的）
 *
 * 1. `space3d/mc/pose.mjs` 被 `vo/pgo/pipeline/rectify/depthsrc` 五个**视觉模块**引用 → 它是视觉的。
 * 2. `space3d/mc/scan.mjs` 是 VFH 局部避障（纯几何）→ 视觉的。
 * 3. `src/actions/pick.js` 只依赖 `params.js`，而 `brain/` 要用它 → 它是通用的（放 MC 会让 core 反向依赖 MC）。
 *
 * 用法：
 *   node tools/migrate/build-map.mjs            # 打印归类表 + 写 map.json
 *   node tools/migrate/build-map.mjs --check    # 只打印
 */
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const rel = (p) => relative(ROOT, p).split(sep).join('/');
const check = process.argv.includes('--check');

/** ① 目录级规则：命中前缀就整目录搬（按声明顺序，先到先得） */
const DIR_RULES = [
  // ---- 项目① 视觉内核 ----
  ['src/scene', 'packages/visual/scene'],
  ['space3d/plan', 'packages/visual/plan'],
  ['space3d/steps', 'packages/visual/steps'],
  ['space3d/attic', 'packages/visual/attic'],

  // ---- 项目① 语义 ----
  ['space3d/mc/perceive', 'packages/visual/semantic/perceive'],

  // ---- 项目① 伺服 ----
  ['space3d/mc/tasks', 'packages/plan/servo/tasks'],

  // ---- 项目② 通用栈 ----
  ['src/gate', 'packages/core/gate'],
  ['src/frames', 'packages/core/frames'],
  ['src/brain', 'packages/core/brain'],
  ['src/app', 'packages/core/app'],
  ['src/rules', 'packages/core/rules'],
  ['src/pack', 'packages/core/pack'],
  ['src/game', 'packages/core/game'],

  // ---- 项目③ 评测台 ----
  ['src/drivers', 'apps/mc-now/drivers'],
  ['src/observe', 'apps/mc-now/observe'],
  ['src/actions', 'apps/mc-now/actions'],
  ['src/perceive', 'apps/mc-now/perceive'],

  // ---- 底盘 ----
  ['space3d/robot', 'apps/robot'],
];

/** ② 单文件规则（覆盖目录规则；键是旧路径，值是新的目录或完整路径） */
const FILE_RULES = {
  // -- vision：space3d 顶层的通用视觉内核 --
  'space3d/vo.mjs': 'packages/visual',
  'space3d/pgo.mjs': 'packages/visual',
  'space3d/ground.mjs': 'packages/visual',
  'space3d/groundheight.mjs': 'packages/visual',
  'space3d/groundprior.mjs': 'packages/visual',
  'space3d/measure.mjs': 'packages/visual',
  'space3d/rectify.mjs': 'packages/visual',
  'space3d/pipeline.mjs': 'packages/visual',
  'space3d/planner.mjs': 'packages/visual',
  'space3d/cvsgbm.mjs': 'packages/visual',
  'space3d/sgm-extra.mjs': 'packages/visual',
  'space3d/depthsrc.mjs': 'packages/visual',
  'space3d/dataset.mjs': 'packages/visual',
  'space3d/dynamic.mjs': 'packages/visual',
  'space3d/gt.js': 'packages/visual',
  'space3d/occupancy.js': 'packages/visual',
  'space3d/png.mjs': 'packages/visual',
  'space3d/pngread.mjs': 'packages/visual',
  'space3d/render.mjs': 'packages/visual',
  'space3d/surface.js': 'packages/visual',
  'space3d/tsdf.js': 'packages/visual',
  'space3d/walkmap.js': 'packages/visual',
  'space3d/README.md': 'packages/visual/README.md',

  // 🔴 三个"放错抽屉"的（证据见文件头注释）
  'space3d/mc/pose.mjs': 'packages/visual',
  'space3d/mc/scan.mjs': 'packages/visual',
  'space3d/mc/sceneplan.mjs': 'packages/visual',
  // `blockgt` 是纯几何真值（接口和 `gt.js` 一样，只算"点到单位格并集的距离"），
  // 名字带 mc 只因为数据来自 MC。`dataset.mjs`（视觉底座，22 个引用者）要用它 —— 放 mc 就是视觉→app。
  'space3d/mc/blockgt.mjs': 'packages/visual',

  // -- semantic --
  'space3d/mc/detect.mjs': 'packages/visual/semantic',
  'space3d/mc/detect-live.mjs': 'packages/visual/semantic',
  'space3d/mc/detect-mob.mjs': 'packages/visual/semantic',
  'space3d/mc/track.mjs': 'packages/visual/semantic',
  'space3d/mc/stereo.mjs': 'packages/visual/semantic',
  'space3d/mc/vision.mjs': 'packages/visual/semantic',
  'space3d/mc/sense.mjs': 'packages/visual/semantic',

  // -- servo --
  'space3d/mc/servo.mjs': 'packages/plan/servo',
  'space3d/mc/agent-state.mjs': 'packages/plan/servo',
  'space3d/mc/safety.mjs': 'packages/plan/servo',
  'space3d/mc/act-discrete.mjs': 'packages/plan/servo',
  'space3d/mc/combat.mjs': 'packages/plan/servo',   // duel-servo（伺服）要用它

  // -- bench --
  'src/observe/verdict.mjs': 'packages/bench/verdict.mjs',

  // -- core（通用，②的家）--
  'src/shot.js': 'packages/core',
  'src/pipeline.js': 'packages/core',
  'src/sheet.js': 'packages/core',
  'src/layout.js': 'packages/core',
  'src/overlay.js': 'packages/core',
  'src/novelty.js': 'packages/core',
  'src/segment.js': 'packages/core',
  'src/select.js': 'packages/core',
  'src/params.js': 'packages/core',
  'src/timebase.js': 'packages/core',
  // ⚠️ `serve.js` / `session.js` 不在 core 里：它们把「驱动 + 动作目录 + 安全闸 + 雷达 + 游戏聊天」
  //    全串起来，是**应用装配根**（实测：core 里放它们会一口气引入 4 个 MC 模块 + 2 个视觉模块）。
  //    通用栈只留"谁都能用"的那套；装配根归各自 app。
  'src/window.js': 'packages/core',
  'src/hub.js': 'packages/core',
  'src/serve.js': 'apps/mc-now/server',
  'src/session.js': 'apps/mc-now/server',
  'src/actions/pick.js': 'packages/core/pick.js',   // 只依赖 params，brain 要用

  // -- robot（底盘）--
  // ⚠️ 和交接 §2 的偏差：`canDo` / `fake` **不放** robot。`fake.mjs` 是"用 MC 官方物理引擎
  //    （prismarine-physics + minecraft-data 1.21.11）逐 tick 算每条边"，那是不折不扣的 MC 真值。
  //    放进 robot 就等于让"现实底盘"永久依赖 MC 的物理常数和 node_modules。
  //    底盘版的 `canDo` 应该用真车的运动模型重写 —— 这条记在文档里，不是忘了。
  'space3d/mc/exec.mjs': 'apps/robot',
  'space3d/mc/actions.mjs': 'apps/robot',
  'space3d/mc/reach.mjs': 'apps/robot',        // "够得着"要 import 动作原语（jump 高度/斜跳），不是纯几何
  'space3d/mc/canDo.mjs': 'apps/mc-now/sim',
  'space3d/mc/fake.mjs': 'apps/mc-now/sim',

  // -- mc-now --
  'src/rcon.js': 'apps/mc-now',
  'src/cli.js': 'apps/mc-now',
  'src/clients.js': 'apps/mc-now',
  'src/discover.js': 'apps/mc-now',
  'src/launch.js': 'apps/mc-now',
  'src/gamechat.js': 'apps/mc-now',
  'src/events-log.js': 'apps/mc-now',
  'src/notify.js': 'apps/mc-now',
  'space3d/mc/anvil.mjs': 'apps/mc-now/world',
  'space3d/mc/visible.mjs': 'apps/mc-now/world',
  'space3d/mc/voxdepth.mjs': 'apps/mc-now/world',
  'space3d/mc/mcroom.mjs': 'apps/mc-now/world',
  'space3d/mc/mcpath.mjs': 'apps/mc-now/world',
  'space3d/mc/natural.mjs': 'apps/mc-now/world',
  'space3d/mc/blockworld.mjs': 'apps/mc-now/world',
  'space3d/mc/arena.mjs': 'apps/mc-now/arena',
  'space3d/mc/frames.mjs': 'apps/mc-now/arena',
};

/** ③ 工具：按"闭包里有不有 MC"分。MC 侧的进 apps/mc-now/tools，纯的进 packages/visual/tools
 *
 *  🔴 判据不能靠手写种子表 —— 漏一个就把 `launch-ai.mjs`（启动 MC 客户端）判成视觉。
 *     正确做法是**两趟**：先定完非工具文件，把"落到 apps/mc-now 的"整体当种子，再判工具。
 */
const TOOL_DIRS = ['tools', 'space3d/tools'];
/** 这些工具**不参与搬家**：迁移工具本身要留在原地，否则第二次跑就找不到它了 */
const TOOL_EXCLUDE = ['tools/migrate'];


// ---------------------------------------------------------------- 建图

const SKIP = new Set(['node_modules', '.git', 'out', 'runs', 'data', 'datasets', '_bak_', '.tmp', '.workbuddy', 'QUIZ']);
function walk(dir, out = []) {
  let names = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (SKIP.has(n)) continue;
    const p = join(dir, n);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

const isUnder = (abs, pre) => {
  const target = resolve(ROOT, pre);
  return abs === target || abs.startsWith(target + sep);
};

/** 目标：把所有 src/ 和 space3d/ 里的源文件归类 */
const candidates = [];
for (const base of ['src', 'space3d', 'tools']) {
  for (const abs of walk(resolve(ROOT, base))) {
    const r = rel(abs);
    // 数据/文档目录不搬（体积大、非代码）
    if (/^space3d\/(data|datasets|runs|models|out|docs)\//.test(r)) continue;
    // 测试单独处理（见下）
    if (/^space3d\/test\//.test(r)) continue;
    if (!/\.(mjs|js|md)$/.test(r)) continue;
    candidates.push(r);
  }
}

function targetOf(r, closureFn) {
  if (FILE_RULES[r]) return FILE_RULES[r];
  for (const [pre, to] of DIR_RULES) {
    if (r === pre || r.startsWith(`${pre}/`)) {
      const tail = r.slice(pre.length).replace(/^\//, '');
      return tail ? `${to}/${tail}` : to;
    }
  }
  return null;
}

// 工具目录需要闭包判断，先建 import 图
const graph = new Map();
for (const r of walk(ROOT).map(rel)) {
  if (!/\.(mjs|js)$/.test(r)) continue;
  const text = readFileSync(resolve(ROOT, r), 'utf8');
  const deps = [];
  for (const m of text.matchAll(/(?:from\s*|import\s*\(\s*)['"](\.[^'"]+)['"]/g)) {
    const base = resolve(dirname(resolve(ROOT, r)), m[1]);
    for (const t of [base, `${base}.js`, `${base}.mjs`, join(base, 'index.js')]) {
      if (existsSync(t) && statSync(t).isFile()) { deps.push(rel(t)); break; }
    }
  }
  graph.set(r, deps);
}

function hitsMC(start, seeds, seen = new Set()) {
  if (seen.has(start)) return false;
  seen.add(start);
  if (seeds.has(start)) return true;
  for (const d of graph.get(start) ?? []) if (hitsMC(d, seeds, seen)) return true;
  return false;
}

const moves = [];
const table = [];

// ---- 第一趟：非工具文件，按规则直判 ----
const pendingTools = [];
for (const r of candidates) {
  if (TOOL_EXCLUDE.some((x) => r === x || r.startsWith(`${x}/`))) continue;   // 迁移工具留在原地
  if (r.startsWith('space3d/tools/') || r.startsWith('tools/')) { pendingTools.push(r); continue; }
  const to = targetOf(r);
  if (!to) { table.push([r, '（没有规则，留在原地）', '?']); continue; }
  const dest = /\.[a-z]+$/.test(to) ? to : `${to}/${r.split('/').pop()}`;
  moves.push({ from: r, to: dest });
  table.push([r, dest, '']);
}

// ---- 第二趟：种子 = 第一趟落好的各层文件；工具按"闭包先撞到谁"归队 ----
const seedsOf = (prefix) => new Set(moves.filter((m) => m.to.startsWith(prefix)).map((m) => m.from));
/** 顺序就是优先级：工具离谁最近就跟着谁（MC 最具体，放最后兜底到视觉） */
const TOOL_BUCKETS = [
  ['apps/mc-now', seedsOf('apps/mc-now/'), 'apps/mc-now/tools'],
  ['apps/robot', seedsOf('apps/robot/'), 'apps/robot/tools'],
  ['semantic', seedsOf('packages/visual/semantic/'), 'packages/visual/semantic/tools'],
  ['servo', seedsOf('packages/plan/servo/'), 'packages/plan/servo/tools'],
  ['core', seedsOf('packages/core/'), 'packages/core/tools'],
];

for (const r of [...pendingTools]) {
  if (!/\.(mjs|js)$/.test(r)) continue;
  const bucket = TOOL_BUCKETS.find(([, seeds]) => hitsMC(r, seeds));
  // 保留 tools 下的子目录（probes/、harness/），别拍平 —— 拍平会丢结构、还会撞名
  const base = r.startsWith('space3d/tools/') ? 'space3d/tools/' : 'tools/';
  const suffix = r.slice(base.length);
  const to = `${bucket ? bucket[2] : 'packages/visual/tools'}/${suffix}`;
  moves.push({ from: r, to });
  table.push([r, to, bucket ? bucket[0] : 'vision']);
}

// ---- 测试：全部并到根 test/（一个 test 目录，node --test 发现规则最简单）----
const TEST_RENAME = { 'space3d/test/track.test.mjs': 'test/track-mc.test.mjs' };
for (const abs of walk(resolve(ROOT, 'space3d/test'))) {
  const r = rel(abs);
  const name = r.split('/').pop();
  let to;
  if (r.includes('/golden/')) to = `test/golden/${name}`;
  else if (TEST_RENAME[r]) to = TEST_RENAME[r];
  else to = `test/${name}`;
  moves.push({ from: r, to });
  table.push([r, to, 'test']);
}

// ---------------------------------------------------------------- 分层自检（改磁盘之前就查）

/**
 * 每一层"不许 import 谁"。这份表就是搬家后的边界门（`test/boundaries.test.mjs` 会照抄它）。
 * 数字①②③ = 项目；packages 是能力层，apps 是外壳。
 */
const FORBID = {
  'packages/visual': ['packages/visual/semantic', 'packages/plan/servo', 'packages/core', 'packages/bench', 'apps'],
  'packages/visual/semantic': ['packages/plan/servo', 'packages/core', 'packages/bench', 'apps'],
  'packages/plan/servo': ['packages/core', 'packages/bench', 'apps'],
  'packages/core': ['packages/visual', 'packages/visual/semantic', 'packages/plan/servo', 'packages/bench', 'apps'],
  'packages/bench': ['packages/visual', 'packages/visual/semantic', 'packages/plan/servo', 'packages/core', 'apps'],
  'apps/play-now': ['apps/mc-now', 'apps/robot', 'packages/visual/semantic', 'packages/plan/servo'],
  'apps/robot': ['apps/mc-now', 'apps/play-now', 'packages/core'],
  'apps/mc-now': ['apps/play-now'],
};

const layerOf = (r) => Object.keys(FORBID).find((k) => r === k || r.startsWith(`${k}/`)) ?? null;

/** 旧路径 → 新路径（含"没搬的"原地不动） */
const newOf = new Map(moves.map((m) => [m.from, m.to]));
const whereIs = (r) => newOf.get(r) ?? r;

const layerViolations = [];
for (const [from, deps] of graph) {
  const fromLayer = layerOf(whereIs(from));
  if (!fromLayer) continue;
  for (const d of deps) {
    const toLayer = layerOf(whereIs(d));
    if (!toLayer || toLayer === fromLayer) continue;
    if (FORBID[fromLayer].some((f) => toLayer === f || toLayer.startsWith(`${f}/`))) {
      layerViolations.push(`${whereIs(from)}  →  ${whereIs(d)}   [${fromLayer} ✗ ${toLayer}]`);
    }
  }
}

// ---------------------------------------------------------------- 校验 + 打印

const seenTo = new Map();
const clash = [];
for (const m of moves) {
  if (seenTo.has(m.to)) clash.push(`${m.to}  ←  ${seenTo.get(m.to)} 和 ${m.from}`);
  seenTo.set(m.to, m.from);
  if (existsSync(resolve(ROOT, m.to))) clash.push(`${m.to} 已存在（from ${m.from}）`);
}
if (clash.length) {
  console.error('目标冲突：');
  for (const c of clash) console.error(`  ✗ ${c}`);
}

const groups = {};
for (const [from, to] of table) {
  const g = to.startsWith('（') ? '未归类' : to.split('/').slice(0, 2).join('/');
  (groups[g] ||= []).push([from, to]);
}
for (const g of Object.keys(groups).sort()) {
  console.log(`\n## ${g}  (${groups[g].length})`);
  for (const [f, t] of groups[g]) console.log(`  ${f.padEnd(42)} → ${t}`);
}

console.log(`\n合计 ${moves.length} 条；未归类 ${table.filter((t) => t[1].startsWith('（')).length} 条`);

if (layerViolations.length) {
  console.log(`\n🔴 跨层违规 ${layerViolations.length} 条（搬家前必须清零，否则新边界门一上来就是红的）：`);
  for (const v of [...new Set(layerViolations)].slice(0, 40)) console.log(`  ${v}`);
  if (new Set(layerViolations).size > 40) console.log(`  …还有 ${new Set(layerViolations).size - 40} 条`);
} else {
  console.log('✓ 分层自检：0 条跨层违规');
}

if (clash.length) process.exit(2);

if (!check) {
  writeFileSync(resolve(ROOT, 'tools/migrate/map.json'), JSON.stringify({ moves }, null, 2) + '\n');
  console.log('已写 tools/migrate/map.json');
}
