#!/usr/bin/env node
/**
 * apps/mc-now/serve.mjs — 起本地服务（P1/P2 在 WorkBuddy 里跑闭环用）。
 *
 * 三条铁律（方案 §1）：
 * 1. **默认 dry-run**：`--live` + `--allow` + 真驱动 三样齐才动一下键。
 * 2. 不抓桌面、不碰用户的客户端：帧只从 **AI 自己那个客户端**（`--frames client`）
 *    或者一个视频文件（`--frames file`）来。`--screen` 这里不存在，故意的。
 * 3. 只绑 127.0.0.1。
 *
 * 用法：
 *   node apps/mc-now/serve.mjs --frames synth --overlay on                 # 合成画面，先跑通闭环
 *   node apps/mc-now/serve.mjs --frames file "D:/x.mp4"                   # 拿视频当画面
 *   node apps/mc-now/serve.mjs --frames client --driver mcctp --live --allow injectInput,destroyBlocks
 *   node apps/mc-now/serve.mjs --frames client --no-overlay --port 8932
 */

import { createServe } from './server/serve.js';
import { createDriver as createDryrun } from './drivers/dryrun.js';
import { createDriver as createMcctp } from './drivers/mcctp/index.js';
import { createSafety } from './actions/safety.js';
import { resolveParams } from '../../packages/core/params.js';
import { PROFILES } from './clients.js';
import { normalizeOverlay } from '../../packages/core/overlay.js';

/** 合成画面：静止背景 + 一块会动的东西（不碰屏幕，纯粹为了让链路跑起来）。 */
function synthFrames(serve, { width, height, fps }) {
  const W = width;
  const H = height;
  const bg = Buffer.allocUnsafe(W * H * 3);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 3;
      const sky = y < Math.round(H * 0.45);
      bg[i] = sky ? 88 : 44;
      bg[i + 1] = sky ? 118 : 92;
      bg[i + 2] = sky ? 186 : 44;
    }
  }
  const gap = Math.max(4, Math.round(1000 / fps));
  let n = 0;
  const t0 = Date.now();
  const timer = setInterval(() => {
    const buf = Buffer.from(bg);
    // 每 3 秒"冒出来"一块新的东西（novelty 才有东西可看）
    const step = Math.floor(n / (fps * 3));
    const bx = 40 + ((step * 137) % (W - 120));
    const by = Math.round(H * 0.1) + ((step * 61) % Math.round(H * 0.5));
    for (let y = by; y < Math.min(H, by + 64); y += 1) {
      for (let x = bx; x < Math.min(W, bx + 76); x += 1) {
        const i = (y * W + x) * 3;
        buf[i] = 248; buf[i + 1] = 64; buf[i + 2] = 48;
      }
    }
    serve.feed({ t: n / fps, wall: t0 + n * gap, buf });
    n += 1;
  }, gap);
  if (timer.unref) timer.unref();
  return () => clearInterval(timer);
}

function parseArgv(argv) {
  const a = {
    port: null,
    host: '127.0.0.1',
    frames: 'synth',
    file: null,
    driver: 'dryrun',
    live: false,
    allow: '',
    overlay: true,
    out: 'out/play',
    width: 800,
    height: 450,
    fps: 12,
    capture: 'window',
    chat: 'both',
    serverLog: null,
    ignoreName: 'ai',
    /** 旁观者控制口（`apps/mc-now/eye.mjs`）。它给"这一步实际挪了多少"这个反馈。 */
    probe: process.env.DSH_EYE_URL || 'http://127.0.0.1:8933',
    /** 几何感知（`scan` 动作）。`tier` 决定分辨率和耗时，`fov` 必须和客户端一致。 */
    scanTier: 'fine',
    scanFov: 70,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--port') a.port = Number(next());
    else if (k === '--host') a.host = next();
    else if (k === '--frames') a.frames = next();
    else if (k === '--file') { a.frames = 'file'; a.file = next(); }
    else if (k === '--driver') a.driver = next();
    else if (k === '--live') a.live = true;
    else if (k === '--allow') a.allow = next();
    else if (k === '--overlay') a.overlay = true;
    else if (k === '--no-overlay') a.overlay = false;
    else if (k === '--out') a.out = next();
    else if (k === '--size') { const [w, h] = String(next()).split('x').map(Number); a.width = w; a.height = h; }
    else if (k === '--fps') a.fps = Number(next());
    else if (k === '--capture') a.capture = next();
    else if (k === '--chat') a.chat = next();
    else if (k === '--server-log') { a.serverLog = next(); a.chat = 'server'; }
    else if (k === '--ignore-name') a.ignoreName = next();
    else if (k === '--probe') a.probe = next();
    else if (k === '--no-probe') a.probe = null;
    else if (k === '--scan-tier') a.scanTier = next();
    else if (k === '--scan-fov') a.scanFov = Number(next());
    else if (k === '--quiet') a.quiet = true;
    else if (k === '-h' || k === '--help') { a.help = true; }
    else if (k === '--screen') throw new Error('没有 --screen：这个服务只看 AI 自己客户端的画面（方案 §14.10 第 12 条）');
    else throw new Error(`不认识的参数：${k}`);
  }
  return a;
}

const HELP = `node apps/mc-now/serve.mjs [选项]

  --frames synth|client|file|none   画面从哪来（默认 synth：合成画面，不碰屏幕）
      --file <视频>                 等于 --frames file
  --driver dryrun|mcctp             手（默认 dryrun，一个键都不按）
  --live                            真的执行。必须同时给 --driver mcctp 和 --allow
  --allow injectInput,destroyBlocks 显式打开的能力（默认全关）
  --port <n>                        默认 8931（或 DSH_PLAY_PORT）
  --out <目录>                      默认 out/play（图、tool.jsonl、chat.jsonl）
  --size 800x450 --fps 12
  --chat both|server|jsonl|off     玩家说的话从哪进（默认 both）
      --server-log <路径>          指定 MC 服务器日志（默认 D:/Minecraft/server/logs/latest.log）
      --ignore-name ai             日志里这些名字说的话不算（默认 ai = 它自己）
  --capture window|native          --frames client 时用哪条通道（默认 window）
                                   ⚠️ native 要按 F2 让游戏存图，聊天框会多一行
                                      "Saved screenshot as …"（那行会进画面）—— 只有要
                                      单张最干净像素时才用它。
  --overlay / --no-overlay          末帧上的参考线（默认开）
  --probe <url>                     旁观者控制口；本体感觉 + scan 的位姿都从这儿来
                                      （默认 http://127.0.0.1:8933，DSH_EYE_URL）
      --no-probe                    没有旁观者：位移不说、scan 动作直接报 unavailable
  --scan-tier fine|fast             测深档位：fine = 640×360（准，约 1 s，1241 点）
                                              fast = 320×180（快 5 倍，585 点）
  --scan-fov <度>                   竖直视场，必须和客户端 FOV 一致（默认 70）
  --quiet

⚠️ **这里没有 keyboard 那只手。** 手只有两种：
   · dryrun —— 只打印，不动任何东西
   · mcctp  —— 往 **AI 自己那个客户端**（D:/Minecraft/.ai）里的 mod 发 JSON，
              由 mod 在**那个进程内部**模拟按键。**不碰你的物理键盘、鼠标和窗口焦点。**

   （仓库里另有一个 keyboard 驱动，那个才走 SendInput 按你的真键盘、还会抢前台。
     它不在这里出现 —— 那是给"操作别的程序"用的，不是给共用一台电脑打游戏用的。）

   --allow injectInput 的意思是"允许往 AI 客户端发输入指令"，**不是"允许动你的键盘"**。

⚠️ 默认 dry-run。--live 缺东西会直接报错退出（不跑），不会悄悄降级成演练。`;

async function main() {
  let a;
  try {
    a = parseArgv(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n\n${HELP}\n`);
    process.exit(2);
  }
  if (a.help) { process.stdout.write(`${HELP}\n`); return; }

  const caps = a.allow.split(',').map((s) => s.trim()).filter(Boolean);

  /**
   * **手只有两种，别的一个都不许静默顶替。**
   *
   * 原来这里是 `a.driver === 'mcctp' ? mcctp : dryrun` —— 写 `--driver keyboard`
   * 会**一声不响地变成 dryrun**：你以为在用真手，其实什么都没发生。
   * 这跟"以为在跑其实没跑"是同一类事故，宁可报错。
   */
  const DRIVERS = new Set(['dryrun', 'mcctp']);
  if (!DRIVERS.has(a.driver)) {
    throw new Error(
      `没有这个手：${a.driver}（只有 dryrun / mcctp）。`
      + ' 仓库里的 keyboard 驱动会真的按你的物理键盘并抢前台，这个服务不提供它 ——'
      + ' 打游戏用 mcctp（往 AI 自己的客户端发指令，不碰你的键盘）。',
    );
  }

  /**
   * **`--live` 少一样就报错退出，不降级。**
   *
   * 真跑和演练只能是两种状态。留一个"缺东西就当演练"的第三条路，
   * 代价是"你以为它在玩，其实它一动没动"——这个误会比少打两个字贵得多。
   */
  if (a.live) {
    const missing = [];
    if (a.driver !== 'mcctp') missing.push('--driver mcctp');
    if (!caps.length) missing.push('--allow injectInput');
    if (missing.length) {
      process.stderr.write([
        `❌ 给了 --live，但少了：${missing.join(' 和 ')}`,
        '',
        '   这次**不跑**（不降级成演练，避免"以为在玩其实没动"）。两个选择：',
        `     真跑：node apps/mc-now/serve.mjs --frames ${a.frames} --driver mcctp --allow injectInput --live`,
        `     演练：去掉 --live（一个键都不会按）`,
        '',
        '   注：--allow injectInput = 允许往 **AI 自己的客户端** 发输入指令，',
        '       不是允许动你的键盘 —— 你的键鼠和焦点全程不受影响。',
      ].join('\n') + '\n');
      process.exit(2);
    }
  }
  const live = a.live === true;

  const params = resolveParams({}).values;
  const safety = createSafety({ live, capabilities: Object.fromEntries(caps.map((c) => [c, true])), params: params.action });

  const driver = a.driver === 'mcctp'
    ? createMcctp({ dir: PROFILES.ai.dir, onLog: a.quiet ? null : (m) => process.stdout.write(`  [mcctp] ${m}\n`) })
    : createDryrun({ out: (l) => { if (!a.quiet) process.stdout.write(l); }, latencyMs: () => 300 });

  /**
   * 本体感觉探针：动作前后各问一次「我在哪」。
   *
   * 数据来自 `apps/mc-now/eye.mjs`（它背后是服务器 RCON 的 `/data get entity ai Pos`），
   * **只用来算位移** —— 具体坐标一个字都不会进提示词。
   * 探不到（旁观者没起）就自动退化成纯开环。
   */
  const posProbe = a.probe
    ? async () => {
      /**
       * 打 `/probe`（**实时**），不是 `/ai`（每秒一拍的快照）。
       *
       * 动作只有 120~700ms，拿一秒前的旧值去比，`turn` 会全读成 0°，
       * 模型收到「视角几乎没转」就再转一次 —— 实测 10 轮里 6 轮误报。
       */
      const r = await fetch(`${a.probe}/probe`, { signal: AbortSignal.timeout(1500) });
      if (!r.ok) return null;
      const o = await r.json();
      if (!o?.online || !Number.isFinite(o.x)) return null;
      /**
       * 全字段透传。
       *
       * `x/y/z/yaw/pitch` → 本体感觉（挪了几格、转了几度）
       * `air/food/hp/item/onGround/fall/fire` → 身体感觉（憋气、饿、受伤、手里拿什么）
       *
       * 这两样的共同点：**都是"你自己身上"的事**。坐标、附近实体、地形一律不在这里面。
       */
      return {
        x: o.x, y: o.y, z: o.z, yaw: o.yaw, pitch: o.pitch,
        air: o.air ?? null,
        onGround: o.onGround ?? null,
        food: o.food ?? null,
        item: o.item ?? null,
        hp: o.hp ?? null,
        fall: o.fall ?? 0,
        fire: o.fire ?? -1,
        /** 脚下 / 前方 2 格踩到什么（水、岩浆）—— 真人踩上去就知道。 */
        onWater: o.onWater === true,
        onLava: o.onLava === true,
        aheadWater: o.aheadWater === true,
        aheadLava: o.aheadLava === true,
      };
    }
    : null;
  const serve = createServe({
    outDir: a.out,
    /**
     * ⚠️ **不能写 `port: a.port ?? undefined`**。
     *
     * `createServe` 里是 `{ ...SERVE_DEFAULTS, ...opts }` —— 显式给一个 `undefined`
     * 会把默认的 8931 **覆盖掉**（spread 不跳过 undefined 键），于是
     * `Number(undefined) || undefined` = undefined，`server.listen(undefined)`
     * 就绑到**随机端口**上。表现：服务起来了、日志还打印 "http://127.0.0.1:2594"，
     * 而所有按 8931 来连的东西全部 `ECONNREFUSED`。
     */
    ...(a.port ? { port: a.port } : {}),
    host: a.host,
    width: a.width,
    height: a.height,
    fps: a.fps,
    driver,
    safety,
    params,
    frames: {
      kind: a.frames === 'file' || a.frames === 'client' ? a.frames : 'none',
      file: a.file,
      backend: a.capture,
    },
    overlay: normalizeOverlay(a.overlay ? {} : null),
    scenes: ['minecraft'],
    scanTier: a.scanTier,
    scanFov: a.scanFov,
    posProbe,
    chat: {
      kind: a.chat,
      logFile: a.serverLog ?? undefined,
      ignore: a.ignoreName ? a.ignoreName.split(',').map((x) => x.trim()).filter(Boolean) : ['ai'],
    },
  });

  const port = await serve.listen();
  let stopSynth = null;
  if (a.frames === 'synth') {
    stopSynth = synthFrames(serve, { width: a.width, height: a.height, fps: a.fps });
  }

  process.stdout.write([
    `▶ PlayNow 本地服务  http://${a.host}:${port}`,
    `  画面：${a.frames}${a.file ? ` (${a.file})` : ''}  ${a.width}x${a.height}@${a.fps}fps`,
    `  手：${driver.id}  live=${live}${live ? '' : '（dry-run，一个键都不按）'}`,
    driver.id === 'mcctp'
      ? '      ↳ 往 AI 客户端（D:/Minecraft/.ai）里的 mod 发指令；不碰你的键盘/鼠标/焦点'
      : '      ↳ dryrun：只打印，不动任何东西',
    `  聊天输入：${a.chat}${a.chat === 'off' ? '（玩家说话不会进来）' : '（游戏聊天框 → user_text）'}`,
    `  输出：${serve.outDir}`,
    '  接口：POST /play  GET /next  GET /status  POST /stop  GET /health',
    '',
  ].join('\n'));

  const bye = async () => {
    if (stopSynth) stopSynth();
    await serve.close();
    process.exit(0);
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}

main().catch((e) => {
  process.stderr.write(`起不来：${e?.message ?? e}\n`);
  process.exit(1);
});
