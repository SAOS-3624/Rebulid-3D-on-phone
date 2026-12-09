/**
 * discover.js — 自己找到「对局域网开放」的那个端口。
 *
 * ## 为什么要找（而不是让用户抄）
 *
 * MC 开 LAN 的端口是**每次随机**的（49152–65535），退出再进就变。让用户抄一遍再念给我听，
 * 等于每局都要人肉传参 —— 违反"别让他点"。
 *
 * ## 两条路，日志优先
 *
 * 1. **读游戏日志**（主）：MC 开 LAN 时会在日志里写
 *      `[Render thread/INFO]: Started serving on 52134`
 *    这是原版客户端自己打的，比任何探测都准。版本隔离时日志在
 *    `versions/<版本>/logs/latest.log`，不隔离在 `logs/latest.log`，两边都看。
 *
 * 2. **听局域网广播**（兜底）：MC 会往 `224.0.2.60:4445` 组播
 *      `[MOTD]世界名[/MOTD][AD]端口[/AD]`
 *    这是"局域网世界自动出现在多人列表"用的那条包。
 *
 * ## 为什么读到端口还要 TCP 探一下
 *
 * 日志是**历史**：上上次开 LAN 的端口也写在里面。端口号会被系统回收再分配给别人，
 * 拿旧端口去连，轻则连不上，重则连到别的程序上。所以探通了才算数。
 */

import dgram from 'node:dgram';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';

/** MC 的 LAN 广播地址，写死在客户端里，不是我们编的。 */
const MC_MULTICAST = '224.0.2.60';
const MC_PORT = 4445;

/**
 * 可能的游戏目录，按"最可能"排序。
 *
 * 允许用 `DSH_MC_DIR` 覆盖。最后那个 D 盘路径是这台机器的实际情况
 * （HMCL 装在 `D:\Minecraft`，版本隔离），留着比每次问用户强。
 */
export function candidateGameDirs() {
  const home = homedir();
  const list = [];
  if (process.env.DSH_MC_DIR) list.push(process.env.DSH_MC_DIR);
  list.push(join(home, 'AppData', 'Roaming', '.minecraft'));
  list.push(join(home, '.minecraft'));
  list.push(join('D:', 'Minecraft', '.minecraft'));
  return [...new Set(list)];
}

/** 读文件尾部（日志动辄几 MB，只读最后一段够用）。 */
function tailText(file, bytes = 262144) {
  try {
    const size = statSync(file).size;
    const start = Math.max(0, size - bytes);
    const buf = readFileSync(file);
    return buf.subarray(start).toString('utf8');
  } catch {
    return '';
  }
}

/**
 * 在游戏目录里找所有 `latest.log`（版本隔离 / 不隔离两种布局都认）。
 * @returns {Array<{file:string, mtimeMs:number}>} 新的在前
 */
export function findLogFiles(gameDir) {
  const out = [];
  const push = (file) => {
    try {
      out.push({ file, mtimeMs: statSync(file).mtimeMs });
    } catch { /* 不存在就算了 */ }
  };
  push(join(gameDir, 'logs', 'latest.log'));
  try {
    for (const name of readdirSync(join(gameDir, 'versions'))) {
      push(join(gameDir, 'versions', name, 'logs', 'latest.log'));
    }
  } catch { /* 没有 versions 目录（不隔离的安装） */ }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * 从日志里抠出最后一条 LAN 端口。
 *
 * 认两种写法：新版的 `Started serving on 52134`、老版的 `Local game hosted on port 52134`。
 * 取**最后一条** —— 一次游戏里可能开过好几次 LAN。
 *
 * @returns {{port:number, file:string, mtimeMs:number}|null}
 */
export function portFromLogs(gameDir) {
  for (const { file, mtimeMs } of findLogFiles(gameDir)) {
    const text = tailText(file);
    const all = [...text.matchAll(/Started serving on (\d{2,5})/g)];
    const legacy = [...text.matchAll(/Local game hosted on port (\d{2,5})/g)];
    const hits = [...all, ...legacy];
    if (!hits.length) continue;
    const port = Number(hits[hits.length - 1][1]);
    if (Number.isFinite(port) && port > 0 && port <= 65535) {
      return { port, file, mtimeMs };
    }
  }
  return null;
}

/** TCP 探一下端口上有没有人。**必须做**：日志里的端口可能是上一次的。 */
export function probePort(port, { host = '127.0.0.1', timeoutMs = 400 } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(v);
    };
    const sock = net.connect({ host, port });
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.on('connect', () => finish(true));
    sock.on('error', () => finish(false));
  });
}

/**
 * 听一段时间局域网广播（兜底路径）。
 *
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs] 最多听多久，默认 4000
 * @param {number} [opts.port]      组播端口，测试可改
 * @returns {Promise<Array<{port:number, motd:string|null}>>} 去重后的列表（新的在前）
 */
export function discoverLanPort({ timeoutMs = 4000, port = MC_PORT } = {}) {
  return new Promise((resolve) => {
    const found = [];
    let sock = null;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock?.close(); } catch { /* 还没 bind 就 close 会抛，忽略 */ }
      resolve(found);
    };

    const timer = setTimeout(finish, timeoutMs);

    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      finish();
      return;
    }

    sock.on('error', finish);
    sock.on('message', (buf) => {
      const text = buf.toString('utf8');
      const ad = /\[AD\](\d+)\[\/AD\]/.exec(text);
      if (!ad) return; // 不是 MC 的包（同端口上可能有别的东西）
      const p = Number(ad[1]);
      if (!Number.isFinite(p) || p <= 0 || p > 65535) return;
      if (found.some((f) => f.port === p)) return;
      const motd = /\[MOTD\]([\s\S]*?)\[\/MOTD\]/.exec(text);
      found.unshift({ port: p, motd: motd ? motd[1].trim() : null });
      finish(); // 找到了就不用等满
    });

    try {
      sock.bind(port, () => {
        try { sock.addMulticastMembership(MC_MULTICAST); } catch { /* 某些网卡不支持组播 */ }
      });
    } catch {
      finish();
    }
  });
}

/**
 * 一条命令拿到端口：**日志 → 探活 → 广播兜底**。
 *
 * @param {object} [opts]
 * @param {string} [opts.gameDir] 指定游戏目录（不指定就把候选目录都翻一遍）
 * @param {number} [opts.maxLogAgeMs] 日志超过这么久没动就不信它，默认 12 小时
 * @param {boolean} [opts.tryMulticast] 日志没找到时要不要听广播，默认 true
 * @returns {Promise<{port:number|null, from:string, motd?:string|null, tried:object}>}
 */
export async function findLanPort({
  gameDir = null, maxLogAgeMs = 12 * 3600 * 1000, tryMulticast = true,
} = {}) {
  const tried = { dirs: [], logs: [], logHit: null, multicast: [] };
  const dirs = gameDir ? [gameDir] : candidateGameDirs();

  for (const dir of dirs) {
    tried.dirs.push(dir);
    const hit = portFromLogs(dir);
    if (!hit) continue;
    tried.logHit = { ...hit, dir };
    // 日志太旧 = 上次游戏留下的，端口多半已经没了，别浪费一次连接
    if (Date.now() - hit.mtimeMs > maxLogAgeMs) continue;
    if (await probePort(hit.port)) {
      return { port: hit.port, from: `日志 ${hit.file}`, tried };
    }
    // 日志说开过，但端口已经不听了 → 继续看下一个目录
  }

  if (!tryMulticast) return { port: null, from: '没找到', tried };

  const found = await discoverLanPort({ timeoutMs: 3000 });
  tried.multicast = found;
  if (found.length) {
    return { port: found[0].port, from: `广播「${found[0].motd ?? '?'}」`, motd: found[0].motd, tried };
  }
  return { port: null, from: '没找到', tried };
}

// ---------------------------------------------------------------- 服务端状态查询

/** VarInt（MC 协议的整数编码，7 位一组，最高位是"还有后续"）。 */
function varint(n) {
  const out = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return Buffer.from(out);
}

/** MC 的字符串：VarInt 长度 + UTF-8。 */
function mcString(s) {
  const b = Buffer.from(String(s), 'utf8');
  return Buffer.concat([varint(b.length), b]);
}

/** 从 socket 里读出 VarInt 长度，返回 {value, bytes} 或 null（还没收全）。 */
function readVarint(buf) {
  let value = 0;
  let shift = 0;
  for (let i = 0; i < Math.min(buf.length, 5); i += 1) {
    const b = buf[i];
    value |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value, bytes: i + 1 };
    shift += 7;
  }
  return null;
}

/** MOTD 可能是一段纯文本，也可能是 `{text,extra:[…]}` 组件树。 */
export function flattenMotd(desc) {
  if (desc == null) return '';
  if (typeof desc === 'string') return desc;
  let s = typeof desc.text === 'string' ? desc.text : '';
  if (Array.isArray(desc.extra)) s += desc.extra.map(flattenMotd).join('');
  return s;
}

/**
 * 一次真正的 **Server List Ping**：握手 → 状态请求 → 读 JSON。
 *
 * 为什么不用"TCP 连上了就算通"：日志里的旧端口会被系统回收给别的程序，
 * 连上去是**别人**，mineflayer 会拿到一堆乱码然后报个看不懂的错。
 * 只有真的会讲 MC 协议、并且报得出协议版本的端口，才值得连。
 *
 * @returns {Promise<{ok:boolean, port:number, protocol?:number, version?:string,
 *   motd?:string, players?:{online:number,max:number}, latencyMs:number, note?:string}>}
 */
export function pingServer(host, port, { timeoutMs = 1500, protocol = 0 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      resolve({ port, latencyMs: Date.now() - t0, ...v });
    };
    let settled = false;
    let buf = Buffer.alloc(0);
    const sock = net.connect({ host, port });
    const timer = setTimeout(() => done({ ok: false, note: `ping 超时（${timeoutMs}ms）` }), timeoutMs);

    sock.on('error', (e) => done({ ok: false, note: e.code || e.message }));
    sock.on('connect', () => {
      const handshake = Buffer.concat([
        varint(0x00),          // packet id: handshake
        varint(protocol),      // 协议版本：状态查询时服务端不看这个
        mcString(host),        // 服务器地址
        Buffer.from([(port >> 8) & 0xff, port & 0xff]), // 端口 ushort BE
        varint(1),             // next state = status
      ]);
      sock.write(Buffer.concat([varint(handshake.length), handshake]));
      sock.write(Buffer.from([0x01, 0x00])); // status request：长度 1，id 0
    });

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const len = readVarint(buf);
      if (!len) return;
      if (buf.length < len.bytes + len.value) return; // 还没收全
      try {
        let i = len.bytes;
        const pid = readVarint(buf.subarray(i));
        if (!pid) return;
        i += pid.bytes;
        const slen = readVarint(buf.subarray(i));
        if (!slen) return;
        i += slen.bytes;
        const json = JSON.parse(buf.subarray(i, i + slen.value).toString('utf8'));
        done({
          ok: true,
          protocol: json?.version?.protocol ?? null,
          version: json?.version?.name ?? null,
          motd: flattenMotd(json?.description).trim(),
          players: {
            online: Number(json?.players?.online) || 0,
            max: Number(json?.players?.max) || 0,
          },
        });
      } catch (e) {
        done({ ok: false, note: `回包不是 MC 状态：${e.message}` });
      }
    });

    sock.on('close', () => {
      if (!settled) done({ ok: false, note: '对端关了连接（不是 MC 服务端？）' });
    });
  });
}

/**
 * 独立服务端的候选端口：读它的 `server.properties`。
 *
 * 这台机器上 PlayNow 用的是 `D:\Minecraft\server`（`开服.cmd` 一键起），
 * 端口写死在那儿。单人 LAN 的端口是随机的，独立服是固定的，所以先看它。
 */
export function standaloneServerPorts() {
  const dirs = [
    process.env.DSH_MC_SERVER_DIR,
    join('D:', 'Minecraft', 'server'),
    join(homedir(), 'Minecraft', 'server'),
  ].filter(Boolean);
  const out = [];
  for (const dir of dirs) {
    const file = join(dir, 'server.properties');
    if (!existsSync(file)) continue;
    try {
      const text = readFileSync(file, 'utf8');
      const m = /^server-port\s*=\s*(\d{1,5})/m.exec(text);
      const p = Number(m?.[1]);
      if (p > 0 && p <= 65535) out.push({ port: p, from: `${file}` });
    } catch { /* 读不了就算了 */ }
  }
  return out;
}

/**
 * 找"现在真的能连、而且真的是 MC"的那个服。
 *
 * 和 `findLanPort` 的区别：**每个候选都做一次状态查询**，拿得到协议版本才认。
 * 顺带拿到 MOTD 和在线人数 —— 在线人数 > 0 通常意味着玩家就在这个世界里。
 *
 * @param {object} [opts]
 * @param {string} [opts.gameDir]
 * @param {number[]} [opts.extraPorts] 用户显式给的端口（最优先）
 * @param {boolean} [opts.tryMulticast]
 * @returns {Promise<{host:string, port:number|null, version?:string, protocol?:number,
 *   motd?:string, players?:object, from:string, all:Array, tried:object}>}
 */
export async function findServer({
  gameDir = null, extraPorts = [], tryMulticast = true, timeoutMs = 1500,
} = {}) {
  const host = '127.0.0.1';
  const cands = [];
  const seen = new Set();
  const push = (port, from, rank) => {
    const p = Number(port);
    if (!Number.isFinite(p) || p <= 0 || p > 65535 || seen.has(p)) return;
    seen.add(p);
    cands.push({ port: p, from, rank });
  };

  for (const p of extraPorts) push(p, '--mc 指定', 0);
  for (const s of standaloneServerPorts()) push(s.port, s.from, 1);
  const dirs = gameDir ? [gameDir] : candidateGameDirs();
  const tried = { dirs, logs: [], logHit: null, multicast: [] };
  for (const dir of dirs) {
    const hit = portFromLogs(dir);
    if (!hit) continue;
    tried.logHit = tried.logHit ?? { ...hit, dir };
    if (Date.now() - hit.mtimeMs > 12 * 3600 * 1000) continue;
    push(hit.port, `日志 ${hit.file}`, 2 + (1 - Math.min(1, (Date.now() - hit.mtimeMs) / 12e6)) * 0.5);
  }
  if (tryMulticast) {
    const found = await discoverLanPort({ timeoutMs: 1200 });
    tried.multicast = found;
    for (const f of found) push(f.port, `广播「${f.motd ?? '?'}」`, 2.4);
  }
  if (!cands.length) return { host, port: null, from: '没找到候选端口', all: [], tried };

  const pings = await Promise.all(cands.map((c) => pingServer(host, c.port, { timeoutMs })));
  const alive = pings
    .map((p, i) => ({ ...cands[i], ...p }))
    .filter((p) => p.ok);
  if (!alive.length) {
    return {
      host, port: null, from: '候选端口都连不上', all: pings, tried,
    };
  }

  // 有玩家在线的最像"正在玩的那个世界"；同分时独立服优先（端口稳定）
  alive.sort((a, b) => {
    const pa = (a.players?.online ?? 0) > 0 ? 1 : 0;
    const pb = (b.players?.online ?? 0) > 0 ? 1 : 0;
    if (pa !== pb) return pb - pa;
    return a.rank - b.rank;
  });
  const best = alive[0];
  return {
    host,
    port: best.port,
    version: best.version,
    protocol: best.protocol,
    motd: best.motd,
    players: best.players,
    latencyMs: best.latencyMs,
    from: best.from,
    all: alive,
    tried,
  };
}

