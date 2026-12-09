/**
 * games/platformer/adapter.mjs — 横版跳跃的适配器。
 *
 * ## 和前三款最大的不同：**没有"转身"这个动作**
 *
 * 第一人称一定要转身（看不到背后）；侧视不需要 —— 画面同时给出左右和上方。
 * 所以动作清单变成了「左 / 右 / 跳 / 助跑跳」。这是同一个契约下**完全不同的动作集**，
 * 而 `loop.mjs` 和 `llm.mjs` 一行都不用改。
 *
 * ## 判据
 *
 * | 任务 | 怎么判 |
 * |---|---|
 * | 捡到两枚金币 | 左上 HUD 的数字认成 `2`（`COIN n/2` 的第 6 个字形） |
 * | 到终点 | 中央出现 LEVEL CLEAR 白字，且画面得有内容 |
 */

import { createGame } from './game.mjs';
import { readDigitAt } from '../../../../packages/core/text/digits.js';

const HZ = 60;
const hudScale = (h) => Math.max(2, Math.round(h / 90));
/** `COIN 0/2` 里数字是第 6 个字形（0 基），前面是 `COIN ` */
const HUD = { x0: 8, y0: 8, digitIndex: 5, glyphW: 5, gap: 1 };

function countPixels(buf, pred) {
  let n = 0;
  for (let i = 0; i < buf.length; i += 3) if (pred(buf[i], buf[i + 1], buf[i + 2])) n++;
  return n;
}

const isWhite = (r, g, b) => r > 200 && g > 200 && b > 200;

function whiteCenterShare(frame) {
  const { buf, width: w, height: h } = frame;
  const y0 = Math.floor(h * 0.33), y1 = Math.ceil(h * 0.67);
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      if (isWhite(buf[i], buf[i + 1], buf[i + 2])) n++;
    }
  }
  return n / (w * h);
}

export function createAdapter() {
  const game = createGame();

  const hold = (input, sec) => {
    const n = Math.max(1, Math.round(sec * HZ));
    for (let i = 0; i < n; i++) game.step(input, 1 / HZ);
  };

  const move = (dir) => ({
    id: dir > 0 ? 'right' : 'left',
    title: dir > 0 ? '向右走' : '向左走',
    risk: 'move',
    params: { sec: { type: 'number', default: 1, hint: '按住多少秒' } },
    async run(a = {}, ctx = {}) {
      const sec = Number(a.sec ?? 1);
      if (ctx.dry) return { ok: true, detail: `干跑：本来会往${dir > 0 ? '右' : '左'}走 ${sec} 秒` };
      hold(dir > 0 ? { right: 1 } : { left: 1 }, sec);
      return { ok: true, detail: `往${dir > 0 ? '右' : '左'}走了 ${sec} 秒` };
    },
  });

  return {
    id: 'platformer',
    name: '横版跳跃（侧视，没有转身）',
    note: '侧视 2D 跳跃：重力 + 落地 + 相机横滚。动作是左右走/跳，判据靠认 HUD 数字和中央大字。',

    async sense() { return game.frame(); },

    actions: [
      move(1),
      move(-1),
      {
        id: 'jump',
        title: '原地跳一下',
        risk: 'move',
        async run(a = {}, ctx = {}) {
          if (ctx.dry) return { ok: true, detail: '干跑：本来会跳一下' };
          hold({ jump: true }, 0.05);
          hold({}, 0.45);                       // 让它在空中走完，落地再看下一帧
          return { ok: true, detail: '跳了一下' };
        },
      },
      {
        /**
         * 🔴 必须有这一条：横版游戏里"边走边跳"是最常用的组合动作。
         * 只给"跳"和"走"两个独立动作，模型得自己掐时机 —— 它做不到，
         * 会站在平台边沿一直跳（跳不到对面）。把组合动作暴露出来，成功率立刻不一样。
         */
        id: 'run-jump',
        title: '助跑向右跳（走 + 起跳）',
        risk: 'move',
        params: { sec: { type: 'number', default: 0.9, hint: '总共按住向右多久（含空中）' } },
        async run(a = {}, ctx = {}) {
          const sec = Number(a.sec ?? 0.9);
          if (ctx.dry) return { ok: true, detail: `干跑：本来会助跑 ${sec} 秒并起跳` };
          game.step({ right: 1, jump: true }, 1 / HZ);   // 第一帧起跳
          hold({ right: 1 }, sec);
          return { ok: true, detail: `助跑跳了 ${sec} 秒` };
        },
      },
    ],

    tasks: [
      {
        id: 'coins-2',
        title: 'HUD 显示 COIN 2/2（两枚金币都捡了）',
        check(frame) {
          const { buf, width: w, height: h } = frame ?? {};
          if (!buf) return false;
          const s = hudScale(h);
          const x = HUD.x0 + HUD.digitIndex * (HUD.glyphW + HUD.gap) * s;
          return readDigitAt({ buf, w, x, y: HUD.y0, scale: s }) === '2';
        },
      },
      {
        id: 'level-clear',
        title: '屏幕中央出现 LEVEL CLEAR（碰到旗子）',
        check(frame) {
          if (!frame?.buf) return false;
          return whiteCenterShare(frame) >= 0.004;
        },
      },
      {
        id: 'not-black',
        hold: 'always',
        title: '画面不是一片黑（能"看"才算接通）',
        check(frame) {
          const buf = frame?.buf;
          if (!buf) return false;
          let sum = 0;
          for (let i = 0; i < buf.length; i += 3) sum += buf[i];
          return sum / (buf.length / 3) > 20;
        },
      },
    ],

    hints:
      '侧视横版：左右走、跳、助跑跳。掉不下去（地面是连的），但金币在平台上，' +
      '必须跳上去才拿得到。目标是从左往右走到尽头那面紫旗。' +
      '⚠ 只跳不走会原地起落；够不着的平台用 run-jump（边走边跳）。',
  };
}

export const adapter = createAdapter();
