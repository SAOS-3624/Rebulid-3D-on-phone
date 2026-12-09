#!/usr/bin/env node
/**
 * child.mjs — mineflayer sidecar 子进程。
 *
 * ## 为什么必须是独立进程
 *
 * mineflayer 会拖进 prismarine-* / minecraft-data 一整串包。主包铁律是零运行时
 * JS 依赖、只 import node:*，所以它只能待在这个独立包里；主包只 spawn 本文件，
 * 用 stdio 的一行一个 JSON 说话。这样 mineflayer 装不上、崩了、卡住，都不会把
 * 主包拖下水。
 *
 * ## 为什么所有动作都是 async 且自带“完成判定”
 *
 * `run` 不是“发出指令就回 ok”。follow 每 250ms 量一次距离，come/goto 等到真的
 * 到了才返回。否则上层会以为人已经跟着走了，实际原地没动。
 *
 * ## 为什么 cancel 要立刻 stop + 松键
 *
 * mineflayer 的 pathfinder 底层是在按 W/空格。只把 Promise 置为 cancelled 而不
 * 停寻路，键还按着，游戏里的人会一直往前跑。所以 cancel 的路径上**同步**做
 * `pathfinder.stop()`、`clearControlStates()`，再回包。
 */

import process from 'node:process';
import readline from 'node:readline';

const PROTOCOL_VERSION = 1;
const DEFAULT_RUN_TIMEOUT_MS = 120000;
/** 停动作时要松开的键。clearControlStates 已经覆盖，但显式再松一遍更保险。 */
const CONTROL_KEYS = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak', 'attack', 'use'];

let mineflayer = null;
let mineflayerLoading = null;
let bot = null;
let connected = false;
let paused = false;
let disposing = false;
let activeState = null;
/** mineflayer-pathfinder 的导出（{ pathfinder, Movements, goals }）；装不上就是 null。 */
let pathfinderApi = null;
/** 每次 connect 后异步初始化寻路；run 前会 await 它。 */
let pathfinderReady = Promise.resolve(null);

// ---------------------------------------------------------------- 输出

function send(obj) {
  try {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  } catch {
    // 父进程已经关了管道：再写也没意义，静默即可。
  }
}

/** dispose 用：等这一行真的写出去再退出，避免父进程收不到最后一个回包。 */
function sendAndFlush(obj) {
  return new Promise((resolve) => {
    try {
      process.stdout.write(`${JSON.stringify(obj)}\n`, () => resolve());
    } catch {
      resolve();
    }
  });
}

function log(level, msg) {
  send({ event: 'log', level, msg: String(msg) });
}

/**
 * mineflayer / prismarine 里偶尔会有 console.log。stdout 是协议通道，必须只有
 * JSON 行，所以把 console 全接到 log 事件上；否则父进程会收到一行坏 JSON。
 */
function formatConsoleArg(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack || value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

for (const [method, level] of [
  ['log', 'info'],
  ['info', 'info'],
  ['debug', 'info'],
  ['warn', 'warn'],
  ['error', 'error'],
]) {
  console[method] = (...args) => {
    try { log(level, args.map(formatConsoleArg).join(' ')); } catch { /* ignore */ }
  };
}

function replyOk(id, extra = {}) {
  send({ id, ok: true, ...extra });
}

function replyError(id, error, extra = {}) {
  send({ id, ok: false, error: String(error), ...extra });
}

// ---------------------------------------------------------------- mineflayer 加载

function loadMineflayer() {
  if (mineflayer) return Promise.resolve(mineflayer);
  if (!mineflayerLoading) {
    mineflayerLoading = import('mineflayer').then(
      (m) => {
        mineflayer = m;
        return m;
      },
      (e) => {
        mineflayerLoading = null;
        throw new Error(
          `mineflayer 没装上：${e?.message || e}（在 drivers/mineflayer 下跑 npm i）`,
        );
      },
    );
  }
  return mineflayerLoading;
}

// ---------------------------------------------------------------- 移动/寻路

function stopMovement() {
  try {
    bot?.pathfinder?.stop?.();
    bot?.pathfinder?.setGoal?.(null);
  } catch {
    // pathfinder 没装或 bot 已经没了：没有可停的，忽略。
  }
  try {
    bot?.clearControlStates?.();
  } catch {
    /* 同上 */
  }
  for (const key of CONTROL_KEYS) {
    try {
      bot?.setControlState?.(key, false);
    } catch {
      /* 同上 */
    }
  }
}

async function setupPathfinder(botInstance) {
  try {
    const mod = await import('mineflayer-pathfinder');
    // ⚠️ 这个包是 CJS：顶层有 `pathfinder`/`Movements`，但 **`goals` 只在 default 上**。
    // 只取顶层会让 ensurePathfinder 误判成"没装"（踩过：明明 npm i 过，goto 还是报缺包）。
    const api = {
      pathfinder: mod.pathfinder ?? mod.default?.pathfinder,
      Movements: mod.Movements ?? mod.default?.Movements,
      goals: mod.goals ?? mod.default?.goals,
    };
    if (!api.pathfinder || !api.Movements || !api.goals) {
      throw new Error(`mineflayer-pathfinder 导出不全（pathfinder=${!!api.pathfinder} Movements=${!!api.Movements} goals=${!!api.goals}）`);
    }
    botInstance.loadPlugin(api.pathfinder);

    // ⚠️ pathfinder 2.x 的签名是 `new Movements(bot)`（自己从 bot.registry 取数据）；
    // 1.x 才是 `new Movements(mcData, bot)`。传错了会在构造函数里读 undefined.blocksByName。
    // 这里先按 2.x 调，失败再退回 1.x。
    let movements;
    try {
      movements = new api.Movements(botInstance);
    } catch (e) {
      let mcData = botInstance.registry;
      if (!mcData) {
        const mcDataMod = await import('minecraft-data');
        mcData = typeof mcDataMod.default === 'function' ? mcDataMod.default(botInstance.version) : mcDataMod;
      }
      movements = new api.Movements(mcData, botInstance);
    }
    botInstance.pathfinder.setMovements(movements);
    pathfinderApi = api;
    log('info', `寻路就绪（mineflayer-pathfinder），版本 ${botInstance.version}`);
    return api;
  } catch (e) {
    pathfinderApi = null;
    log('warn', `寻路不可用：${e?.message || e}（follow/come/goto 会失败，say/stop 不受影响）`);
    return null;
  }
}

async function ensurePathfinder() {
  const b = bot;
  if (!b) throw new Error('还没连上服务器');
  await pathfinderReady;
  if (b !== bot) throw new Error('连接已切换，动作作废');
  if (!pathfinderApi?.goals || !b.pathfinder) {
    throw new Error('寻路不可用：需要 mineflayer-pathfinder（在 drivers/mineflayer 下跑 npm i）');
  }
  return pathfinderApi.goals;
}

// ---------------------------------------------------------------- 运行状态

class AbortError extends Error {
  constructor(reason) {
    super(`aborted:${reason}`);
    this.name = 'AbortError';
    this.code = `ABORT_${reason}`;
  }
}

const rawSleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * 一次 `run` 的状态：取消、暂停、超时都在这里收口。
 * 暂停/取消都必须能叫醒正在 sleep 的循环，否则 cancel 后 100ms 内回不了包。
 */
function createRunState(timeoutMs) {
  let cancelled = false;
  let reason = null;
  let detail = null;
  let timer = null;
  let abortedResolve;
  const aborted = new Promise((r) => { abortedResolve = r; });
  const listeners = { abort: new Set(), pause: new Set() };

  const state = {
    aborted,
    get cancelled() { return cancelled; },
    get reason() { return reason; },
    get detail() { return detail; },
    get paused() { return paused; },

    on(evt, fn) {
      listeners[evt].add(fn);
      return () => listeners[evt].delete(fn);
    },

    /** 只触发一次；重复 cancel 不重复停动作/回包。 */
    abort(r, d = null) {
      if (cancelled) return;
      cancelled = true;
      reason = r;
      detail = d;
      if (timer) { clearTimeout(timer); timer = null; }
      stopMovement();
      for (const fn of [...listeners.abort]) {
        try { fn(); } catch { /* 监听器自己炸了不影响主流程 */ }
      }
      abortedResolve(r);
    },

    notePause() {
      for (const fn of [...listeners.pause]) {
        try { fn(); } catch { /* 同上 */ }
      }
    },

    /** 可被 abort 打断、且暂停期间不走表的等待。 */
    async sleep(ms) {
      let remaining = Math.max(0, ms);
      while (remaining > 0 && !cancelled) {
        if (paused) {
          await rawSleep(25);
          continue; // 暂停的时间不算进等待，resume 后接着等剩余部分
        }
        const step = Math.min(50, remaining);
        await rawSleep(step);
        if (!paused) remaining -= step;
      }
      if (cancelled) throw new AbortError(reason);
    },

    async waitResumed() {
      while (paused && !cancelled) await rawSleep(25);
      if (cancelled) throw new AbortError(reason);
    },

    /**
     * 跑一次 pathfinder.goto，但可以被 abort / pause 打断。
     * 打断时**先** stopMovement（松开按键）再 reject，保证不会带着 W 继续跑。
     */
    path(goal) {
      if (cancelled) return Promise.reject(new AbortError(reason));
      if (!bot?.pathfinder) return Promise.reject(new Error('寻路未就绪'));
      return new Promise((resolve, reject) => {
        let settled = false;
        let offAbort = () => {};
        let offPause = () => {};
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          offAbort();
          offPause();
          fn(value);
        };
        offAbort = state.on('abort', () => {
          stopMovement();
          finish(reject, new AbortError(reason));
        });
        offPause = state.on('pause', () => {
          stopMovement();
          const e = new AbortError('paused');
          e.name = 'PauseError';
          finish(reject, e);
        });
        Promise.resolve()
          .then(() => bot.pathfinder.goto(goal))
          .then(
            (v) => finish(resolve, v),
            (e) => finish(reject, e),
          );
      });
    },

    finish() {
      if (timer) { clearTimeout(timer); timer = null; }
      listeners.abort.clear();
      listeners.pause.clear();
    },
  };

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    // 子进程自己也判超时：即使父进程没发 cancel，也不会永远挂着一个动作。
    timer = setTimeout(() => state.abort('timeout'), timeoutMs);
  }
  return state;
}

// ---------------------------------------------------------------- 世界查询

function botPosition() {
  const p = bot?.entity?.position;
  if (!p) return null;
  return { x: p.x, y: p.y, z: p.z };
}

function nearestPlayer() {
  if (!bot?.entity?.position || !bot.players) return null;
  let best = null;
  for (const player of Object.values(bot.players)) {
    if (!player || player.username === bot.username) continue;
    const pos = player.entity?.position;
    if (!pos) continue;
    const distance = bot.entity.position.distanceTo(pos);
    if (!best || distance < best.distance) best = { name: player.username, entity: player.entity, distance };
  }
  return best;
}

const DEG = 180 / Math.PI;
const RAD = Math.PI / 180;

/** yaw（弧度）→ 八方向中文。**只用来给模型看**，不用来做判定。 */
function facingName(yawRad) {
  // MC：yaw 0 = 南(+Z)，随 yaw 增大顺时针转（南→西→北→东）
  const deg = ((yawRad * DEG) % 360 + 360) % 360;
  const names = ['南', '西南', '西', '西北', '北', '东北', '东', '东南'];
  return names[Math.round(deg / 45) % 8];
}

/**
 * 准星指着什么方块。
 *
 * ⚠️ **不用 `bot.blockAtCursor()`**：实测在这套环境里恒返回 null（它依赖 `entity.height`
 * 等几处内部状态，版本之间不一样）。改成自己沿视线采样，行为可预期。
 *
 * 返回 **null 也算有效信息**（对着空气 / 太远），调用方不要当错误。
 */
/**
 * 沿视线找第一个不是空气的方块，返回 **Block 实例**（`bot.dig` 要的就是它）。
 *
 * ⚠️ **不用 `bot.blockAtCursor()`**：实测在这套环境里恒返回 null。
 * ⚠️ **坐标必须一路用 `.offset()`**（Vec3 实例）：传普通 `{x,y,z}` 会让
 * `bot.blockAt()` 内部抛 `pos.floored is not a function`，异常被 catch 吞掉之后
 * 表现就是"准星永远是 null"，查了很久。
 */
function raycastBlock(maxDist = 5, step = 0.25) {
  const ent = bot?.entity;
  if (!ent?.position) return null;
  try {
    const rawH = Number.isFinite(ent.height) && ent.height > 0 ? ent.height : 1.8;
    // 玩家碰撞箱 1.8，眼睛在 1.62 ≈ 0.9×高度
    const eye = ent.position.offset(0, rawH * 0.9, 0);
    const cp = Math.cos(ent.pitch);
    // MC 的视线向量：pitch 正 = 向下，所以 y 是 -sin(pitch)
    const dir = {
      x: -Math.sin(ent.yaw) * cp,
      y: -Math.sin(ent.pitch),
      z: Math.cos(ent.yaw) * cp,
    };
    for (let d = step; d <= maxDist + 1e-6; d += step) {
      const p = eye.offset(dir.x * d, dir.y * d, dir.z * d);
      const b = bot.blockAt(p);
      if (!b) continue;
      if (b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air') continue;
      return { block: b, dist: Math.round(d * 10) / 10 };
    }
    return null;
  } catch {
    return null;
  }
}

/** 准星指着什么（**给模型看**的版本，只要名字和位置）。null = 对着空气。 */
function cursorBlock(maxDist = 5) {
  const hit = raycastBlock(maxDist);
  if (!hit) return null;
  const b = hit.block;
  return { name: b.name, x: b.position.x, y: b.position.y, z: b.position.z, dist: hit.dist };
}

/** 身边最近的几个实体（怪 / 玩家 / 掉落物分开数）。
 *
 * 每个都带 `bearing`：**相对玩家朝向的角度**（-180~180，正 = 在右手边）。
 * 没有这个数，模型知道"3 格外有个东西"却不知道该往哪转 —— 只能瞎试。
 */
function nearbyEntities(radius = 12, limit = 6) {
  const out = [];
  try {
    const self = bot?.entity?.position;
    const yaw = bot?.entity?.yaw ?? 0;
    if (!self) return out;
    for (const e of Object.values(bot.entities ?? {})) {
      if (!e || e === bot.entity) continue;
      if (e.type === 'object' || e.type === 'orb') continue;
      const pos = e.position;
      if (!pos) continue;
      const dx = pos.x - self.x;
      const dz = pos.z - self.z;
      const d = Math.hypot(dx, dz);
      if (d > radius) continue;
      // MC 的方位角约定：0 = 南(+Z)，顺时针增加；atan2(-dx, dz) 正好是这个口径
      const worldDeg = Math.atan2(-dx, dz) * DEG;
      const rel = Math.round(norm180(worldDeg - yaw * DEG));
      out.push({
        kind: e.type === 'player' ? 'player' : (e.type === 'mob' ? 'mob' : e.type),
        name: e.username ?? e.name ?? e.displayName ?? '?',
        distance: Math.round(d * 10) / 10,
        bearing: rel,
        dx: Math.round(dx * 10) / 10,
        dz: Math.round(dz * 10) / 10,
      });
    }
    out.sort((a, b) => a.distance - b.distance);
  } catch {
    /* 断线竞态 */
  }
  return out.slice(0, limit);
}

/**
 * 俯视小地图 —— **从协议数据自己画的，不抓屏幕**。
 *
 * ## 为什么要有这个（而不是只靠截图）
 *
 * 截图抓的是**玩家屏幕**。但 AI 是独立玩家，它站在别处 —— 抓玩家的屏幕，
 * 等于让 AI 看别人的视角，还会被"游戏没在前台"卡死。
 *
 * 这张图是**以 bot 为中心、跟着它的朝向转**的：地图的"上"永远是它面朝的方向，
 * 所以"前面有没有墙"直接看第一行，不用换算角度。
 *
 * ## 字符含义
 *
 * | 字符 | 意思 |
 * |---|---|
 * | `@`  | 你（中心） |
 * | `#`  | 比你高 ≥2 格：**过不去** |
 * | `+`  | 比你高 1 格：能跳上去 |
 * | `.`  | 和脚一样高：平地 |
 * | `,`  | 比你低：坑 / 下坡 |
 * | `~`  | 水 |
 * | ` `  | 悬空（脚下没方块，会掉） |
 * | `?`  | 读不到（区块没加载） |
 *
 * ## 为什么给字符而不是给图
 *
 * 一行 17 个字符，17 行 ≈ 300 字节。换成 PNG 要 20KB 起 + 一次编码。
 * 而且"前面第三格是墙"这种事，模型读字符比读像素准。
 */
/** 最近收到的聊天/系统消息。**倒序**，最新的在前。 */
const recentChat = [];
const CHAT_KEEP = 12;
/** 收到过多少条聊天。用来分辨"没有消息"和"监听没挂上"。 */
let chatSeen = 0;
/** 监听到底挂上没有。false = handleConnect 在执行到挂载之前就返回了。 */
let chatHook = false;

/**
 * 收集聊天 —— 这是 bot 的"耳朵"。
 *
 * 为什么要它：bot 执行 `/命令` 之后，成功还是"没有权限"**只在聊天里**。
 * 没有这一条，AI 发完命令就是睁眼瞎，永远不知道有没有生效。
 */
function pushChat(kind, text) {
  const t = String(text ?? '').trim();
  if (!t) return;
  const last = recentChat[0];
  if (last && last.text === t && Date.now() - last.at < 800) return; // 同一条别记两遍
  recentChat.unshift({ kind, text: t.slice(0, 200), at: Date.now() });
  if (recentChat.length > CHAT_KEEP) recentChat.length = CHAT_KEEP;
}

/** 把 MC 的聊天组件拍平成一行文字（1.19+ 是 NBT 组件，不是字符串）。 */
function flattenChat(msg) {
  try {
    if (typeof msg === 'string') return msg;
    // mineflayer 会同时给 toString() 和 json 版
    const s = msg?.toString?.();
    if (s && s !== '[object Object]') return s;
    return JSON.stringify(msg?.json ?? msg ?? '');
  } catch {
    return '';
  }
}

function topDownMap(radius = 8) {
  const ent = bot?.entity;
  if (!ent?.position) return null;
  const p = ent.position;
  const yaw = ent.yaw;
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  const size = radius * 2 + 1;
  const grid = Array.from({ length: size }, () => new Array(size).fill(' '));

  for (let dz = -radius; dz <= radius; dz += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      // 世界 (dx,dz) → 屏幕 (sx 向右, sy 向前)。forward=(-sin,cos)、right=(-cos,-sin)
      const sx = Math.round(-dx * cos - dz * sin);
      const sy = Math.round(dx * sin - dz * cos);
      if (Math.abs(sx) > radius || Math.abs(sy) > radius) continue;

      let ch = ' ';
      for (let dy = 3; dy >= -8; dy -= 1) {
        const b = bot.blockAt(p.offset(dx, dy, dz));
        if (!b) { ch = '?'; break; }
        const n = b.name;
        if (n === 'air' || n === 'cave_air' || n === 'void_air') continue;
        if (n === 'water' || n === 'flowing_water') { ch = '~'; break; }
        if (dy >= 2) ch = '#';
        else if (dy === 1) ch = '+';
        else if (dy === 0) ch = '.';
        else ch = ',';
        break;
      }
      grid[radius + sy][radius + sx] = ch;
    }
  }
  grid[radius][radius] = '@';
  return grid.map((r) => r.join(''));
}

function statusPayload() {
  const inv = {};
  try {
    for (const item of bot?.inventory?.items?.() ?? []) {
      inv[item.name] = (inv[item.name] ?? 0) + item.count;
    }
  } catch {
    // 刚 spawn / 已断线时 inventory 可能还没准备好。
  }
  const players = [];
  try {
    for (const player of Object.values(bot?.players ?? {})) {
      if (!player || player.username === bot?.username) continue;
      const pos = player.entity?.position;
      if (!pos) continue;
      players.push({
        name: player.username,
        distance: Math.round(bot.entity.position.distanceTo(pos) * 10) / 10,
      });
    }
  } catch {
    /* 断线竞态，返回空列表 */
  }
  const pos = botPosition();
  const ent = bot?.entity;
  const r2 = (v) => Math.round(v * 100) / 100;
  return {
    connected,
    position: pos ? { x: r2(pos.x), y: r2(pos.y), z: r2(pos.z) } : null,
    health: typeof bot?.health === 'number' ? bot.health : null,
    food: typeof bot?.food === 'number' ? bot.food : null,
    inventory: inv,
    players,
    // ---- 以下给"AI 看自己"用：没有这些，模型只能瞎猜朝向和处境 ----
    /** 朝向角度（0~360，0=南，顺时针增加 = 右转）。 */
    yaw: ent ? r2(((ent.yaw * DEG) % 360 + 360) % 360) : null,
    /** 俯仰角，**正 = 向下看**（MC 原生约定）。 */
    pitch: ent ? r2(ent.pitch * DEG) : null,
    facing: ent ? facingName(ent.yaw) : null,
    onGround: ent ? !!ent.onGround : null,
    inWater: ent ? !!ent.inWater : null,
    /** 准星对着的方块（5 格内），null = 对着空气。 */
    cursor: cursorBlock(5),
    /** 12 格内最近的实体。 */
    nearby: nearbyEntities(12, 6),
    /** 最近 6 条聊天（最新在前）。命令成没成，看这里。 */
    chat: recentChat.slice(0, 6),
    /** 调试用：收到过多少条聊天。0 = 监听没挂上或一条都没来。 */
    chatSeen,
    chatHook,
    /** 俯视小地图（跟着朝向转，"上"= 面朝的方向）。读不到就是 null。 */
    map: topDownMap(8),
    gamemode: bot?.game?.gameMode ?? null,
    dimension: bot?.game?.dimension ?? null,
  };
}

// ---------------------------------------------------------------- 五个动作

function doSay(args) {
  const text = String(args?.text ?? '');
  if (!text.trim()) return { ok: false, reason: 'failed', detail: 'say 需要非空 text' };
  if (text.length > 120) return { ok: false, reason: 'failed', detail: 'say 文本超过 120 字' };
  if (!bot || !connected) return { ok: false, reason: 'failed', detail: '还没连上服务器' };
  try {
    bot.chat(text);
    return { ok: true, detail: `说了：${text.slice(0, 60)}` };
  } catch (e) {
    return { ok: false, reason: 'failed', detail: `发消息失败：${e?.message || e}` };
  }
}

async function doStop() {
  stopMovement();
  return { ok: true, detail: '已停寻路并松开所有控制键' };
}

// ---------------------------------------------------------------- 运动原语
//
// 这五个是**给 AI 用的动作语言**，不是 MC 的 API：`turn 60` / `walk 3`。
// 单位只有"度"和"米"，换游戏 / 换小车时只换实现，词不变。
//
// 三条约定（写死在这里，别再各处解释）：
//   turn 正 = 右转（顺时针，从上看）·  look 正 = 抬头
//   walk 正 = 前进 ·  strafe 正 = 右移
//
// 每个动作都**自带完成判定**：turn 读回 yaw 确认真的转了；walk 累计位移，
// 撞墙（800ms 前进 <0.16 格）就提前收工并如实报 blocked —— 不许"发完指令算成功"。

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const r2 = (v) => Math.round(v * 100) / 100;
/** 把角度归一到 -180~180，用来报"实际转了多少"。 */
const norm180 = (d) => ((d % 360) + 540) % 360 - 180;

/**
 * 给 promise 套一个截止时间。
 *
 * ⚠️ 别用 `Promise.race([p, state.sleep(ms)])` 当超时：`state.sleep` 在取消时会 reject，
 * 而 race 已经 settled 之后那个 rejection **没人接** → unhandledRejection 把进程噪音刷满。
 * 这里输掉的那一路只留一个被 clearTimeout 掐掉的 setTimeout，永远不会 reject。
 */
function withDeadline(promise, ms, label) {
  let timer = null;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超过 ${Math.round(ms / 1000)} 秒没完成`)), ms);
  });
  return Promise.race([promise, guard]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function requireBody() {
  if (!bot?.entity) return { ok: false, reason: 'failed', detail: '还没进世界（bot 没有 entity）' };
  return null;
}

async function doTurn(args, state) {
  const raw = Number(args?.deg);
  if (!Number.isFinite(raw)) return { ok: false, reason: 'failed', detail: 'turn 需要数字 deg（度）' };
  const bad = requireBody();
  if (bad) return bad;
  const deg = clamp(raw, -180, 180);

  const before = bot.entity.yaw;
  await state.waitResumed();
  // force=true：不等下一个 tick 的插值，立刻把朝向发出去（不然读回来是旧值）
  await bot.look(before + deg * RAD, bot.entity.pitch, true);
  await state.sleep(60);

  const after = bot.entity.yaw;
  const actual = r2(norm180((after - before) * DEG));
  const yawDeg = r2(((after * DEG) % 360 + 360) % 360);
  // 差 3 度以上就算没转到位（服务端锁视角 / 被传送之类）
  const missed = Math.abs(norm180(actual - deg)) > 3;
  return {
    ok: !missed,
    reason: missed ? 'clamped' : undefined,
    detail: missed
      ? `要转 ${deg}°，实际只转了 ${actual}°（视角被限制或刚被传送）`
      : `转了 ${actual}°（现在朝向 ${yawDeg}° · ${facingName(after)}）`,
    turnedDeg: actual,
    yaw: yawDeg,
    facing: facingName(after),
  };
}

async function doLook(args, state) {
  const raw = Number(args?.deg);
  if (!Number.isFinite(raw)) return { ok: false, reason: 'failed', detail: 'look 需要数字 deg（度，正=抬头）' };
  const bad = requireBody();
  if (bad) return bad;
  // MC 的 pitch 正 = 向下，所以"抬头"是减小 pitch。范围 ±90。
  const target = clamp(bot.entity.pitch - raw * RAD, -Math.PI / 2, Math.PI / 2);
  await state.waitResumed();
  await bot.look(bot.entity.yaw, target, true);
  await state.sleep(60);
  return {
    ok: true,
    detail: `俯仰 ${r2(bot.entity.pitch * DEG)}°（要 ${raw}°，正=抬头）`,
    pitch: r2(bot.entity.pitch * DEG),
  };
}

/**
 * 走 / 平移，**累计位移闭环**。
 *
 * 为什么不用 pathfinder：它要一个目标点，而"往前走 3 米"没有点。
 * 为什么不用"按 695ms 就松"：地形会变，撞墙就白按了。
 * 所以按控制键 + 每 80ms 量一次实际位移，够了才松手。
 */
async function doMove(kind, args, state) {
  const raw = Number(args?.m);
  if (!Number.isFinite(raw) || raw === 0) {
    return { ok: false, reason: 'failed', detail: `${kind} 需要非零数字 m（米，正=前/右）` };
  }
  const bad = requireBody();
  if (bad) return bad;

  const target = Math.min(20, Math.abs(raw));
  const positive = raw > 0;
  const key = kind === 'strafe'
    ? (positive ? 'right' : 'left')
    : (positive ? 'forward' : 'back');
  // 后退在 MC 里有 30% 惩罚；疾跑只对前进有意义
  const speed = kind === 'strafe' ? 4.317 : (positive ? (args?.sprint === false ? 4.317 : 5.612) : 3.4);
  const useSprint = kind === 'walk' && positive && args?.sprint !== false;
  // 给 3 倍余量：被水/上坡拖慢是常态，但也不许无限等
  const maxMs = (target / speed) * 1000 * 3 + 1500;

  const t0 = Date.now();
  let stalledMs = 0;
  const start = bot.entity.position.clone();
  let lastHoriz = 0;
  let blocked = false;

  /** 离起点的**水平**距离：上下坡不算"走远了"，绕路也会老实继续走。 */
  const horizFrom = (p) => Math.hypot(p.x - start.x, p.z - start.z);

  try {
    bot.setControlState(key, true);
    if (useSprint) bot.setControlState('sprint', true);

    while (!state.cancelled) {
      await state.sleep(80);
      const p = bot.entity.position;
      // ⚠️ 这里**不能**用"每帧位移累加"：服务端位置纠正是来回的，一来一回会被算两次
      // （实测累加 3.51 米、直线只有 3.14 米）。按离起点的距离判定才和"走 3 米"对得上。
      const horiz = horizFrom(p);
      const grew = horiz - lastHoriz;
      lastHoriz = horiz;

      if (horiz >= target) break;
      // 800ms 内几乎没动 = 撞墙/被挡。比"等到超时"诚实得多。
      if (grew < 0.02) {
        stalledMs += 80;
        if (stalledMs >= 800) { blocked = true; break; }
      } else {
        stalledMs = 0;
      }
      if (Date.now() - t0 > maxMs) break;
    }
  } finally {
    // 任何退出路径（正常/取消/异常）都必须松手 —— 按住 W 永不松手是这类工具的头号事故
    try { bot?.setControlState?.(key, false); } catch { /* 断线竞态 */ }
    if (useSprint) {
      try { bot?.setControlState?.('sprint', false); } catch { /* 同上 */ }
    }
  }

  const done = r2(horizFrom(bot.entity.position));
  const short = done < target * 0.85;
  if (blocked || short) {
    return {
      ok: false,
      reason: blocked ? 'blocked' : 'short',
      detail: blocked
        ? `被挡住了：离起点 ${done} 米（要 ${target} 米）`
        : `没走够：离起点 ${done} 米（要 ${target} 米）`,
      traveled: done,
      blocked,
    };
  }
  return { ok: true, detail: `走了 ${done} 米（离起点的水平距离）`, traveled: done };
}

async function doJump(args, state) {
  const bad = requireBody();
  if (bad) return bad;
  const n = clamp(Math.round(Number(args?.n ?? 1)) || 1, 1, 10);
  for (let i = 0; i < n; i += 1) {
    await state.waitResumed();
    bot.setControlState('jump', true);
    await state.sleep(140);
    bot.setControlState('jump', false);
    if (i + 1 < n) await state.sleep(260);
  }
  return { ok: true, detail: `跳了 ${n} 下`, onGround: !!bot.entity?.onGround };
}

async function doDig(args, state) {
  const bad = requireBody();
  if (bad) return bad;
  const n = clamp(Math.round(Number(args?.n ?? 1)) || 1, 1, 16);
  let done = 0;
  let lastName = null;
  // 取消/暂停时把挖掘也停掉，否则人卡在"正在挖"的状态里，松了键也还在挖
  const off = state.on('abort', () => { try { bot?.stopDigging?.(); } catch { /* ignore */ } });
  try {
    for (let i = 0; i < n; i += 1) {
      await state.waitResumed();
      const hit = raycastBlock(5);
      const b = hit?.block;
      if (!b || b.name === 'air' || b.name === 'cave_air') break;
      // 挖不动的方块（基岩 / claim 保护）会让 dig 永远不返回 → 每块单独限时
      const budget = Math.max(2000, Math.min(8000, (b.hardness ?? 1) * 5000));
      try {
        await withDeadline(bot.dig(b, true), budget, `挖 ${b.name}`);
        done += 1;
        lastName = b.name;
      } catch (e) {
        if (e?.name === 'AbortError') throw e;
        if (state.cancelled) throw new AbortError(state.reason);
        return {
          ok: done > 0,
          reason: done > 0 ? undefined : 'failed',
          detail: `挖第 ${i + 1} 块（${b.name}）失败：${e?.message || e}`,
          dug: done,
        };
      }
      await state.sleep(120);
    }
  } finally {
    off();
  }
  if (done === 0) {
    return { ok: false, reason: 'nothing', detail: '准星前方 5 格内没有可挖的方块（先抬头或走近）' };
  }
  return { ok: true, detail: `挖了 ${done} 块${lastName ? `（最后一块 ${lastName}）` : ''}`, dug: done };
}

async function doAttack(args, state) {
  const bad = requireBody();
  if (bad) return bad;
  const n = clamp(Math.round(Number(args?.n ?? 1)) || 1, 1, 10);
  let done = 0;
  for (let i = 0; i < n; i += 1) {
    await state.waitResumed();
    const target = bot.nearestEntity((e) => {
      if (!e || e === bot.entity) return false;
      if (e.type !== 'mob' && e.type !== 'player') return false;
      return bot.entity.position.distanceTo(e.position) <= 4;
    });
    if (!target) break;
    // 打之前先转向它，否则会打空（MC 的攻击判定要求朝向在 60° 内）
    try {
      await bot.lookAt(target.position.offset(0, target.height ? target.height * 0.8 : 1.4, 0), true);
    } catch { /* 转不过去也照样打，最多打空 */ }
    bot.attack(target);
    done += 1;
    if (i + 1 < n) await state.sleep(620); // 攻击冷却 0.6s
  }
  if (done === 0) {
    return { ok: false, reason: 'nothing', detail: '4 格内没有可打的生物（先走近）' };
  }
  return { ok: true, detail: `打了 ${done} 下`, hits: done };
}

async function doUse(args, state) {
  const bad = requireBody();
  if (bad) return bad;
  await state.waitResumed();
  bot.activateItem();
  await state.sleep(250);
  bot.deactivateItem();
  return { ok: true, detail: '用了一次手上的东西' };
}

async function doWait(args, state) {
  const sec = clamp(Number(args?.sec ?? 1) || 1, 0, 30);
  await state.sleep(sec * 1000);
  return { ok: true, detail: `等了 ${sec} 秒` };
}

async function doGoto(args, state) {
  const x = Number(args?.x);
  const y = Number(args?.y);
  const z = Number(args?.z);
  if (![x, y, z].every(Number.isFinite)) {
    return { ok: false, reason: 'failed', detail: 'goto 需要数字 x/y/z' };
  }
  const goals = await ensurePathfinder();
  let attempts = 0;

  while (!state.cancelled) {
    await state.waitResumed();
    // 不构造 Vec3，直接算三维距离；到达判定留 1.5 格容差（寻路本身是格子级）。
    const p = bot.entity.position;
    const real = Math.hypot(p.x - x, p.y - y, p.z - z);
    if (Number.isFinite(real) && real <= 1.5) {
      return { ok: true, detail: `到达 (${x}, ${y}, ${z})，误差 ${real.toFixed(1)} 格` };
    }
    try {
      await state.path(new goals.GoalNear(x, y, z, 1));
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      if (e.name === 'PauseError') continue; // 暂停结束会从循环头重新走，不是重做指令
      attempts += 1;
      if (attempts >= 3) {
        return { ok: false, reason: 'failed', detail: `走不到 (${x}, ${y}, ${z})：${e?.message || e}` };
      }
      await state.sleep(600);
    }
  }
  throw new AbortError(state.reason);
}

async function doCome(_args, state) {
  const goals = await ensurePathfinder();
  let attempts = 0;
  let withoutPlayerMs = 0;

  while (!state.cancelled) {
    await state.waitResumed();
    const target = nearestPlayer();
    if (!target) {
      withoutPlayerMs += 500;
      if (withoutPlayerMs >= 15000) {
        return { ok: false, reason: 'failed', detail: '附近没有可跟随的玩家' };
      }
      await state.sleep(500);
      continue;
    }
    if (target.distance <= 2.5) {
      return { ok: true, detail: `到 ${target.name} 身边了（${target.distance.toFixed(1)} 格）` };
    }
    const pos = target.entity.position;
    try {
      await state.path(new goals.GoalNear(pos.x, pos.y, pos.z, 2));
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      if (e.name === 'PauseError') continue;
      attempts += 1;
      if (attempts >= 4) {
        return { ok: false, reason: 'failed', detail: `走不到 ${target.name} 身边：${e?.message || e}` };
      }
      await state.sleep(500);
    }
  }
  throw new AbortError(state.reason);
}

async function doFollow(args, state) {
  const raw = Number(args?.radius);
  const radius = Math.min(8, Math.max(2, Number.isFinite(raw) ? raw : 4));
  const goals = await ensurePathfinder();
  let chase = null;

  while (!state.cancelled) {
    await state.waitResumed();
    const target = nearestPlayer();
    if (!target) {
      // 没人可跟：停下等，不把“没人”当成失败（玩家可能还没进来）。
      stopMovement();
      chase = null;
      await state.sleep(250);
      continue;
    }
    // 每 250ms 重新量距离：这就是“真的跟住”的完成判定，而不是发一次 goto 就完事。
    if (target.distance > radius * 1.5) {
      if (!chase) {
        const goal = goals.GoalFollow
          ? new goals.GoalFollow(target.entity, radius)
          : new goals.GoalNear(
            target.entity.position.x,
            target.entity.position.y,
            target.entity.position.z,
            radius,
          );
        chase = state.path(goal)
          .catch((e) => {
            // 暂停/取消由外层循环处理；这里不能把 AbortError 继续往外抛，
            // 否则这个没人 await 的后台 chase 会变成 unhandledRejection。
            if (e.name === 'AbortError' || e.name === 'PauseError') return;
            log('warn', `follow 寻路失败，稍后重试：${e?.message || e}`);
          })
          .finally(() => { chase = null; });
      }
    } else if (chase && target.distance <= radius) {
      // 已经进圈：主动停，避免贴脸来回抖。
      stopMovement();
      chase = null;
    }
    await state.sleep(250);
  }
  throw new AbortError(state.reason);
}

// ---------------------------------------------------------------- 执行器原语（T4）
//
// 为什么不是"让 pathfinder 自己走"：`doGoto` 用 `GoalNear(x,y,z,1)` + 1.5 格容差，
// 而且**它会自己重新规划** —— pathfinder 可能走一条跟我们规划的不一样的路（比如自己去
// 挖墙）。对"验证我们自己的规划"是致命的。所以这三个动作是**逐点/逐块**的，
// 失败必须**可见**（返回 ok:false + 停在哪），不能悄悄绕过去。
//
// 🔴 上游 pathfinder 2.4.5 有已知坑：放置被拒（equip 失败/位置被占）会**卡死**。
// 所以每个动作都带 deadline，失败由上层重试 1 次、之后把这一格拉黑。

/** [x,y,z] → Vec3（不 import vec3：Vec3 的构造函数就在 bot.entity.position 上） */
function v3(p) {
  const C = bot.entity.position.constructor;
  return new C(Number(p[0]), Number(p[1]), Number(p[2]));
}

async function doFollowPath(args, state) {
  const bad = requireBody();
  if (bad) return bad;
  const pts = Array.isArray(args?.points) ? args.points : [];
  if (!pts.length) return { ok: false, reason: 'empty', detail: 'points 为空' };
  const tol = clamp(Number(args?.tol ?? 0.4) || 0.4, 0.2, 1.5);
  const budget = Math.max(3000, Math.min(60000, Number(args?.timeoutMs ?? 20000)));
  const goals = await ensurePathfinder();
  let i = 0;
  try {
    for (; i < pts.length; i += 1) {
      await state.waitResumed();
      const [x, y, z] = pts[i];
      await withDeadline(
        bot.pathfinder.goto(new goals.GoalNear(Math.floor(x), Math.floor(y), Math.floor(z), tol)),
        budget,
        `走到第 ${i + 1}/${pts.length} 个点`,
      );
    }
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    if (state.cancelled) throw new AbortError(state.reason);
    return { ok: false, reason: 'stuck', at: i, detail: `第 ${i + 1}/${pts.length} 点走不到：${e?.message || e}` };
  }
  return { ok: true, at: pts.length, detail: `沿 ${pts.length} 个点走完` };
}

async function doDigAt(args, state) {
  const bad = requireBody();
  if (bad) return bad;
  const p = args?.pos;
  if (!Array.isArray(p) || p.length < 3) return { ok: false, reason: 'bad-args', detail: '需要 pos:[x,y,z]' };
  const b = bot.blockAt(v3(p));
  if (!b) return { ok: false, reason: 'off-world', detail: `世界没有 ${p.join(',')}` };
  if (b.name === 'air' || b.name === 'cave_air') return { ok: false, reason: 'air', detail: `${p.join(',')} 已经是空气` };
  const budget = Math.max(1500, Math.min(15000, (b.hardness ?? 1.5) * 4000));
  const off = state.on('abort', () => { try { bot?.stopDigging?.(); } catch { /* ignore */ } });
  try {
    await state.waitResumed();
    // 🔴 `bot.dig` 用的是**手里那把**（heldItem），不会自己换工具。
    //    不给它换的话，空手挖石头 7.5 s > deadline ⇒ 每次都超时（真服第一次跑就是这个）。
    const want = args?.item ? [String(args.item)] : [];
    const pool = [...want, 'netherite_pickaxe', 'diamond_pickaxe', 'iron_pickaxe', 'stone_pickaxe', 'wooden_pickaxe'];
    const held = bot.heldItem?.name;
    if (!held || (want.length && held !== want[0])) {
      const pick = pool
        .map((n) => bot.inventory.items().find((it) => it.name === n))
        .find(Boolean);
      if (pick) { try { await withDeadline(bot.equip(pick, 'hand'), 3000, '换工具'); } catch { /* 换不上就空手试 */ } }
    }
    // 先走过去/抬头对准：`bot.dig` 只挖视线 4.5 格内的方块（工具够不到就永远不返回）
    const eye = bot.entity.position.offset(0, 1.62, 0);
    if (b.position.distanceTo(eye) > 4.4) {
      return { ok: false, reason: 'too-far', detail: `${p.join(',')} 离身体 ${b.position.distanceTo(eye).toFixed(1)} 格，够不着` };
    }
    await withDeadline(bot.dig(b, true), budget, `挖 ${p.join(',')}`);
    return { ok: true, detail: `挖掉了 ${b.name} @ ${p.join(',')}` };
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    if (state.cancelled) throw new AbortError(state.reason);
    return { ok: false, reason: 'timeout', detail: `挖 ${p.join(',')} 失败：${e?.message || e}` };
  } finally {
    off();
  }
}

async function doPlaceAt(args, state) {
  const bad = requireBody();
  if (bad) return bad;
  const p = args?.pos;
  if (!Array.isArray(p) || p.length < 3) return { ok: false, reason: 'bad-args', detail: '需要 pos:[x,y,z]' };
  const target = v3(p);
  const here = bot.blockAt(target);
  if (!here) return { ok: false, reason: 'off-world', detail: `世界没有 ${p.join(',')}` };
  if (here.name !== 'air' && here.name !== 'cave_air') {
    return { ok: false, reason: 'occupied', detail: `${p.join(',')} 已经是 ${here.name}` };
  }
  if (args?.item) {
    const item = bot.inventory.items().find((it) => it.name === String(args.item));
    if (!item) return { ok: false, reason: 'no-item', detail: `背包里没有 ${args.item}` };
    try { await withDeadline(bot.equip(item, 'hand'), 3000, '换手'); } catch { /* 换不上就用手上这把试 */ }
  }
  // 找一面"贴着它的实心方块"当参照（MC 只能贴着已有的面放）
  const dirs = [[0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];
  for (const [dx, dy, dz] of dirs) {
    const ref = bot.blockAt(target.offset(dx, dy, dz));
    if (!ref || ref.name === 'air' || ref.name === 'cave_air') continue;
    const face = v3([-dx, -dy, -dz]);
    try {
      await withDeadline(bot.placeBlock(ref, face), 4000, '放块');
      return { ok: true, detail: `放在 ${p.join(',')}（贴着 ${ref.name}）` };
    } catch (e) {
      if (state.cancelled) throw new AbortError(state.reason);
      return { ok: false, reason: 'refused', detail: `放 ${p.join(',')} 被拒：${e?.message || e}` };
    }
  }
  return { ok: false, reason: 'no-face', detail: `${p.join(',')} 六面都没有实心方块可贴` };
}

async function executeAction(action, args, state) {
  switch (action) {
    // ---- 运动原语（给 AI 的动作语言，`turn 60` / `walk 3`）----
    case 'turn':
      return doTurn(args, state);
    case 'look':
      return doLook(args, state);
    /**
     * **读自己的姿势**（**MC 口径**：和 RCON `Rotation` 完全一致，pitch 正 = 低头）。
     *
     * 🔴 mineflayer 的 `entity.yaw` 和 MC 的 yaw **不是一个口径**，实测（2026-12-04）：
     *
     * ```
     * turn +90 → mineflayer 的 yaw 报 270°，而 RCON Rotation 是 -90°
     * turn -90 → 180°  vs 0°
     * turn +45 → 225°  vs -45°
     * face(100) → 80°
     * ```
     *
     * 四个点全部满足 **RCON = 180 − mineflayer**（pitch 则是取负）。
     * 原因：prismarine-physics 的 yaw 0 朝 −z、逆时针为正，MC 协议 yaw 0 朝 +z、顺时针为正，
     * 差一个 180° 的翻转。不换过来，"对准树干"就会对着反方向挖。
     */
    case 'pose': {
      const yaw = r2(norm180(180 - bot.entity.yaw * DEG));
      const pitch = r2(-bot.entity.pitch * DEG);
      return { ok: true, yaw, pitch, detail: `yaw ${yaw}° pitch ${pitch}°（MC 口径）` };
    }
    /**
     * **绝对朝向**（MC 口径，同 `pose` 的换算）。`aimAt()` 用它把准星压到某一格上。
     */
    case 'face': {
      const wantYaw = Number(args?.yaw);
      if (!Number.isFinite(wantYaw)) return { ok: false, reason: 'failed', detail: 'face 需要 yaw（度）' };
      const bad = requireBody();
      if (bad) return bad;
      const wantPitch = Number.isFinite(Number(args?.pitch)) ? Number(args.pitch) : 0;
      await state.waitResumed();
      await bot.look(
        (180 - wantYaw) * RAD,
        clamp(-wantPitch * RAD, -Math.PI / 2, Math.PI / 2),
        true,
      );
      await state.sleep(60);
      const yaw = r2(norm180(180 - bot.entity.yaw * DEG));
      const pitch = r2(-bot.entity.pitch * DEG);
      return { ok: true, yaw, pitch, detail: `朝向设成 yaw ${yaw}° pitch ${pitch}°` };
    }
    case 'walk':
      return doMove('walk', args, state);
    case 'strafe':
      return doMove('strafe', args, state);
    case 'jump':
      return doJump(args, state);
    case 'dig':
      return doDig(args, state);
    case 'attack':
      return doAttack(args, state);
    case 'use':
      return doUse(args, state);
    case 'wait':
      return doWait(args, state);
    // ---- P2 那五个 ----
    case 'follow':
      return doFollow(args, state);
    case 'come':
      return doCome(args, state);
    case 'say':
      return doSay(args);
    case 'goto':
      return doGoto(args, state);
    case 'stop':
      return doStop();
    // ---- T4 执行器原语（逐点/逐块，失败可见）----
    case 'followPath':
      return doFollowPath(args, state);
    case 'digAt':
      return doDigAt(args, state);
    case 'placeAt':
      return doPlaceAt(args, state);
    default:
      return {
        ok: false,
        reason: 'unsupported',
        detail: `不认识 ${action}（支持：turn/look/walk/strafe/jump/dig/attack/use/wait/follow/come/say/goto/stop/followPath/digAt/placeAt）`,
      };
  }
}

async function handleRun(msg) {
  const { id } = msg;
  if (activeState) {
    replyError(id, '上一个动作还没结束，先 cancel', { reason: 'failed' });
    return;
  }
  const timeoutMs = Number.isFinite(msg.timeoutMs) && msg.timeoutMs > 0
    ? msg.timeoutMs
    : DEFAULT_RUN_TIMEOUT_MS;
  const state = createRunState(timeoutMs);
  activeState = state;

  const exec = (async () => {
    try {
      return await executeAction(msg.action, msg.args ?? {}, state);
    } catch (e) {
      if (e.name === 'AbortError') return { ok: false, reason: e.code?.slice(6) || state.reason || 'cancelled', detail: '已中断' };
      return { ok: false, reason: 'failed', detail: e?.message || String(e) };
    }
  })();

  const outcome = await Promise.race([
    exec.then((r) => ({ kind: 'done', r }), (e) => ({ kind: 'error', e })),
    state.aborted.then((r) => ({ kind: 'abort', reason: r })),
  ]);

  if (activeState === state) activeState = null;
  state.finish();

  if (outcome.kind === 'abort') {
    stopMovement();
    const reason = outcome.reason;
    replyOkOrFail(id, false, {
      reason,
      detail: reason === 'timeout'
        ? `超时 ${timeoutMs}ms`
        : (state.detail || '被取消，已停寻路并松开控制键'),
    });
    return;
  }
  if (outcome.kind === 'error') {
    stopMovement();
    replyOkOrFail(id, false, { reason: 'failed', detail: outcome.e?.message || String(outcome.e) });
    return;
  }
  const r = outcome.r ?? { ok: false, reason: 'failed', detail: '空结果' };
  /**
   * 🔴 **动作自己带的字段要原样回去**（`yaw` / `pitch` / `block` / `count` …）。
   *
   * 原来这里只挑 `detail`，于是 `pose` 回的 `{yaw,pitch}` 在 sidecar 就被丢了，
   * 主进程再透传也没用 —— 上层 `syncPose()` 拿到 `{ok:true, yaw:undefined}`，
   * 校验一过就"以为校准好了"，其实一个数都没有（2026-12-04 验 `face` 时踩到）。
   */
  if (r.ok) {
    const { ok: _ok, ...rest } = r;
    replyOk(id, rest);
  } else {
    replyOkOrFail(id, false, { reason: r.reason || 'failed', detail: r.detail });
  }
}

function replyOkOrFail(id, ok, extra) {
  if (ok) replyOk(id, extra);
  else send({ id, ok: false, ...extra });
}

// ---------------------------------------------------------------- 连接

async function handleConnect(msg) {
  const { id } = msg;
  if (disposing) {
    replyError(id, '正在退出');
    return;
  }
  let mf;
  try {
    mf = await loadMineflayer();
  } catch (e) {
    replyError(id, e.message);
    return;
  }

  // 重连时会再发 connect：先把旧 bot 静默拆掉，别让它触发一次假的 disconnect。
  const old = bot;
  bot = null;
  connected = false;
  recentChat.length = 0;
  chatSeen = 0;
  pathfinderApi = null;
  if (old) {
    try {
      old.removeAllListeners();
      old.quit();
    } catch {
      /* 旧连接已经烂了，quit 报错没关系 */
    }
  }

  const opts = {
    host: msg.host || '127.0.0.1',
    port: Number(msg.port) || 25565,
    username: msg.username || 'dsh',
    auth: msg.auth || 'offline',
    // 视距 4：bot 只关心身边几格，让服务端按视距 12 给它推区块等于白烧带宽和 tick，
    // 单机开 LAN 时这笔账记在**玩家那一帧**上（同一个 JVM）。
    viewDistance: 4,
    // 默认 30s 收不到 keepalive 就断。一条 walk 能跑 30 秒，单机存档保存/区块生成
    // 卡一下就会被判超时，整条动作白做。放宽到 90s。
    checkTimeoutInterval: 90000,
    // 死了必须自己重生：否则 bot 躺着不动，上层只会看到"动作全部超时"
    respawn: true,
  };
  if (msg.version) opts.version = msg.version;

  let b;
  try {
    b = mf.createBot(opts);
  } catch (e) {
    replyError(id, `createBot 失败：${e?.message || e}`);
    return;
  }
  bot = b;

  const spawned = new Promise((resolve, reject) => {
    const limit = Number(msg.spawnTimeoutMs) > 0 ? Number(msg.spawnTimeoutMs) : 30000;
    const timer = setTimeout(() => reject(new Error(`连接超时（${limit / 1000}s 还没 spawn）`)), limit);
    const ok = () => { clearTimeout(timer); resolve(); };
    const bad = (e) => { clearTimeout(timer); reject(e instanceof Error ? e : new Error(String(e))); };
    b.once('spawn', ok);
    b.once('error', bad);
    b.once('end', () => bad(new Error('连接在 spawn 之前就结束了')));
    b.once('kicked', (r) => bad(new Error(`被服务器踢出：${typeof r === 'string' ? r : JSON.stringify(r)}`)));
  });

  try {
    await spawned;
  } catch (e) {
    if (b === bot) bot = null;
    connected = false;
    try { b.removeAllListeners(); b.quit(); } catch { /* ignore */ }
    replyError(id, e?.message || String(e));
    return;
  }

  if (b !== bot) {
    // 等待 spawn 期间又来了一个 connect，这一条已经过期。
    try { b.removeAllListeners(); b.quit(); } catch { /* ignore */ }
    return;
  }

  // ⚠️ `spawn` 只代表"我出生了"，不代表"世界到了"。
  // 区块还没下载完的时候 `blockAt` 一律 null —— 表现是"连上了，但准星对着什么、
  // 附近有什么，全是空的"。实测不等待时 cursor 恒为 null。
  try {
    if (typeof b.waitForChunksToLoad === 'function') {
      await Promise.race([
        b.waitForChunksToLoad(),
        new Promise((resolve) => { const t = setTimeout(resolve, 5000); if (t.unref) t.unref(); }),
      ]);
    } else {
      await new Promise((resolve) => { const t = setTimeout(resolve, 400); if (t.unref) t.unref(); });
    }
  } catch {
    /* 老版本没这个方法 / 加载超时：继续，最多这一帧看得少一点 */
  }

  connected = true;
  pathfinderReady = setupPathfinder(b);

  b.on('end', (reason) => {
    if (b !== bot) return;
    bot = null;
    connected = false;
    const text = typeof reason === 'string' ? reason : (reason?.message ? reason.message : '连接结束');
    log('warn', `连接断开：${text}`);
    send({ event: 'disconnect', reason: text });
    if (activeState) activeState.abort('failed', `连接断开：${text}`);
  });
  b.on('kicked', (reason) => {
    if (b !== bot) return;
    const text = typeof reason === 'string' ? reason : JSON.stringify(reason);
    log('warn', `被踢出：${text}`);
    send({ event: 'disconnect', reason: `被踢出：${text}` });
    if (activeState) activeState.abort('failed', `被踢出：${text}`);
  });
  b.on('error', (e) => log('error', `mineflayer error：${e?.message || e}`));

  // 🔴 死亡是最难查的失败：动作全部"超时"，但看不出原因。
  // 必须单独报一条，并且把位置和最后一条聊天（"xxx 被僵尸杀死了"）带上。
  b.on('death', () => {
    if (b !== bot) return;
    const p = b.entity?.position;
    const at = p ? `${p.x.toFixed(0)},${p.y.toFixed(0)},${p.z.toFixed(0)}` : '?';
    const last = recentChat[0]?.text ?? null;
    log('warn', `死亡 @${at}${last ? `（最后一条聊天：${last}）` : ''}`);
    pushChat('info', `[死亡] 在 ${at} 死了，正在重生`);
    send({
      event: 'death',
      pos: p ? { x: p.x, y: p.y, z: p.z } : null,
      lastChat: last,
    });
  });
  b.on('respawn', () => {
    if (b !== bot) return;
    const p = b.entity?.position;
    log('info', `已重生${p ? ` @${p.x.toFixed(0)},${p.y.toFixed(0)},${p.z.toFixed(0)}` : ''}`);
    send({ event: 'respawn' });
  });

  // 聊天是 bot 唯一的"耳朵"：命令成没成、有没有人说它，全在这里
  b.on('message', (msg, position) => {
    chatSeen += 1; // 先计数：能分辨"没触发"和"被 b!==bot 拦了"
    if (b !== bot) return;
    try {
      pushChat(position === 'game_info' ? 'info' : 'chat', flattenChat(msg));
    } catch (e) {
      log('warn', `聊天解析失败：${e?.message || e}`);
    }
  });

  chatHook = true;
  send({ event: 'status', connected: true });
  replyOk(id);
}

// ---------------------------------------------------------------- 协议入口

function handleHello(msg) {
  const { id } = msg;
  if (msg.version !== PROTOCOL_VERSION) {
    replyError(id, `协议版本不支持：要 ${PROTOCOL_VERSION}，收到 ${msg.version}`);
    return;
  }
  loadMineflayer().then(
    (m) => {
      const ver = m?.version ?? null;
      replyOk(id, { version: PROTOCOL_VERSION, node: process.version, mineflayer: ver });
    },
    (e) => replyError(id, e.message),
  );
}

async function handleMessage(msg) {
  const { id, op } = msg;
  switch (op) {
    case 'hello':
      handleHello(msg);
      return;
    case 'connect':
      await handleConnect(msg);
      return;
    case 'run':
      handleRun(msg).catch((e) => {
        if (activeState) activeState = null;
        replyError(id, `run 内部错误：${e?.message || e}`, { reason: 'failed' });
      });
      return;
    case 'cancel':
      if (activeState) activeState.abort('cancelled');
      replyOk(id);
      return;
    case 'pause':
      paused = true;
      stopMovement();
      if (activeState) activeState.notePause();
      replyOk(id);
      return;
    case 'resume':
      paused = false;
      replyOk(id);
      return;
    case 'status':
      replyOk(id, statusPayload());
      return;
    case 'say': {
      const r = doSay(msg);
      if (r.ok) replyOk(id);
      else send({ id, ok: false, error: r.detail, reason: r.reason });
      return;
    }
    case 'dispose': {
      disposing = true;
      paused = true;
      if (activeState) activeState.abort('cancelled', 'sidecar 正在退出');
      stopMovement();
      const b = bot;
      bot = null;
      connected = false;
      if (b) {
        try { b.removeAllListeners(); b.quit(); } catch { /* ignore */ }
      }
      await sendAndFlush({ id, ok: true });
      // 给 stdout 一点时间排空；父进程 1s 内没看到退出会直接 kill。
      setTimeout(() => process.exit(0), 30);
      return;
    }
    default:
      if (id != null) replyError(id, `不认识的 op：${op}`);
  }
}

// ---------------------------------------------------------------- 启动

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    // 坏行不能让 sidecar 崩：记一条日志继续读下一行。
    log('error', `收到不是 JSON 的行：${text.slice(0, 200)}`);
    return;
  }
  if (!msg || typeof msg !== 'object' || typeof msg.op !== 'string') {
    log('error', '收到缺少 op 的消息');
    return;
  }
  handleMessage(msg).catch((e) => {
    log('error', `处理 ${msg.op} 时出错：${e?.stack || e}`);
    if (msg.id != null) replyError(msg.id, e?.message || String(e));
  });
});

// 父进程没了就跟着退，别留孤儿进程占着游戏账号。
rl.on('close', () => {
  if (!disposing) {
    stopMovement();
    setTimeout(() => process.exit(0), 10);
  }
});

process.stdout.on('error', () => process.exit(0));

process.on('uncaughtException', (e) => log('error', `uncaughtException：${e?.stack || e}`));
process.on('unhandledRejection', (e) => log('error', `unhandledRejection：${e?.stack || e}`));

send({ event: 'ready' });
