/**
 * serve.js — 本地 HTTP 服务：把 `session.play()` 暴露成一个 POST。
 *
 * 为什么先是 HTTP 而不是插件：WorkBuddy 里要能**先跑通闭环**。
 * 插件（P4）只是换一层传输（工具调用 + 悬浮窗 + chat.jsonl），底下的状态机一样。
 *
 * | 方法 | 路径 | 说明 |
 * |---|---|---|
 * | POST | `/play` | body = 工具参数；返回 §4 的结构（`imagePath` 代替 attachment） |
 * | GET | `/next?wait=ms` | 长轮询：取 `pendingActionDone` / `pendingUser`，没有就等到超时 |
 * | GET | `/status` | pool / hub / window / stats 全量 |
 * | POST | `/stop` | 等价 `play_now({action:'stop'})` |
 * | GET | `/health` | `{ok, uptime, fps, frames}` |
 *
 * ## 三条硬要求
 *
 * 1. 绑 `127.0.0.1`，**不许 0.0.0.0**（这台机器上的东西没有鉴权）。
 * 2. `budgetMs` 有硬上限（`play.maxBlockSec`）：模型给再大也不许把宿主的工具调用挂住。
 * 3. 图片滚动清理：只留最近 200 张，**只删本项目命名**（`NNN-*.png`）——
 *    在别人的 `out/` 目录里按 `*.png` 删是灾难。
 */

import { createServer } from 'node:http';
import {
  existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync,
} from 'node:fs';
import { unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { createSession } from './session.js';
import { createGameChat } from '../gamechat.js';
import { createDriver as createDryrun } from '../drivers/dryrun.js';
import { createSafety } from '../actions/safety.js';
import { createCatalog } from '../actions/catalog.js';
import { resolveParams } from '../../../packages/core/params.js';
import { normalizeOverlay } from '../../../packages/core/overlay.js';
import { createFfmpegSource, ffmpegArgs, createClientSource } from '../../../packages/core/app/sources.js';
import { grabFrame, reparkClient } from '../../../packages/core/shot.js';
import { coverInto } from '../../../packages/core/rules/scale.js';
import { createScan, SCAN_DEFAULTS } from '../../../packages/visual/scene/scan.js';
import { createRadar } from '../../../packages/visual/scene/radar.js';

export const SERVE_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 8931,
  outDir: 'out/play',
  /** 留多少张图。 */
  keepSheets: 200,
  /** 单次请求体上限（字节）。 */
  maxBodyBytes: 2 * 1024 * 1024,
  width: 800,
  height: 450,
  fps: 12,
  /** 扫描的内参：竖直视场必须和客户端一致（1.21.11 的 `fov:0.0` 就是 70°）。 */
  scanFov: SCAN_DEFAULTS.fov,
  /** `fine` = 640×360（准、约 1 s）；`fast` = 320×180（快 5 倍、尾巴差一档）。 */
  scanTier: SCAN_DEFAULTS.tier,
});

const REASON_RE = /^[a-z_]+$/;

/**
 * 默认盯哪个服务器日志。
 *
 * 只读日志的"聊天"行 —— 那里面**没有任何世界状态**（坐标/血量/实体），
 * 所以这不破坏"AI 只能看图"的约束，只是把屏幕上本来就有的一行字读准。
 */
function defaultServerLogs() {
  const list = [
    process.env.DSH_SERVER_LOG,
    'D:/Minecraft/server/logs/latest.log',
  ].filter(Boolean);
  return list.filter((f) => existsSync(f));
}

/** `out/play/` 里的计数器：从已有文件名接着数，重启不覆盖。 */
function scanSeq(dir) {
  let max = 0;
  try {
    for (const n of readdirSync(dir)) {
      const m = /^(\d+)-/.exec(n);
      if (m) max = Math.max(max, Number(m[1]));
    }
  } catch { /* 目录还没有 */ }
  return max;
}

/**
 * 图片清理：**绝不能在回包路径上做**。
 *
 * ## 两次都踩在这里，教训是不一样的两层
 *
 * 1. 原来每次 `saveSheet` 都 `unlinkSync` 一张 —— 而在这台机器上删一个 PNG 要 **769ms**
 *    （写只要 1ms、readdir 0ms，是 Defender/磁盘在拖），等于每轮白付 0.7 秒。
 * 2. 改成"异步批量删"更糟：一次发 20 个删除把磁盘打满，
 *    下一轮的 `writeFileSync` 排在后面，`wireMs` 从 0.6 秒涨到 **5.8 秒**。
 *
 * 所以现在是：**写图只管写图**；清理单独一个低频定时器，
 * 只在**没有请求在飞**的时候、**一次一个**地删，一分钟最多 8 个。
 * 目录会短暂涨到 `keep + 一点`，然后被慢慢收回来 —— 这对一个本地面向单机的服务完全够。
 *
 * 只删本项目命名的图（`NNN-*.png`），别的文件一个都不碰。
 */
function createPruner({ dir, keep, session, intervalMs = 60000, batch = 8 }) {
  let busy = false;
  let removed = 0;
  let lastRunAt = 0;

  async function tick() {
    if (busy) return 0;
    if (session?.busy) return 0;                 // 有人在玩就等下一轮
    busy = true;
    lastRunAt = Date.now();
    let n = 0;
    try {
      const names = readdirSync(dir).filter((x) => /^\d+-[a-z_]+\.png$/.test(x)).sort();
      const over = names.length - keep;
      if (over > 0) {
        for (const v of names.slice(0, Math.min(over, batch))) {
          try { await unlink(join(dir, v)); removed += 1; n += 1; } catch { /* 被占用就算了 */ }
        }
      }
    } catch { /* 目录不在就算了 */ } finally { busy = false; }
    return n;
  }

  const timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
  if (timer.unref) timer.unref();

  return {
    tick,
    /** 关掉服务时顺手清理一次（这时没有请求在飞，可以多删一些）。 */
    async flush() { keep; return tick(); },
    stop() { clearInterval(timer); },
    stats: () => ({ removed, busy, lastRunAt }),
  };
}

export function createServe(opts = {}) {
  const o = { ...SERVE_DEFAULTS, ...opts };
  const port = Number(opts.port ?? process.env.DSH_PLAY_PORT ?? o.port) || o.port;
  const outDir = resolve(o.outDir);
  const sheetDir = join(outDir, 'sheets');
  mkdirSync(sheetDir, { recursive: true });
  const toolLog = join(outDir, 'tool.jsonl');
  const chatFile = join(outDir, 'chat.jsonl');

  const params = opts.params ?? resolveParams(opts.overrides ?? {}).values;
  const safety = o.safety ?? createSafety({ live: false, params: params.action });
  /**
   * 目录里**给模型看的**动作 = 能力齐 ∩ 风险允许。
   *
   * `destroy` 要不要露出来，跟着 safety 走：真实模式下没开 `destroyBlocks` 就不露
   * （否则模型每轮都选一个必然被拒的动作，白烧一轮）；dry-run 下 safety 是 simulate、
   * 一律放行，所以照常露出来 —— 那时候要测的正是"它会不会想去挖"。
   */
  const destroyVisible = safety.live !== true || safety.capability?.('destroyBlocks') === true;
  const catalog = o.catalog ?? createCatalog({
    // 只读游戏那份目录：desktop 那份的 click/type_text 会诱导模型去点桌面
    scenes: opts.scenes ?? ['minecraft'],
    capabilities: opts.capabilities ?? (opts.driver?.capabilities ?? ['input']),
    allowRisks: opts.allowRisks ?? (destroyVisible
      ? ['read', 'move', 'build', 'destroy']
      : ['read', 'move', 'build']),
  });
  const driver = o.driver ?? createDryrun({ out: () => {} });

  /**
   * 几何感知：`scan` 动作 + 点式地图（`src/scene/`）。
   *
   * 三个依赖都是现成的，一个都不需要新写：
   * - `grab`  = 抓帧通道（和出图同一条：`window` → PrintWindow，34ms）
   * - `probe` = 位姿探针（和本体感觉同一个，背后是 RCON）
   * - `move`  = 驱动器（`strafe`），扫的时候横着挪一格
   *
   * 缺任何一样就不建：`scan` 会报 unavailable，提示词里也不会出现【周边】。
   * **只在 `--frames client` 下建** —— 那种模式才真的有客户端在渲染。
   */
  const radar = createRadar();
  const scan = opts.frames?.kind === 'client' && typeof opts.posProbe === 'function'
    ? createScan({
      grab: () => grabFrame({ camDir: opts.frames?.camDir, backend: opts.frames?.backend ?? 'window' }),
      probe: opts.posProbe,
      move: (m) => driver.run('strafe', { m }, { timeoutMs: 5000 }),
      radar,
      opts: { fov: o.scanFov, tier: o.scanTier },
    })
    : null;

  const session = createSession({
    params,
    driver,
    safety,
    catalog,
    width: o.width,
    height: o.height,
    fps: o.fps,
    overlay: normalizeOverlay(opts.overlay ?? null),
    novelty: opts.novelty,
    binCost: opts.binCost,
    packMode: opts.packMode,
    onActionResult: opts.onActionResult,
    scan,
    /**
     * 本体感觉探针（`() => Promise<{x,y,z}|null>`），由 `apps/mc-now/serve.mjs` 从旁观者
     * （`apps/mc-now/eye.mjs` 的 `/ai`，它背后是服务器 RCON）接进来。
     * 不传就是纯开环 —— 老行为，一个字都不多说。
     */
    posProbe: opts.posProbe,
  });

  let seq = scanSeq(sheetDir);
  /** 清理器：低频、串行、只在空闲时（见 createPruner 的注释）。 */
  const pruner = createPruner({ dir: sheetDir, keep: o.keepSheets, session })
  const startedAt = Date.now();
  const stats = {
    plays: 0,
    chatIn: 0,
    lastChat: null,
    pruned: 0,
    nextPolls: 0,
    rejectedOwner: 0,
    badRequests: 0,
    lastToolAt: null,
    lastReason: null,
  };

  /** sheet → 文件。返回 `{imagePath, cells, t0, t1, picks}`。 */
  function saveSheet(sheet, reason) {
    if (!sheet?.png) return null;
    seq += 1;
    const safeReason = REASON_RE.test(String(reason)) ? reason : 'sheet';
    const name = `${String(seq).padStart(3, '0')}-${safeReason}.png`;
    const file = join(sheetDir, name);
    writeFileSync(file, sheet.png);
    // **这里不删**（见 createPruner）：清理交给低频定时器，否则每轮白付 0.7~5.8 秒
    return {
      imagePath: file,
      cells: sheet.cells.length,
      t0: sheet.t0,
      t1: sheet.t1,
      picks: sheet.frames,
    };
  }

  /** 把 session 的返回值转成 HTTP 响应体（`image` → `imagePath`）。 */
  function toWire(result) {
    const saved = saveSheet(result.sheet, result.reason);
    const meta = { ...result.meta };
    if (saved) {
      meta.sheet = { cells: saved.cells, t0: saved.t0, t1: saved.t1, picks: saved.picks };
    }
    const body = {
      reason: result.reason,
      text: result.text,
      imagePath: saved ? saved.imagePath : null,
      meta,
    };
    appendToolLog(body, result);
    return body;
  }

  /** §14.7：每次工具返回写一行 —— 能回答"为什么停/为什么没动"。 */
  function appendToolLog(body, result) {
    const line = {
      at: new Date().toISOString(),
      reason: body.reason,
      action: result.meta?.action?.id ?? null,
      ok: result.meta?.action?.ok ?? null,
      elapsedMs: result.meta?.action?.elapsedMs ?? null,
      waitedMs: body.meta?.waitedMs ?? null,
      dropped: body.meta?.dropped ?? null,
      cells: body.meta?.sheet?.cells ?? null,
      t0: body.meta?.sheet?.t0 ?? null,
      t1: body.meta?.sheet?.t1 ?? null,
      running: body.meta?.running ? body.meta.running.id : null,
      blind: body.imagePath === null,
      /** 这一步实际挪了几格（本体感觉探针）。`null` = 没探针（无旁观者）或视角类动作。 */
      moved: body.meta?.moved ?? null,
      /** 这一轮喂给模型的「身体感觉」（憋气/受伤/饿…）。`null` = 什么都没说。 */
      senses: body.meta?.senses ?? null,
      /**
       * 这一轮喂给模型的「空间感」那一行。`null` = 地图是空的。
       *
       * 这个字段是**必须记**的：它为空有两种完全不同的原因 ——
       * ①还没扫过（正常）②点被衰减光了（bug）。不记下来就分不清，
       * 而"每轮都收不到【周边】"这种事故在真机上正是靠它才定位到的。
       */
      radar: body.meta?.radar ?? null,
    };
    stats.lastToolAt = line.at;
    stats.lastReason = line.reason;
    try {
      writeFileSync(toolLog, `${JSON.stringify(line)}\n`, { flag: 'a' });
    } catch { /* 日志写不进去不许影响回合 */ }
  }

  // ── 帧源 ────────────────────────────────────────────────
  let source = null;
  let sourceStop = null;
  const frameStats = { frames: 0, lastAt: 0, misses: 0, frozenMs: 0, frozenAt: null, frozenWarns: 0 };

  function feedFrames(kind, file) {
    const { width, height, fps } = o;
    if (kind === 'none' || source) return null;
    source = kind;

    if (kind === 'file' && file) {
      const args = ffmpegArgs({ kind: 'file', file, width, height, fps }, 'ffmpeg');
      const src = createFfmpegSource({ ffmpegPath: 'ffmpeg', args, width, height });
      let n = 0;
      let stopped = false;
      sourceStop = () => { stopped = true; src.stop(); };
      src.start((buf) => {
        if (stopped) return;
        const t = n / fps;
        n += 1;
        frameStats.frames += 1;
        frameStats.lastAt = Date.now();
        session.feed({ t, wall: Date.now(), buf });
      }).catch(() => { /* 读完了 */ });
      return 'file';
    }

    if (kind === 'client') {
      const scratch = Buffer.allocUnsafe(width * height * 3);
      const src = createClientSource({
        width,
        height,
        fps,
        camDir: opts.frames?.camDir,
        /**
         * ⚠️ **默认 `window`，不是 `auto`。**
         *
         * `auto` 会先试 `native`（按 F2 让游戏自己存一张 png）—— 而 AI 档案的
         * `chatVisibility:0`（它要看得见聊天），所以每按一次 F2 聊天框就多一行
         * "Saved screenshot as …"，那行**会进画面**，还会顶掉真正的聊天记录。
         * `window` 是 `PrintWindow`，不碰游戏、不写文件、34ms 一帧。
         * 只有"要最干净的像素、单张"时才显式给 `native`。
         */
        grab: () => grabFrame({ camDir: opts.frames?.camDir, backend: opts.frames?.backend ?? 'window' }),
        scaleInto: (srcBuf, sw, sh, dst, dw, dx, dy, dw2, dh2) => coverInto(srcBuf, sw, sh, dst, dw2, dh2),
        log: opts.log ?? (() => {}),        onMiss: (m) => { frameStats.misses = m; },
        // 抓不到 6 次（约 3 秒）就救一次窗口：最小化 = 客户区 0×0 = 不渲染
        onStuck: () => { try { reparkClient({ camDir: opts.frames?.camDir }); } catch { /* ignore */ } },
      });
      let t = 0;
      sourceStop = () => src.stop();
      src.start((buf) => {
        frameStats.frames += 1;
        frameStats.lastAt = Date.now();
        t += 1 / fps;
        session.feed({ t, wall: Date.now(), buf });
      }).catch(() => { /* ignore */ });
      return 'client';
    }
    return null;
  }

  // ── 玩家说话：游戏聊天框 / chat.jsonl ────────────────────────
  //
  // 两条入口（见 `apps/mc-now/gamechat.js` 的长注释）：
  // - **服务器日志**（`--chat server`）：玩家在游戏里按 T 打字 → 服务器记一行 →
  //   我们从字节偏移接着读。**最自然**，而且和"他在游戏里说话"这件事完全一致。
  // - **chat.jsonl**（`--chat jsonl`）：插件模式下玩家在宿主的悬浮窗里说话。
  // 默认 `both`：两条都开，有哪个用哪个。
  const chatMode = o.chat?.kind ?? 'both';
  const chatArgs = {
    files: chatMode === 'jsonl' ? [] : (o.chat?.logFile ? [o.chat.logFile] : defaultServerLogs()),
    chatJsonl: chatMode === 'server' ? null : chatFile,
    ignore: o.chat?.ignore ?? ['ai'],
    pollMs: Number(o.chat?.pollMs) || Number(params.play?.chatPollMs) || 400,
    log: o.log ?? null,
    onUser: ({ text, name, via }) => {
      stats.chatIn += 1;
      stats.lastChat = { name, text, via, at: new Date().toISOString() };
      session.hub.emit({ reason: 'user_text', text, at: Date.now(), name });
    },
  };
  const gameChat = createGameChat(chatArgs);
  const startChat = () => gameChat.start();
  const stopChat = () => gameChat.stop();
  /** 兼容旧接口（测试/冒烟里直接调）：手动跑一次轮询。 */
  const pollChat = () => gameChat.tick();

  // ── 路由 ────────────────────────────────────────────────

  const json = (res, code, body) => {
    const s = JSON.stringify(body);
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(s),
    });
    res.end(s);
  };

  function readBody(req) {
    return new Promise((resolveP, rejectP) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > o.maxBodyBytes) {
          rejectP(new Error('body 太大'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) { resolveP({}); return; }
        try { resolveP(JSON.parse(raw)); } catch (e) { rejectP(new Error(`JSON 解析失败：${e.message}`)); }
      });
      req.on('error', rejectP);
    });
  }

  /**
   * owner：第一个带 `X-Play-Owner` 的调用者锁定；别人 `owned`。
   * 5 分钟不调用自动释放（在 hub 里判）。
   */
  function checkOwner(req) {
    const id = String(req.headers['x-play-owner'] ?? '').trim() || null;
    if (!id) return { ok: true, owner: session.hub.owner() };
    const cur = session.hub.owner();
    if (cur && cur !== id) {
      stats.rejectedOwner += 1;
      return { ok: false, owner: cur };
    }
    session.hub.setOwner(id);
    session.hub.touchOwner(id);
    return { ok: true, owner: id };
  }

  /**
   * 一次 /play 的耗时拆成三段：读 body / session.play / 落盘+回包。
   *
   * 为什么要拆：2026-11-29 出现过"客户端看到 4 秒、服务端说 0.5 秒"，
   * 而 /health 又是 3ms —— 不分段就只能靠猜。
   */
  const timing = { bodyMs: 0, playMs: 0, wireMs: 0, totalMs: 0 };

  async function handlePlay(req, res) {
    const tEnter = Date.now();
    const own = checkOwner(req);
    if (!own.ok) {
      json(res, 409, {
        reason: 'owned',
        text: `这台游戏机被另一个会话占着（${own.owner}）。`,
        imagePath: null,
        meta: { owner: own.owner },
      });
      return;
    }
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      stats.badRequests += 1;
      json(res, 400, { reason: 'error', text: e.message, imagePath: null, meta: {} });
      return;
    }
    const tBody = Date.now() - tEnter;
    stats.plays += 1;
    const budget = Number(body.budgetMs);
    const capped = Number.isFinite(budget)
      ? Math.min(budget, (params.play?.maxBlockSec ?? 45) * 1000)
      : undefined;
    const tPlay0 = Date.now();
    const out = await session.play({ action: body.action, args: body.args, budgetMs: capped });
    const tPlay = Date.now() - tPlay0;
    const wire = toWire(out);
    timing.bodyMs = tBody;
    timing.playMs = tPlay;
    timing.wireMs = Date.now() - tEnter - tBody - tPlay;
    timing.totalMs = Date.now() - tEnter;
    stats.lastTiming = { ...timing };
    json(res, 200, wire);
  }

  async function handleNext(url, res) {
    stats.nextPolls += 1;
    const want = Number(url.searchParams.get('wait') ?? 0);
    const cap = Math.min(
      Number.isFinite(want) && want > 0 ? want : 0,
      (params.play?.maxBlockSec ?? 45) * 1000,
    );
    const done = session.hub.takeActionDone();
    if (done) {
      json(res, 200, {
        reason: done.reason,
        text: '（早退的那个动作做完了）',
        imagePath: saveSheet(done.sheet, done.reason)?.imagePath ?? null,
        meta: { action: done.action ?? null },
      });
      return;
    }
    const user = session.hub.takeUser();
    if (user) {
      json(res, 200, { reason: 'user_text', text: `玩家说：「${user.text ?? ''}」`, imagePath: null, meta: { userText: user.text ?? null } });
      return;
    }
    if (cap <= 0) {
      json(res, 200, { reason: 'empty', text: '现在没有待取的事件。', imagePath: null, meta: {} });
      return;
    }
    const { evt } = await session.hub.waitIdle(cap);
    json(res, 200, {
      reason: evt.reason,
      text: '',
      imagePath: saveSheet(evt.sheet, evt.reason)?.imagePath ?? null,
      meta: { userText: evt.text ?? null },
    });
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    Promise.resolve()
      .then(async () => {
        if (req.method === 'GET' && path === '/health') {
          json(res, 200, {
            ok: true,
            uptimeMs: Date.now() - startedAt,
            fps: o.fps,
            frames: frameStats.frames,
            lastFrameAt: frameStats.lastAt || null,
            frozenMs: frameStats.frozenMs,
            frozenWarns: frameStats.frozenWarns,
            source,
            driver: driver.id ?? 'unknown',
            live: safety.live === true,
          });
          return;
        }
        if (req.method === 'GET' && path === '/status') {
          json(res, 200, {
            ...session.status(),
            frames: frameStats.frames,
            lastFrameAt: frameStats.lastAt || null,
            frozenMs: frameStats.frozenMs,
            frozenWarns: frameStats.frozenWarns,
            source,
            driver: driver.id ?? 'unknown',
            live: safety.live === true,
            owner: session.hub.owner(),
            lastToolCallAt: session.hub.lastToolCallAt,
            rejected_by_busy: session.pool.stats().rejected_by_busy,
            pendingBug: session.pool.stats().pendingBug,
            /**
             * 目录里**现在能用**的动作 + 场景操作提示。
             *
             * 宿主（假宿主 / 插件）靠这两项拼提示词 —— 不要让它自己去读
             * `actions/*.json`：那样两边各有一份"什么能用"的判断，迟早对不上。
             */
            actions: catalog.visibleActions().map((a) => ({
              id: a.id, title: a.title ?? null, params: a.params ?? {},
              timeoutMs: a.timeoutMs ?? null, risk: a.risk ?? null,
            })),
            hints: catalog.hints(),
            timing: stats.lastTiming ?? null,
            pruner: pruner.stats(),
            chat: { ...gameChat.stats(), last: stats.lastChat },
            serve: { ...stats, outDir, sheetDir, uptimeMs: Date.now() - startedAt },
          });
          return;
        }
        if (req.method === 'POST' && path === '/play') { await handlePlay(req, res); return; }
        if (req.method === 'POST' && path === '/stop') {
          const out = await session.play({ action: 'stop' });
          json(res, 200, toWire(out));
          return;
        }
        if (req.method === 'GET' && path === '/next') { await handleNext(url, res); return; }
        json(res, 404, { reason: 'error', text: `没有这个路径：${path}`, imagePath: null, meta: {} });
      })
      .catch((e) => {
        stats.badRequests += 1;
        try { json(res, 500, { reason: 'error', text: e?.message ?? String(e), imagePath: null, meta: {} }); } catch { /* 已经回了 */ }
      });
  });

  /**
   * 长连接要留够。
   *
   * 默认 `keepAliveTimeout` 是 5 秒：一轮"模型想一想 + 动作 + 出图"经常超过 5 秒，
   * 服务端就会把连接关掉，客户端还拿着那条死连接发下一个请求 ——
   * 表现是**请求凭空慢好几秒**（等 TCP 超时再重连），而且偶发 `fetch failed`。
   * 本地单客户端服务，留 65 秒最省事。
   */
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = 0;

  return {
    server,
    session,
    outDir,
    sheetDir,
    port,
    host: o.host,
    get baseUrl() { return `http://${o.host}:${port}`; },
    /** 起帧源 + chat 轮询 + HTTP。返回实际端口。 */
    async listen() {
      startChat();
      const kind = opts.frames?.kind ?? 'none';
      if (kind !== 'none') feedFrames(kind, opts.frames?.file);
      await new Promise((resolveP, rejectP) => {
        const onErr = (e) => rejectP(e);
        server.once('error', onErr);
        server.listen(port, o.host, () => {
          server.off('error', onErr);
          resolveP();
        });
      });
      return server.address()?.port ?? port;
    },
    pruner,
    /** 直接喂一帧（测试 / 合成源用）。 */
    feed(f) {
      frameStats.frames += 1;
      frameStats.lastAt = Date.now();
      return session.feed(f);
    },
    /** 等"帧源"起效果的辅助：读一次 chat（测试用）。 */
    pollChat,
    stats() { return { ...stats, frames: frameStats.frames, radar: radar.stats() }; },
    async close() {
      stopChat();
      pruner.stop();
      try { await pruner.flush(); } catch { /* 清理失败不影响关服务 */ }
      try { sourceStop?.(); } catch { /* ignore */ }
      await new Promise((resolveP) => server.close(() => resolveP()));
    },
  };
}
