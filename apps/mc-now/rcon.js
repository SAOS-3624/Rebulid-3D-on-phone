/**
 * rcon.js — 一个**零依赖**的 Minecraft RCON 客户端（`node:net` 就够）。
 *
 * ## 为什么不用 mineflayer / 第三方包
 *
 * 主包是零运行时依赖的（只 import `node:*`）。而"读 AI 玩家的坐标"这件事，
 * 有比"再开一个协议客户端"便宜得多的路：**服务器本身就能回答**。
 *
 *     /data get entity ai Pos   →  [12.5d, 64.0d, -33.2d]
 *
 * 有了它，旁观者就能做三件以前做不到的事：
 * 1. **量化"卡住"** —— 位置 15 秒没变就是卡住，不用靠看图猜；
 * 2. **跟拍** —— 把 eye 客户端 tp 到 AI 身后，得到真正的第三人称画面；
 * 3. **在游戏里说话** —— `/tell ai ...` / `/say ...`，等于"另一个玩家"开口。
 *
 * ⚠️ 这是**监测端**的能力，不是 AI 端。AI 那边依然一条数字都收不到
 * （MCCTP 不推状态、没装 MCSTP）—— 纯视觉这个约束没被破坏。
 *
 * ## 协议（Minecraft 的 RCON，Source 那套的子集）
 *
 * 一个包 = `len:int32 | id:int32 | type:int32 | body | 0x00 0x00`，
 * 全部 little-endian，`len` 是**后面所有字节**的长度（不含自己那 4 字节）。
 *
 * | type | 含义 |
 * |---|---|
 * | 3 | 登录（body = 密码） |
 * | 2 | 执行命令（body = 命令，**不带前导 /**） |
 * | 0 | 响应（body = 输出） |
 *
 * 长输出会被服务端**分片**（每片 ~1443 字节），所以要累积到"同一 id 的响应
 * 不再来了"为止 —— 这里用**静默超时**判定结束（命令输出都很短，200ms 足够）。
 */

import net from 'node:net';

/**
 * 包类型。
 *
 * ⚠️ **登录成功的回包 type 是 2，不是标准的 0。**
 * Minecraft 的 `RconClient` 里 `SERVERDATA_AUTH_RESPONSE = 2`（和 `EXECCOMMAND` 同一个值），
 * 登录失败才是 `id = -1`。第一版按"标准 RCON"只认 type 0，结果握手永远等不到回包、
 * 8 秒超时 —— 而服务器明明回了（`0a000000 01000000 02000000 0000`）。
 * 这种"协议名字一样、常量不一样"的坑只能靠抓字节发现，读文档读不出来。
 */
export const PACKET = Object.freeze({ RESPONSE: 0, COMMAND: 2, LOGIN: 3, LOGIN_OK: 2 });

/** 一个包（不含长度前缀）。 */
function encodePacket(id, type, body) {
  const payload = Buffer.from(body ?? '', 'utf8');
  const rest = 4 + 4 + payload.length + 2; // id + type + body + 两个 null
  const buf = Buffer.allocUnsafe(4 + rest);
  buf.writeInt32LE(rest, 0);
  buf.writeInt32LE(id, 4);
  buf.writeInt32LE(type, 8);
  payload.copy(buf, 12);
  buf.writeUInt8(0, 12 + payload.length);
  buf.writeUInt8(0, 13 + payload.length);
  return buf;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * 连上并登录。
 *
 * @param {object} o
 * @param {string} [o.host]
 * @param {number} [o.port]
 * @param {string} o.password
 * @param {number} [o.timeoutMs] 连接+登录的总预算
 * @returns {Promise<{cmd:(text:string)=>Promise<string>, close:()=>void, alive:boolean}>}
 */
export function connectRcon({ host = '127.0.0.1', port = 25575, password = '', timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    /** 累积未解析的字节（TCP 不保证按包边界到）。 */
    let raw = Buffer.alloc(0);
    /** 正在等的响应：`{id, chunks[], resolve}`。 */
    let pending = null;
    let seq = 0;
    /** 命令队列的尾巴（保证同一 socket 上一条一条发，见 `cmd` 的注释）。 */
    let tail = Promise.resolve();
    /**
     * 一片输出的上限（服务端按这个切）。
     *
     * MC 的 `RconClient.sendCmdResponse` 是 `if (payload.length > 1443) 切`，
     * 所以「收到的片 < 1443 字节」就**一定是最后一片** —— 用它判断结束，
     * 比"等静默"快几十毫秒（一次采样要发 4~5 条命令，差的就是 4×40ms）。
     */
    const FRAG = 1443;
    /** 兜底静默：包长刚好等于 FRAG 时靠它收尾。 */
    const QUIET_MS = 60;
    let quietTimer = null;
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(bootTimer);
      if (err) {
        try { sock.destroy(); } catch { /* 已经断了 */ }
        reject(err);
      } else {
        resolve(api);
      }
    };
    const bootTimer = setTimeout(() => done(new Error(`RCON 连接超时（${timeoutMs}ms）`)), timeoutMs);

    function flushPending() {
      clearTimeout(quietTimer);
      if (!pending) return;
      const p = pending;
      pending = null;
      clearTimeout(p.timer);
      p.resolve(p.chunks.join(''));
    }

    function onPacket(id, type, body) {
      if (type === PACKET.RESPONSE) {
        // 登录失败的响应 id 是 -1
        if (id === -1) { done(new Error('RCON 密码不对')); return; }
        if (!pending) return;
        pending.chunks.push(body);
        clearTimeout(quietTimer);
        if (body.length < FRAG) {
          // 短包 = 最后一片，立刻收工
          flushPending();
        } else {
          quietTimer = setTimeout(flushPending, QUIET_MS);
        }
      }
    }

    sock.on('connect', () => {
      sock.write(encodePacket(++seq, PACKET.LOGIN, password));
    });

    sock.on('data', (chunk) => {
      raw = raw.length ? Buffer.concat([raw, chunk]) : chunk;
      for (;;) {
        if (raw.length < 4) return;
        const len = raw.readInt32LE(0);
        if (len < 10 || len > 1024 * 1024) {
          // 流错位了（理论上不会发生）：丢掉，避免死循环
          raw = Buffer.alloc(0);
          return;
        }
        if (raw.length < 4 + len) return;
        const id = raw.readInt32LE(4);
        const type = raw.readInt32LE(8);
        const body = raw.subarray(12, 4 + len - 2).toString('utf8');
        raw = raw.subarray(4 + len);
        if (type === PACKET.RESPONSE || (type === PACKET.LOGIN_OK && !settled)) {
          // 登录阶段的回包：type 2 + id 对得上（或 -1 = 密码错）
          if (id === -1) { done(new Error('RCON 密码不对')); return; }
          if (!pending) { done(null); continue; }
        }
        onPacket(id, type, body);
      }
    });

    sock.on('error', (e) => {
      if (!settled) done(e);
      else flushPending();
    });
    sock.on('close', () => {
      if (!settled) done(new Error('RCON 连接被关掉'));
      else flushPending();
    });

    const api = {
      /**
       * 执行一条命令（**不带前导 /**）。返回服务端的文字输出。
       *
       * 🔴 **必须串行**：RCON 是"发一条等一条"，这一个 socket 上同一时刻只能有一条在飞。
       * 并发调用会互相踩 —— 后一条的 `flushPending()` 把前一条提前结掉（拿到空串），
       * 前一条的响应又落到后一条头上。2026-12-04 验收器就栽在这：
       * 四面墙明明都砌好了，`Promise.all` 四条一起问，回来的是"只有 1/4 面"。
       *
       * 所以这里排一个队列：调用方随便并发，这里保证一条一条走。
       */
      cmd(text) {
        const run = () => new Promise((res) => {
          if (sock.destroyed) { res(''); return; }
          flushPending();                 // 上一个命令如果还挂着，先把它结掉
          /**
           * 每条命令必须**自己带超时**。
           *
           * RCON 是"发一条等一条"的同步协议：服务端如果卡了（世界在存盘、
           * 主线程被 mod 卡住），不发这一条超时，整个采样循环就永远停在这一拍上 ——
           * 表现是"旁观者明明活着，但坐标停在十分钟前"，比报错难查得多。
           */
          const timer = setTimeout(() => {
            if (pending && pending.resolve === res) {
              pending = null;
              res('');
            }
          }, 3000);
          pending = { id: seq, chunks: [], resolve: res, timer };
          try {
            sock.write(encodePacket(++seq, PACKET.COMMAND, text));
          } catch {
            clearTimeout(timer);
            pending = null;
            res('');
          }
        });
        const p = tail.then(run, run);
        // 队列尾巴吞掉错误（否则一次失败会毒化后面所有命令）
        tail = p.then(() => {}, () => {});
        return p;
      },
      close() {
        try { sock.end(); } catch { /* 已断 */ }
      },
      get alive() { return !sock.destroyed; },
    };
  });
}

/**
 * 一个 NBT 数字的正则片段。
 *
 * ⚠️ **必须认科学计数法**（2026-11-29 真机踩到，查了两小时）：
 * MC 打印浮点用的是 `Float.toString`，值很小时会变成 `-6.914139E-6f`。
 * 而 yaw 恰好**经常**接近 0（`level` 放平之后、`turn` 转回正前方之后），
 * 于是 `parseRotation` 返回 null → "读不到位姿" —— 而 RCON 明明好好地回了。
 *
 * 后缀是 NBT 的类型标记：`d/f/s/b/l`（double/float/short/byte/long）。
 */
const NUM = String.raw`-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?`;
const NUM_SUFFIX = '[dDfFsSbBlL]?';

/**
 * 从 `/data get entity <name> Pos` 的输出里抠出坐标。
 *
 * 服务端回的样子（1.21）：
 * - 有 NBT：`ai has the following entity data: [12.5d, 64.0d, -33.25d]`
 * - 不带路径的复合查询会是一大坨，不用管。
 *
 * @returns {{x:number,y:number,z:number}|null}
 */
export function parsePos(text) {
  if (!text) return null;
  const m = new RegExp(`\\[\\s*(${NUM})${NUM_SUFFIX}\\s*,\\s*(${NUM})${NUM_SUFFIX}\\s*,\\s*(${NUM})${NUM_SUFFIX}\\s*\\]`).exec(text);
  if (!m) return null;
  const [x, y, z] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? { x, y, z } : null;
}

/**
 * 从 `/data get entity <name> Rotation` 的输出里抠出 `{yaw, pitch}`。
 *
 * 1.21 的样子：`ai has the following entity data: [93.6f, 12.3f]`
 * 朝向接近 0 时会变成科学计数法：`[-6.914139E-6f, 0.0f]`（见 NUM 的注释）
 */
export function parseRotation(text) {
  if (!text) return null;
  const m = new RegExp(`\\[\\s*(${NUM})${NUM_SUFFIX}\\s*,\\s*(${NUM})${NUM_SUFFIX}\\s*\\]`).exec(text);
  if (!m) return null;
  const yaw = Number(m[1]);
  const pitch = Number(m[2]);
  return Number.isFinite(yaw) && Number.isFinite(pitch) ? { yaw, pitch } : null;
}

/**
 * 从 `/data get entity <name> Health` 的输出里抠出血量。
 *
 * 样子：`ai has the following entity data: 20.0f`
 */
export function parseHealth(text) {
  if (!text) return null;
  const m = new RegExp(`entity data:\\s*(${NUM})${NUM_SUFFIX}\\s*$`).exec(String(text).trim());
  return m ? Number(m[1]) : null;
}

/**
 * 从 `/data get entity <name> <Field>` 的输出里抠一个**标量**。
 *
 * 形状：`ai has the following entity data: 300s`（s/b/f/d 是 NBT 的类型后缀）
 * 不存在时：`Found no elements matching SelectedItem` —— 这不是 0，是"压根没有"。
 *
 * @returns {number|null}
 */
export function parseScalar(text) {
  if (!text) return null;
  const s = String(text).trim();
  if (/Found no elements/i.test(s)) return null;
  const m = new RegExp(`entity data:\\s*(${NUM})${NUM_SUFFIX}\\s*$`).exec(s);
  return m ? Number(m[1]) : null;
}

/**
 * 从 `/data get entity <name> SelectedItem` 里抠"手上拿的是什么"。
 *
 * 形状：`ai has the following entity data: {count: 3b, id: "minecraft:torch"}`
 * 空手：`Found no elements matching SelectedItem`
 *
 * @returns {{id:string, count:number}|null} `id` 已经去掉 `minecraft:` 前缀
 */
export function parseItem(text) {
  if (!text) return null;
  const s = String(text).trim();
  if (/Found no elements/i.test(s)) return null;
  const id = /id:\s*"([^"]+)"/.exec(s);
  if (!id) return null;
  const cnt = /count:\s*(\d+)/.exec(s);
  return { id: id[1].replace(/^minecraft:/, ''), count: cnt ? Number(cnt[1]) : 1 };
}

/**
 * 把 `/data get` 那几种输出格式统一成一句话，便于日志。
 * @returns {string} 有值的部分；没有就空串
 */
export function tidyDataReply(text) {
  const s = String(text ?? '').trim();
  if (!s) return '';
  const i = s.indexOf('entity data: ');
  return i >= 0 ? s.slice(i + 'entity data: '.length) : s;
}

export { sleep };
