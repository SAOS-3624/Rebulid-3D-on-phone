/**
 * drivers/mcctp/index.js — 给一个真 MC 客户端装上"手"。
 *
 * ## 这个驱动**只写不读**
 *
 * 它往客户端里发动作，**不订阅任何状态**：不知道自己在哪、血多少、前面是什么。
 * 这不是"我们忍着不看"，是**协议级保证**：
 * MCCTP 从 1.1.0 起把状态广播改成了 provider 模式，**不装 MCSTP 就一条
 * `game_state` 都不会推**。所以"AI 只能看图"这件事，是这个进程结构决定的，
 * 不是靠谁自觉。
 *
 * ## 动作全部开环
 *
 * 每个动作 = 发一条 JSON + 等够时间。成没成，**看下一张图**自己判断。
 * 这跟人一样：按一下 W，然后看自己有没有往前走；没走就再按。
 *
 * 代价写在明处：走到一半撞墙，它**不会知道**，只会以为走了 3 米 ——
 * 所以提示词要求"少走一点、多看一眼"（一次 2~3 米）。
 *
 * ## 单位换算（唯一需要标定的地方）
 *
 * MC 的移动速度是硬编码常量，不随版本变（1.8 ~ 1.21 一致）：
 * | 姿态 | 速度 |
 * |---|---|
 * | 走 | 4.317 m/s |
 * | 疾跑 | 5.612 m/s |
 * | 潜行 | 1.295 m/s |
 *
 * 所以"走 3 米"= 按住 W `3 / 4.317 * 1000 ≈ 695ms`。误差 ±15%（起步加速、
 * 上坡、被推）。**这个误差不需要消掉** —— 下一张图会告诉它到底走了多少。
 *
 * ## 零依赖
 *
 * WebSocket 用 Node 22 内置的全局 `WebSocket`。**不许引入 ws 包**。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PROFILES } from '../../clients.js';
import { pressClientKey } from '../../../../packages/core/shot.js';

/** 默认端口；`config/mcctp.json` 里有就以文件为准（mod 自己读那份）。 */
export const DEFAULT_PORT = 8765;
export const DEFAULT_PATH = '/mcctp';

/**
 * MC 的移动速度（米/秒）。**这是这个文件里唯一的"物理常数"**。
 * 改了它只影响"按多久"，不影响任何判定 —— 因为没有判定。
 */
export const SPEED = Object.freeze({
  walk: 4.317,
  sprint: 5.612,
  sneak: 1.295,
  /** 左右平移和前进同速（MC 里 strafe 不减速）。 */
  strafe: 4.317,
});

/** 一次 `dig` 默认按住多久（秒/块）。石头徒手 ~7.5s，铁镐 ~0.75s，取中间偏保守。 */
export const DIG_SEC_PER_BLOCK = 1.6;

/**
 * 这个驱动能做的动作。
 *
 * 只有 `input` 能力 —— **故意不声明 `world`**，于是目录里所有
 * `requires: ["world"]` 的动作（come / follow / goto / mine）会被自动隐藏，
 * 不用手写黑名单。
 */
export const SUPPORTED_ACTIONS = Object.freeze([
  'turn', 'look', 'level', 'walk', 'strafe', 'jump', 'hop', 'swim', 'dig', 'attack', 'use', 'wait',
  'say', 'stop', 'select_slot', 'sneak', 'sprint', 'throw', 'respawn',
  // 内环原语（**非阻塞**：只发包、不等）。见 ACTIONS 里的注释。
  'moveHold', 'attackPulse', 'aim', 'face', 'digHold',
  /**
   * **GUI 动作**（upstream 1.2.0 就有 handler，只是从来没进过这份清单）。
   *
   * 为什么现在才加：合成必须点格子，而"按键注入"点不了 GUI ——
   * mod 里 `InventoryClickHandler` 走的是 `ClickSlotC2SPacket`（**不走鼠标**），
   * 能精确到槽位、还能 `quick_move`（shift 点）。这是从"能砍"到"能玩"的关键一环。
   */
  'open_inventory', 'close_screen', 'inventory_click', 'hover_slot',
  // 读自己的姿势（本地账本，零成本）—— 闭环动作每拍都要问
  'pose',
]);

/** 跟 `actions/minecraft.json` 的 timeoutMs 对齐；`ctx.timeoutMs` 可覆盖。 */
const DEFAULT_TIMEOUTS = Object.freeze({
  turn: 4000,
  look: 4000,
  level: 4000,
  walk: 30000,
  strafe: 30000,
  jump: 12000,
  hop: 30000,
  swim: 12000,
  dig: 90000,
  attack: 20000,
  use: 6000,
  wait: 35000,
  say: 5000,
  stop: 3000,
  select_slot: 3000,
  sneak: 3000,
  sprint: 3000,
  throw: 3000,
  respawn: 6000,
  /** 下面四个是脉冲/置状态，本来就不等 —— 记 1 s 只是给 `run()` 一个兜底值 */
  pose: 1000,
  moveHold: 1000,
  attackPulse: 1000,
  aim: 1000,
  face: 1000,
  digHold: 1000,
});

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * **可取消的等待**（§14.9 的核心）。
 *
 * 旧写法 `await sleep(total)` 是"睡够就返回"：`stop` 之后 dig 还会继续打最多 90 秒，
 * 而队列的 cancelGraceMs 只有 500ms —— 一到就强制关队列，
 * 于是"动作还在动、队列已经死了"，比停不下来更糟。
 *
 * 切成 ≤80ms 的片，每片查一次 `aborted()`。返回 `true` = 正常睡完，`false` = 被取消。
 *
 * @param {number} ms
 * @param {() => boolean} aborted
 * @param {number} [chunk] 单片上限（毫秒）
 */
async function sleepCancellable(ms, aborted, chunk = 60) {
  const total = Math.max(0, Math.round(ms));
  const step = Math.max(1, Math.min(80, chunk));
  const t0 = Date.now();
  for (;;) {
    if (aborted?.()) return false;
    const left = total - (Date.now() - t0);
    if (left <= 0) return true;
    await sleep(Math.min(step, left));
    if (aborted?.()) return false;
  }
}

/** 这些动作失败时**不许** releaseAll —— 见 `run()` 的 catch。 */
const NO_RELEASE = new Set(['say']);

/** `m` 米 + 姿态 → 按住多少毫秒。 */
export function holdMsFor(meters, { sprint = false, sneak = false } = {}) {
  const v = sneak ? SPEED.sneak : (sprint ? SPEED.sprint : SPEED.walk);
  return Math.max(0, Math.round((Math.abs(Number(meters) || 0) / v) * 1000));
}

/** 从这个客户端的配置目录读 MCCTP 端口（mod 自己读同一份）。 */
export function portFromConfig(dir) {
  try {
    const doc = JSON.parse(readFileSync(join(dir, 'config', 'mcctp.json'), 'utf8'));
    const p = Number(doc.port);
    return Number.isFinite(p) && p > 0 ? p : null;
  } catch {
    return null;
  }
}

/**
 * @param {object} [opts]
 * @param {number} [opts.wsPort]          默认 `dir/config/mcctp.json` → `DSH_MCCTP_PORT` → 8765
 * @param {string} [opts.wsHost]          默认 127.0.0.1（**不许改 0.0.0.0**，mod 无鉴权）
 * @param {string} [opts.dir]             AI 客户端的游戏目录（只用来读端口）
 * @param {number} [opts.connectTimeoutMs]
 * @param {Function} [opts.wsFactory]     测试注入
 * @param {Function} [opts.pressKey]      测试注入（重生用）
 * @param {(line:string)=>void} [opts.onLog]
 */
export function createDriver(opts = {}) {
  const dir = opts.dir ?? PROFILES.ai.dir;
  /**
   * ⚠️ 只认 `wsPort` / `wsHost`，**故意不认 `port` / `host`**：
   * 上层会顺手把「MC 服务器」的 host:port 一起传下来，那是**另一个东西**。
   */
  const host = opts.wsHost ?? '127.0.0.1';
  const port = Number(opts.wsPort)
    || Number(process.env.DSH_MCCTP_PORT)
    || portFromConfig(dir)
    || DEFAULT_PORT;
  const url = opts.url ?? `ws://${host}:${port}${opts.path ?? DEFAULT_PATH}`;
  const connectTimeoutMs = Number(opts.connectTimeoutMs) || 8000;
  const wsFactory = typeof opts.wsFactory === 'function' ? opts.wsFactory : (u) => new WebSocket(u);
  const onLog = typeof opts.onLog === 'function' ? opts.onLog : null;
  const pressKey = typeof opts.pressKey === 'function'
    ? opts.pressKey
    : (key) => pressClientKey({ camDir: dir, key });

  let ws = null;
  let open = false;
  let disposed = false;
  let paused = false;
  let connecting = null;
  let injected = 0;
  /**
   * 驱动自己的取消信号。**一个集合**，不是单个。
   *
   * 队列会通过 `ctx.signal` 传进来一个（每个动作一个），但旧的调用方（`apps/mc-now/act.mjs`、
   * 脚本）不带 signal；而且 `say` 会在 `walk` 还在跑的时候直发 —— 只留一个"当前信号"
   * 会被后来者顶掉，cancel 就 abort 错了对象。所以按 run 存集合。
   */
  const active = new Set();
  const log = [];

  function note(msg, level = 'info') {
    log.push({ at: Date.now(), level, msg });
    if (log.length > 100) log.shift();
    if (onLog) { try { onLog(`${level}: ${msg}`); } catch { /* 回调不许带崩驱动 */ } }
  }

  /** 收到的任何消息都**丢掉**。这是"只写不读"的执行点，不是偷懒。 */
  function attach(socket) {
    socket.addEventListener('open', () => {
      open = true;
      note(`连上 ${url}`);
    });
    socket.addEventListener('message', () => { /* 故意的：收到的全丢 */ });
    socket.addEventListener('close', () => {
      open = false;
      if (!disposed) note('WebSocket 断了（客户端退了？）', 'warn');
    });
    socket.addEventListener('error', () => { open = false; });
  }

  async function connect() {
    if (disposed) throw new Error('driver 已 dispose');
    if (open) return;
    if (connecting) return connecting;
    connecting = (async () => {
      let socket;
      try {
        socket = wsFactory(url);
      } catch (e) {
        throw new Error(`连不上 ${url}：${e?.message ?? e}`);
      }
      ws = socket;
      attach(socket);
      const deadline = Date.now() + connectTimeoutMs;
      while (!open && Date.now() < deadline && !disposed) await sleep(40);
      if (!open) {
        try { socket.close(); } catch { /* 已经死了 */ }
        ws = null;
        throw new Error(
          `连不上 ${url}（${connectTimeoutMs}ms）—— AI 客户端起了吗？进了世界吗？`
          + '（MCCTP 只在**进入世界后**才开端口，在主菜单是连不上的）',
        );
      }
    })().finally(() => { connecting = null; });
    return connecting;
  }

  function send(action, params = {}) {
    if (!open || !ws) return false;
    try {
      ws.send(JSON.stringify({ action, params }));
      injected += 1;
      return true;
    } catch (e) {
      note(`发送失败：${e?.message ?? e}`, 'warn');
      return false;
    }
  }

  /**
   * 转视角的**速度**（度/秒）。
   *
   * ## 为什么不是"一步到位"
   *
   * `send('look', {yaw:90, relative:true})` 是**瞬间**把玩家朝向改掉 ——
   * 抓帧管线 10~12fps，中间**一帧都采不到**。于是模型看到的拼图是
   * 「转之前」和「转之后」两张毫不相干的画面，它没法从中重建空间结构
   * （用户原话："看不懂这个空间结构是怎么样的，没有三维感知"）。
   *
   * 真人是匀速转头的：0.6 秒转 90 度，中间有十几个视觉瞬间，大脑靠这些
   * **连续帧**做三角化/光流。所以这里也按速度转：
   *
   * | 速度 | 90° 要多久 | 12fps 采到几帧 |
   * |---|---|---|
   * | 150°/秒（默认） | 0.6 秒 | **7 帧** |
   * | 360°/秒 | 0.25 秒 | 3 帧（太少了） |
   *
   * 慢一点换来的是"能看懂"，这个交换在观察类动作上一直划算。
   */
  const TURN_SPEED_DEG_PER_SEC = 150;
  /** 一步的间隔。16ms ≈ 一个客户端 tick（20 tick/s），再快也是浪费。 */
  const TURN_STEP_MS = 16;

  /**
   * **匀速转视角**（yaw 和 pitch 可以同时）。
   *
   * ## 为什么按"时间"推进，而不是"分 N 步"
   *
   * 第一版是 `steps = ms / 16` 然后每步 sleep(stepMs)。实测 90 度要了 **1 秒多**
   * 而不是设计的 0.6 秒 —— Windows 的 `setTimeout` 分辨率就是 ~15.6ms，
   * `sleep(15.8)` 有一半会变成 31ms，38 步就多出 300ms。
   * 动作一超过 1 秒就会撞上"中途开箱"（`action_mid`），一轮变两轮。
   *
   * 所以改成：**每一拍按"现在应该转到哪儿"算差额**，浮点误差和定时抖动
   * 都会被下一拍自动吸收，总时长就是 `ms`。
   *
   * @param {object} ctx 动作上下文（`aborted()` 用来中途取消）
   * @param {number} yawDeg   水平：正=右
   * @param {number} pitchDeg 俯仰：正=抬头（内部会取反，因为 MC 的 pitch 正=向下）
   * @returns {Promise<{steps:number, ms:number}>}
   */
  async function smoothLook(ctx, yawDeg = 0, pitchDeg = 0) {
    const totalDeg = Math.max(Math.abs(yawDeg), Math.abs(pitchDeg));
    if (!(totalDeg >= 0.5)) return { steps: 0, ms: 0 };
    const ms = Math.max(64, Math.min(4000, (totalDeg / TURN_SPEED_DEG_PER_SEC) * 1000));
    const t0 = Date.now();
    let doneYaw = 0;
    let donePitch = 0;
    let steps = 0;
    for (;;) {
      if (ctx?.aborted?.()) break;
      const prog = Math.min(1, (Date.now() - t0) / ms);
      const wantYaw = yawDeg * prog;
      const wantPitch = pitchDeg * prog;
      const dy = wantYaw - doneYaw;
      const dp = wantPitch - donePitch;
      if (Math.abs(dy) > 0.02 || Math.abs(dp) > 0.02) {
        // MC 的 pitch 正 = 向下，所以"抬头 30 度"要发 -30
        send('look', { yaw: dy, pitch: -dp, relative: true });
        addPose(dy, -dp);
        doneYaw = wantYaw;
        donePitch = wantPitch;
        steps += 1;
      }
      if (prog >= 1) break;
      if (!await sleepCancellable(TURN_STEP_MS, ctx?.aborted)) break;
    }
    // 收尾：把浮点残差补掉（否则长期累积会有肉眼可见的偏）
    const restYaw = yawDeg - doneYaw;
    const restPitch = pitchDeg - donePitch;
    if (Math.abs(restYaw) > 0.02 || Math.abs(restPitch) > 0.02) {
      send('look', { yaw: restYaw, pitch: -restPitch, relative: true });
      addPose(restYaw, -restPitch);
      steps += 1;
    }
    return { steps, ms: Date.now() - t0 };
  }

  /**
   * **本体感觉：我们相信自己发的角度**。
   *
   * MCCTP 本体**不推任何状态**（`StateProvider` 是留给 MCSTP 的钩子，这个 AI 客户端没装），
   * 所以俯仰角只能自己记账：`look` / `face` / `aim` 全是**我们自己发过去的**，
   * 加回来就是玩家当前的姿势，不需要问游戏、也不需要读世界。
   *
   * 🔴 口径统一成 **MC 口径（`pitch` 正 = 低头）**，和 `aim` / `face` 一致；
   * `look` 是"正 = 抬头"，进这里之前已经翻过号了。
   * 🔴 MC 把 pitch 夹在 ±90°，账本也要夹 —— 否则"一直抬头"会让账本飘到 120°，
   * 而画面上其实早就顶住了。这一条不夹，`drawRuler` 画出来的线会整屏乱飞。
   *
   * 用途：`drawRuler` 要跟着视角动（地平线 `y = hor - f·tan(pitch)`），
   * 静态尺子在低头挖方块时会把 8 m 线画到树干底下。
   */
  const pose = { pitch: 0, yaw: 0 };
  const clampPitch = (v) => Math.max(-90, Math.min(90, v));
  function addPose(dYaw, dPitchMc) {
    pose.yaw = Number.isFinite(dYaw) ? pose.yaw + dYaw : pose.yaw;
    pose.pitch = clampPitch(pose.pitch + (Number.isFinite(dPitchMc) ? dPitchMc : 0));
  }

  /** 当前姿势（MC 口径）。`pitch` 正 = 低头，范围 ±90。 */
  function getPose() {
    return { pitch: +pose.pitch.toFixed(2), yaw: +pose.yaw.toFixed(2) };
  }

  /**
   * 松掉所有"按住型"的键。**任何动作失败都要走这里**，否则角色会一直往前走。
   * 注意：这不需要知道"现在按着什么"，全松一遍是幂等的。
   */
  function releaseAll() {
    for (const direction of ['forward', 'backward', 'left', 'right']) {
      send('move', { direction, state: 'stop' });
    }
    send('sneak', { state: 'stop' });
    send('sprint', { state: 'stop' });
    send('use_item', { state: 'stop' });
    /**
     * 🔴 **左键也必须松**。
     *
     * 补丁之后的 mcctp 支持 `attack {state}`（`start` = 一直按住不放）。
     * 一旦漏了这一句，被取消/失败时角色会**永远举着镐**：
     * 走到哪挖到哪，边挖边掉耐久，而且下一次 `attack {n}` 的短按会被
     * 3 tick 后的自动松手打乱。松手是幂等的，多松一次不花钱。
     */
    send('attack', { state: 'stop' });
  }

  /**
   * 按住某个方向走一段时间。
   *
   * 只有三个收工条件：到了时间、被取消、进程挂了。**没有"撞墙检测"** ——
   * 撞没撞墙，下一张图会告诉模型。
   */
  async function hold(direction, ms, { sprint = false, aborted = null } = {}) {
    const wait = Math.max(0, Math.round(ms));
    if (sprint && direction === 'forward') send('sprint', { state: 'start' });
    send('move', { direction, state: 'start' });
    const finished = await sleepCancellable(wait, aborted);
    send('move', { direction, state: 'stop' });
    if (sprint) send('sprint', { state: 'stop' });
    return { wait, finished };
  }

  /** 被取消时的统一收尾：先松手，再报 cancelled。 */
  const cancelled = (detail = '被取消') => ({ ok: false, reason: 'cancelled', detail });

  const ACTIONS = {
    /**
     * 转视角（水平）。**匀速转，不是一步到位。**
     *
     * 一步到位的话，抓帧只能拍到"转之前"和"转之后"两张，模型看不出中间
     * 空间是怎么连起来的（用户："没有三维感知"）。所以按 150°/秒 分步发，
     * 90 度 ≈ 0.6 秒 ≈ 7 帧 —— 这几帧就是它重建三维的素材。
     */
    async turn(args, ctx) {
      const deg = Number(args?.deg);
      if (!Number.isFinite(deg)) return { ok: false, reason: 'bad_args', detail: 'turn 要 deg（度）' };
      // relative:true → mod 加到玩家当前朝向上。**不需要知道现在是几度。**
      const r = await smoothLook(ctx, deg, 0);
      return {
        ok: true,
        detail: `转了 ${deg > 0 ? '右' : '左'} ${Math.abs(deg)}°（连续 ${r.steps} 步 / ${r.ms}ms）`,
        steps: r.steps,
      };
    },

    /** 抬头/低头。同样匀速（镜头抬得太快也会丢掉空间感）。 */
    async look(args, ctx) {
      const deg = Number(args?.deg);
      if (!Number.isFinite(deg)) return { ok: false, reason: 'bad_args', detail: 'look 要 deg（正=抬头）' };
      const r = await smoothLook(ctx, 0, deg);
      return {
        ok: true,
        detail: `${deg >= 0 ? '抬头' : '低头'} ${Math.abs(deg)}°（连续 ${r.steps} 步 / ${r.ms}ms）`,
        steps: r.steps,
      };
    },

    /**
     * **把视线放平**（俯仰归零，绝对）。
     *
     * 为什么必须有这个动作：`look` 是**相对**的（在现有俯仰上加/减度数），
     * 而 AI 不知道自己现在是多少度 —— 它只有像素。于是低头挖了两下之后，
     * 它就再也不知道该 `look` 多少度才能看平，只能一直低头瞎转。
     *
     * 2026-11-29 实测：连续几十轮盯着水面转（画面里连地平线都没有），
     * 玩家就站在它旁边它却看不见。`relative:false` 让 mod 直接把 pitch 设成 0 ——
     * 实测发完之后画面立刻出现地平线和正前方的玩家。
     */
    async level(args, ctx) {
      send('look', { yaw: 0, pitch: 0, relative: false });
      // 绝对归零 —— 账本也归零（这是唯一一次"不用减、直接设"的路径）
      pose.pitch = 0; pose.yaw = 0;
      if (!await sleepCancellable(120, ctx?.aborted)) return cancelled('放平视线时被取消');
      return { ok: true, detail: '视线放平了' };
    },

    async walk(args, ctx) {
      const m = Number(args?.m);
      if (!Number.isFinite(m)) return { ok: false, reason: 'bad_args', detail: 'walk 要 m（负=后退）' };
      /**
       * 疾跑只在**走得远**的时候开：短距离（≤4 米）开疾跑反而更不准 ——
       * 疾跑有起步加速，按住 356ms 里前 100ms 还在加速，实际走的比算的少。
       */
      const sprint = args?.sprint !== false && m >= 4;
      const ms = holdMsFor(m, { sprint });
      const { finished } = await hold(m >= 0 ? 'forward' : 'backward', ms, { sprint, aborted: ctx.aborted });
      if (!finished) { releaseAll(); return cancelled('走了一半被取消'); }
      return { ok: true, detail: `按了 ${(ms / 1000).toFixed(2)} 秒（约 ${Math.abs(m)} 米）` };
    },

    async strafe(args, ctx) {
      const m = Number(args?.m);
      if (!Number.isFinite(m)) return { ok: false, reason: 'bad_args', detail: 'strafe 要 m（正=右）' };
      const ms = holdMsFor(m);
      const { finished } = await hold(m >= 0 ? 'right' : 'left', ms, { aborted: ctx.aborted });
      if (!finished) { releaseAll(); return cancelled('平移了一半被取消'); }
      return { ok: true, detail: `平移 ${(ms / 1000).toFixed(2)} 秒（约 ${Math.abs(m)} 米）` };
    },

    /**
     * 跳。
     *
     * ⚠️ **必须等落地再返回**（2026-11-29 用户抓到的"原地跳跳跳"）。
     *
     * MC 一次跳跃的滞空时间约 **525ms**（初速 0.42 格/tick、重力 0.08）。
     * 原来这里每跳只等 400ms 就 `return ok`，于是 `endAction` 的**末帧拍在半空中** ——
     * 模型看到的是"我还在空中、面前的墙一模一样"，就以为没跳成功，再跳一次。
     * 连着跳十几下，每一张图都是"空中 + 同一堵墙"。
     *
     * 现在每次跳等到 ~400ms，最后一次再补 `LANDING_MS`，保证末帧是**落地之后**的画面。
     * 这一条对"跳进水/跳上台阶"同样重要：看不见落地结果，它就只能靠猜。
     */
    async jump(args, ctx) {
      const LANDING_MS = 280;
      const n = Math.max(1, Math.min(10, Number(args?.n) || 1));
      let done = 0;
      for (let i = 0; i < n; i += 1) {
        if (ctx.aborted?.()) { releaseAll(); return cancelled(`跳了 ${done}/${n} 下被取消`); }
        send('jump');
        done += 1;
        if (!await sleepCancellable(400, ctx.aborted)) { releaseAll(); return cancelled(`跳了 ${done}/${n} 下被取消`); }
      }
      if (!await sleepCancellable(LANDING_MS, ctx.aborted)) { releaseAll(); return cancelled(`跳了 ${done}/${n} 下落地时被取消`); }
      return { ok: true, detail: `跳了 ${n} 下（已落地）` };
    },

    /**
     * **边跳边前进** —— 爬一格台阶用的。
     *
     * 为什么不给它一个"walk 然后 jump"的选项：模型会写成两步，而这两步**必须同时**
     * 才爬得上去（先走会撞墙停住，先跳会原地跳）。所以合成一个动作。
     *
     * 实现：`move forward` 按住不放，期间每 340ms 补一次 `jump` 脉冲
     * （mod 的 `jump` 只有脉冲，没有 hold —— 见 JumpHandler 用 KeyReleaseScheduler.pressPulse）。
     * 总时长取"按跳的次数"和"走的距离"的较大者，保证既有位移又有起跳。
     */
    async hop(args, ctx) {
      const m = Number(args?.m ?? 2);
      const n = Math.max(1, Math.min(6, Number(args?.n) || 2));
      if (!Number.isFinite(m)) return { ok: false, reason: 'bad_args', detail: 'hop 要 m（走多远）' };
      const dir = m >= 0 ? 'forward' : 'backward';
      const holdMs = holdMsFor(Math.abs(m));
      /**
       * **先按住前进，等 130ms 再跳第一下。**
       *
       * 实测（03:5x）：`move start` 是"把按键状态置为按下"，游戏要到**下一个 tick**（50ms）
       * 才把它读进移动输入。第一跳如果在同一帧发出，就是**原地跳**（人没往前动），
       * 于是撞在台阶上、反复"我好像没上去"。
       * 所以总时长也要跟着放宽，给最后那一跳留够落地时间。
       */
      const warmupMs = 130;
      const total = Math.max(holdMs + warmupMs, warmupMs + n * 380);
      const t0 = Date.now();
      send('move', { direction: dir, state: 'start' });
      await sleepCancellable(warmupMs, ctx.aborted);
      let jumps = 0;
      while (Date.now() - t0 < total) {
        if (ctx.aborted?.()) {
          send('move', { direction: dir, state: 'stop' });
          releaseAll();
          return cancelled(`跳着走了 ${((Date.now() - t0) / 1000).toFixed(1)} 秒被取消`);
        }
        // 只在前面这段补跳，别到最后还跳得飞起来
        if (jumps < n) { send('jump'); jumps += 1; }
        await sleepCancellable(Math.min(380, total - (Date.now() - t0)), ctx.aborted);
      }
      send('move', { direction: dir, state: 'stop' });
      return { ok: true, detail: `边跳边走了 ${(total / 1000).toFixed(1)} 秒（跳了 ${jumps} 下）` };
    },

    /**
     * **在水里上浮**（`sec` 秒），可选同时往前游。
     *
     * 为什么必须单独一个动作：在水里 `walk` 几乎不动、`jump` 跳一下就沉，
     * 只有**连着按空格**才会往上浮。而模型没法"连按"—— 它一次只能选一个动作。
     * 所以把"连按空格 N 秒"打包成一个动作。
     */
    async swim(args, ctx) {
      const sec = Math.max(0.3, Math.min(6, Number(args?.sec) || 1.5));
      const forward = args?.forward === true;
      const total = sec * 1000;
      const t0 = Date.now();
      if (forward) send('move', { direction: 'forward', state: 'start' });
      while (Date.now() - t0 < total) {
        if (ctx.aborted?.()) {
          if (forward) send('move', { direction: 'forward', state: 'stop' });
          releaseAll();
          return cancelled(`上浮了 ${((Date.now() - t0) / 1000).toFixed(1)} 秒被取消`);
        }
        send('jump');
        await sleepCancellable(Math.min(260, total - (Date.now() - t0)), ctx.aborted);
      }
      if (forward) send('move', { direction: 'forward', state: 'stop' });
      releaseAll();
      return { ok: true, detail: `上浮 ${sec.toFixed(1)} 秒${forward ? '（同时往前游）' : ''}` };
    },

    async attack(args, ctx) {
      const n = Math.max(1, Math.min(10, Number(args?.n) || 1));
      let done = 0;
      for (let i = 0; i < n; i += 1) {
        if (ctx.aborted?.()) { releaseAll(); return cancelled(`挥了 ${done}/${n} 下被取消`); }
        send('attack');
        done += 1;
        // 攻击冷却 0.625s，早打没用 —— 但这一觉必须能被打断
        if (!await sleepCancellable(650, ctx.aborted)) { releaseAll(); return cancelled(`挥了 ${done}/${n} 下被取消`); }
      }
      return { ok: true, detail: `挥了 ${n} 下`, hits: done };
    },

    /**
     * 挖准星对着的方块 —— **真的按住左键 sec 秒**。
     *
     * ## 2026-12-04 改：从"补脉冲"改成"按住"
     *
     * 旧写法是每 60 ms 发一次 `attack`（短按 3 tick），赌"补得够密就等于按住"。
     * **这条路走不通**：MC 一松左键就 `cancelBlockBreaking()`、进度清零，
     * 所以 60 ms / 10 ms 补脉冲实测原木都挖不穿（进度永远停在裂纹）。
     * 根因在 mod 侧，补丁后 `attack {state:'start'}` 能一直按着 —— 见
     * `tools/mcctp-patch/`。
     *
     * 仍然**不判断挖没挖穿**（那是 `digThrough` 的事）：这里只管"按住多久"。
     *
     * ⚠️ **每轮都要查 `ctx.aborted`**（§14.9）：这是唯一一个能跑 90 秒的动作，
     * 不查的话 `stop` 之后它还会继续挖 —— 而队列的宽限期只有 500ms。
     * 🔴 松手写在 `finally` 里：取消/抛异常都必须松，否则角色永远举着镐。
     */
    async dig(args, ctx) {
      const n = Math.max(1, Math.min(16, Number(args?.n) || 1));
      const secPer = Math.max(0.2, Math.min(10, Number(args?.sec) || DIG_SEC_PER_BLOCK));
      const total = n * secPer * 1000;
      const t0 = Date.now();
      send('attack', { state: 'start' });
      let finished = true;
      try {
        finished = await sleepCancellable(total, ctx.aborted);
      } finally {
        send('attack', { state: 'stop' });
      }
      if (!finished) {
        releaseAll();
        const ran = ((Date.now() - t0) / 1000).toFixed(1);
        return cancelled(`挖了 ${ran} 秒被取消`);
      }
      return { ok: true, detail: `按住左键 ${(total / 1000).toFixed(1)} 秒（${n} 块量）` };
    },

    async use(args, ctx) {
      send('use_item', { state: 'start' });
      const ok = await sleepCancellable(120, ctx.aborted);
      send('use_item', { state: 'stop' });
      if (!ok) { releaseAll(); return cancelled('用了一半被取消'); }
      await sleep(80);
      return { ok: true, detail: '用了一下手上的东西' };
    },

    // ───────────────────────────── 内环原语（非阻塞）
    //
    // 为什么单独加一组，而不是把 `walk` / `attack` 改成非阻塞：
    // **离散模式的 A/B 对照必须留着**。`walk {m}` 是"按住、等够、松手"，
    // `attack {n}` 里那 650 ms 是攻击冷却；这两条是"看一眼走一步"那个范式的物理形态。
    // 内环要的是另一种东西：**设置状态**（按住/松开）、**脉冲**（挥一刀）、
    // **微调**（转 3°）。所以新加，不改老动作。
    //
    // 底层协议本来就支持（`move {direction,state}` / `attack` / `look {relative}`），
    // 这些包装**一个 sleep 都不许有** —— 内环的 25~30 Hz 就是被 sleep 吃掉的。

    /**
     * **读自己现在的姿势**（本地账本，零网络、零等待）。
     *
     * 闭环移动（`walkToward`）每 50 ms 要问一次"我朝哪"，所以它必须是纯本地的：
     * 一发包一次往返就把 20 Hz 的内环拖成 3 Hz，走出来的路线会一段一段的。
     *
     * ⚠️ 它读的是**我们自己记的账**（所有 `turn/look/aim/face` 都是我们发的）。
     * 万一有别的东西动了视角（切窗口、鼠标被抢），账本会飘 —— 所以外环的
     * `state.jsonl` 里那个 RCON 读到的 yaw 才是真值，两者对不上就说明有人插手。
     */
    async pose() {
      const p = getPose();
      return { ok: true, yaw: p.yaw, pitch: p.pitch, detail: `yaw ${p.yaw}° pitch ${p.pitch}°` };
    },

    /**
     * **按住/松开某个方向**（不等）。
     *
     * @param {{dir:'forward'|'backward'|'left'|'right', on:boolean}} args
     *   `dir` 和 `on` 都必填：漏写 `on` 就变成"一直往前走"，那种默认值不能有。
     */
    async moveHold(args) {
      const dir = String(args?.dir ?? '');
      if (!['forward', 'backward', 'left', 'right'].includes(dir)) {
        return { ok: false, reason: 'bad_args', detail: 'moveHold 要 dir = forward/backward/left/right' };
      }
      if (typeof args?.on !== 'boolean') {
        return { ok: false, reason: 'bad_args', detail: 'moveHold 要 on = true/false（不猜默认）' };
      }
      send('move', { direction: dir, state: args.on ? 'start' : 'stop' });
      return { ok: true, detail: `${args.on ? '按住' : '松开'} ${dir}` };
    },

    /**
     * **挥一刀**（不等冷却）。节拍由调用方的计时器管（`nextAttackAt = now + 650`）。
     *
     * 🔴 老 `attack` 里那 650 ms 不许动 —— 它是离散模式的节拍，也是 A/B 的对照。
     */
    async attackPulse() {
      send('attack');
      return { ok: true, detail: '挥了一刀（不等冷却）' };
    },

    /**
     * **按住/松开左键**（不等）。
     *
     * 和 `moveHold` 一个道理：挖方块要的是**状态**不是脉冲。
     * 唯一能让 MC 的挖掘进度累上去的办法就是 `attackKey.isPressed()` 一直为 true。
     *
     * ⚠️ 必须成对调用。调用方（`digThrough` / `chop`）用 `finally` 保证松手；
     * 忘了松 = 角色永远举着镐，走到哪挖到哪。
     *
     * @param {{on:boolean}} args `on` 必填 —— 和 `moveHold` 一样不猜默认值
     */
    async digHold(args) {
      if (typeof args?.on !== 'boolean') {
        return { ok: false, reason: 'bad_args', detail: 'digHold 要 on = true/false（不猜默认）' };
      }
      send('attack', { state: args.on ? 'start' : 'stop' });
      return { ok: true, detail: `${args.on ? '按住' : '松开'}左键` };
    },

    /**
     * **小角度快修**（相对，不插值）。
     *
     * ⚠️ 口径和 `look` / `turn` **相反**：这里 `dpitch` 正 = **低头**（MC 口径）。
     * 因为内环里所有量（框中心、`pitchTarget`）都来自画面坐标，天生是 MC 口径，
     * 每帧再翻一次符号只会多一个错的机会。
     *
     * @param {{dyaw?:number, dpitch?:number}} args 度
     */
    async aim(args) {
      const dyaw = Number(args?.dyaw) || 0;
      const dpitch = Number(args?.dpitch) || 0;
      if (!dyaw && !dpitch) return { ok: true, detail: 'aim 0°（没发）', skipped: true };
      send('look', { yaw: dyaw, pitch: dpitch, relative: true });
      addPose(dyaw, dpitch);
      return { ok: true, detail: `微调 ${dyaw > 0 ? '右' : '左'}${Math.abs(dyaw)}° / ${dpitch > 0 ? '下' : '上'}${Math.abs(dpitch)}°` };
    },

    /**
     * **绝对朝向**（对准用，MC 口径：`pitch` 正 = 低头）。
     *
     * 内环不该常用它（会瞬移视角），留给"外环说'看那边'"和重锁目标。
     *
     * @param {{yaw:number, pitch?:number}} args
     */
    async face(args) {
      const yaw = Number(args?.yaw);
      if (!Number.isFinite(yaw)) return { ok: false, reason: 'bad_args', detail: 'face 要 yaw（度）' };
      const pitch = Number(args?.pitch) || 0;
      send('look', { yaw, pitch, relative: false });
      // 绝对朝向 = 账本重设（MC 自己会把 pitch 夹到 ±90）
      pose.yaw = yaw; pose.pitch = clampPitch(pitch);
      return { ok: true, detail: `朝向设成 ${yaw}°` };
    },

    async throw(args, ctx) {
      send('throw_item');
      if (!await sleepCancellable(150, ctx.aborted)) { releaseAll(); return cancelled('扔到一半被取消'); }
      return { ok: true, detail: '扔出去了' };
    },

    async select_slot(args, ctx) {
      const slot = Number(args?.slot ?? args?.n);
      if (!Number.isFinite(slot) || slot < 0 || slot > 8) {
        return { ok: false, reason: 'bad_args', detail: 'select_slot 要 slot 0~8' };
      }
      send('select_slot', { slot });
      if (!await sleepCancellable(120, ctx.aborted)) return cancelled('切格被取消');
      return { ok: true, detail: `切到第 ${slot + 1} 格` };
    },

    async sneak(args) {
      const on = args?.state !== 'stop';
      send('sneak', { state: on ? 'start' : 'stop' });
      await sleep(100);
      return { ok: true, detail: on ? '蹲下了' : '站起来了' };
    },

    async sprint(args) {
      const on = args?.state !== 'stop';
      send('sprint', { state: on ? 'start' : 'stop' });
      await sleep(100);
      return { ok: true, detail: on ? '开始疾跑' : '不跑了' };
    },

    /**
     * `wait` **不经过驱动**（方案硬约束 5）：等待是 hub 的事，阻塞返回。
     * 留着这个分支只是为了让"旧调用方直接 run('wait')"不会崩，且能被取消。
     */
    async wait(args, ctx) {
      const sec = Math.max(0, Math.min(30, Number(args?.sec ?? args?.n) || 1));
      const ms = Math.min(sec * 1000, ctx.timeoutMs ?? DEFAULT_TIMEOUTS.wait, 30000);
      if (!await sleepCancellable(ms, ctx.aborted)) return cancelled('等待被取消');
      return { ok: true, detail: `等了 ${(ms / 1000).toFixed(1)} 秒` };
    },

    /**
     * **打开背包**（2×2 手搓格就在这里面）。
     *
     * 合成链的第一步。`open_inventory` 是 mod 的 handler（`OpenInventoryHandler`），
     * 它内部按 `inventory` 键 —— 和玩家自己按 E 完全一样。
     */
    async open_inventory() {
      send('open_inventory', {});
      /** 界面是服务端同步出来的，得等一下；太快发点击会落到"没有界面"上 */
      await sleep(420);
      return { ok: true, detail: '打开了背包' };
    },

    /** 关掉当前界面（等价于玩家按 E / Esc）。合完不收口会让下一次点击落到错误的槽上。 */
    async close_screen() {
      send('close_screen', {});
      await sleep(240);
      return { ok: true, detail: '关掉了界面' };
    },

    /**
     * **点某个槽位**（走 `ClickSlotC2SPacket`，不依赖鼠标位置）。
     *
     * 这是合成的执行端。参数见 mod 的 `InventoryClickHandler`：
     * - `slot`：槽号（玩家背包界面：0=合成结果、1~4=2×2 格、9~35=主背包、36~44=快捷栏；
     *   工作台界面：0=结果、1~9=3×3 格、10~36=背包）
     * - `button`：`left`/`right`（默认 left）
     * - `action`：`pickup`（拿起/放下，默认）/`quick_move`（shift 点，整摞挪走）/
     *   `swap`/`throw`/`quick_craft`/`pickup_all`
     *
     * 🔴 **它只保证"包发出去了"，不保证"物品真的动了"** ——
     * 合成这类链要每步之后用背包真值确认（见 `skills.craft`）。
     */
    async inventory_click(args, ctx) {
      const slot = Number(args?.slot);
      if (!Number.isInteger(slot) || slot < 0 || slot > 90) {
        return { ok: false, reason: 'bad_args', detail: 'inventory_click 要 slot（0~90 的整数）' };
      }
      const body = { slot };
      if (args?.button != null) {
        /**
         * 🔴 **`button` 必须是数字 0/1**（mod 里是 `getAsInt()`，传 `"right"` 会
         * `NumberFormatException: For input string: "right"`，整条命令在客户端就炸了，
         * 而 JS 侧什么都看不出来 —— 2026-12-05 第一次跑合成就是这么"全绿但物品没动"）。
         * 这里允许写 `left/right` 是为了人看着方便，转成 0/1 再发。
         */
        const b = args.button;
        const n = b === 'right' || b === 1 ? 1 : (b === 'left' || b === 0 ? 0 : Number(b));
        if (!Number.isInteger(n) || (n !== 0 && n !== 1)) {
          return { ok: false, reason: 'bad_args', detail: 'button 只能是 0（左）/1（右），或者 left/right' };
        }
        body.button = n;
      }
      if (args?.action) body.action = String(args.action);
      send('inventory_click', body);
      if (!await sleepCancellable(Number(args?.settleMs) || 180, ctx.aborted)) return cancelled('点格子被取消');
      return {
        ok: true,
        detail: `点了槽 ${slot}${body.action ? `（${body.action}）` : ''}${body.button ? ` · ${body.button}` : ''}`,
      };
    },

    /** 只"指到"某个槽（不点）—— 悬停高亮用，调试/演示时能看见现在指着哪。 */
    async hover_slot(args) {
      const slot = Number(args?.slot);
      if (!Number.isInteger(slot) || slot < 0 || slot > 90) {
        return { ok: false, reason: 'bad_args', detail: 'hover_slot 要 slot（0~90）' };
      }
      send('hover_slot', { slot });
      await sleep(80);
      return { ok: true, detail: `指到槽 ${slot}` };
    },

    async say(args) {
      const text = String(args?.text ?? '').trim();
      if (!text) return { ok: false, reason: 'bad_args', detail: 'say 要 text' };
      const msg = text.slice(0, 250);
      send('send_chat', { message: msg });
      await sleep(150);
      return { ok: true, detail: `说「${msg}」` };
    },

    async stop() {
      releaseAll();
      await sleep(80);
      return { ok: true, detail: '全松手了' };
    },

    /**
     * 死亡界面上的重生。
     *
     * **不是感知**：它只是把 `tab`（焦点移到第一个按钮）和 `enter` 按一遍。
     * 由谁触发？模型**从画面里认出 "You Died"** 才会调它 —— 这个动作本身
     * 不读任何数据，只在知道自己在死亡界面时才该被调用。
     *
     * ⚠️ **只许 tab 一次**：再按一次就落到「回标题画面」= 退出世界。
     */
    async respawn(args, ctx) {
      pressKey('tab');
      if (!await sleepCancellable(320, ctx.aborted)) return cancelled('重生按键被取消');
      pressKey('enter');
      await sleep(400);
      return { ok: true, detail: '按了 tab+enter（重生按钮）' };
    },
  };

  const driver = {
    id: 'mcctp',
    /**
     * **只有 input**。没有 world / screen ——
     * 目录里 `requires: ["world"]` 的动作（come / follow / goto / mine）会被自动隐藏。
     */
    capabilities: ['input'],

    get connected() { return open; },
    get url() { return url; },
    get injected() { return injected; },
    get logs() { return log.slice(); },

    /**
     * **本体感觉**：只回答"我把头转到了哪"，**不含任何世界信息**。
     *
     * 这是唯一一个不是"看截图"得来的量，来源是**我们自己发出去的 `look/face/aim`**。
     * 用途只有一个：画辅助线时让地平线跟着视角走（`drawRuler`）。
     * 🔴 别拿它当位置/朝向真值去算世界坐标 —— 它没有原点（进世界时是 0），
     * 而且玩家被 tp / 被击退 / 上坐骑时它不知道。
     */
    pose() { return getPose(); },

    async init() {
      if (disposed) throw new Error('driver 已 dispose');
      await connect();
      return { url };
    },

    list() {
      return SUPPORTED_ACTIONS.slice();
    },

    /**
     * 状态 = **只有"连上没有"**。
     *
     * 没有位置、没有血、没有附近实体 —— 一条都没有。要看它什么处境，看截图。
     */
    async status() {
      if (!open) {
        try { await connect(); } catch (e) { return { ok: false, error: e?.message ?? String(e) }; }
      }
      return {
        ok: true,
        connected: true,
        driver: 'mcctp',
        note: '纯视觉：这个驱动不读世界状态（要看处境请看图）',
      };
    },

    async run(actionId, args = {}, ctx = {}) {
      const t0 = Date.now();
      const timeoutMs = Number(ctx.timeoutMs) || DEFAULT_TIMEOUTS[actionId] || 20000;
      const done = (res) => ({ ...res, elapsedMs: Date.now() - t0 });

      if (paused) return done({ ok: false, reason: 'paused', detail: '队列被暂停了' });
      /**
       * 🔴 **dry-run 在这里就是终点：一个包都不发。**
       *
       * 这条以前没有，靠的是"上层不会在 dry-run 时调进来"这个假设 —— 而那个假设是错的：
       * 队列在 safety 的 `simulate` 模式下是**放行**的（`allowed:true, mode:'simulate'`），
       * 于是 `--live` 少写一个 `--allow` 的时候，safety 以为在演练、驱动却真的按了下去。
       * 那是"没有安全闸 + 真手"的最坏组合。
       *
       * 所以判据放在驱动里：**只有 `ctx.dryRun === true` 才算演练**，不看 safety 的心情。
       */
      if (ctx.dryRun === true) {
        return done({
          ok: true,
          simulated: true,
          dryRun: true,
          detail: `dry-run：没有真的发 ${actionId}（一个包都没发）`,
        });
      }
      if (!SUPPORTED_ACTIONS.includes(actionId)) {
        return done({
          ok: false, reason: 'unsupported',
          detail: `mcctp 驱动不支持 ${actionId}（支持：${SUPPORTED_ACTIONS.join('/')}）`,
        });
      }
      if (!open) {
        try {
          await connect();
        } catch (e) {
          return done({ ok: false, reason: 'disconnected', detail: e?.message ?? String(e) });
        }
      }
      // 每个动作一个干净的取消信号（上一次 cancel 留下的不该毒化这一次）
      const self = new AbortController();
      active.add(self);
      const callCtx = {
        ...ctx,
        timeoutMs,
        /** 两个信号是"或"：队列给的（按动作）+ 驱动自己的（cancel 调用） */
        aborted: () => !!(ctx.signal?.aborted || self.signal.aborted || disposed),
      };
      try {
        const res = await ACTIONS[actionId](args, callCtx);
        return done(res);
      } catch (e) {
        /**
         * ⚠️ **`say` 失败不许 releaseAll**（§14.9 第 2 条）。
         *
         * 通用 catch 里松手是给"走到一半炸了"用的。但 say 是在**动作还在跑**的时候
         * 直发的（不打断动作），它一失败就 releaseAll，等于把正在走的那个动作按停 ——
         * 表现是"它说了句话，人就不动了"。
         */
        if (!NO_RELEASE.has(actionId)) releaseAll();
        return done({ ok: false, reason: 'failed', detail: e?.message ?? String(e) });
      } finally {
        active.delete(self);
      }
    },

    /**
     * 取消**当前**动作。
     *
     * 两个通道都要走：① abort 所有在跑的 signal（驱动每个循环 ≤80ms 查一次），
     * ② releaseAll（把按住的方向键真的松开）。只做 ② 的话，
     * 循环里那些 `sleep` 还会继续 —— 那正是"stop 停不下 dig"的根因。
     */
    cancel() {
      for (const c of active) { try { c.abort('cancel'); } catch { /* 已 abort */ } }
      releaseAll();
    },
    pause() { paused = true; releaseAll(); },
    resume() { paused = false; },

    async dispose() {
      if (disposed) return;
      disposed = true;
      releaseAll();
      try { ws?.close(); } catch { /* 已经关了 */ }
      ws = null;
      open = false;
    },
  };

  return driver;
}
