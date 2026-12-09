/**
 * games/godot-fps/adapter.mjs — 把 **Godot 4.7 的真 3D 第一人称**接进 PlayNow。
 *
 * ## 这个适配器证明的事
 *
 * 前两个游戏都是我自己写的软渲染，共用同一套假设（yaw-only、无光照、无贴图）。
 * 换一个**真引擎**跑，才谈得上"这套东西能迁移"。
 *
 * ## 对接只有两个文件
 *
 * ```
 * 游戏 → frame.png   （每渲染帧写一张；适配器只读它）
 * 游戏 ← cmd.json    （反应方向/前进/交互；这是输入）
 * ```
 *
 * 没有 socket、没有 RPC、没有"读一下我在哪"。所以判据也只能数像素：
 * 开关那个方块**红→绿**、出口地台**灰→青**。
 *
 * ## 为什么要开窗口
 *
 * Godot 只有窗口才有渲染（headless 不画），所以窗口必须存在。
 * 但它被摆到 `--position 3000,3000`（屏幕外），而且**全程不注入键鼠** ——
 * 输入走文件，所以不会抢你的焦点、不会占你的键盘。
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, statSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

import { decodePNG } from '../../../../packages/visual/pngread.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');

/** Godot 可执行文件：允许用 DSH_GODOT 覆盖（换机器只改环境变量就行） */
const GODOT = process.env.DSH_GODOT ??
  'D:/deepseek/2-GAME/Godot_v4.7.2-stable_win64.exe/Godot_v4.7.2-stable_win64.exe';

const CMD_PATH = join(HERE, 'cmd.json');
const SHOT_PATH = join(HERE, 'frame.png');
const READY_PATH = join(HERE, 'ready.txt');

/** 窗口摆屏幕外：不挡人、也不抢焦点 */
const WINDOW_AT = '3000,3000';

let child = null;

function writeCmd(o) {
  writeFileSync(CMD_PATH, JSON.stringify({ turn: 0, fwd: 0, interact: false, ...o }));
}

/** 等一帧新的 PNG（比旧文件新，或者从无到有） */
async function waitShot(timeoutMs = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (existsSync(SHOT_PATH)) {
      try {
        const st = statSync(SHOT_PATH);
        if (st.size > 100 && Date.now() - st.mtimeMs < 2000) return true;
      } catch { /* 正在写，下一轮再看 */ }
    }
    await sleep(100);
  }
  return false;
}

async function ensureRunning() {
  if (child && !child.killed) return;
  /**
   * 🔴 必须判 isFile() 而不是 existsSync()：Windows 上 Godot 的下载包解压后
   *    会得到一个**和 exe 同名的目录**，exe 在目录**里面**。
   *    只判存在的话会「检查通过、启动 ENOENT」，报错还很难懂。
   */
  let isFile = false;
  try { isFile = statSync(GODOT).isFile(); } catch { isFile = false; }
  if (!isFile) throw new Error(`找不到 Godot 可执行文件：${GODOT}（用 DSH_GODOT 指定，要指到 exe 本身）`);

  // 清掉上一轮的残留：不然 sense() 会读到上一次的旧画面
  for (const p of [SHOT_PATH, READY_PATH]) { try { rmSync(p); } catch { /* 没有就算了 */ } }
  writeCmd({});

  child = spawn(GODOT, [
    '--path', HERE,
    '--position', WINDOW_AT,
    '--resolution', '1280x720',
  ], { cwd: HERE, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false });

  let err = '';
  child.stderr.on('data', (d) => { err += String(d); });
  child.on('exit', (code) => { if (code !== 0 && err) console.error(`[godot] 退出 ${code}: ${err.slice(-400)}`); });

  const ok = await waitShot(90000);
  if (!ok) throw new Error(`Godot 起了但没出画面（${GODOT}）`);
}

export function createAdapter() {
  const hold = async (o, sec) => {
    writeCmd(o);
    await sleep(Math.max(60, sec * 1000));
    writeCmd({});
    await sleep(120);          // 给游戏一帧把状态画上去
  };

  return {
    id: 'godot-fps',
    name: 'Godot 4.7 真 3D 第一人称',
    note: '换引擎：真光照、真透视、真几何。适配器只读 frame.png，输入只写 cmd.json。',

    async start() { await ensureRunning(); },
    async stop() {
      if (child && !child.killed) { try { child.kill(); } catch { /* 已经死了 */ } }
      child = null;
    },

    async sense() {
      await ensureRunning();
      const png = readFileSync(SHOT_PATH);
      const img = decodePNG(png);
      // Godot 的 PNG 一般是 RGB 或 RGBA，统一成紧凑 RGB
      const buf = new Uint8Array(img.w * img.h * 3);
      for (let i = 0; i < img.w * img.h; i++) {
        const s = i * img.channels;
        buf[i * 3] = img.data[s];
        buf[i * 3 + 1] = img.data[s + (img.channels > 1 ? 1 : 0)];
        buf[i * 3 + 2] = img.data[s + (img.channels > 2 ? 2 : 0)];
      }
      return { buf, width: img.w, height: img.h };
    },

    actions: [
      {
        id: 'turn-left', title: '左转', risk: 'move',
        async run(a = {}, ctx = {}) {
          const sec = Number(a.sec ?? 0.3);
          if (ctx.dry) return { ok: true, detail: `干跑：本来会左转 ${sec} 秒` };
          await hold({ turn: -1 }, sec);
          return { ok: true, detail: `左转 ${sec} 秒` };
        },
      },
      {
        id: 'turn-right', title: '右转', risk: 'move',
        async run(a = {}, ctx = {}) {
          const sec = Number(a.sec ?? 0.3);
          if (ctx.dry) return { ok: true, detail: `干跑：本来会右转 ${sec} 秒` };
          await hold({ turn: 1 }, sec);
          return { ok: true, detail: `右转 ${sec} 秒` };
        },
      },
      {
        /** 和另外两款同一个教训：给度而不是秒 */
        id: 'turn-deg',
        title: '转指定角度（正=右，负=左）',
        risk: 'move',
        params: { deg: { type: 'number', default: 45 } },
        async run(a = {}, ctx = {}) {
          const deg = Number(a.deg ?? 45);
          if (ctx.dry) return { ok: true, detail: `干跑：本来会转 ${deg}°` };
          await hold({ turn: Math.sign(deg) || 1 }, Math.abs(deg) / 90);
          return { ok: true, detail: `转了 ${deg}°` };
        },
      },
      {
        id: 'forward', title: '往前走', risk: 'move',
        async run(a = {}, ctx = {}) {
          const sec = Number(a.sec ?? 1);
          if (ctx.dry) return { ok: true, detail: `干跑：本来会走 ${sec} 秒` };
          await hold({ fwd: 1 }, sec);
          return { ok: true, detail: `走了 ${sec} 秒` };
        },
      },
      {
        id: 'interact', title: '按一下开关', risk: 'none',
        async run(a = {}, ctx = {}) {
          if (ctx.dry) return { ok: true, detail: '干跑：本来会按开关' };
          await hold({ interact: true }, 0.15);
          return { ok: true, detail: '按了开关' };
        },
      },
    ],

    tasks: [
      {
        id: 'switch-on',
        title: '开关方块变绿了（红→绿）',
        check(frame) {
          const { buf } = frame ?? {};
          if (!buf) return false;
          let green = 0;
          for (let i = 0; i < buf.length; i += 3) {
            const r = buf[i], g = buf[i + 1], b = buf[i + 2];
            if (g > 110 && g > r * 1.7 && g > b * 1.7) green++;
          }
          return green >= 250;
        },
      },
      {
        id: 'exit-powered',
        title: '出口地台变青了（通电了）',
        check(frame) {
          const { buf } = frame ?? {};
          if (!buf) return false;
          let cyan = 0;
          for (let i = 0; i < buf.length; i += 3) {
            const r = buf[i], g = buf[i + 1], b = buf[i + 2];
            if (b > 130 && g > 110 && r < 120 && b > r * 1.4) cyan++;
          }
          return cyan >= 250;
        },
      },
    ],

    hints:
      'Q/E 转身（90°/秒）、W 前进（2.6 米/秒）、F 按开关。优先用 turn-deg 指定角度。' +
      '开关是正面那个红方块，站到 2.6 米内按 F 会变绿，同时北墙上的出口面板会由灰变青。',
  };
}

export const adapter = createAdapter();
