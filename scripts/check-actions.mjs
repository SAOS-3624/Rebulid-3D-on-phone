#!/usr/bin/env node
/**
 * check-actions.mjs — 动作目录的硬闸。
 *
 * 为什么要它：`actions/*.json` 是**数据**，写错了不会报错，只会让 LLM 看到一个坏动作
 * （参数类型不对、risk 写错、requires 拼错），然后在游戏里做出莫名其妙的事。
 * 这和 `check-meta.py` / `tree-check.sh` 是一个思路：能机器查的别靠人看。
 *
 * 用法：
 *   node scripts/check-actions.mjs            # 检查 actions/ 下所有 json
 *   node scripts/check-actions.mjs --verbose
 *
 * 退出码：0 = 全过，1 = 有问题。
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** driver 能声明的能力。加新的要同时改这里和文档 §4.1。 */
const CAPABILITIES = new Set(['world', 'input', 'screen', 'device']);
/** 风险等级。destroy 默认禁用（见文档 §5）。 */
const RISKS = new Set(['read', 'move', 'build', 'destroy']);
/** 安全能力（safety.js 的 CAPABILITY_KEYS）。`needs` 里写错会静默变成"永远被拒"，所以要查。 */
const SAFETY_CAPS = new Set(['injectInput', 'destroyBlocks', 'teleport', 'readHidden']);
const PARAM_TYPES = new Set(['number', 'string', 'boolean']);

const ID_RE = /^[a-z][a-z0-9_]{1,31}$/;
/** 后置条件目前只允许这几种谓词——表达式 DSL 还没实现，别让人写出跑不了的东西。
 *  右边允许两种：数字/参数名/`world.x`，或带引号的字符串（`block_at(x,y,z) == 'stone'`）。
 *  改这里必须同步 `apps/mc-now/actions/goal.js` 的 PRED_RE，否则"闸过了但求值不了"。 */
const POSTCOND_RE = /^(inventory\.count|distance|health|hunger|block_at|entity_near)\(.*\)\s*(>=|<=|==|>|<)\s*([\w.]+|'[^']*'|"[^"]*")$/;

function checkOne(file) {
  const errs = [];
  const warns = [];
  let doc;
  try {
    doc = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    return { file, errs: [`不是合法 JSON：${e.message}`], warns, actions: 0 };
  }

  if (!doc.scene || typeof doc.scene !== 'string') errs.push('缺 scene');
  if (!doc.driver || typeof doc.driver !== 'string') errs.push('缺 driver');
  if (!Array.isArray(doc.actions) || !doc.actions.length) {
    errs.push('actions 必须是非空数组');
    return { file, errs, warns, actions: 0 };
  }
  if (doc.actions.length > 25) {
    warns.push(`动作 ${doc.actions.length} 个，超过 25 个——工具越多模型越难选（调研 §5.2）`);
  }

  const seen = new Set();
  for (const [i, a] of doc.actions.entries()) {
    const at = `actions[${i}]${a?.id ? `(${a.id})` : ''}`;
    if (!a || typeof a !== 'object') { errs.push(`${at} 不是对象`); continue; }
    if (!a.id) errs.push(`${at} 缺 id`);
    else if (!ID_RE.test(a.id)) errs.push(`${at} id 不合规（要小写下划线，2–32 字符）`);
    else if (seen.has(a.id)) errs.push(`${at} id 重复`);
    else seen.add(a.id);

    if (!a.title) errs.push(`${at} 缺 title`);
    if (!Array.isArray(a.requires) || !a.requires.length) errs.push(`${at} 缺 requires`);
    else {
      for (const r of a.requires) {
        if (!CAPABILITIES.has(r)) errs.push(`${at} requires 里有未知能力 "${r}"`);
      }
    }
    if (!RISKS.has(a.risk)) errs.push(`${at} risk 必须是 ${[...RISKS].join('/')}，实际 "${a.risk}"`);
    if (a.needs != null) {
      if (!Array.isArray(a.needs)) errs.push(`${at} needs 必须是数组`);
      else {
        for (const n of a.needs) {
          if (!SAFETY_CAPS.has(n)) errs.push(`${at} needs 里有未知安全能力 "${n}"`);
        }
      }
    }
    if (a.risk === 'destroy') warns.push(`${at} 是 destroy 类，默认禁用，要在配置里显式打开`);
    if (!(a.timeoutMs > 0)) errs.push(`${at} 缺 timeoutMs（没有超时 = 卡死没人管，坑 4）`);
    if (a.timeoutMs > 600000) warns.push(`${at} timeoutMs ${a.timeoutMs} 超过 10 分钟，模型会"等"到超时`);

    if (a.params && typeof a.params !== 'object') errs.push(`${at} params 必须是对象`);
    for (const [k, p] of Object.entries(a.params ?? {})) {
      const at2 = `${at}.${k}`;
      if (!p || typeof p !== 'object') { errs.push(`${at2} 参数定义不是对象`); continue; }
      if (!PARAM_TYPES.has(p.type)) errs.push(`${at2} type 必须是 number/string/boolean，实际 "${p.type}"`);
      if (p.enum && !Array.isArray(p.enum)) errs.push(`${at2} enum 必须是数组`);
      if (p.min != null && p.max != null && p.min > p.max) errs.push(`${at2} min > max`);
    }
  }

  // 同一场景里同名 id 已经查过；这里只查"必需动作"有没有漏
  for (const must of ['stop']) {
    if (!seen.has(must)) errs.push(`缺 ${must} —— 每个场景都必须能让它停下来`);
  }

  // ── Goal 层（抄 AIBot：Goal 定完成，Task 只管执行）──
  const goals = doc.goals ?? [];
  if (!Array.isArray(goals)) {
    errs.push('goals 必须是数组');
  } else {
    const gseen = new Set();
    for (const [i, g] of goals.entries()) {
      const at = `goals[${i}]${g?.id ? `(${g.id})` : ''}`;
      if (!g || typeof g !== 'object') { errs.push(`${at} 不是对象`); continue; }
      if (!g.id) errs.push(`${at} 缺 id`);
      else if (!ID_RE.test(g.id)) errs.push(`${at} id 不合规`);
      else if (gseen.has(g.id)) errs.push(`${at} id 重复`);
      else gseen.add(g.id);

      if (!g.title) errs.push(`${at} 缺 title`);
      // 这两条是 AIBot 的核心：「Task 停下来 ≠ 任务成功」
      if (!g.postcondition) errs.push(`${at} 缺 postcondition —— 没有它就只能"发完指令算成功"`);
      else if (!POSTCOND_RE.test(String(g.postcondition))) {
        errs.push(`${at} postcondition 用了未实现的谓词："${g.postcondition}"`);
      }
      if (!(g.timeoutMs > 0)) errs.push(`${at} 缺 timeoutMs`);

      for (const [k, p] of Object.entries(g.params ?? {})) {
        if (!p || typeof p !== 'object') { errs.push(`${at}.${k} 参数定义不是对象`); continue; }
        if (!PARAM_TYPES.has(p.type)) errs.push(`${at}.${k} type 不合法`);
      }
    }
  }

  return { file, errs, warns, actions: doc.actions.length, goals: goals.length };
}

function main() {
  const verbose = process.argv.includes('--verbose');
  const dir = resolve('actions');
  let files;
  try {
    files = readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
  } catch {
    console.error(`没有 ${dir}`);
    process.exit(1);
  }
  if (!files.length) {
    console.error(`${dir} 里没有 json`);
    process.exit(1);
  }

  let bad = 0;
  let total = 0;
  let totalGoals = 0;
  for (const name of files) {
    const r = checkOne(join(dir, name));
    total += r.actions;
    totalGoals += r.goals;
    const tag = r.errs.length ? '✗' : '✓';
    console.log(`${tag} ${name}  ${r.actions} 个动作${r.goals ? ` / ${r.goals} 个目标` : ''}`);
    for (const w of r.warns) console.log(`   ⚠️  ${w}`);
    for (const e of r.errs) console.log(`   ✗ ${e}`);
    if (verbose && !r.errs.length) console.log(`   （无错误）`);
    if (r.errs.length) bad += 1;
  }
  console.log(`\n${files.length} 个目录 / ${total} 个动作 / ${totalGoals} 个目标，${bad ? `${bad} 个有问题` : '全部通过'}`);
  process.exit(bad ? 1 : 0);
}

main();
