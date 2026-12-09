#!/usr/bin/env node
/**
 * apps/play-now/main.mjs — **PlayNow**（任意游戏版）的入口。
 *
 * ## 它的差异化只有一句话
 *
 * **只靠画面就能接进任何游戏**：不读内存、不接协议、不装 mod。
 * 所以它对游戏的全部要求就是 `GameAdapter` 的三件事：
 *
 * ```
 * sense()   画面从哪来
 * actions[] 预设的键鼠脚本（"小脑"是脚本，不是通用 AI）
 * tasks[]   这关算不算过（**只凭画面**判，不许读内存）
 * ```
 *
 * ## 这一版是**骨架**（今天只做接口与自检）
 *
 * 现在能做的：载入适配器 → 校验 → 抓一帧量亮度 → 跑一遍任务的 `check()` → 可选干跑一个动作。
 * 还没接的：LLM 大脑（复用 `src/brain/`）、帧管线出图（复用 `packages/core/pipeline.js` + `packages/core/sheet.js`）。
 * 为什么先不接：这一层要能被"任何一个游戏"复用，先把**接口**钉死、能自检，
 * 再接大脑 —— 反过来做的话，接口会被 MC 的语义（树/准星/方块）污染。
 *
 * ## 用法
 *
 * ```bash
 * node apps/play-now/main.mjs --game fps-demo            # 校验 + 抓帧 + 跑任务判据
 * node apps/play-now/main.mjs --game fps-demo --act forward --dry
 * node apps/play-now/main.mjs --list                      # 看 games/ 下有哪些
 * ```
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import process from 'node:process';

import { findAction, validateAdapter } from '../../packages/core/game/adapter.mjs';
import { playLoop, scriptPolicy, randomPolicy } from './loop.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
// 游戏是**应用自己的东西**（2026-12-04 从仓库根 `games/` 归位到 `apps/play-now/games/`）
const GAMES = join(HERE, 'games');

const arg = (n, d = null) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const flag = (n) => process.argv.includes(`--${n}`);

function listGames() {
  if (!existsSync(GAMES)) return [];
  return readdirSync(GAMES).filter((n) => existsSync(join(GAMES, n, 'adapter.mjs')));
}

function adrOf(id) {
  return join(GAMES, id, 'adapter.mjs');
}

const gameId = String(arg('game', ''));
if (!gameId) {
  const all = listGames();
  console.error('要一个游戏：--game <id>');
  console.error(all.length ? `现有的：${all.join(' / ')}` : `${GAMES} 下还没有游戏（写一个 <id>/adapter.mjs）`);
  process.exit(2);
}
const path = adrOf(gameId);
if (!existsSync(path)) {
  console.error(`没有 ${path}`);
  console.error(`现有的：${listGames().join(' / ') || '（无）'}`);
  process.exit(2);
}

const mod = await import(pathToFileURL(path).href);
/** 约定：`export const adapter = {...}`；也兼容 default 导出 */
const adapter = mod.adapter ?? mod.default;
if (!adapter) {
  console.error(`${path} 要 \`export const adapter\``);
  process.exit(2);
}

// ① 校验（这一步就是"任意游戏"的门槛：三件事齐了才能进）
const v = await validateAdapter(adapter);
console.log(`\n游戏：${adapter.name ?? '?'}（${adapter.id ?? '?'}）`);
for (const p of v.problems) console.log(`  ✗ ${p}`);
if (!v.ok) {
  console.error('\n适配器不合格 —— 上面每一条都是这个游戏要补的东西。');
  process.exit(2);
}
console.log(`  ✓ 画面 ${v.info.frame} · 动作 ${v.info.actions} 个 · 任务 ${v.info.tasks} 个`);

// ② 抓一帧（顺便量亮度：黑屏的游戏等于没法"看"，这一条在 MC 的考场上栽过）
const frame = await adapter.sense();
console.log(`  ✓ 抓帧 ${frame.width}×${frame.height}`);

// ③ 任务的判据（**只凭画面**，这是 PlayNow 的底线）
if (!flag('skip-tasks')) {
  for (const t of adapter.tasks) {
    let ok = false;
    try {
      ok = Boolean(await t.check(frame, { frame }));
    } catch (e) {
      console.log(`  ✗ 任务「${t.title ?? t.id}」判不了：${e?.message ?? e}`);
      continue;
    }
    console.log(`  ${ok ? '✓' : '·'} 任务「${t.title ?? t.id}」${ok ? '已达成（现在就是过的那一帧）' : '未达成'}`);
  }
}

// ④ 可选：干跑一个动作（不真按键，只验证脚本接得上）
const actId = arg('act', null);
if (actId) {
  const a = findAction(adapter, String(actId));
  if (!a) {
    console.error(`\n没有这个动作：${actId}（有：${adapter.actions.map((x) => x.id).join(' / ')}）`);
    process.exit(2);
  }
  const dry = flag('dry');
  const r = await a.run({}, { dry });
  console.log(`\n动作「${a.id}」${dry ? '（干跑）' : ''} → ${JSON.stringify(r)}`);
}

// ⑤ 真的玩一局：看 → 判 → 动 → 再判，直到所有任务达成
if (flag('play')) {
  const planArg = arg('script', null);
  let policy;
  const policyName = String(arg('policy', ''));
  if (planArg) {
    const p = String(planArg);
    const steps = JSON.parse(readFileSync(resolve(ROOT, p), 'utf8'));
    policy = scriptPolicy(steps);
    console.log(`\n策略：脚本（${steps.length} 步，来自 ${p}）`);
  } else if (policyName === 'random') {
    policy = randomPolicy(adapter.actions);
    console.log('\n策略：随机（只证明跑得动、停得下）');
  } else if (policyName === 'llm') {
    const { llmPolicy } = await import('./llm.mjs');
    policy = llmPolicy({
      model: arg('model', 'deepseek-flash'),
      log: (s) => console.log(s),
    });
    console.log(`\n策略：LLM（${arg('model', 'deepseek-flash')}）—— 它只看画面`);
  } else {
    console.error('\n--play 需要一个策略：--policy llm | --policy random | --script <文件.json>');
    process.exit(2);
  }

  const maxSteps = Number(arg('max-steps', 40));

  /**
   * 录制：把**模型每一步看到的那张图**存下来。
   * `--record` 不带值就用 `runs/play-<游戏>-<时间>`。
   * 这不只是日志 —— 事后要能回答"它当时到底看到了什么才这么选"，
   * 光有一行 action 是回不出来的。
   */
  let recordDir = null;
  if (flag('record')) {
    const v = arg('record', null);
    recordDir = typeof v === 'string' && v && v !== 'true'
      ? v
      : join(ROOT, 'runs', `play-${adapter.id}-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`);
    console.log(`录制：${recordDir}`);
  }

  const r = await playLoop(adapter, {
    policy, maxSteps, recordDir,
    log: (s) => console.log(`  ${s}`),
  });
  console.log(`\n${r.ok ? '✅' : '❌'} ${r.why}（${r.steps} 步）`);
  process.exit(r.ok ? 0 : 1);
}

console.log('');
process.exit(0);
