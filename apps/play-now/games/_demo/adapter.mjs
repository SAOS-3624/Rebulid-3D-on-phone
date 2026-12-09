/**
 * games/_demo/adapter.mjs — **PlayNow 的模板**（也是自检用）。
 *
 * 它不是真游戏：画面是 `testCard()` 合成的十六色卡，动作用日志代替按键。
 * 留着它有两个用处：
 *
 * 1. **当模板**：新写一个游戏，复制这个文件改三处（`sense` / `actions` / `tasks`）就行。
 * 2  **当冒烟测试**：`node apps/play-now/main.mjs --game _demo` 能跑通，
 *    说明"任意游戏"这条链路本身没坏（不用开任何游戏）。
 *
 * 写新游戏的规矩（`validateAdapter` 会检查前三条）：
 * - `sense()` 只返回画面，**不许**返回游戏内部状态；
 * - 每个 action 必须支持 `ctx.dry`（干跑只打日志），否则"为什么没生效"没法查；
 * - `task.check()` **只凭画面**判（这是"纯视觉"的底线，读内存就作弊了）。
 */

import { testCard } from '../../../../packages/core/frames/png.js';

export const adapter = {
  id: '_demo',
  name: '占位游戏（十六色卡）',
  note: '没有真游戏时用它验链路：画面是合成的，动作用日志代替。',

  /** ① 画面从哪来 —— 真游戏里换成截窗口/抓进程 */
  async sense() {
    const { rgb, width, height } = testCard(320, 180);
    return { buf: rgb, width, height };
  },

  /** ② 它能做哪些动作（**预设脚本**，不是通用 AI） */
  actions: [
    {
      id: 'forward',
      title: '往前走一秒',
      risk: 'move',
      async run(args = {}, ctx = {}) {
        if (ctx.dry) return { ok: true, detail: '干跑：本来会按 W 1 秒' };
        return { ok: true, detail: `按了 W ${args.sec ?? 1} 秒（占位，没有真游戏）` };
      },
    },
    {
      id: 'press',
      title: '按一下某个键',
      risk: 'move',
      async run(args = {}, ctx = {}) {
        const key = String(args.key ?? 'e');
        if (ctx.dry) return { ok: true, detail: `干跑：本来会按 ${key}` };
        return { ok: true, detail: `按了 ${key}（占位）` };
      },
    },
  ],

  /** ③ 这关算不算过 —— **只凭画面** */
  tasks: [
    {
      id: 'not-black',
      title: '画面不是一片黑（能"看"才算接通）',
      check(frame) {
        const { buf } = frame ?? {};
        if (!buf) return false;
        let sum = 0;
        for (let i = 0; i < buf.length; i += 3) sum += buf[i];
        return sum / (buf.length / 3) > 20;
      },
    },
  ],

  hints: '这是一个占位游戏，没有真实操作。',
};
