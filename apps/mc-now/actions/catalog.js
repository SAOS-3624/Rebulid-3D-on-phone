/**
 * catalog.js — 动作目录（`actions/*.json`）→「这个 driver 现在能做什么」。
 *
 * ## 为什么目录是数据
 *
 * 换游戏 / 换设备 = 换一份 JSON + 换一个 driver，`src/actions/` 一行不改。
 * 这里只做三件事：**读**、**按能力和风险过滤**、**拼一段给模型看的 prompt**。
 *
 * ## 过滤是双重的（漏一条就会让模型看到做不到的动作）
 *
 * 1. `requires` 必须**全部**在 `driver.capabilities` 里。少一个 action 就藏起来。
 *    拼错的能力名算"缺"—— 不认识的一律当没有（fail closed）。
 * 2. `risk` 必须在允许列表里。默认不含 `destroy`（调研坑 3：Mindcraft 把树屋当树砍了）。
 *
 * ## 能力名（加新的要同时改 check-actions.mjs 和 HANDOFF §4.1）
 *
 * `world`（能读世界）· `input`（能发输入）· `screen`（能抓画面）· `device`（能控现实设备）
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 默认目录：仓库根的 `actions/`（不依赖 cwd，测试从哪儿跑都一样）。 */
// 🔴 动作目录 `actions/*.json` 留在仓库根（数据，不属于任何包）。
// 本文件从 `src/actions/`（2 层）搬到 `apps/mc-now/actions/`（3 层），所以要多退一层。
export const DEFAULT_DIR = fileURLToPath(new URL('../../../actions/', import.meta.url));

export const CAPABILITIES = Object.freeze(['world', 'input', 'screen', 'device']);
export const RISKS = Object.freeze(['read', 'move', 'build', 'destroy']);
/** 默认允许的风险。`destroy` 不在这里，要显式打开。 */
export const DEFAULT_ALLOW_RISKS = Object.freeze(['read', 'move', 'build']);

const secs = (ms) => `${Math.round(Number(ms) / 1000)}s`;

/** 一个参数压成 `name: type 1–8 =4`，能塞进 prompt 又不丢约束。 */
function paramSig(name, p) {
  let s = `${name}: ${p.type}`;
  if (Array.isArray(p.enum)) s += ` ${p.enum.join('|')}`;
  else if (p.min != null && p.max != null) s += ` ${p.min}–${p.max}`;
  if (p.type === 'string' && p.maxLength) s += ` ≤${p.maxLength}字`;
  if (p.default !== undefined) s += ` =${p.default}`;
  return s;
}

const sigAll = (def) => Object.entries(def.params ?? {}).map(([k, p]) => paramSig(k, p)).join(', ');

/**
 * @param {object} [opts]
 * @param {string} [opts.dir]           目录，默认仓库 `actions/`
 * @param {string[]} [opts.files]        只读这几个文件（测试用）
 * @param {string[]} [opts.scenes]        只读这几个场景（`scene` 字段）；不给=全部
 * @param {string[]} [opts.capabilities] driver 声明的能力
 * @param {string[]} [opts.allowRisks]   允许的 risk
 * @param {(risk:string)=>boolean} [opts.allowRisk] 更细的自定义判断（优先于 allowRisks）
 */
export function createCatalog(opts = {}) {
  const dir = opts.dir ?? DEFAULT_DIR;
  const files = opts.files ?? readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
  const caps = new Set((opts.capabilities ?? ['input']).filter((c) => CAPABILITIES.includes(c)));
  const allowRisks = new Set(opts.allowRisks ?? DEFAULT_ALLOW_RISKS);
  const allowRisk = typeof opts.allowRisk === 'function' ? opts.allowRisk : (r) => allowRisks.has(r);

  const entries = [];
  const scenes = [];
  /**
   * 场景过滤。**必需**：`actions/` 里有 desktop 和 minecraft 两份，
   * 不过滤的话，玩 MC 的模型会看到 `key_press / click / type_text` ——
   * 那些是给"操作桌面"用的，mcctp 驱动根本不支持，选了必然被拒，
   * 而且"click"这个词会诱导它去点用户桌面。
   */
  const onlyScenes = Array.isArray(opts.scenes) && opts.scenes.length ? new Set(opts.scenes) : null;

  for (const name of files) {
    const path = join(dir, name);
    let doc;
    try {
      doc = JSON.parse(readFileSync(path, 'utf8'));
    } catch (e) {
      throw new Error(`${name} 读不了：${e.message}`);
    }
    const scene = doc.scene ?? name.replace(/\.json$/, '');
    if (onlyScenes && !onlyScenes.has(scene)) continue;
    const title = doc.title ?? scene;
    scenes.push({
      scene, title, driver: doc.driver ?? null, file: name,
      actions: (doc.actions ?? []).length, goals: (doc.goals ?? []).length,
      /**
       * 场景自带的「操作提示」（方案 §8）：只写常识和数字，不写"你现在在哪、血多少"。
       * 跟场景走 —— 换游戏换 JSON，**不要写死在 prompt.js 里**。
       */
      hints: typeof doc.hints === 'string' ? doc.hints : (doc.hints ?? null),
    });
    // 每项都带 kind/scene —— 下游只靠这两个字段就能分辨"原子动作"和"目标"
    for (const a of doc.actions ?? []) entries.push({ ...a, kind: 'action', scene, sceneTitle: title });
    for (const g of doc.goals ?? []) entries.push({ ...g, kind: 'goal', scene, sceneTitle: title });
  }

  /** 缺哪些能力（拼错的名字单独列出来，别混进"缺能力"里假装正常）。 */
  function blockedBy(entry) {
    const req = Array.isArray(entry.requires) ? entry.requires : [];
    return {
      unknown: req.filter((r) => !CAPABILITIES.includes(r)),
      missing: req.filter((r) => CAPABILITIES.includes(r) && !caps.has(r)),
    };
  }

  /**
   * driver **物理上**能不能做（能力齐 + risk 拼写合法）。
   * ⚠️ 和 `isVisible` 的区别：这一条**不看风险开关**。
   * 风险开关管的是"要不要**把这个动作给模型看**"，不是"这个能力不存在"。
   * Goal 的计划是代码写的、不是模型选的，所以它过 `canRun`；真执行时再由 safety 拦。
   */
  function canRun(entry) {
    if (!entry || entry.kind !== 'action') return false;
    const b = blockedBy(entry);
    return !b.unknown.length && !b.missing.length && RISKS.includes(entry.risk);
  }

  function isVisible(entry) {
    if (entry.kind === 'goal') return true; // 目标本身没有 requires，计划能不能跑由 goal 层判
    return canRun(entry) && allowRisk(entry.risk);
  }

  const visibleActions = () => entries.filter((e) => e.kind === 'action' && isVisible(e));
  const visibleGoals = () => entries.filter((e) => e.kind === 'goal' && isVisible(e));

  /** 按 id 取（默认只找原子动作；`kind:'goal'` 找目标）。 */
  function get(id, o = {}) {
    const kind = o.kind ?? 'action';
    const pool = o.scene ? entries.filter((e) => e.scene === o.scene) : entries;
    return pool.find((e) => e.id === id && e.kind === kind) ?? null;
  }

  /** 同名 id 可能出现在多个场景（`stop` 就是），要全部拿出来看用这个。 */
  const getAll = (id) => entries.filter((e) => e.id === id);

  /**
   * 给模型的 prompt 片段。**只列能做的**，按场景分组，一行一个，参数带边界和默认值。
   * 15～25 个动作大约 300～500 token（调研 §5.2/§5.3：别喂方块列表）。
   * 分组还有个副作用：两个场景都有 `stop` 时不会重复列两行。
   */
  function prompt() {
    const lines = [`能力：${[...caps].join('+') || '无'}｜可见动作 ${visibleActions().length} 个｜允许 risk ${[...allowRisks].join('/')}`];
    for (const s of scenes) {
      const acts = entries.filter((e) => e.kind === 'action' && e.scene === s.scene && isVisible(e));
      const gls = entries.filter((e) => e.kind === 'goal' && e.scene === s.scene && isVisible(e));
      if (!acts.length && !gls.length) continue;
      lines.push(`\n${s.title}（${s.scene}）：`);
      for (const a of acts) lines.push(`- ${a.id}(${sigAll(a)}) — ${a.title} · ${secs(a.timeoutMs)} · ${a.risk}`);
      for (const g of gls) lines.push(`- [目标] ${g.id}(${sigAll(g)}) — ${g.title} · 完成条件 ${g.postcondition}`);
    }
    return lines.join('\n');
  }

  return {
    dir,
    scenes,
    entries,
    capabilities: [...caps],
    allowRisks: [...allowRisks],
    blockedBy,
    isVisible,
    canRun,
    actions: () => entries.filter((e) => e.kind === 'action'),
    goals: () => entries.filter((e) => e.kind === 'goal'),
    visibleActions,
    visibleGoals,
    /** 所有可见动作的 id（给模型看的那批）。 */
    ids: () => visibleActions().map((e) => e.id),
    /** 所有**能跑**的动作 id（含被风险闸藏起来的）。喂 `driver.list()` 用这个。 */
    runnableIds: () => entries.filter((e) => canRun(e)).map((e) => e.id),
    get,
    getAll,
    /** 当前场景的操作提示（`actions/*.json` 的 `hints`）。没写就是 null。 */
    hints: () => scenes.filter((s) => s.hints).map((s) => ({ scene: s.scene, hints: s.hints })),
    prompt,
  };
}
