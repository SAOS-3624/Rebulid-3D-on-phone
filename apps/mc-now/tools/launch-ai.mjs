#!/usr/bin/env node
/**
 * launch-ai.mjs — 起「AI 玩家」这个客户端：一个真 MC 客户端，独立账号、独立目录、窗口挪到屏幕外。
 *
 * ## 它和用户那个客户端的关系
 *
 * **零关系**：不同账号、不同 gameDir、不同 JVM、不同 settings。用户调灵敏度、
 * 换材质、开光影都影响不到它；它吃满 GPU 也影响不到用户（限 30 帧、视距 6）。
 *
 * ## 一条命令要做完的事
 *
 * 1. 找服务器（`--mc auto`：独立服 server.properties → 游戏日志 LAN 端口 → 广播，每个都 ping）
 * 2. 同步 mods（fabric-api + sodium 从整合包拷；mcctp 下载并验 sha256。**不装 MCSTP**）
 * 3. 写设置（`options.txt`）+ MCCTP 端口（`config/mcctp.json`）
 * 4. 起 JVM → 写 pid → 等窗口出来 → **挪到屏幕外**（不能最小化）
 *
 * ## 用法
 *
 *     node apps/mc-now/tools/launch-ai.mjs --mc auto                 # 常驻（保姆进程），Ctrl-C 收工
 *     node apps/mc-now/tools/launch-ai.mjs --mc auto --dry-run       # 只打印命令
 *     node apps/mc-now/tools/launch-ai.mjs --mc auto --no-park       # 窗口留在屏幕上（调试用）
 */

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

import { findServer } from '../discover.js';
import { MC_DIR, MC_VERSION, profile } from '../clients.js';
import {
  buildJavaCommand, parkWindow, syncMods, writeMcctpConfig, writeOptions,
} from '../launch.js';

const USAGE = `用法：
  node apps/mc-now/tools/launch-ai.mjs --mc auto                起 AI 玩家（连独立服/LAN 自己找）
  node apps/mc-now/tools/launch-ai.mjs --mc 127.0.0.1:25565     指定服务器
  node apps/mc-now/tools/launch-ai.mjs --mc auto --dry-run      只打印要跑的 java 命令
  node apps/mc-now/tools/launch-ai.mjs --client cam             起旧的"只渲染"客户端

选项：
  --client <ai|cam>   档案，默认 ai（ai = 眼睛+手，cam = 只渲染）
  --mc <auto|h:p>     服务器；auto 会自己找（独立服 → LAN 日志 → 广播）
  --mc-dir <目录>     整合包所在（默认 ${MC_DIR}）
  --version <名字>    版本档案名（默认 ${MC_VERSION}）
  --user <名字>       账号名（默认档案里的；离线登录，服务端要 online-mode=false）
  --width/--height    窗口尺寸，默认 1280x720
  --fps <n>           帧率上限（默认档案里的）
  --xmx <2G>          堆内存
  --no-park           窗口留在屏幕上（调试：你自己看它眼里的画面）
  --no-subtitles      关字幕（**抓帧必须开**：字幕是画面里一块每秒都在变的文字）
  --no-download       不联网下 mod（离线/已缓存时用）
  --no-sync-mods      完全不动 mods 目录
  --modpack-mods <目录>  从哪儿拷 fabric-api/sodium（默认整合包自己的 mods）
  --detach            起完就退出，不当保姆（不推荐：MC 可能起不来）
  -h, --help
`;

function parseArgs(argv) {
  const a = {
    'no-subtitles': false,
    client: 'ai', mc: null, mcDir: MC_DIR, version: MC_VERSION, user: null,
    width: null, height: null, fps: null, xmx: null,
    park: true, download: true, syncMods: true, modpackMods: null,
    dryRun: false, detach: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--client') a.client = next();
    else if (k === '--mc') a.mc = next();
    else if (k === '--mc-dir') a.mcDir = next();
    else if (k === '--version') a.version = next();
    else if (k === '--user') a.user = next();
    else if (k === '--width') a.width = Number(next()) || null;
    else if (k === '--height') a.height = Number(next()) || null;
    else if (k === '--fps') a.fps = Number(next()) || null;
    else if (k === '--xmx') a.xmx = next();
    else if (k === '--no-park') a.park = false;
    else if (k === '--no-subtitles') a['no-subtitles'] = true;
    else if (k === '--no-download') a.download = false;
    else if (k === '--no-sync-mods') a.syncMods = false;
    else if (k === '--modpack-mods') a.modpackMods = next();
    else if (k === '--dry-run') a.dryRun = true;
    else if (k === '--detach') a.detach = true;
    else if (k === '-h' || k === '--help') { process.stdout.write(USAGE); process.exit(0); }
    else if (k.startsWith('--')) { process.stderr.write(`不认识的参数：${k}\n\n${USAGE}`); process.exit(1); }
  }
  return a;
}

/** `--mc auto` → 真的找一个能连的服务器（每个候选都做状态查询，不许"猜端口"）。 */
async function resolveServer(a) {
  if (!a.mc || a.mc === 'auto') {
    process.stdout.write('🔍 找能连的服务器（按状态查询验版本）…\n');
    const r = await findServer({ gameDir: a.mcDir });
    if (!r.port) {
      process.stderr.write(
        '没找到服务器。\n'
        + '  · 独立服：D:\\Minecraft\\server\\开服.cmd（端口在 server.properties）\n'
        + '  · 单机：游戏里 ESC →「对局域网开放」（每次进世界都要点一次）\n',
      );
      process.exit(2);
    }
    process.stdout.write(
      `🔍 ${r.host}:${r.port}  ${r.version ?? '?'}  「${r.motd ?? ''}」  `
      + `在线 ${r.players?.online ?? '?'}/${r.players?.max ?? '?'}（${r.from}）\n`,
    );
    return `${r.host}:${r.port}`;
  }
  return a.mc;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const p = profile(a.client);

  const width = a.width ?? p.width;
  const height = a.height ?? p.height;
  const xmx = a.xmx ?? p.xmx;
  const fps = a.fps ?? p.fps;
  const user = a.user ?? p.user;
  const gameDir = p.dir;
  const modpackMods = a.modpackMods
    ?? join(a.mcDir, 'versions', a.version, 'mods');

  const server = a.dryRun && !a.mc ? null : await resolveServer(a);

  // ① mods（只对声明了 mods 的档案；cam 用 junction，不管理）
  if (a.syncMods && p.mods) {
    process.stdout.write(`🧩 同步 mods → ${join(gameDir, 'mods')}（${p.mods.join(' + ')}）\n`);
    const r = await syncMods({
      dest: join(gameDir, 'mods'),
      modpackModsDir: modpackMods,
      cacheDir: join(gameDir, '.cache', 'mods'),
      allowDownload: a.download,
      /**
       * ⚠️ 必须按档案过滤。
       *
       * 不过滤的话，旁观者客户端（`eye`）也会被塞一份 mcctp —— 它进世界时会去绑
       * AI 那个客户端已经在用的 8765，抢不到就抛异常，表现是"两个客户端里有一个不对劲"。
       * 旁观者不需要手，也不需要状态：它只负责被 tp 到一个位置然后被拍照。
       */
      prefixes: p.mods,
      log: (l) => process.stdout.write(`${l}\n`),
    });
    if (r.removed.length) process.stdout.write(`  - 清掉不属于这套的 ${r.removed.length} 个：${r.removed.join(', ')}\n`);
    if (r.missing.length) {
      process.stderr.write(`⚠️ 缺 mod：\n${r.missing.map((m) => `   · ${m}`).join('\n')}\n`);
      process.stderr.write('   装不上 MCCTP 就没有手（它只负责发动作，不推状态）\n');
    }
  }

  // ② 设置
  mkdirSync(gameDir, { recursive: true });
  // `native` 抓帧通道靠"按 F2 → 等游戏写出新 PNG"，目录不存在它会直接失败。
  // 第一次进世界前这个目录是空的（MC 只在第一次截图时才建），所以这里先建好。
  mkdirSync(join(gameDir, 'screenshots'), { recursive: true });
  /**
   * 抓帧时**必须关字幕**（`--no-subtitles`）。
   *
   * 字幕是 AI 的"耳朵"（附近怪叫/挖方块/开门都会变成屏幕上的字），但它是
   * **画面右下角一块会变色的黑底文字** —— 抓帧链路里这就是一片每秒都在变的像素：
   * 双目的对应点找不到（它零视差）、语义掩膜会把它当地面/障碍、VO 会把它当运动。
   * 实测 `trajopen` 第一版右下角就有 "Chicken clucks / Pig oinks"，整批帧作废重抓。
   */
  const optLines = a['no-subtitles']
    ? p.options.map((l) => (l.startsWith('showSubtitles:') ? 'showSubtitles:false' : l))
    : p.options;
  const optsFile = writeOptions(gameDir, optLines, { fps });
  if (p.port) {
    writeMcctpConfig(gameDir, { port: p.port, tickInterval: 1 });
  }

  // ③ 命令
  let cmd;
  try {
    cmd = buildJavaCommand({
      mcDir: a.mcDir, version: a.version, user, gameDir,
      width, height, xmx, server,
    });
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
  process.stdout.write(`📁 ${gameDir}\n📝 ${optsFile}\n🧱 ${cmd.libCount} 个 jar\n`);
  if (cmd.missing?.length) {
    process.stdout.write(`⚠️ ${cmd.missing.length} 个库文件找不到（多半不影响，真缺会 ClassNotFound）：\n`);
    for (const m of cmd.missing.slice(0, 6)) process.stdout.write(`   ${m}\n`);
  }

  if (a.dryRun) {
    process.stdout.write(`\n${cmd.java}\n${cmd.args.map((x) => (x.includes(' ') ? `"${x}"` : x)).join(' ')}\n`);
    return;
  }

  // ④ 起 JVM
  //
  // ⚠️ 不要 detached、不要 stdio:'ignore'：实测 detached 的子进程秒退（连日志都不写），
  // `stdio:'ignore'` 会卡在 OpenGL 初始化（进程活着、窗口永远不出现）。
  // 唯一稳定的组合 = **inherit + 保姆进程活着**。
  const child = spawn(cmd.java, cmd.args, {
    cwd: gameDir,
    stdio: 'inherit',
    windowsHide: false,
  });
  try {
    writeFileSync(join(gameDir, p.pidFile), String(child.pid));
  } catch { /* 写不了 pid 就退回按标题匹配 */ }

  process.stdout.write(
    `\n🚀 ${p.label} 已启动（pid ${child.pid}）· 账号 ${user} · ${width}×${height} · ${fps} 帧 · 静音\n`
    + `   日志 ${join(gameDir, 'logs', 'latest.log')}\n`
    + (p.port ? `   遥控口 127.0.0.1:${p.port}（进世界之后才开）\n` : ''),
  );

  // ⑤ 窗口出来就挪到屏幕外（轮询而不是死等：MC 启动 20~60 秒不定）
  if (a.park) {
    const ok = parkWindow(child.pid, { timeoutMs: 120000 });
    process.stdout.write(ok
      ? '   窗口已挪到屏幕外（你看不见它，但它在渲染）\n'
      : '   ⚠️ 没能挪走窗口（capture.py park 失败）—— 它可能还在屏幕上\n');
  } else {
    process.stdout.write('   窗口留在屏幕上（--no-park），你自己看它眼里的画面\n');
  }

  if (a.detach) {
    child.unref();
    process.stdout.write('   （--detach：保姆进程退出，MC 可能因此卡在初始化）\n');
    return;
  }
  child.on('exit', (code) => {
    process.stdout.write(`\n客户端退出（code ${code}）\n`);
    process.exit(code ?? 0);
  });
}

main().catch((e) => {
  process.stderr.write(`${e?.stack || e}\n`);
  process.exit(1);
});
