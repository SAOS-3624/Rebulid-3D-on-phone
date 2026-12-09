/**
 * games/fps-range/adapter.mjs — 靶场适配器。
 *
 * ## 这个适配器和 `fps-demo` 的差别，就是它存在的理由
 *
 * `fps-demo` 用"数颜色"判三件事。那套办法换个皮肤就废。
 * 这里要判的是"**打中几个**"—— 这个信息只写在 HUD 的像素里，
 * 所以要**在画面里认出数字**（5×7 点阵的迷你 OCR，不是读变量）。
 *
 * ```
 * 找 HUD → 取第 5 个字形（HIT [n]/3）→ 二值化成 5×7 → 和 10 个数字模板比汉明距离
 * ```
 *
 * 认不出来就返回 null，**不猜**：宁可判"未达成"，也不要蒙一个数。
 */

import { createGame } from './game.mjs';
import { readDigitAt } from '../../../../packages/core/text/digits.js';

const HZ = 60;

/**
 * 和游戏里的 HUD 排版一致（这是"游戏知识"，不是"游戏状态"）。
 * 字号跟着画面高度走：180 → 2，360 → 4。第一版写死 2，一放大就取错格子。
 */
const hudScale = (h) => Math.max(2, Math.round(h / 90));
const HUD = { x0: 8, y0: 8, digitIndex: 4, glyphW: 5, gap: 1 };
const hudAdv = (h) => (HUD.glyphW + HUD.gap) * hudScale(h);

/** 认 HUD 上的命中数：`HIT n/3` 里第 5 个字形的数字（0 基，从 0 数是 H I T 空格 n） */
export function readHudDigit(buf, w, h) {
  const s = hudScale(h);
  const x = HUD.x0 + HUD.digitIndex * hudAdv(h);
  return readDigitAt({ buf, w, x, y: HUD.y0, scale: s });
}


export function createAdapter() {
  const game = createGame();

  const hold = (input, sec) => {
    const n = Math.max(1, Math.round(sec * HZ));
    for (let i = 0; i < n; i++) game.step(input, 1 / HZ);
  };

  const turn = (dir) => ({
    id: dir < 0 ? 'turn-left' : 'turn-right',
    title: dir < 0 ? '左转' : '右转',
    risk: 'move',
    params: { sec: { type: 'number', default: 0.25, hint: '按住多少秒' } },
    async run(args = {}, ctx = {}) {
      const sec = Number(args.sec ?? 0.25);
      if (ctx.dry) return { ok: true, detail: `干跑：本来会${dir < 0 ? '左' : '右'}转 ${sec} 秒` };
      hold({ turn: dir }, sec);
      return { ok: true, detail: `${dir < 0 ? '左' : '右'}转了 ${sec} 秒` };
    },
  });

  return {
    id: 'fps-range',
    name: '自写第一人称靶场（HUD 数字）',
    note: '固定站位，三个靶分三个方位。判据靠**认 HUD 上的数字**（5×7 迷你 OCR），不是读变量。',

    async sense() { return game.frame(); },

    actions: [
      turn(-1),
      turn(1),
      {
        /**
         * 和 fps-demo 同一个教训：只给按几秒模型算不准。
         * 这里转身 90°/秒，所以 1° = 1/90 秒。
         */
        id: 'turn-deg',
        title: '转指定角度（正=右，负=左）',
        risk: 'move',
        params: { deg: { type: 'number', default: 20 } },
        async run(a = {}, ctx = {}) {
          const deg = Number(a.deg ?? 20);
          if (ctx.dry) return { ok: true, detail: `干跑：本来会转 ${deg}°` };
          hold({ turn: Math.sign(deg) || 1 }, Math.abs(deg) / 90);
          return { ok: true, detail: `转了 ${deg}°` };
        },
      },
      {
        id: 'fire',
        title: '开一枪（F）',
        risk: 'none',
        async run(args = {}, ctx = {}) {
          if (ctx.dry) return { ok: true, detail: '干跑：本来会开一枪' };
          const r = game.shoot();
          if (!r.ok) return { ok: false, detail: `没打成（${r.reason}）` };
          return { ok: true, detail: r.hit ? '打中了' : '打空了' };
        },
      },
      {
        id: 'reload',
        title: '装弹',
        risk: 'none',
        async run(args = {}, ctx = {}) {
          if (ctx.dry) return { ok: true, detail: '干跑：本来会装弹' };
          game.reload();
          return { ok: true, detail: '装满了' };
        },
      },
    ],

    tasks: [
      {
        id: 'hits-3',
        title: 'HUD 显示 HIT 3/3（三个靶全打掉）',
        check(frame) {
          if (!frame?.buf) return false;
          return readHudDigit(frame.buf, frame.width, frame.height) === '3';
        },
      },
      {
        id: 'crosshair',
        hold: 'always',
        title: '画面中央有准星（瞄准还行）',
        check(frame) {
          const { buf, width: w, height: h } = frame ?? {};
          if (!buf) return false;
          /**
           * 在中心 ±20 px 的方窗里数白像素。
           * 不写死准星的具体笔画位置 —— 那样画面一放大就全错（准星会跟着画大）。
           */
          const cx = w >> 1, cy = Math.floor(h * 0.52);
          const R = Math.max(12, Math.round(h / 9));
          let n = 0;
          for (let y = cy - R; y <= cy + R; y++) {
            for (let x = cx - R; x <= cx + R; x++) {
              const i = (y * w + x) * 3;
              if (buf[i] > 200 && buf[i + 1] > 200 && buf[i + 2] > 200) n++;
            }
          }
          return n >= 20;
        },
      },
    ],

    hints:
      'Q/E 转身（90°/秒）、F 开枪、R 装弹。优先用 turn-deg 指定角度。' +
      '左上角 HIT n/3 是命中数，右上角 AMMO 是子弹；准星在正中央，靶子要对准准星才打得中。',
  };
}

export const adapter = createAdapter();
