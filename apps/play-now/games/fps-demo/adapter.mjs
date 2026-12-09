/**
 * games/fps-demo/adapter.mjs — 把 `game.mjs` 接进 PlayNow 的**三件事**。
 *
 * ```
 * sense()   画面从哪来      ← 就是 game.frame()，一块 RGB 缓冲
 * actions[] 预设键鼠脚本    ← 前进/后退/平移/转身/交互，每条是"按住 N 秒"
 * tasks[]   这关算不算过    ← **只数像素**，不许问游戏"开关按了没"
 * ```
 *
 * ## 🔴 判据为什么只数像素
 *
 * `game.mjs` 的内部状态（`switchOn` / `doorsOpen` / `levelClear`）在这个文件里
 * **根本拿不到** —— 游戏对象上只有 `step / interact / frame / debug`，
 * 而 `frame()` 只给像素。这不是"我们约定不读"，是**读不到**。
 *
 * 三种颜色在场景别处不会出现，所以判据是"数特定颜色的像素"：
 *
 * | 任务 | 判据 | 阈值 |
 * |---|---|---|
 * | 开关按下 | 绿：`g>90 且 g>1.8r 且 g>1.8b` | ≥ 120 像素 |
 * | 门开了 | 蓝：`b>120 且 b>1.6r 且 b>1.4g` | ≥ 40 像素（门关着时实测 0，分得很干净） |
 * | 到终点 | 白：`r,g,b 都 >200`，且只在画面中间带数 | ≥ 300 像素 |
 *
 * 用比值而不是精确 RGB：远处会被"距离雾"压暗，精确匹配会漏。
 *
 * ## 为什么是工厂
 *
 * 模块级单例会让单测互相串状态（跑完一遍就停在终点了）。`createAdapter()` 每次给干净实例；
 * `adapter` 只是"默认那一个"，给 `apps/play-now/main.mjs` 用。
 */

import { createGame } from './game.mjs';

/** 60 Hz 跑 `sec` 秒。动作是**脚本**，所以里面用固定步长而不是等真实时间。 */
const HZ = 60;

/** 这两个数必须和 game.mjs 里的一致（写在这，是为了让语义动作能换算成秒） */
const TURN_DEG_PER_SEC = (2.4 * 180) / Math.PI;   // 137.5°/s
const WALK_M_PER_SEC = 2.2;

/**
 * 🔴 判据用**面积占比**，不用像素个数。
 * 第一版按 320×180 写死"绿 ≥120 个"，一换到 640×360 阈值就等于砍半，
 * 判据会突然变松/变紧。占比和分辨率无关。
 */
function areaShare(frame, pred) {
  return countPixels(frame.buf, pred) / (frame.width * frame.height);
}

function whiteCenterShare(frame) {
  return countWhiteCenter(frame.buf, frame.width, frame.height) / (frame.width * frame.height);
}

function countPixels(buf, pred) {
  let n = 0;
  for (let i = 0; i < buf.length; i += 3) if (pred(buf[i], buf[i + 1], buf[i + 2])) n++;
  return n;
}

const isGreen = (r, g, b) => g > 90 && g > r * 1.8 && g > b * 1.8;
const isBlue = (r, g, b) => b > 120 && b > r * 1.6 && b > g * 1.4;
const isWhite = (r, g, b) => r > 200 && g > 200 && b > 200;

/** 白字只在画面中间带算（防止把别处的高光当文字） */
function countWhiteCenter(buf, w, h) {
  let n = 0;
  const y0 = Math.floor(h * 0.33), y1 = Math.ceil(h * 0.67);
  for (let y = y0; y < y1; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      if (isWhite(buf[i], buf[i + 1], buf[i + 2])) n++;
    }
  }
  return n;
}

export function createAdapter() {
  const game = createGame();

  const hold = (input, sec) => {
    const n = Math.max(1, Math.round(sec * HZ));
    for (let i = 0; i < n; i++) game.step(input, 1 / HZ);
  };

  const act = (id, title, input, risk = 'move') => ({
    id,
    title,
    risk,
    params: { sec: { type: 'number', default: 1, hint: '按住多少秒' } },
    async run(args = {}, ctx = {}) {
      const sec = Number(args.sec ?? 1);
      const what = `${title}${sec !== 1 ? ` ${sec} 秒` : ''}`;
      if (ctx.dry) return { ok: true, detail: `干跑：本来会${what}` };
      hold(input, sec);
      return { ok: true, detail: `已${what}` };
    },
  });

  return {
    id: 'fps-demo',
    name: '自写第一人称（光线投射）',
    note: '三房间两门一开关：按开关→门后露出蓝地砖→走到黄地砖出 LEVEL CLEAR。判据只数像素。',

    async sense() {
      return game.frame();
    },

    actions: [
      act('forward', '往前走', { forward: 1 }),
      act('back', '往后退', { forward: -1 }),
      act('turn-left', '左转', { turn: -1 }),
      act('turn-right', '右转', { turn: 1 }),
      act('strafe-left', '左平移', { strafe: -1 }),
      act('strafe-right', '右平移', { strafe: 1 }),
      /**
       * 🔴 `turn-deg` / `walk-m` 是给模型用的**语义动作**。
       *
       * 只给"按住几秒"的话，模型得自己乘速度（137°/s、2.2 m/s）——实测它算不准，
       * 会说出"门在右侧"然后转 3 秒转过头，一头撞进墙角出不来。
       * 把单位换成**它能直接想的量**（度、米），成功率立刻不一样。
       */
      {
        id: 'turn-deg',
        title: '转指定角度（正=右，负=左）',
        risk: 'move',
        params: { deg: { type: 'number', default: 90 } },
        async run(a = {}, ctx = {}) {
          const deg = Number(a.deg ?? 90);
          if (ctx.dry) return { ok: true, detail: `干跑：本来会转 ${deg}°` };
          hold({ turn: Math.sign(deg) || 1 }, Math.abs(deg) / TURN_DEG_PER_SEC);
          return { ok: true, detail: `转了 ${deg}°` };
        },
      },
      {
        id: 'walk-m',
        title: '走指定距离（正=前进，负=后退）',
        risk: 'move',
        params: { m: { type: 'number', default: 2 } },
        async run(a = {}, ctx = {}) {
          const m = Number(a.m ?? 2);
          if (ctx.dry) return { ok: true, detail: `干跑：本来会走 ${m} 米` };
          hold({ forward: Math.sign(m) || 1 }, Math.abs(m) / WALK_M_PER_SEC);
          return { ok: true, detail: `走了 ${m} 米` };
        },
      },
      /**
       * **点一下就走过去** —— 对应"小地图点一个点，然后自动寻路"。
       *
       * 为什么要有：用 `turn-deg` + `walk-m` 拼位移，每拐一个弯就要一次独立决策，
       * 实测 8 步里有 5 步是"转身找路"。把"去哪儿"和"怎么走"分开之后，
       * 模型只管选目的地，转向/贴墙/对齐全由代码做（MC 那边的 `goto` 就是同一个思路）。
       *
       * 🔴 这不算作弊：小地图是**画在画面里**的（真游戏都这么干），
       * 而且"走路"本来就是动作层的事 —— 和 `forward` 一样只是替玩家按键。
       */
      {
        id: 'goto-place',
        title: '去某个地标（小地图上标着的）',
        risk: 'move',
        params: { place: { type: 'string', default: 'switch', hint: 'switch / door1 / door2 / goal' } },
        async run(a = {}, ctx = {}) {
          const place = String(a.place ?? 'switch');
          const cell = game.places()[place];
          if (!cell) {
            return { ok: false, detail: `没有这个地标：${place}（有 ${Object.keys(game.places()).join(' / ')}）` };
          }
          if (ctx.dry) return { ok: true, detail: `干跑：本来会走到 ${place}（格 ${cell.join(',')}）` };
          const r = game.gotoCell(cell[0], cell[1]);
          return r.ok
            ? { ok: true, detail: `走到了 ${place}（路径 ${r.path} 格 / ${r.meters} 米）` }
            : { ok: false, detail: `走不到 ${place}：${r.reason}` };
        },
      },
      {
        id: 'goto-cell',
        title: '去地图上的某一格',
        risk: 'move',
        params: {
          col: { type: 'number', default: 0, hint: '第几列（从左数，0 起）' },
          row: { type: 'number', default: 4, hint: '第几行（从上数，0 起）' },
        },
        async run(a = {}, ctx = {}) {
          const col = Number(a.col ?? 0), row = Number(a.row ?? 4);
          if (!Number.isFinite(col) || !Number.isFinite(row)) return { ok: false, detail: 'col/row 必须是数字' };
          if (ctx.dry) return { ok: true, detail: `干跑：本来会走到格 (${col},${row})` };
          const r = game.gotoCell(col, row);
          return r.ok
            ? { ok: true, detail: `走到了格 (${col},${row})（路径 ${r.path} 格 / ${r.meters} 米）` }
            : { ok: false, detail: `走不到 (${col},${row})：${r.reason}` };
        },
      },
      {
        id: 'interact',
        title: '按 F 交互（开关）',
        risk: 'none',
        async run(args = {}, ctx = {}) {
          if (ctx.dry) return { ok: true, detail: '干跑：本来会按 F' };
          const r = game.interact();
          return r.ok
            ? { ok: true, detail: '按了 F' }
            : { ok: false, detail: `按了 F，但没生效（${r.reason}）` };
        },
      },
    ],

    tasks: [
      {
        id: 'switch-on',
        title: '画面里出现绿色灯块（开关按下了）',
        check: (frame) => Boolean(frame?.buf) && areaShare(frame, isGreen) >= 0.005,
      },
      {
        id: 'door-open',
        title: '门框里露出蓝色地砖（门开了）',
        check: (frame) => Boolean(frame?.buf) && areaShare(frame, isBlue) >= 0.0006,
      },
      {
        id: 'level-clear',
        title: '屏幕中央出现 LEVEL CLEAR（到终点了）',
        check: (frame) => Boolean(frame?.buf) && whiteCenterShare(frame) >= 0.004,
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
      '**优先用 goto-place（去地标）或 goto-cell（去某格），不要用 turn+walk 拼位移** —— ' +
      '转身和贴墙是代码的事，你只要说去哪儿。' +
      '右上角有一张小地图（俯视）：三间房，白点是你，琥珀点是开关，白色小方块是门，白空心方块是终点。' +
      '地标名：switch / door1 / door2 / goal。' +
      '开关在起点那面墙上（红色方块），走到跟前按 F 会变绿，两扇门一起打开，门后地板是蓝色的；' +
      '走到黄色地砖（小地图上白空心那格）就过关。' +
      '⚠ 如果画面被一整块灰色墙填满、连地面都看不到，说明你贴墙了 —— 用 goto-place 重新定位，别原地转圈。',
  };
}

/** 默认实例：给 `apps/play-now/main.mjs --game fps-demo` 用 */
export const adapter = createAdapter();
