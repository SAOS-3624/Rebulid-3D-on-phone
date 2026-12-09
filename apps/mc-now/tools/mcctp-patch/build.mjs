#!/usr/bin/env node
/**
 * packages/visual/tools/mcctp-patch/build.mjs — **给 mcctp 打「按住左键」补丁**，产出可以直接用的 jar。
 *
 * ## 为什么要打补丁，而不是改 JS
 *
 * MC 的挖掘进度存在客户端：`attackKey.isPressed()` 一旦变 false，
 * `MinecraftClient` 立刻 `cancelBlockBreaking()`，进度清零。
 * 原版 mcctp 的 `attack` 只会 `pressPulse(key, 3)`（按 3 tick 就松），
 * 于是「挖木头」这件事在协议层就**没有可能**做出来 —— 不在 JS 的能力边界内。
 *
 * ## 为什么是"换一个 class"而不是重新 build 整个 mod
 *
 * 上游源码不在本地，重新搭 Fabric Loom 要下 MC jar + mappings + gradle（GitHub 还不通）。
 * 而 mod 的 class 已经是 **intermediary 命名**（`class_310` / `field_1886`），
 * 所以只要让 javac 看见几个**同名空壳类**（`stubs/`），就能编出一个字节码兼容的
 * `AttackHandler.class`，直接盖进原 jar。
 *
 * 运行时真实类由 Fabric 提供，桩类**永远不进 jar**（脚本最后会自检这一点）。
 *
 * ```
 * node tools/mcctp-patch/build.mjs                 # 产出 ../vendor/mcctp-1.2.0-dsh.jar
 * node tools/mcctp-patch/build.mjs --from <jar> --out <jar>
 * node tools/mcctp-patch/build.mjs --verify        # 只验证产物（不编译）
 * ```
 */

import { spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const OUT_DIR = path.join(HERE, 'out');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

const FROM = String(arg('from', 'D:\\Minecraft\\.ai\\mods\\mcctp-1.2.0.jar'));
const OUT = String(arg('out', path.join(REPO, 'vendor', 'mcctp-1.2.0-dsh.jar')));
const VERSION = String(arg('version', '1.2.0-dsh'));
const VERIFY_ONLY = Boolean(arg('verify', false));

/**
 * 找 JDK 21 —— 🔴 必须是 21：原 jar 的 class 是 major 65，
 * 用 17 编出来的产物（major 61）混进去，Fabric 会在类加载时报 UnsupportedClassVersionError。
 */
function findJavac() {
  const explicit = arg('javac', null);
  if (explicit && explicit !== true) return String(explicit);
  const candidates = [
    process.env.JAVA21_HOME && path.join(process.env.JAVA21_HOME, 'bin', 'javac.exe'),
    'C:/Users/10437/AppData/Roaming/.hmcl/java/windows-x86_64/mojang-java-runtime-delta/bin/javac.exe',
    process.env.JAVA_HOME && path.join(process.env.JAVA_HOME, 'bin', 'javac.exe'),
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error('找不到 javac：用 --javac <path> 指定一个 JDK 21');
}

/** 从 MC 的 libraries 里挑一个 gson（只用于编译，jar 里本来就有 netty 那种内嵌依赖的包装方式） */
function findGson() {
  const explicit = arg('gson', null);
  if (explicit && explicit !== true) return String(explicit);
  const root = 'D:\\Minecraft\\.minecraft\\libraries\\com\\google\\code\\gson\\gson';
  if (existsSync(root)) {
    const vers = readdirSync(root)
      .filter((v) => existsSync(path.join(root, v, `gson-${v}.jar`)))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (vers.length) return path.join(root, vers[vers.length - 1], `gson-${vers[vers.length - 1]}.jar`);
  }
  throw new Error('找不到 gson.jar：用 --gson <path> 指定');
}

const run = (cmd, args, label, cwd) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, cwd });
  if (r.status !== 0) {
    throw new Error(`${label} 失败（exit ${r.status}）\n${r.stdout ?? ''}\n${r.stderr ?? ''}`);
  }
  return `${r.stdout ?? ''}${r.stderr ?? ''}`;
};

const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

/** 递归收集 .java */
function walkJava(dir, acc = []) {
  for (const n of readdirSync(dir)) {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) walkJava(p, acc);
    else if (n.endsWith('.java')) acc.push(p);
  }
  return acc;
}

/** 用 javap 自检：产物必须引用 field_1886，并且 class 版本是 65 */
function verify(jar, javac) {
  const javap = path.join(path.dirname(javac), 'javap.exe');
  const out = run(javap, ['-p', '-c', '-classpath', jar, 'com.mcctp.action.handlers.AttackHandler'], 'javap');
  const problems = [];
  if (!out.includes('field_1886')) problems.push('没有引到 attackKey（field_1886）');
  if (!out.includes('setPressed')) problems.push('没有调用 setPressed —— 还是短按');
  if (!out.includes('pressPulse')) problems.push('短按兜底没了（attack {n} 会失效）');

  const vOut = run(javap, ['-v', '-classpath', jar, 'com.mcctp.action.handlers.AttackHandler'], 'javap -v');
  const m = vOut.match(/major version:\s*(\d+)/);
  if (!m) problems.push('读不到 class 版本');
  else if (m[1] !== '65') problems.push(`class 版本是 ${m[1]}（必须 65 / Java 21）`);

  // 🔴 桩类绝不能漏进 jar：漏进去会和真的 net.minecraft.class_310 抢类名，表现是启动即崩
  const list = run(path.join(path.dirname(javac), 'jar.exe'), ['--list', '--file', jar], 'jar -t');
  for (const s of ['net/minecraft/class_310.class', 'net/minecraft/class_315.class',
    'net/minecraft/class_304.class', 'net/minecraft/class_746.class']) {
    if (list.includes(s)) problems.push(`桩类漏进 jar 了：${s}`);
  }
  if (!list.includes('com/mcctp/action/handlers/AttackHandler.class')) problems.push('AttackHandler.class 不在 jar 里');

  return problems;
}

if (!VERIFY_ONLY) {
  const javac = findJavac();
  const gson = findGson();
  if (!existsSync(FROM)) throw new Error(`源 jar 不存在：${FROM}`);

  rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(path.join(OUT_DIR, 'classes'), { recursive: true });

  const sources = [
    ...walkJava(path.join(HERE, 'stubs')),
    ...walkJava(path.join(HERE, 'src')),
  ];
  console.log(`javac：${javac}`);
  console.log(`编译 ${sources.length} 个源文件 …`);
  run(javac, [
    '--release', '21',
    '-encoding', 'UTF-8',
    '-proc:none',
    '-nowarn',
    '-d', path.join(OUT_DIR, 'classes'),
    '-classpath', [FROM, gson].join(path.delimiter),
    ...sources,
  ], 'javac');

  const cls = path.join(OUT_DIR, 'classes', 'com', 'mcctp', 'action', 'handlers', 'AttackHandler.class');
  if (!existsSync(cls)) throw new Error('编译没产出 AttackHandler.class');

  // fabric.mod.json 改版本号：两个 jar 并存时能一眼看出装的是哪个
  const metaDir = path.join(OUT_DIR, 'meta');
  mkdirSync(metaDir, { recursive: true });
  /**
   * 🔴 `jar` 的 `-C` 只在 create/update 下有效，extract 不认（会默默解到当前目录）。
   * 所以这里换 cwd，而不是给 `-C`。
   */
  run(path.join(path.dirname(javac), 'jar.exe'),
    ['--extract', '--file', FROM, 'fabric.mod.json'], 'jar -x', metaDir);
  const modJson = path.join(metaDir, 'fabric.mod.json');
  const json = JSON.parse(readFileSync(modJson, 'utf8'));
  json.version = VERSION;
  writeFileSync(modJson, `${JSON.stringify(json, null, 2)}\n`);

  mkdirSync(path.dirname(OUT), { recursive: true });
  copyFileSync(FROM, OUT);
  const jarExe = path.join(path.dirname(javac), 'jar.exe');
  run(jarExe, ['--update', '--file', OUT, '-C', path.join(OUT_DIR, 'classes'),
    'com/mcctp/action/handlers/AttackHandler.class'], 'jar -u (class)');
  run(jarExe, ['--update', '--file', OUT, '-C', metaDir, 'fabric.mod.json'], 'jar -u (fabric.mod.json)');

  console.log(`\n产物：${OUT}`);
  console.log(`大小：${(statSync(OUT).size / 1024).toFixed(0)} KB`);
  console.log(`sha256：${sha256(OUT)}`);
} else {
  console.log(`只验证：${OUT}`);
}

const javac = findJavac();
const problems = verify(OUT, javac);
if (problems.length) {
  console.error('\n❌ 自检没过：');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log('\n✅ 自检通过：引用 field_1886 / 有 setPressed / 保留 pressPulse / major 65 / 无桩类泄漏');
