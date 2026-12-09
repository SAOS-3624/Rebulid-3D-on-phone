/**
 * game/adapter.mjs — **游戏适配器接口**：`PlayNow`（任意游戏）唯一需要游戏提供的东西。
 *
 * ## 为什么要有这一层
 *
 * 现在这套东西的差异化就一句话：**它只靠画面就能接进任何游戏**。
 * 但"接进任何游戏"不等于"什么都能干" —— 每个游戏还得有人告诉它：
 *
 * ```
 * ① 画面从哪来           sense()   —— 抓一帧（窗口/进程/虚拟屏幕都行）
 * ② 它能做哪些动作（脚本） act()     —— 预设的键鼠脚本，不是通用 AI
 * ③ 这一关算不算过       task()    —— 用像素/OCR/几何判，不读游戏内存
 * ```
 *
 * 三条之外**什么都不要求**：不要求读内存、不要求协议、不要求 mod。
 * 这就是它和 `MCNow`（吃 mineflayer 的精确状态）根本不同的地方。
 *
 * ## 硬规矩（`validateAdapter` 会检查）
 *
 * 1. `sense()` 只能返回画面（`{buf,width,height}`），**不许**返回游戏内部状态；
 * 2. 每个 action 必须能"干跑"（`dry: true` 时只打日志不动手）——
 *    否则连"这个动作为什么没生效"都查不了；
 * 3. `task.check()` 必须**只凭画面**判定（不许读游戏内存），否则这个游戏的
 *    "纯视觉"就是假的。
 *
 * @typedef {object} GameAdapter
 * @property {string} id            稳定标识（`fps-demo`）
 * @property {string} name          中文名（给人看）
 * @property {string} [note]        一句话说明（进 prompt）
 * @property {() => Promise<{buf:Uint8Array,width:number,height:number}>} sense  抓一帧
 * @property {() => Promise<void>} [start]  起游戏/连窗口（可选）
 * @property {() => Promise<void>} [stop]
 * @property {Array<{id:string,title:string,args?:object,risk?:string,run:(args:object,ctx?:object)=>Promise<object>}>} actions
 *           动作清单（**脚本**，不是通用能力）
 * @property {Array<{id:string,title:string,check:(frame:object,state:object)=>boolean|Promise<boolean>}>} tasks
 *           任务与判据
 * @property {string} [hints]       给模型的操作提示（这个游戏的键位/物理特点）
 */

/** 动作的风险等级（和 MCNow 的 catalog 用同一套词，方便共用安全闸） */
export const RISKS = Object.freeze(['none', 'move', 'destroy', 'money', 'chat']);

/**
 * 检查一个适配器是否合格。**纯函数**（除了会调一次 `sense`），好测也好报错。
 *
 * @param {any} a
 * @param {{probeFrame?: boolean}} [o] `probeFrame: false` 时跳过抓帧（单测用）
 * @returns {Promise<{ok:boolean, problems:string[], info:object}>}
 */
export async function validateAdapter(a, o = {}) {
  const problems = [];
  const info = {};

  if (!a || typeof a !== 'object') return { ok: false, problems: ['适配器不是对象'], info };
  if (!a.id || typeof a.id !== 'string') problems.push('缺 id（稳定标识，如 fps-demo）');
  // 允许一个前导下划线：`_demo` 这种是"不是真游戏"的占位适配器，排序时也扎堆在一起
  else if (!/^_?[a-z0-9][a-z0-9-]*$/.test(a.id)) problems.push(`id 只能是小写字母/数字/连字符（可带一个前导 _）：${a.id}`);
  if (!a.name) problems.push('缺 name（中文名，给人看）');

  if (typeof a.sense !== 'function') {
    problems.push('缺 sense()（抓一帧；任意游戏的画面从这来）');
  } else if (o.probeFrame !== false) {
    try {
      const f = await a.sense();
      if (!f || !f.width || !f.height || !f.buf) problems.push('sense() 没返回 {buf,width,height}');
      else info.frame = `${f.width}×${f.height}`;
    } catch (e) {
      problems.push(`sense() 抛错：${e?.message ?? e}`);
    }
  }

  if (!Array.isArray(a.actions) || !a.actions.length) {
    problems.push('actions 至少要给一个（脚本动作，不是通用能力）');
  } else {
    const seen = new Set();
    for (const act of a.actions) {
      if (!act?.id) { problems.push('有个 action 没 id'); continue; }
      if (seen.has(act.id)) problems.push(`action id 重复：${act.id}`);
      seen.add(act.id);
      if (typeof act.run !== 'function') problems.push(`action ${act.id} 没 run()`);
      if (act.risk && !RISKS.includes(act.risk)) {
        problems.push(`action ${act.id} 的 risk 不认识：${act.risk}（有 ${RISKS.join('/')}）`);
      }
    }
    info.actions = a.actions.length;
  }

  if (!Array.isArray(a.tasks) || !a.tasks.length) {
    problems.push('tasks 至少要给一个（不然没法判"这关过没过"）');
  } else {
    for (const t of a.tasks) {
      if (!t?.id) problems.push('有个 task 没 id');
      if (typeof t?.check !== 'function') problems.push(`task ${t?.id} 没 check()`);
    }
    info.tasks = a.tasks.length;
  }

  return { ok: problems.length === 0, problems, info };
}

/**
 * 找指令里的一个动作（大小写不敏感，别名用 `alt`）。
 * @param {GameAdapter} a
 * @param {string} id
 */
export function findAction(a, id) {
  const key = String(id ?? '').toLowerCase();
  return (a?.actions ?? []).find((x) => x.id.toLowerCase() === key || (x.alt ?? []).includes(key)) ?? null;
}
