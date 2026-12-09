#!/usr/bin/env node
/**
 * apps/mc-now/run-ai.mjs — **一条命令把整台"AI 玩游戏的机房"开起来**。
 *
 * ## 为什么要有它
 *
 * 这个系统现在有 7 个进程，启动顺序还互相依赖（服务器 → 客户端 → 服务 → 假宿主 →
 * 旁观者 → 巡检）。手工敲一遍要五分钟，中途错一个参数就是"看起来在跑其实没跑"。
 *
 * ## 它管的东西
 *
 * | # | 进程 | 干什么 | 挂了怎么办 |
 * |---|---|---|---|
 * | 1 | MC 服务器 | 1.21.11 独立服（RCON 开着） | **不重启**（崩了就是世界出问题，得人看） |
 * | 2 | ai 客户端 | AI 玩家的身体（眼睛 + 手） | 重启，最多 4 次 |
 * | 3 | eye 客户端 | 旁观者（第三个窗口，第三人称摄像机） | 重启，最多 6 次 |
 * | 4 | serve | 出图 + 动作池（:8931） | 重启 |
 * | 5 | fake-host | "模型那一侧"，deepseek-flash 看图选动作 | 重启 |
 * | 6 | eye.mjs | RCON 采样 + 跟拍 + 报警（:8933） | 重启 |
 * | 7 | watch.mjs | 抓旁观画面 → 巡检卡 | 重启 |
 *
 * ## 它**不**做的事
 *
 * - 不碰你的键盘鼠标、不抢前台（AI 的键全在它自己那个客户端进程里模拟）
 * - 不改你的客户端（用户的 `.minecraft` 只被读，不写）
 * - 不替你决定 AI 该干嘛（那是 fake-host / 你的事）
 *
 * ## 用法
 *
 *     node apps/mc-now/run-ai.mjs                       # 全自动跑，Ctrl-C 全关
 *     node apps/mc-now/run-ai.mjs --no-server           # 服务器已经开着（省一次世界加载）
 *     node apps/mc-now/run-ai.mjs --no-eye              # 不起旁观者（只有 AI 自己）
 *     node apps/mc-now/run-ai.mjs --scripted            # 用脚本动作代替模型（不花 token，验链路）
 *     node apps/mc-now/run-ai.mjs --assist              # 卡住时自动往游戏里喊一句（干预行为）
 *     node apps/mc-now/run-ai.mjs --dry-run             # 只打印要起什么，不真起
 */

import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const USAGE = `用法：node apps/mc-now/run-ai.mjs [选项]

  --no-server      服务器已经开着，不重复起
  --no-ai         不起 AI 客户端
  --no-eye        不起旁观者客户端（其余照旧，只是没第三视角画面）
  --no-watch      不起巡检（不抓图）
  --no-host       不起假宿主（你自己接管 /play）
  --scripted      假宿主用固定脚本（不花 token）
  --persona <字>   给模型一句人设
  --minutes <n>   **整套跑 n 分钟就自动全关**（默认 10；0 或不给 --no-timeout 也一样）
  --no-timeout    不限时长（会一直调模型烧 token，想清楚再开）
  --assist         卡住超过 40 秒就自动在游戏里喊一句（默认关，会干扰基线）
  --server-dir <目录>
  --java <路径>
  --dry-run
  --quiet
`;

const DEFAULTS = {
  java: process.env.DSH_JAVA
    || 'C:/Users/10437/AppData/Roaming/.hmcl/java/windows-x86_64/mojang-java-runtime-delta/bin/java.exe',
  serverDir: process.env.DSH_SERVER_DIR || 'D:/Minecraft/server',
  serverXmx: '2G',
  mcHostPort: '127.0.0.1:25565',
};

function parseArgv(argv) {
  const a = {
    server: true, ai: true, eye: true, watch: true, host: true,
    scripted: false, persona: '',
    /**
     * **整套跑多久就收工（分钟）。0 = 不限。**
     *
     * 默认 10 分钟不是随便定的：`fake-host --brain llm` 每分钟要调模型几十次，
     * 挂一晚上就是真金白银。用户明确说过"它一直在吃我的钱" ——
     * 所以这里**默认会自己停**，想长跑就显式给 `--minutes 60` / `--no-timeout`。
     */
    minutes: 10,
    assist: false,
    java: DEFAULTS.java, serverDir: DEFAULTS.serverDir,
    dryRun: false, quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--no-server') a.server = false;
    else if (k === '--no-ai') a.ai = false;
    else if (k === '--no-eye') a.eye = false;
    else if (k === '--no-watch') a.watch = false;
    else if (k === '--no-host') a.host = false;
    else if (k === '--scripted') a.scripted = true;
    else if (k === '--persona') a.persona = next();
    else if (k === '--minutes') a.minutes = Number(next());
    else if (k === '--no-timeout') a.minutes = 0;
    else if (k === '--assist') a.assist = true;
    else if (k === '--server-dir') a.serverDir = next();
    else if (k === '--java') a.java = next();
    else if (k === '--dry-run') a.dryRun = true;
    else if (k === '--quiet') a.quiet = true;
    else if (k === '-h' || k === '--help') { process.stdout.write(USAGE); process.exit(0); }
    else if (k.startsWith('--')) { process.stderr.write(`不认识的参数：${k}\n\n${USAGE}`); process.exit(1); }
  }
  return a;
}

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const NODE = process.execPath;
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** 带时间戳 + 进程名的日志。所有子进程的输出都汇到这一条流上。 */
function makeLog(quiet) {
  return (tag, line) => {
    if (quiet && tag !== '!!') return;
    const ts = new Date().toTimeString().slice(0, 8);
    for (const l of String(line).split('\n')) {
      if (!l.trim()) continue;
      process.stdout.write(`${ts} [${tag.padEnd(9)}] ${l}\n`);
    }
  };
}

/** 杀整棵进程树（Windows 上 child.kill 只杀直接子进程，MC 会被留下）。 */
function killTree(pid) {
  if (!pid) return;
  try {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch { /* 已经没了 */ }
}

async function main() {
  const a = parseArgv(process.argv.slice(2));
  const log = makeLog(a.quiet);
  const outDir = join(ROOT, 'out', 'watch');
  mkdirSync(outDir, { recursive: true });
  const stateFile = join(outDir, 'supervisor.json');

  /** 每个被管进程的记录。 */
  const procs = new Map();
  /** 关闭标志：Ctrl-C 之后所有重启逻辑都要停手。 */
  let stopping = false;

  function record(name, extra = {}) {
    const p = procs.get(name) ?? { name, restarts: 0, startedAt: null, pid: null, alive: false, logFile: null };
    Object.assign(p, extra);
    procs.set(name, p);
    return p;
  }

  function writeState() {
    const snap = {
      at: Date.now(),
      atText: new Date().toLocaleString('zh-CN'),
      procs: [...procs.values()].map((p) => ({
        name: p.name, pid: p.pid, alive: p.alive, restarts: p.restarts, startedAt: p.startedAt,
      })),
    };
    try { writeFileSync(stateFile, JSON.stringify(snap, null, 2)); } catch { /* 非关键 */ }
  }

  /**
   * 起一个受管子进程。
   * @param {string} name
   * @param {string} cmd 可执行文件
   * @param {string[]} args
   * @param {object} o
   * @param {string} [o.cwd]
   * @param {number} [o.maxRestarts] 0 = 不重启
   * @param {boolean} [o.inherit] 直通 stdio（MC 客户端必须，否则卡在 GL 初始化）
   * @param {(line:string)=>void} [o.onLine] 逐行回调（判 ready 用）
   */
  function startProc(name, cmd, args, o = {}) {
    if (a.dryRun) {
      log(name, `[dry-run] ${cmd} ${args.join(' ')}`);
      return null;
    }
    const p = record(name);
    if (stopping) return null;
    const logFile = join(outDir, `${name}.log`);
    p.logFile = logFile;
    p.startedAt = Date.now();

    const child = spawn(cmd, args, {
      cwd: o.cwd ?? ROOT,
      stdio: o.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
      windowsHide: !o.inherit,
      env: { ...process.env, ...(o.env ?? {}) },
    });
    p.pid = child.pid;
    p.alive = true;
    p.child = child;
    log(name, `▶ 起来 pid ${child.pid}`);

    if (!o.inherit) {
      let buf = '';
      const onChunk = (s) => {
        buf += s;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          try { appendFileSync(logFile, `${line}\n`); } catch { /* 盘满 */ }
          log(name, line);
          if (o.onLine) o.onLine(line);
        }
      };
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', onChunk);
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (s) => onChunk(String(s)));
    }

    child.on('exit', (code, sig) => {
      p.alive = false;
      p.pid = null;
      if (stopping) return;
      log(name, `✖ 退出 code=${code} sig=${sig}`);
      const max = o.maxRestarts ?? 0;
      if (p.restarts >= max) {
        log('!!', `${name} 已经重启过 ${p.restarts} 次，放弃`);
        return;
      }
      p.restarts += 1;
      const wait = Math.min(30000, 2000 * p.restarts);
      log(name, `↻ ${wait / 1000}s 后第 ${p.restarts}/${max} 次重启`);
      setTimeout(() => { if (!stopping) startProc(name, cmd, args, o); }, wait);
    });
    writeState();
    return child;
  }

  // ─────────────────────────────────────────── ① 服务器
  async function waitServerReady(ms = 180000) {
    // 先用 TCP 判断端口开没开（比读日志可靠：日志格式会随版本变）
    const t0 = Date.now();
    let sawPort = false;
    while (Date.now() - t0 < ms) {
      const r = spawnSync('powershell', ['-NoProfile', '-Command',
        `try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1',25565); $c.Close(); 'open' } catch { 'closed' }`],
      { encoding: 'utf8', timeout: 8000, windowsHide: true });
      if (/open/.test(r.stdout || '')) { sawPort = true; break; }
      await sleep(2000);
    }
    if (!sawPort) throw new Error('服务器 3 分钟内没开 25565');
    log('server', '✅ 25565 已监听');
    // 再等它真的能接受登录（"Done (" 那一行）
    const logFile = join(a.serverDir, 'logs', 'latest.log');
    const t1 = Date.now();
    while (Date.now() - t1 < 60000) {
      try {
        const txt = readFileSync(logFile, 'utf8');
        if (/Done \([\d.]+s\)! For help/.test(txt)) { log('server', '✅ 世界加载完成'); return; }
      } catch { /* 还没写 */ }
      await sleep(1500);
    }
    log('server', '⚠️ 没看到 "Done (…)"，但端口开了，继续');
  }

  if (a.server && !a.dryRun) {
    // 端口已经开着就别再起一个（会撞端口然后假死）
    const probe = spawnSync('powershell', ['-NoProfile', '-Command',
      `try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1',25565); $c.Close(); 'open' } catch { 'closed' }`],
    { encoding: 'utf8', timeout: 8000, windowsHide: true });
    if (/open/.test(probe.stdout || '')) {
      log('server', '25565 已经有人在听 —— 复用现有的服务器（不再起一个）');
      record('server', { alive: true, pid: null, restarts: 0, startedAt: Date.now() });
    } else {
      if (!existsSync(a.java)) throw new Error(`找不到 java：${a.java}（--java 指定）`);
      if (!existsSync(join(a.serverDir, 'server.jar'))) throw new Error(`找不到 server.jar：${a.serverDir}`);
      startProc('server', a.java, [`-Xmx${DEFAULTS.serverXmx}`, '-jar', 'server.jar', 'nogui'], {
        cwd: a.serverDir, maxRestarts: 0,
      });
      await waitServerReady();
    }
  }

  // ─────────────────────────────────────────── ② 两个 MC 客户端
  // ⚠️ launch-ai.mjs 内部用 stdio:'inherit' 起 JVM（换成 ignore 会卡在 OpenGL 初始化），
  //    所以这里也必须 inherit，否则那层 inherit 拿到的是管道，等于没继承。
  if (a.ai) {
    startProc('ai-client', NODE, [join(ROOT, 'tools', 'launch-ai.mjs'), '--mc', DEFAULTS.mcHostPort, '--client', 'ai'], {
      inherit: true, maxRestarts: 4,
    });
    await sleep(2500);           // 别两个客户端同一毫秒加载，GPU/磁盘会顶
  }
  if (a.eye) {
    startProc('eye-client', NODE, [join(ROOT, 'tools', 'launch-ai.mjs'), '--mc', DEFAULTS.mcHostPort, '--client', 'eye'], {
      inherit: true, maxRestarts: 6,
    });
    await sleep(2000);
  }

  // ─────────────────────────────────────────── ③ 本地服务
  startProc('serve', NODE, [
    join(ROOT, 'bin', 'serve.mjs'),
    '--frames', 'client', '--capture', 'window',
    '--driver', 'mcctp', '--live', '--allow', 'injectInput',
    '--chat', 'server',
    '--size', '800x450', '--fps', '12',
    '--port', '8931',
    '--out', 'out/play',
  ], { maxRestarts: 8 });

  // 等 serve 的 /health 通（后面起的都要靠它）
  if (!a.dryRun) {
    for (let i = 0; i < 60; i += 1) {
      const r = await fetch('http://127.0.0.1:8931/health').then((x) => x.json()).catch(() => null);
      if (r?.ok) { log('serve', '✅ /health ok'); break; }
      await sleep(1000);
    }
  }

  // ─────────────────────────────────────────── ④ 假宿主（"模型那一侧"）
  if (a.host) {
    const args = [
      join(ROOT, 'bin', 'fake-host.mjs'),
      '--brain', a.scripted ? 'scripted' : 'llm',
      '--minutes', String(a.minutes),
      '--out', 'out/play',
    ];
    if (a.persona) args.push('--persona', a.persona);
    startProc('host', NODE, args, { maxRestarts: 10 });
  }

  // ─────────────────────────────────────────── ⑤ 旁观者 + 巡检
  if (a.eye) {
    startProc('eye-rcon', NODE, [join(ROOT, 'bin', 'eye.mjs'), '--watch', 'ai', '--me', 'eye', '--port', '8933'], {
      maxRestarts: 10,
    });
  }
  if (a.watch && a.eye) {
    startProc('watch', NODE, [join(ROOT, 'bin', 'watch.mjs'), '--interval', '20', '--card-every', '60'], {
      maxRestarts: 10,
    });
  }

  // ─────────────────────────────────────────── ⑥ 干预（可选）
  if (a.assist && !a.dryRun) {
    const chatFile = join(ROOT, 'out', 'play', 'chat.jsonl');
    let lastAssistAt = 0;
    let lastRescueAt = 0;
    setInterval(async () => {
      const st = await fetch('http://127.0.0.1:8933/stats').then((r) => r.json()).catch(() => null);
      if (!st) return;
      const nowSec = st.stuckNowSec ?? 0;
      /**
       * 两级干预，各只做一次（带冷却）：
       *
       * | 卡了多久 | 做什么 | 为什么 |
       * |---|---|---|
       * | 40 秒 | 在游戏里喊一句（= 玩家说话） | 只给它一条**线索**，动不动还是它自己决定 |
       * | 150 秒 | 调 `/rescue` 把它 tp 回 4 秒前的位置 | 卡在碰撞箱里是**游戏的 bug**，真人也会 `/kill` 重登 |
       *
       * 都不改世界、不给坐标、不替它选动作。
       */
      if (nowSec >= 40 && Date.now() - lastAssistAt > 70000) {
        lastAssistAt = Date.now();
        const text = '别在原地转了：先 level 把视线放平，然后换一个方向走 3 米。';
        try {
          appendFileSync(chatFile, `${JSON.stringify({ role: 'user', text, at: Date.now() })}\n`);
          log('!!', `🤝 卡住 ${nowSec.toFixed(0)}s，替玩家说了一句：「${text}」`);
        } catch (e) { log('!!', `干预失败：${e?.message}`); }
      }
      if (nowSec >= 150 && Date.now() - lastRescueAt > 200000) {
        lastRescueAt = Date.now();
        const r = await fetch('http://127.0.0.1:8933/rescue', { method: 'POST' }).then((x) => x.json()).catch((e) => ({ ok: false, note: e.message }));
        log('!!', `🚑 卡住 ${nowSec.toFixed(0)}s 出不来 → 救援：${JSON.stringify(r).slice(0, 160)}`);
      }
    }, 5000).unref?.();
  }

  // ─────────────────────────────────────────── 收尾
  /**
   * 收工。
   *
   * ⚠️ **顺序有讲究**：先让服务器 `stop`（它要存盘，强杀会丢世界），
   * 再收其他。原来先 kill eye-rcon 再想发 `/cmd stop` —— 那会儿通道已经没了，
   * 于是"复用的服务器"永远停不掉，一直在后台空转。
   */
  const bye = async () => {
    if (stopping) return;
    stopping = true;
    log('!!', '收工：先让服务器存盘，再收其他进程');

    // ① 服务器：`stop` 命令（走 RCON 那条通道）→ 给它 5 秒
    let stoppedServer = false;
    try {
      const r = await fetch('http://127.0.0.1:8933/cmd', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cmd: 'stop' }),
        signal: AbortSignal.timeout(3000),
      });
      stoppedServer = r.ok;
      if (stoppedServer) log('!!', '已让服务器 stop（世界会正常存盘）');
    } catch { /* 通道没了就走强杀 */ }
    if (stoppedServer) await sleep(5000);

    // ② 其余（含"没能优雅退出"的服务器）
    for (const n of ['host', 'watch', 'eye-rcon', 'serve', 'ai-client', 'eye-client', 'server']) {
      const p = procs.get(n);
      if (p?.pid) killTree(p.pid);
    }
    writeState();
    setTimeout(() => process.exit(0), 1200);
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);

  // ─────────────────────────────────────────── 到点自动收工
  if (a.minutes > 0 && !a.dryRun) {
    /**
     * 把"要花多少"**在开跑之前**说清楚。
     *
     * 用户关过一次客户端，原因是"它一直在吃我的钱，我以为你不用了"。
     * 所以：① 默认自己会停；② 开跑就报量；③ 假宿主每 20 轮报一次账。
     * 数字不必精确（模型每轮 4~6k token），但**必须当场可见**。
     */
    const estCalls = a.scripted ? 0 : Math.round(a.minutes * 60);
    log('!!', `⏱ 这一轮只跑 ${a.minutes} 分钟，到点自动全关（连服务器一起）`);
    if (a.scripted) {
      log('!!', '   这次 --scripted：**一次模型都不调，不花钱**');
    } else {
      log('!!', `   大约 ${estCalls} 次模型调用（每秒 1 轮 × ${a.minutes} 分钟）`
        + ' —— 假宿主每 20 轮会报一次实际 token，随时可以 Ctrl-C');
    }
    log('!!', '   想长跑：--minutes 60；想真的不限：--no-timeout');
    const timer = setTimeout(() => {
      log('!!', `⏱ 到点了（${a.minutes} 分钟）—— 自动收工，不再烧 token`);
      bye();
    }, a.minutes * 60000);
    timer.unref?.();
    process.__dshShutdown = timer;
  }

  // 周期性写状态，方便外部（agent）判断谁死了
  setInterval(writeState, 5000).unref?.();

  log('!!', `机房已启动。状态 ${stateFile}`);
  log('!!', '巡检图：out/watch/latest.png · 报告：out/watch/report.md · 坐标：out/watch/pos.jsonl');
}

main().catch((e) => {
  process.stderr.write(`编排器挂了：${e?.stack || e}\n`);
  process.exit(1);
});
