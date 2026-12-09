#!/usr/bin/env node
/**
 * apps/mc-now/eye.mjs — 「另一个玩家」的眼睛：**旁观者控制器**。
 *
 * ## 它解决什么问题
 *
 * 以前想判断"AI 是不是在原地打转"，只能靠**看图猜**。`tool.jsonl` 只记了动作，
 * 不记结果 —— 它连着 turn 五次，谁也说不清是转了五圈还是卡在墙角。
 *
 * 现在有两个独立的信息源，都不需要 AI 配合：
 *
 * | 源 | 拿到什么 | 怎么拿 |
 * |---|---|---|
 * | 服务器 RCON | `ai` 的**真实坐标 / 朝向 / 血量**，1 秒 1 次 | `/data get entity ai Pos` |
 * | eye 客户端 | **第三人称画面**（AI 的人形、它在挖什么、旁边有什么） | PrintWindow 抓窗口 |
 *
 * ⚠️ 这是**监测端**的能力。AI 那边依然是纯视觉：MCCTP 不推状态、没装 MCSTP、
 * prompt 里一条数字都没有。**"看得见"和"让它看见"是两件事，别混。**
 *
 * ## 它每秒钟做的三件事
 *
 * 1. 采样：Pos / Rotation（每拍，Health 每 2 拍）→ `out/watch/pos.jsonl`
 * 2. 跟拍：把 eye 客户端摆到 AI 身后 6 格、高 2.5 格，**脸对着 AI**
 *    （只在距离 >10 格时挪位置；只是朝向偏了就原地转头 —— 画面稳定才好判读）
 * 3. 判活：卡住（15 秒位移 <1 格）/ 掉下去 / 死了 / 掉线 → `out/watch/alerts.jsonl`
 *
 * ## HTTP（127.0.0.1:8933）
 *
 * | 方法 | 路径 | 作用 |
 * |---|---|---|
 * | GET | `/ai` | 现在这一刻：坐标/朝向/血/在不在线 |
 * | GET | `/pos?n=180` | 最近 n 拍轨迹（给诊断用） |
 * | GET | `/stats` | 卡住次数、最长卡住、总位移、采样数 |
 * | POST | `/say {text}` | 以**[Server]** 的身份在游戏里说一句（AI 看得见） |
 * | POST | `/cmd {cmd}` | 执行任意服务器命令（**不带前导 /**） |
 *
 * ## 用法
 *
 *     node apps/mc-now/eye.mjs                      # 常驻（推荐，配合 run-ai.mjs）
 *     node apps/mc-now/eye.mjs --no-follow          # 只采样，不动 eye 客户端
 *     node apps/mc-now/eye.mjs --port 8933 --rcon-port 25575
 */

import http from 'node:http';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';

import {
  connectRcon, parsePos, parseRotation, parseHealth, parseScalar, parseItem, sleep, tidyDataReply,
} from './rcon.js';

const USAGE = `用法：node apps/mc-now/eye.mjs [选项]

  --rcon-host <h>   RCON 地址（默认 127.0.0.1）
  --rcon-port <n>   RCON 端口（默认 25575）
  --rcon-pass <p>   RCON 密码（默认读 D:/Minecraft/server/server.properties）
  --watch <名字>    被观察的玩家（默认 ai）
  --me <名字>       旁观者自己（默认 eye，跟拍时 tp 的是它）
  --no-follow       只采样，不驱动旁观者
  --port <n>        HTTP 控制口（默认 8933，0 = 不开）
  --out <目录>      输出目录（默认 out/watch）
  --stay <格>       跟拍保持的距离（默认 6）
  --move-at <格>    拉开多少格才挪位置（默认 10）
  --quiet
`;

function parseArgv(argv) {
  const a = {
    rconHost: '127.0.0.1', rconPort: 25575, rconPass: null,
    watch: 'ai', me: 'eye', follow: true, port: 8933,
    out: 'out/watch', stay: 6, moveAt: 10, quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--rcon-host') a.rconHost = next();
    else if (k === '--rcon-port') a.rconPort = Number(next());
    else if (k === '--rcon-pass') a.rconPass = next();
    else if (k === '--watch') a.watch = next();
    else if (k === '--me') a.me = next();
    else if (k === '--no-follow') a.follow = false;
    else if (k === '--port') a.port = Number(next());
    else if (k === '--out') a.out = next();
    else if (k === '--stay') a.stay = Number(next());
    else if (k === '--move-at') a.moveAt = Number(next());
    else if (k === '--quiet') a.quiet = true;
    else if (k === '-h' || k === '--help') { process.stdout.write(USAGE); process.exit(0); }
    else if (k.startsWith('--')) { process.stderr.write(`不认识的参数：${k}\n\n${USAGE}`); process.exit(1); }
  }
  return a;
}

/** 从 server.properties 里读 rcon 密码（`--rcon-pass` 优先）。 */
async function readRconPass() {
  const { readFileSync } = await import('node:fs');
  try {
    const txt = readFileSync('D:/Minecraft/server/server.properties', 'latin1');
    const m = /^rcon\.password=(.*)$/m.exec(txt);
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

const log = (q) => (m) => { if (!q) process.stdout.write(`${m}\n`); };

function main() {
  const a = parseArgv(process.argv.slice(2));
  const say = log(a.quiet);
  const outDir = resolve(a.out);
  mkdirSync(outDir, { recursive: true });
  const posFile = join(outDir, 'pos.jsonl');
  const alertFile = join(outDir, 'alerts.jsonl');
  const stateFile = join(outDir, 'eye-state.json');

  /** 轨迹：内存里留最近 3600 拍（1 小时），够任何诊断用。 */
  const track = [];
  /** 每个"卡住段"只报一次（否则 15 秒后每秒都报）。 */
  let stuckSince = null;
  let stuckReported = false;
  let maxStuckSec = 0;

  const stats = {
    samples: 0, misses: 0, alerts: 0, follows: 0,
    startedAt: Date.now(), lastSampleAt: 0, lastFollowAt: 0,
    distance: 0, stuckCount: 0, stuckNowSec: 0, stuckTotalSec: 0, maxStuckSec: 0,
    travel: 0, deaths: 0, minHealth: null,
  };

  /** 当前状态（HTTP /ai 的口径）。 */
  const cur = {
    online: false, x: null, y: null, z: null, yaw: null, pitch: null, hp: null,
    at: 0, distFromEye: null, eye: null, dead: false,
  };

  /** RCON 连接（断了自动重连）。 */
  let rcon = null;
  let connecting = null;
  async function ensureRcon() {
    if (rcon?.alive) return rcon;
    if (connecting) return connecting;
    connecting = (async () => {
      for (let i = 0; i < 120; i += 1) {
        try {
          const pass = a.rconPass ?? await readRconPass();
          rcon = await connectRcon({ host: a.rconHost, port: a.rconPort, password: pass, timeoutMs: 4000 });
          say(`🔌 RCON 连上了 ${a.rconHost}:${a.rconPort}`);
          return rcon;
        } catch (e) {
          if (i === 0) say(`   RCON 还没就绪（${e.message}），等着…`);
          await sleep(1000);
        }
      }
      throw new Error('RCON 一直连不上（服务器没开 / enable-rcon 没开 / 密码不对）');
    })();
    const r = await connecting;
    connecting = null;
    return r;
  }

  async function cmd(text) {
    const r = await ensureRcon();
    return r.cmd(text);
  }

  function alert(kind, detail, extra = {}) {
    stats.alerts += 1;
    const row = { at: Date.now(), kind, detail, ...extra };
    try { appendFileSync(alertFile, `${JSON.stringify(row)}\n`); } catch { /* 盘满了也不能停 */ }
    say(`🚨 [${kind}] ${detail}`);
  }

  /** 把 eye 摆到 AI 身后（只在太远时挪位置；只偏头就地转）。 */
  async function follow() {
    if (!a.follow || !cur.online) return;
    // eye 自己的位置：`/data get entity eye Pos`（spectator 也有实体）
    const eyePos = parsePos(await cmd(`data get entity ${a.me} Pos`));
    if (!eyePos) return; // eye 还没进来

    const yaw = Number.isFinite(cur.yaw) ? cur.yaw : 0;
    const rad = (yaw * Math.PI) / 180;
    // MC 的 yaw：0=南(+Z)、90=西(-X)。前进向量 = (-sin, cos)。
    const fx = -Math.sin(rad);
    const fz = Math.cos(rad);
    const dist = Math.hypot(eyePos.x - cur.x, eyePos.y - cur.y, eyePos.z - cur.z);
    cur.distFromEye = +dist.toFixed(2);

    if (dist > a.moveAt) {
      // 挪到身后 stay 格、高 2.5 格，脸对着 AI 的眼睛
      const tx = (cur.x - fx * a.stay).toFixed(2);
      const ty = (cur.y + 2.5).toFixed(2);
      const tz = (cur.z - fz * a.stay).toFixed(2);
      await cmd(`tp ${a.me} ${tx} ${ty} ${tz} facing entity ${a.watch} eyes`);
      stats.follows += 1;
      stats.lastFollowAt = Date.now();
      cur.eye = { x: +tx, y: +ty, z: +tz };
    } else {
      // 位置不动，只把脸转过去（`facing` 需要给个位置参数，用自己当前位置）
      await cmd(`tp ${a.me} ${eyePos.x.toFixed(2)} ${eyePos.y.toFixed(2)} ${eyePos.z.toFixed(2)} facing entity ${a.watch} eyes`);
      cur.eye = { x: +eyePos.x.toFixed(2), y: +eyePos.y.toFixed(2), z: +eyePos.z.toFixed(2) };
    }
  }

  /** 一拍采样 + 判定。 */
  async function tick() {
    const posText = await cmd(`data get entity ${a.watch} Pos`);
    const pos = parsePos(posText);
    const now = Date.now();
    if (!pos) {
      if (cur.online) {
        cur.online = false;
        alert('offline', `${a.watch} 不在服务器里了（或已死亡等待重生）`);
      }
      stats.misses += 1;
      // 掉线时让 eye 回到出生点附近，别悬在虚空里
      return;
    }
    if (!cur.online) {
      cur.online = true;
      say(`👀 ${a.watch} 在线了，开始采样`);
    }
    const rot = parseRotation(await cmd(`data get entity ${a.watch} Rotation`));
    let hp = cur.hp;
    if (stats.samples % 2 === 0) {
      const h = parseHealth(await cmd(`data get entity ${a.watch} Health`));
      if (h !== null) {
        hp = h;
        if (stats.minHealth === null || h < stats.minHealth) stats.minHealth = h;
        /**
         * 死亡**只报一次**。
         *
         * 血是 0 的时候会一直保持 0（死在死亡界面上等你点重生），
         * 每 2 拍查一次就是"每 4 秒报一条 dead"—— 实测报了 3 条同样的，
         * 把真正有用的告警（脱困、掉血）淹没掉。用 `cur.dead` 去重，回血了才复位。
         */
        if (h <= 0) {
          if (!cur.dead) {
            cur.dead = true;
            stats.deaths += 1;
            alert('dead', `${a.watch} 血量归零（第 ${stats.deaths} 次）—— 等它自己 respawn`, { pos });
          }
        } else {
          if (cur.dead) {
            cur.dead = false;
            alert('alive', `${a.watch} 重生了（血 ${h}）`, { pos });
          }
          if (cur.hp !== null && cur.hp > 0 && h < cur.hp - 0.5) {
            alert('hurt', `掉血 ${cur.hp} → ${h}`, { pos });
          }
        }
      }
    }

    const prev = track.at(-1);
    if (prev) {
      const d = Math.hypot(pos.x - prev.x, pos.y - prev.y, pos.z - prev.z);
      stats.travel += d;
    }

    // ── 卡住判定：**15 秒内走不出 0.8 格的方框**就是卡住 ──
    //
    // 为什么用"包围盒"而不是"逐拍位移之和"：它可能在一个 0.5 格里来回抖
    // （walk 撞墙 → 被顶回来 → 再 walk），逐拍之和能到十几格，看起来"一直在走"。
    // 方框量的是**净进展**，这才是"有没有走出去"。
    //
    // 为什么阈值是 0.8 而不是 1.5：实测水里游泳只有 **0.1 格/秒**（15 秒 1.5 格），
    // 用 1.5 会把"正在慢慢游"判成"卡住"，一天报了 4 段全是假的，
    // 真的卡住（0.00 格）反而被噪声淹没。
    const window = track.filter((r) => now - r.at <= 15000);
    if (window.length >= 6) {
      const xs = window.map((r) => r.x);
      const zs = window.map((r) => r.z);
      const box = Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...zs) - Math.min(...zs));
      if (box < 0.8) {
        if (stuckSince === null) {
          stuckSince = window[0].at;
          stuckReported = false;
        }
        const sec = (now - stuckSince) / 1000;
        stats.stuckNowSec = +sec.toFixed(1);
        if (sec > maxStuckSec) {
          maxStuckSec = sec;
          stats.maxStuckSec = +maxStuckSec.toFixed(1);
        }
        // 一段卡住**只报一次**（进了卡住状态就报，持续期间不刷屏）
        if (sec >= 12 && !stuckReported) {
          stuckReported = true;
          stats.stuckCount += 1;
          alert('stuck', `原地卡住（15 秒只挪了 ${box.toFixed(2)} 格，已经 ${sec.toFixed(0)} 秒）`,
            { pos, yaw: rot?.yaw ?? null, hp });
        }
      } else {
        if (stuckSince !== null && stuckReported) {
          const sec = (now - stuckSince) / 1000;
          stats.stuckTotalSec = +((stats.stuckTotalSec ?? 0) + sec).toFixed(1);
          alert('unstick', `脱困了（卡了 ${sec.toFixed(0)} 秒）`, { pos });
        }
        stuckSince = null;
        stuckReported = false;
        stats.stuckNowSec = 0;
      }
    }

    // ── 快速下坠（掉坑/掉水） ──
    if (prev && prev.y - pos.y > 3.2) {
      alert('fall', `一秒掉了 ${(prev.y - pos.y).toFixed(1)} 格`, { from: prev, to: pos });
    }

    Object.assign(cur, {
      online: true, x: +pos.x.toFixed(2), y: +pos.y.toFixed(2), z: +pos.z.toFixed(2),
      yaw: rot ? +rot.yaw.toFixed(1) : cur.yaw, pitch: rot ? +rot.pitch.toFixed(1) : cur.pitch,
      hp, at: now,
    });
    stats.samples += 1;
    stats.lastSampleAt = now;

    const row = { at: now, x: cur.x, y: cur.y, z: cur.z, yaw: cur.yaw, pitch: cur.pitch, hp };
    track.push(row);
    if (track.length > 3600) track.shift();
    try { appendFileSync(posFile, `${JSON.stringify(row)}\n`); } catch { /* 同上 */ }

    await follow();
    if (stats.samples % 10 === 0) {
      try {
        writeFileSync(stateFile, JSON.stringify({
          cur, stats: { ...stats }, recent: track.slice(-20),
        }, null, 2));
      } catch { /* 非关键 */ }
    }
  }

  /**
   * 初始化：关掉命令日志 + 等玩家进服 + 把 eye 变成旁观模式。
   *
   * ⚠️ **`--no-follow` 时只等 `ai`**（2026-11-29 加）：
   * 不跟拍就没有旁观者这个角色 —— 再等它一分钟等于把整个 HTTP 口一起卡住
   * （`bootstrap()` 在 `server.listen` 之前 await）。用户自己进服试的时候只有 ai 在。
   */
  async function bootstrap() {
    await cmd('gamerule logAdminCommands false');
    const needEye = a.follow;
    say(needEye ? '🕶  等 ai / eye 两个客户端进服…' : '🕶  等 ai 进服…');
    for (let i = 0; i < 600; i += 1) {
      const list = await cmd('list');
      const hasAi = /\bai\b/.test(list);
      const hasEye = /\beye\b/.test(list);
      if (hasAi && (!needEye || hasEye)) {
        say(`   ${list.trim()}`);
        break;
      }
      if (i % 15 === 0 && i) say(`   还在等（${hasAi ? 'ai ✓' : 'ai ✗'}${needEye ? (hasEye ? ' / eye ✓' : ' / eye ✗') : ''}）`);
      await sleep(1000);
    }
    if (!needEye) return;                 // 没有旁观者，就没有"改成 spectator"和"跟拍"这两步
    // spectator：穿墙无碰撞，跟拍时不会踩到 AI 头上，也不会被地形挡
    for (let i = 0; i < 20; i += 1) {
      const r = await cmd(`gamemode spectator ${a.me}`);
      if (/Set .* to spectator|has been set|已|game mode/i.test(r)) { say(`🕶  ${a.me} → spectator`); break; }
      await sleep(1000);
    }
    await follow();
  }

  // ─────────────────────────────────────────── HTTP 控制口
  const server = a.port ? http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const send = (code, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    };
    const readBody = () => new Promise((r) => {
      let s = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { s += c; if (s.length > 1e6) req.destroy(); });
      req.on('end', () => { try { r(s ? JSON.parse(s) : {}); } catch { r({}); } });
    });

    try {
      if (req.method === 'GET' && path === '/ai') { send(200, { ...cur, stats: { ...stats } }); return; }
      /**
       * **实时探针**：每次调用都真的去 RCON 查一次（~5ms）。
       *
       * 为什么不复用 `/ai`：`/ai` 是**每秒一拍**的快照。而本体感觉要回答的是
       * 「刚刚那 120ms 的动作到底动了没有」—— 拿一秒前的旧值去比，`turn` 会
       * 全部读成 0°，于是模型收到「视角几乎没转」，然后**再转一次**，
       * 越转越乱（实测 10 轮里有 6 轮误报）。
       *
       * 这是**测量精度**问题，不是 AI 的问题 —— 尺子不准，量出来的都是假的。
       *
       * ## 为什么连"憋气/踩实/饿/手里拿什么"一起查
       *
       * 这几样**本来就在屏幕上**：血条在下方中间、饥饿条在右边、氧气泡在血条上方、
       * 手持物品在右下角。把它们从「眯着眼数像素」变成「一个数字」，
       * **没有增加任何画面外的信息**，只是省掉了识别成本 —— 就像真人不用
       * 盯着自己的手也知道手里拿的是镐。坐标、附近实体、地形**一律不给**。
       */
      if (req.method === 'GET' && path === '/probe') {
        const t0 = Date.now();
        const p = parsePos(await cmd(`data get entity ${a.watch} Pos`));
        if (!p) { send(200, { online: false, at: t0 }); return; }
        const rot = parseRotation(await cmd(`data get entity ${a.watch} Rotation`));
        /**
         * 下面每一条都是 1ms 级的顶层标量，7 条加起来 ~7ms。
         * 单条失败（字段不存在/实体刚死）返回空串，`parseScalar` 会给出 null，
         * 不影响其它字段 —— 所以一条一条顺序查，不包大 try。
         */
        const grab = async (field) => {
          try { return parseScalar(await cmd(`data get entity ${a.watch} ${field}`)); } catch { return null; }
        };
        const air = await grab('Air');
        const ground = await grab('OnGround');
        const food = await grab('foodLevel');
        const hp = await grab('Health');
        const fall = await grab('FallDistance');
        const fire = await grab('Fire');
        let item = null;
        try { item = parseItem(await cmd(`data get entity ${a.watch} SelectedItem`)); } catch { item = null; }
        /**
         * **脚下和下一步会踩到什么** —— 真人踩上去就知道，这叫体感，不叫透视。
         *
         * ## 为什么必须有
         *
         * 2026-11-29 实测事故：AI 贴着一面石墙看不到周围，按提示"后退"——
         * 身后正好是河，**直接掉进去淹死了**。它在画面里看不到身后，
         * 而"脚下是实心还是水"这件事，真人闭着眼也能感觉到。
         *
         * ## 实现细节
         *
         * `execute at <玩家> if block <坐标> <方块>`：条件成立时 `run` 后面的命令才执行，
         * 失败就返回空字符串。所以**返回非空 = 条件成立**（实测确认过）。
         * `positioned ^ ^ ^2` 是"朝向前方 2 格"，用来问"我往前走会踩到什么"。
         *
         * 每条 ~1ms，加 3 条也就 3ms。
         */
        /**
         * 问"脚下这个方块是不是 X"。
         *
         * ⚠️ **返回值必须盯 `entity data`，不能盯"有没有数字"**（2026-11-29 真机踩到）：
         * `where` 为空串时这句曾拼出**双空格**（`execute at ai  if block ...`），
         * 命令直接非法，而 Brigadier 的报错会把命令原文回显一遍 ——
         * 里面有 `-1.5`，于是 `\d` 命中、"脚下是岩浆"**永远是 true**。
         * 它每轮都在提示词里喊"立刻离开"，会把 AI 逼得乱跳。
         * 现在：`where` 为空就不加那一段；成功判据只看 `entity data`（只有 data get 会这么回）。
         */
        const probeBlock = async (where, material) => {
          try {
            const at = where ? `at ${a.watch} ${where}` : `at ${a.watch}`;
            const out = await cmd(
              `execute ${at} if block ~ ~-1.5 ~ minecraft:${material} run data get entity ${a.watch} Air`,
            );
            return /entity data/i.test(String(out));
          } catch { return false; }
        };
        const [onWater, onLava, aheadWater, aheadLava] = [
          await probeBlock('', 'water'),
          await probeBlock('', 'lava'),
          await probeBlock('positioned ^ ^ ^2', 'water'),
          await probeBlock('positioned ^ ^ ^2', 'lava'),
        ];
        send(200, {
          online: true,
          x: p.x, y: p.y, z: p.z,
          yaw: rot?.yaw ?? null,
          pitch: rot?.pitch ?? null,
          air,                       // 0~300（300 = 不在水下）
          onGround: ground === 1,    // false = 悬空
          food,                      // 0~20
          item,                      // {id, count} | null（空手）
          hp,                        // 0~20
          fall: fall ?? 0,           // 已下落的高度
          fire: fire ?? -1,          // >0 = 身上着火
          onWater, onLava,           // 脚下踩着什么
          aheadWater, aheadLava,     // 往前 2 格会踩到什么
          at: Date.now(),
          ms: Date.now() - t0,
        });
        return;
      }
      if (req.method === 'GET' && path === '/pos') {
        const n = Math.max(1, Math.min(3600, Number(url.searchParams.get('n')) || 180));
        send(200, { n, rows: track.slice(-n) });
        return;
      }
      if (req.method === 'GET' && path === '/stats') { send(200, { ...stats, cur }); return; }
      if (req.method === 'GET' && path === '/health') { send(200, { ok: true, rcon: !!rcon?.alive }); return; }
      if (req.method === 'POST' && path === '/say') {
        const b = await readBody();
        const text = String(b.text ?? '').slice(0, 200).trim();
        if (!text) { send(400, { ok: false, note: 'text 空' }); return; }
        const r = await cmd(`say ${text}`);
        send(200, { ok: true, reply: r.slice(0, 300) });
        return;
      }
      if (req.method === 'POST' && path === '/cmd') {
        const b = await readBody();
        const c = String(b.cmd ?? '').replace(/^\/+/, '').trim();
        if (!c) { send(400, { ok: false, note: 'cmd 空' }); return; }
        const r = await cmd(c);
        send(200, { ok: true, reply: r.slice(0, 2000) });
        return;
      }
      /**
       * 脱困救援：把它 tp 回"卡住之前它自己走到过的地方"。
       *
       * ## 这算不算作弊
       *
       * 不算 —— 它不告诉 AI 任何事，也不替它做决策。这修的是**游戏自己的 bug**：
       * 被水冲进石缝、卡在两个碰撞箱之间，真人也出不来（只能 `/kill` 或重登）。
       * 用的落点是**它自己走过去的**，不是我们挑的风水宝地。
       * 所以这是运维兜底，不是"给 AI 加能力"。
       */
      if (req.method === 'POST' && path === '/rescue') {
        const since = stuckSince ?? Date.now() - 60000;
        const safe = [...track].reverse().find((r) => r.at < since - 4000);
        if (!safe) { send(200, { ok: false, note: '轨迹里还没有可用的安全点（刚启动？）' }); return; }
        const ty = (safe.y + 1).toFixed(2);
        const r1 = await cmd(`tp ${a.watch} ${safe.x.toFixed(2)} ${ty} ${safe.z.toFixed(2)}`);
        await sleep(300);
        // 别让它在救援路上被饿死/摔死（这时候血已经很低了）
        await cmd(`effect give ${a.watch} instant_health 1 2`);
        alert('rescue', `把它从卡住点挪回 ${safe.x.toFixed(1)},${ty},${safe.z.toFixed(1)}`, { reply: r1 });
        send(200, { ok: true, to: { x: safe.x, y: Number(ty), z: safe.z }, at: safe.at });
        return;
      }
      send(404, { ok: false, note: '没有这个路径', 有: ['GET /ai', 'GET /probe', 'GET /pos', 'GET /stats', 'POST /say', 'POST /cmd', 'POST /rescue'] });
    } catch (e) {
      send(500, { ok: false, note: e?.message ?? String(e) });
    }
  }) : null;

  // ─────────────────────────────────────────── 主循环
  let stopped = false;
  const stop = () => { stopped = true; };

  (async () => {
    await bootstrap();
    say(`\n🔭 旁观中：${a.watch}（跟拍距离 ${a.stay} 格 / 超过 ${a.moveAt} 格才挪）`
      + `${a.port ? ` · 控制口 http://127.0.0.1:${a.port}` : ''}\n`
      + `   轨迹 ${posFile}\n   报警 ${alertFile}`);
    let n = 0;
    while (!stopped) {
      const t0 = Date.now();
      try {
        await tick();
        n += 1;
      } catch (e) {
        say(`⚠️ 第 ${n} 拍出错：${e?.message ?? e}（1 秒后重试）`);
        rcon = null;                        // 逼它重连
        await sleep(1000);
        continue;
      }
      const cost = Date.now() - t0;
      await sleep(Math.max(120, 1000 - cost));
    }
    rcon?.close();
    if (server) server.close();
  })().catch((e) => {
    process.stderr.write(`旁观者起不来：${e?.stack || e}\n`);
    process.exit(1);
  });

  if (server) {
    server.listen(a.port, '127.0.0.1', () => say(`🌐 http://127.0.0.1:${a.port}`));
  }
  process.on('SIGINT', () => { stop(); setTimeout(() => process.exit(0), 300); });
  process.on('SIGTERM', () => { stop(); setTimeout(() => process.exit(0), 300); });
}

main();
