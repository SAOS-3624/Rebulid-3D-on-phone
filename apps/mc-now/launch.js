/**
 * launch.js — 起一个**独立的 MC 客户端**要的全部脏活：拼 java 命令、同步 mod、写设置、挪窗口。
 *
 * ## 为什么不调 HMCL
 *
 * HMCL 起 GUI 会抢焦点、要选账号、还会自己改版本 json。这里直接按版本 json 拼 classpath
 * 起 JVM，参数完全可控（`--width/--height/--quickPlayMultiplayer`），也不弹启动器。
 *
 * ## 为什么 mods 要"同步"而不是 junction 整个整合包
 *
 * 旧做法（`.cam/mods` 是指向整合包的 junction）有两个问题：
 * 1. 往里面加 MCCTP 就等于**改用户的整合包**；
 * 2. 整合包里 43 个 mod 有版本打架的（实测 `Controlify × Zoomify` 启动就抛
 *    `AbstractMethodError`），那些崩和 AI 一点关系都没有。
 * 所以 AI 客户端只装**三个**：fabric-api + sodium + mcctp。
 * ⚠️ **不装 MCSTP**：那个会把位置/血/附近实体推过来，这个 AI 是纯视觉的。
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { MOD_SOURCES } from './clients.js';
import { findPython, CAPTURE_PY } from '../../packages/core/shot.js';

/**
 * 仓库根（`vendor/` 里的 jar 用相对它的路径 —— `from:'vendor'` 那一条）。
 *
 * 🔴 这里是 `../..`：2026-12-04 目录重排后本文件在 `apps/mc-now/launch.js`，
 * 再只往上数一层是 `apps/`，`vendor/` 就永远"找不到" —— 表现是每次启动都喊
 * 「缺 mod mcctp」，而真正要命的是：**重编的补丁 jar 从来没被铺进客户端**，
 * 于是"改了补丁没效果"（正是下面 `from:'vendor'` 那段注释要防的坑）。
 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * 下下来的 jar 要验这个。
 *
 * 之前这里**漏了定义**（只有 import 没有函数），于是 `syncMods` 一走到"从网上下"
 * 那条分支就抛 `sha256 is not defined`，被 catch 吃掉写成"下载失败" ——
 * 表现是"mcctp 装不上"，而真正的原因跟网络一点关系都没有。
 */
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** HMCL 自带的 Java 21（这台机器上就在这儿）。 */
export function findJava() {
  const candidates = [
    process.env.JAVA_HOME && join(process.env.JAVA_HOME, 'bin', 'java.exe'),
    join(homedir(), 'AppData', 'Roaming', '.hmcl', 'java', 'windows-x86_64',
      'mojang-java-runtime-delta', 'bin', 'java.exe'),
    'java',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'java') return c;
    if (existsSync(c)) return c;
  }
  return 'java';
}

/**
 * 一个 library 的 jar 全路径。
 *
 * ⚠️ **不能只看 `downloads.artifact.path`**：HMCL 生成的版本 json 里，Fabric 那三个库
 * （`fabric-loader` / `intermediary` / `sponge-mixin`）**只有 name、没有 path**。
 * 只看 path 会把它们整条漏掉，结果就是 `ClassNotFoundException: ...KnotClient`——
 * JVM 起来又立刻退，日志还只剩一行看不懂的类名。
 */
function libraryJar(mcDir, lib) {
  const fromJson = lib.downloads?.artifact?.path;
  if (fromJson) return join(mcDir, 'libraries', fromJson);
  const m = /^([^:@]+):([^:@]+):([^:@]+)$/.exec(lib.name ?? '');
  if (!m) return null;
  const [, group, artifact, version] = m;
  return join(mcDir, 'libraries', ...group.split('.'), artifact, version, `${artifact}-${version}.jar`);
}

/**
 * 拼一条完整 java 命令。**不启动**，返回 `{java, args, gameDir, missing}`。
 * `--dry-run` 和真启动走同一份逻辑，不会出现"演示能跑、真跑不对"。
 */
export function buildJavaCommand({
  mcDir, version, user, gameDir, width = 1280, height = 720, xmx = '2G', server = null,
} = {}) {
  const verDir = join(mcDir, 'versions', version);
  const jsonPath = join(verDir, `${version}.json`);
  if (!existsSync(jsonPath)) throw new Error(`找不到版本描述：${jsonPath}`);
  const doc = JSON.parse(readFileSync(jsonPath, 'utf8'));

  const libs = [];
  const missing = [];
  for (const lib of doc.libraries ?? []) {
    if (lib.natives) continue; // natives 已由 HMCL 解压成目录，不再进 classpath
    const full = libraryJar(mcDir, lib);
    if (!full) continue;
    if (existsSync(full)) libs.push(full);
    else missing.push(`${lib.name} → ${full}`);
  }
  const clientJar = join(verDir, `${doc.jar ?? version}.jar`);
  if (existsSync(clientJar)) libs.push(clientJar);

  const args = [
    `-Xmx${xmx}`,
    `-Djava.library.path=${join(verDir, 'natives-windows-x86_64')}`,
    '-cp', libs.join(';'),
    doc.mainClass,
    '--username', user,
    '--version', version,
    '--gameDir', gameDir,
    '--assetsDir', join(mcDir, 'assets'),
    '--assetIndex', String(doc.assetIndex?.id ?? '29'),
    // 离线账号：uuid 只要够长、token 随便填，服务端 online-mode=false 就收
    '--uuid', '00000000000000000000000000000001',
    '--accessToken', '0',
    '--userType', 'legacy',
    '--versionType', 'release',
    '--width', String(width),
    '--height', String(height),
  ];
  if (server) args.push('--quickPlayMultiplayer', server);

  return { java: findJava(), args, gameDir, clientJar, libCount: libs.length, missing };
}

/** 把设置写进这个客户端自己的目录。**不碰用户的 options.txt。** */
export function writeOptions(gameDir, lines, { fps = null } = {}) {
  mkdirSync(gameDir, { recursive: true });
  const file = join(gameDir, 'options.txt');
  const out = lines.map((s) => (s.startsWith('maxFps:') && fps != null ? `maxFps:${fps}` : s));
  writeFileSync(file, `${out.join('\n')}\n`, 'utf8');
  return file;
}

/** MCCTP 的端口写进它自己的配置目录（mod 启动时读这份）。 */
export function writeMcctpConfig(gameDir, { port = 8765, tickInterval = 1 } = {}) {
  const dir = join(gameDir, 'config');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'mcctp.json');
  writeFileSync(file, `${JSON.stringify({ port, tickInterval }, null, 2)}\n`, 'utf8');
  return file;
}

/** 在目录里找符合前缀的 jar（`sodium` 会命中 `sodium-fabric-0.8.2+mc1.21.11.jar`）。 */
function findJarByPrefix(dir, prefix) {
  if (!existsSync(dir)) return null;
  const names = readdirSync(dir).filter((n) => n.endsWith('.jar') && n.startsWith(prefix));
  if (!names.length) return null;
  // 多个版本时取修改时间最新的那个
  names.sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs);
  return join(dir, names[0]);
}

/**
 * 把 AI 客户端要的 mod 同步进它的 mods 目录。
 *
 * 规则：
 * - 目标目录里已有同前缀的 jar → 留着（`vendor` 那类除外，见下）
 * - 没有 → 从整合包拷 / 从 `vendor/` 拷 / 从网上下（下完验 sha256）
 * - 目标目录里**不在白名单里**的 jar → 删掉（半新半旧最难受）
 *
 * 🔴 **`from:'vendor'` 必须"以仓库为准"**：仓库里的 jar 是打过补丁的，
 * mods 目录里那份可能是上一个版本（甚至原版 1.2.0）。所以这一条不看"有没有"，
 * 而是**删掉同前缀的旧 jar、把 vendor 这份铺上去**。否则改了补丁却毫无效果。
 *
 * @param {object} o
 * @param {string[]|null} [o.prefixes] 只同步这几个前缀（默认 `MOD_SOURCES` 全部）。
 *   **旁观者档案必须传 `['fabric-api','sodium']`** —— 它的 mcctp 会去抢 AI 那个
 *   客户端已经在用的 8765 端口，表现是"两个客户端里有一个没手"，很难查。
 * @returns {Promise<{files:string[], downloaded:string[], removed:string[], missing:string[]}>}
 */
export async function syncMods({
  dest, modpackModsDir, cacheDir, allowDownload = true, log = () => {}, prefixes = null,
}) {
  mkdirSync(dest, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  const files = [];
  const downloaded = [];
  const missing = [];
  const allow = Array.isArray(prefixes) && prefixes.length ? prefixes : null;
  const sources = allow ? MOD_SOURCES.filter((s) => allow.includes(s.prefix)) : MOD_SOURCES;
  const wanted = [];
  const removed = [];

  for (const spec of sources) {
    wanted.push(spec.prefix);

    /**
     * `vendor`：仓库是唯一真源。先把同前缀的旧 jar 清掉再铺，保证"代码改了 jar 也改了"。
     */
    if (spec.from === 'vendor') {
      const src = join(REPO_ROOT, spec.file);
      if (!existsSync(src)) { missing.push(`${spec.prefix}（仓库里没有 ${spec.file}）`); continue; }
      const name = spec.file.split('/').pop();
      for (const n of readdirSync(dest)) {
        if (!n.endsWith('.jar') || !n.startsWith(spec.prefix) || n === name) continue;
        try { unlinkSync(join(dest, n)); removed.push(n); } catch { /* 占用中，下次再说 */ }
      }
      const dst = join(dest, name);
      copyFileSync(src, dst);
      log(`  + ${name} ← vendor（补丁版 ${spec.version ?? ''}）`);
      files.push(dst);
      continue;
    }

    const existing = findJarByPrefix(dest, spec.prefix);
    if (existing) { files.push(existing); continue; }

    if (spec.from === 'modpack') {
      const src = findJarByPrefix(modpackModsDir, spec.prefix);
      if (!src) { missing.push(`${spec.prefix}（整合包里没找到：${spec.prefix}-*.jar）`); continue; }
      const dst = join(dest, src.split(/[\\/]/).pop());
      copyFileSync(src, dst);
      log(`  + ${dst.split(/[\\/]/).pop()} ← 整合包`);
      files.push(dst);
      continue;
    }

    // download
    const name = spec.url.split('/').pop();
    const cached = join(cacheDir, name);
    if (!existsSync(cached)) {
      if (!allowDownload) { missing.push(`${name}（没下过，且 --no-download）`); continue; }
      log(`  ↓ ${name} …`);
      try {
        const res = await fetch(spec.url, { redirect: 'follow' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        const got = sha256(buf);
        if (spec.sha256 && got !== spec.sha256) {
          throw new Error(`sha256 不对：期望 ${spec.sha256.slice(0, 12)}…，实际 ${got.slice(0, 12)}…`);
        }
        writeFileSync(cached, buf);
        downloaded.push(name);
        log(`  ↓ ${name} 完成（${(buf.length / 1024).toFixed(0)}KB，sha256 对上了）`);
      } catch (e) {
        missing.push(`${name}（下载失败：${e?.message ?? e}）`);
        continue;
      }
    }
    const dst = join(dest, name);
    copyFileSync(cached, dst);
    files.push(dst);
  }

  // 清理：只删"看起来像 mod 的"（.jar），并且不属于白名单前缀的那些
  for (const n of readdirSync(dest)) {
    if (!n.endsWith('.jar')) continue;
    if (wanted.some((p) => n.startsWith(p))) continue;
    try { unlinkSync(join(dest, n)); removed.push(n); } catch { /* 占用中，下次再说 */ }
  }

  return { files, downloaded, removed, missing };
}

/**
 * 把窗口挪到屏幕外。
 *
 * ⚠️ **不能最小化**：最小化 = 客户区 0×0 = GPU 停止渲染 = 抓回来是冻结帧（实测）。
 * 挪走就是"看不见但还在画"。
 */
export function parkWindow(pid, { timeoutMs = 60000 } = {}) {
  const py = findPython();
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const r = spawnSync(py, [CAPTURE_PY, 'park', '--pid', String(pid)], {
      encoding: 'utf8', timeout: 8000, windowsHide: true,
    });
    if (r.status === 0 && /ok=true/i.test(r.stdout || '')) return true;
    // 同步等一下（这里在无 async 的循环里，Atomics.wait 是最干净的睡法）
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  }
  return false;
}

export { findPython };
