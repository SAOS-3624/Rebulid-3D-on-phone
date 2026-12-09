/**
 * apps/play-now/loop.mjs — **"会玩"的那个循环**：看 → 判 → 动 → 再判。
 *
 * ## 它和 `main.mjs` 的分工
 *
 * `main.mjs` 只做"体检"（适配器合不合格、这一帧判据是什么）。它不会玩。
 * 这个文件才是玩：一直转到"所有任务都达成"或者"步数用完"。
 *
 * ```
 * frame = sense()            ← 只有像素
 * status = tasks.check(frame) ← 只有像素
 * 全绿？→ 收工
 * action = policy.next(...)   ← 策略（脚本 / LLM / 随便试）
 * action.run(...)
 * ```
 *
 * ## 🔴 策略和循环必须分开
 *
 * 循环的部分（sense/判据/停止条件/报告）对任何游戏都一样；
 * 决定"下一步干什么"的部分才需要聪明。混在一起的话，
 * 换策略就得重写整个循环 —— 而策略是最常换的（脚本 → LLM → 别的）。
 *
 * ## 三种策略
 *
 * | 策略 | 干什么 | 用在哪 |
 * |---|---|---|
 * | `script` | 按一份 JSON 顺序执行 | 测试、演示、回归 |
 * | `llm` | 把画面 + 动作清单丢给模型，让它选 | 真·通用（见 `llm.mjs`） |
 * | `random` | 随机挑动作 | 冒烟：证明"跑得动、停得下" |
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { encodePng } from '../../packages/core/frames/png.js';
import { buildSheet } from './sheet.mjs';

/** 一份脚本 = `[{act:'forward', args:{sec:1}}, ...]` */
export function scriptPolicy(steps) {
  let i = 0;
  return {
    name: 'script',
    next() {
      if (i >= steps.length) return null;
      return steps[i++];
    },
    get done() { return i >= steps.length; },
  };
}

export function randomPolicy(actions, seed = 1) {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  return {
    name: 'random',
    next() {
      const a = actions[Math.floor(rnd() * actions.length)];
      return { act: a.id, args: {} };
    },
  };
}

/**
 * 跑到"所有任务达成"为止。
 *
 * ## 🔴 判据是**累积**的，不是"同一帧全绿"
 *
 * 第一版要求"所有 task 在同一帧都为 true"，结果 `fps-demo` 永远过不了：
 * 开关在起点那面墙、门后的通道在中段、LEVEL CLEAR 在终点——
 * **这三件事不可能同时出现在一帧里**。顺序关卡的"过没过"本来就是累积的。
 *
 * 所以：某个 task 一旦为真就**记住**，之后再怎么走都不撤销。
 * 唯一例外是 `hold: 'always'` 的常驻检查（比如"画面不是黑的"）——
 * 那种必须**最后仍然成立**，否则就是中途瞎了。
 *
 * @param {object} adapter
 * @param {object} o
 * @param {object} o.policy        必须实现 `next(ctx) → {act,args}|null`
 * @param {number} [o.maxSteps=40]
 * @param {(s:string)=>void} [o.log]
 * @param {() => Promise<object>} [o.sense] 默认用 adapter.sense（Godot 那款要自己管帧）
 * @returns {Promise<{ok:boolean, steps:number, last:object, why:string}>}
 */
export async function playLoop(adapter, o = {}) {
  const maxSteps = o.maxSteps ?? 40;
  const log = o.log ?? (() => {});
  const sense = o.sense ?? (() => adapter.sense());
  const findAct = (id) => adapter.actions.find(
    (x) => x.id.toLowerCase() === String(id).toLowerCase(),
  );

  /** 累积账本：一旦达成就不再撤销（`hold:'always'` 除外） */
  const done = {};

  /**
   * 判一次。`cur` 是这一帧的结果；`done` 是累积结果。
   */
  const judge = async (frame) => {
    const cur = {};
    for (const t of adapter.tasks) {
      try { cur[t.id] = Boolean(await t.check(frame, { frame })); } catch { cur[t.id] = false; }
      const always = t.hold === 'always';
      if (cur[t.id]) done[t.id] = true;
      else if (always) done[t.id] = false;      // 常驻检查一断就是断了
      else if (done[t.id] === undefined) done[t.id] = false;
    }
    return {
      cur,
      all: adapter.tasks.every((t) => done[t.id] === true),
    };
  };

  /**
   * 最近几帧（旧→新）。给策略看"过程"，也给录制用。
   * 为什么要有它：单帧看不出"我上一手有没有效果"，模型会连着做同一个动作。
   */
  const histMax = Math.max(1, Number(o.historyFrames ?? 4));
  const frames = [];
  const pushFrame = (f) => {
    frames.push(f);
    while (frames.length > histMax) frames.shift();
  };

  const recDir = o.recordDir ? String(o.recordDir) : null;
  if (recDir) mkdirSync(recDir, { recursive: true });
  /** 把"模型这一刻看到的"存下来。≥2 帧存拼图，单帧就存原图。 */
  /**
   * 把"模型这一刻看到的东西"存下来 —— 和它真正收到的**一模一样**：
   * `NN-sheet.png` 是刚才几步的过程图（不含现在），`NN-now.png` 是现在那一帧原图。
   * 只存一份 action 日志，事后回答不了"它当时到底看到了什么才这么选"。
   */
  const record = (n, tag) => {
    if (!recDir) return null;
    const base = `${String(n).padStart(2, '0')}-${tag}`;
    try {
      const now = frames.at(-1);
      writeFileSync(join(recDir, `${base}-now.png`), encodePng(now.buf, now.width, now.height, { level: 3 }));
      const past = frames.slice(0, -1);
      if (past.length) {
        writeFileSync(join(recDir, `${base}-sheet.png`), buildSheet(past, { width: 1066 }).png);
      }
      return join(recDir, `${base}-now.png`);
    } catch { return null; }
  };

  let frame = await sense();
  pushFrame(frame);
  let { cur, all } = await judge(frame);
  log(`开局：${fmt(done, cur)}`);
  if (recDir) log(`  录制：${record(0, 'start')}`);
  if (all) return { ok: true, steps: 0, last: { ...done }, why: '一开始就是过的' };

  let steps = 0;
  if (adapter.start) await adapter.start();

  while (steps < maxSteps) {
    // await：脚本策略是同步的，LLM 策略要等模型（同一个接口吃两种）
    const pick = await o.policy.next({
      frame, frames: [...frames], marks: { ...done }, adapter, step: steps, maxSteps,
    });
    if (!pick) return { ok: false, steps, last: { ...done }, why: '策略给不出下一步了' };

    const a = findAct(pick.act);
    if (!a) return { ok: false, steps, last: { ...done }, why: `没有这个动作：${pick.act}` };

    const r = await a.run(pick.args ?? {}, {});
    steps += 1;

    frame = await sense();
    pushFrame(frame);
    ({ cur, all } = await judge(frame));
    log(`${String(steps).padStart(2, '0')} ${pick.act.padEnd(12)} ${r?.ok === false ? '✗' : '✓'}  ${fmt(done, cur)}`);
    record(steps, pick.act);
    if (all) return { ok: true, steps, last: { ...done }, why: '任务全达成' };
  }

  return { ok: false, steps, last: { ...done }, why: `用完 ${maxSteps} 步还没过` };
}

/** 打出 `✓done ·未达(本帧✓/✗)` 的形式，一眼看出"积累到哪了、这一帧怎样" */
const fmt = (done, cur = {}) => Object.keys(done)
  .map((k) => (done[k] ? `✓${k}` : `${cur[k] ? '+ ' : '·'}${k}`))
  .join(' ');
