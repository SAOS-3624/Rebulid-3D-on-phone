#!/usr/bin/env node
/**
 * apps/mc-now/tools/probe-play.mjs — **完整的测试链路：体检 → 搭考场 → 跑 → 判 → 归因**。
 *
 * ## 一条命令干完以前六件手工活
 *
 * 以前跑一轮是：
 *
 * ```
 * 起服务端 → 起客户端 → 进世界 → 手动 tp/setblock 摆场景 → 跑 play-now 60 秒
 * → 翻 actions.jsonl → 翻 events.jsonl → 另开一个窗口看 ai-state → 自己想"这算过没过"
 * ```
 *
 * 现在：
 *
 * ```bash
 * node apps/mc-now/tools/probe-play.mjs --scenario chop
 * ```
 *
 * 出来的是这个（这一层就是"让日志自己会说话"）：
 *
 * ```
 * ════════ chop · FAIL ════════
 *   判据
 *     ✓ 观测      62 拍有效（要求 ≥10）
 *     ✗ 效果      oak_log +0（要求 ≥1）
 *     ✗ 够得着    3 次动手动作里，有 3 次准星最近的方块 >4.5 m
 *   归因  看得见、够不着：动手时准星最近的方块 8.0 m（交互 4.5 m），3 次白按
 *   下一步  走接近再挖（chopNearest 的 walkUntilBlocked），别指望模型估距离
 *   证据  runs/play-chop-20261204-161500/
 * ```
 *
 * ## 四种用法
 *
 * ```bash
 * node apps/mc-now/tools/probe-play.mjs --preflight              # 只体检，不跑
 * node apps/mc-now/tools/probe-play.mjs --scenario chop          # 跑一轮（会重建考场）
 * node apps/mc-now/tools/probe-play.mjs --scenario chop --repeat 5   # 连跑 5 轮，报通过率
 * node apps/mc-now/tools/probe-play.mjs --replay runs/xxx        # 只判一批已有日志（不用 MC）
 * node apps/mc-now/tools/probe-play.mjs --scenario walk --seconds 30 --verbose
 * ```
 *
 * ## 它**不**做的事
 *
 * - 不起服务端、不起客户端（那是 `launch-ai.mjs` 的事，且要占 GPU/屏幕）；
 *   体检会把缺哪一步、该敲什么命令直接打出来。
 * - 不改任何阈值来自欺欺人：判据参数在 `packages/bench/verdict.mjs` 的 `EXPECT` 里，
 *   改它要在提交信息里写清楚为什么。
 */

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, createWriteStream } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { connectRcon } from '../rcon.js';
import { readRun } from '../observe/logs.mjs';
import { judge, EXPECT } from '../../../packages/bench/verdict.mjs';
import { SCENES, measureBrightness, scenarioNames, verifyScene } from './harness/scenes.mjs';
import { preflight, formatPreflight } from './harness/preflight.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

const arg = (n, d = null) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const flag = (n) => process.argv.includes(`--${n}`);

const SCENARIO = String(arg('scenario', 'chop'));
const USER = String(arg('user', 'ai'));
const PORT = Number(arg('port', 25575));
const PASS = String(arg('pass', 'dsh-play-now-2026'));
const MODS = String(arg('mods', 'D:\\Minecraft\\.ai\\mods'));
const REGION = String(arg('region', 'D:\\Minecraft\\server\\world\\region'));
const REPLAY = arg('replay', null);
const ONLY_PREFLIGHT = flag('preflight');
const NO_SCENE = flag('no-scene');
const KEEP_SCENE = flag('keep-scene');
const VERBOSE = flag('verbose');
const BRAIN = String(arg('brain', 'llm'));
const BRAIN_MODEL = String(arg('brain-model', 'deepseek-flash'));
const OUT_ROOT = resolve(String(arg('out-root', 'runs')));
const SECONDS = Number(arg('seconds', 0)) || null;
/** `--repeat N`：连跑 N 轮，报通过率（单轮 PASS 是噪声，见方案 §F） */
const REPEAT = Math.max(1, Math.min(20, Number(arg('repeat', 1)) || 1));

const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** 打一条分隔标题 */
const banner = (t) => `\n${'═'.repeat(6)} ${t} ${'═'.repeat(Math.max(0, 58 - String(t).length))}`;

function printReport({ scenario, scenarioLabel, runDir, verdict, seconds }) {
  const { checks, numbers, attribute, warned = [] } = verdict;
  const verdictText = verdict.pass ? (warned.length ? 'PASS（有浪费）' : 'PASS') : 'FAIL';
  console.log(banner(`${scenario} · ${verdictText}`));
  if (scenarioLabel) console.log(`  ${scenarioLabel}`);
  console.log('  判据');
  for (const c of checks) {
    // `—` = 判不了（没有观测时，"够得着"无从谈起）；`⚠️` = 做成了但这处有浪费
    const mark = c.ok ? '✓' : (c.na ? '—' : (c.hard ? '✗' : '⚠️'));
    console.log(`    ${mark} ${c.title.padEnd(4, '　')}  ${c.detail}`);
  }
  console.log(`\n  数字  state ${numbers.okStates}/${numbers.states} · 事件 ${numbers.events}`
    + ` · 动作 ${numbers.actions}（失败 ${numbers.failActions}）· 动手 ${numbers.chopActions} 次`);
  console.log(`        准星最远 ${numbers.maxAimAtChop} m · 够不着 ${numbers.unreachableChops} 次`
    + ` · 对空气 ${numbers.skyChops} 次 · 卡住最长 ${numbers.stuckMax} 拍 · 最远位移 ${numbers.movedMax} m`
    + (numbers.invDelta != null ? ` · 木头 +${numbers.invDelta}` : ''));
  if (numbers.movingFrac != null) {
    console.log(`        流畅度：在动 ${Math.round(numbers.movingFrac * 100)}% 的时间`
      + ` · 最长连续静止 ${numbers.maxStillTicks} 拍（静止 = 位置变化 <5 cm/拍）`);
  }
  if (numbers.seconds) console.log(`        用时 ${numbers.seconds} s`);
  console.log(`\n  归因  ${attribute.text}`);
  if (attribute.hint) console.log(`  下一步  ${attribute.hint}`);
  console.log(`  证据  ${runDir}`);
  void seconds;
}

/** 失败时把"现场"打出来：最后几次动作 + 它们发生时的 state */
function printEvidence(run) {
  const acts = (run.actions ?? []).slice(-6);
  if (!acts.length) return;
  console.log('\n  最近的动作：');
  for (const a of acts) {
    const ok = a.ok === true ? '✓' : '✗';
    console.log(`    ${ok} ${String(a.action).padEnd(14)} ${String(a.decidedBy ?? '-').padEnd(9)}`
      + ` ${String(a.elapsedMs ?? 0).padStart(5)}ms  ${a.reason ?? ''} ${a.detail ? `· ${String(a.detail).slice(0, 60)}` : ''}`);
  }
  const states = (run.states ?? []).filter((s) => s.ok !== false).slice(-3);
  if (states.length) {
    console.log('  最后几拍观测：');
    for (const s of states) {
      console.log(`    ${String(s.at).slice(11, 19)}  pos(${(s.pos ?? []).join(',')})`
        + `  yaw ${s.yaw}°  准星 ${s.aim == null ? '空' : `${s.aim}m/${s.aimKind}`}`
        + `  木头 ${s.inv?.oak_log ?? '?'}${s.stuck ? `  ⚠️卡住${s.stuck}` : ''}`);
    }
  }
}

async function doReplay(dir) {
  const runDir = resolve(dir);
  const run = readRun(runDir);
  if (!run.states.length && !run.actions.length && !run.events.length) {
    console.error(`${runDir} 里没有 state.jsonl / actions.jsonl / events.jsonl —— 不是一个跑过的目录`);
    process.exit(2);
  }
  const expect = { ...(EXPECT[SCENARIO] ?? EXPECT.chop), ...(SCENES[SCENARIO]?.expect ?? {}) };
  const verdict = judge(run, { expect, seconds: run.manifest?.seconds ?? null });
  printReport({ scenario: SCENARIO, scenarioLabel: SCENES[SCENARIO]?.label, runDir, verdict });
  if (!verdict.pass) printEvidence(run);
  writeFileSync(join(runDir, 'report.json'), `${JSON.stringify({
    at: new Date().toISOString(), mode: 'replay', scenario: SCENARIO, ...verdict,
  }, null, 2)}\n`);
  process.exit(verdict.pass ? 0 : 1);
}

async function runOnce(scene, idx = 1) {
  const runDir = resolve(String(
    REPEAT > 1
      ? join(OUT_ROOT, `play-${SCENARIO}-${stamp()}-r${idx}`)
      : arg('run', join(OUT_ROOT, `play-${SCENARIO}-${stamp()}`)),
  ));

  // ── 体检
  const pf = await preflight({
    user: USER, port: PORT, password: PASS, modsDir: MODS, regionDir: REGION,
    outDir: ONLY_PREFLIGHT ? null : runDir,
    needFrame: !ONLY_PREFLIGHT ? true : true,
    needVisible: true,
  });
  for (const line of formatPreflight(pf.rows)) console.log(line);
  if (ONLY_PREFLIGHT) process.exit(pf.ok ? 0 : 2);
  if (!pf.ok) {
    console.error('\n体检没过，别跑 —— 上面每条 ✗ 后面都是修法。');
    process.exit(2);
  }
  mkdirSync(runDir, { recursive: true });

  // ── 搭考场
  const conn = await connectRcon({ port: PORT, password: PASS, timeoutMs: 8000 });
  const rc = async (c) => String(await conn.cmd(c));
  const cfg = { user: USER };
  try {
    if (!NO_SCENE) {
      console.log(`\n搭考场：${scene.label}`);
      const built = await scene.setup(rc, cfg);
      const v = await verifyScene(rc, SCENARIO, cfg);
      for (const r of v.rows) console.log(`  ${r.ok ? '✓' : '✗'} ${r.what}  ${r.detail}`);
      if (!v.ok) {
        console.error('考场没搭成 —— 大概率是上一轮留下的世界状态不对（换个原点或手工清一下）');
        process.exit(2);
      }
      /**
       * **考场也得"看得清"**（2026-12-04 用户一眼看出来的）：
       * 封闭房间忘了装灯 ⇒ 模型拿到黑屏 ⇒ "看不见"被当成"它笨"。
       * 这里直接抓一帧量亮度，太暗就不许跑。
       */
      try {
        const { grabFrame } = await import('../../../packages/core/shot.js');
        const frame = await grabFrame({ backend: pf.capture ?? 'window' });
        const lum = measureBrightness(frame);
        if (lum == null) {
          console.log('  ⚠️  量不了画面亮度（抓不到帧）');
        } else {
          const dark = lum < 45;
          console.log(`  ${dark ? '✗' : '✓'} 画面亮度 ${lum}/255${dark ? '（太暗，人眼和模型都看不清 —— 考场要装灯）' : ''}`);
          if (dark) {
            console.error('考场太暗，别跑：这一轮的"看不见"会全部记到 AI 头上。');
            process.exit(2);
          }
        }
      } catch (e) {
        console.log(`  ⚠️  量不了画面亮度：${e?.message ?? e}`);
      }
      writeFileSync(join(runDir, 'scene.json'), `${JSON.stringify({ scenario: SCENARIO, built, at: new Date().toISOString() }, null, 2)}\n`);
    }
  } finally {
    // 跑之前先把连接关掉：play-now 自己要连 RCON，别抢
    conn.close();
  }

  // ── 跑
  const seconds = SECONDS ?? scene.seconds;
  const args = [
    // 2026-12-04 目录重排后入口在 `apps/mc-now/main.mjs`（原来的 `bin/play-now.mjs` 壳已删）
    join(ROOT, 'main.mjs'),
    '--ai', '--watch',
    '--out', runDir,
    '--limit', String(seconds),
    '--actions', '--live',
    '--allow', 'injectInput,destroyBlocks',
    '--driver', 'mcctp',
    // 体检时探出来的通道：window 拿不到就用 native（慢 3 倍，但能跑）
    '--capture', pf.capture ?? 'window',
    '--visible', '--visible-region', REGION,
    '--rcon-port', String(PORT), '--rcon-pass', PASS,
    '--user', USER,
    '--state-every', '1000',
    '--brain', BRAIN, '--brain-model', BRAIN_MODEL,
  ];
  /**
   * **任务**：考场自己声明"这一轮要干什么、怎么算干完"（`scenes.mjs`）。
   * 给了这些，AI 才知道自己在做什么，代码也能在达成时直接换下一件 / 收工
   * （真机上这一步省掉 5~8 次调用）。
   */
  const tasks = scene.tasks ?? (scene.task ? [{ text: scene.task, done: scene.taskDone }] : []);
  for (const t of tasks) {
    if (t.text) args.push('--task', t.text);
    if (t.done) args.push('--task-done', t.done);
  }
  /**
   * **要走远路的场景要现建一张走行图**：`--minimap auto` 读 region 出图（1~2 秒），
   * 有了它 `gotoLabel` 才是活的（否则那个动作在目录里等于不存在）。
   */
  if (scene.walkmap) args.push('--minimap', 'auto', '--map-radius', '32');
  /**
   * **目标点**：场景用 `goal(dx, dz)` 给（相对原点），换算成世界坐标传下去。
   * 传下去之后"目标在哪、走哪个标号块"由代码算，模型只管执行（真机实测：不传它只能撞墙）。
   */
  if (typeof scene.goal === 'function') {
    const g = scene.goal(cfg);
    if (g) args.push('--goal', `${g.x},${g.z}`);
  }
  console.log(`\n跑 ${seconds} s：${process.execPath.includes(' ') ? `"${process.execPath}"` : process.execPath} ${args.slice(1).join(' ')}`);

  const logPath = join(runDir, 'probe.log');
  const logStream = createWriteStream(logPath, { flags: 'w' });
  const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  /** 想留在屏幕上看的行（其余只进文件） */
  const interesting = /⚠️|🔧|🧠|👁 读世界|动作日志|每帧管线|事件日志|卡住|❌|Error/i;
  const pump = (buf, isErr) => {
    const text = String(buf);
    logStream.write(text);
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      if (VERBOSE || interesting.test(line)) console.log(`  │ ${isErr ? '⚠ ' : ''}${line}`);
    }
  };
  child.stdout.on('data', (b) => pump(b, false));
  child.stderr.on('data', (b) => pump(b, true));

  const hardKill = setTimeout(() => {
    console.warn(`\n超过 ${seconds + 25} s 还没收工，强杀（这本身就是一个结论：它卡住了）`);
    child.kill('SIGKILL');
  }, (seconds + 25) * 1000);

  const code = await new Promise((res) => child.on('exit', (c) => res(c)));
  clearTimeout(hardKill);
  logStream.end();
  await sleep(300);

  // ── 判
  const run = readRun(runDir);
  const expect = { ...(EXPECT[SCENARIO] ?? EXPECT.chop), ...(scene.expect ?? {}) };
  const verdict = judge(run, { expect, seconds });
  printReport({ scenario: SCENARIO, scenarioLabel: scene.label, runDir, verdict, seconds });
  if (!verdict.pass) printEvidence(run);
  if (code !== 0) console.log(`\n  ⚠️ play-now 退出码 ${code}（不是 0 —— 看 probe.log 尾部）`);

  writeFileSync(join(runDir, 'report.json'), `${JSON.stringify({
    at: new Date().toISOString(), mode: 'live', scenario: SCENARIO, seconds, exitCode: code, ...verdict,
  }, null, 2)}\n`);

  // ── 拆考场（`--keep-scene` 时留着，方便你自己进游戏看现场）
  if (!NO_SCENE && !KEEP_SCENE) {
    try {
      const c2 = await connectRcon({ port: PORT, password: PASS, timeoutMs: 6000 });
      const rc2 = async (x) => String(await c2.cmd(x));
      await scene.teardown(rc2, cfg);
      c2.close();
    } catch { /* 拆不掉不影响结论 */ }
  }

  return {
    runDir,
    pass: verdict.pass === true,
    numbers: verdict.numbers,
    verdict,
    code,
    /** 花了几次模型、几次策略层（比较"省 token"就看这两个数） */
    llm: {
      calls: (run.actions ?? []).filter((a) => a.decidedBy === 'llm').length,
      policy: (run.actions ?? []).filter((a) => a.decidedBy === 'policy').length,
    },
  };
}

/**
 * **连跑 N 轮报通过率**（`--repeat N`，方案 §F）。
 *
 * 为什么需要它：同一版本 10 轮里 5 成 5 败、木头 +0~+4 —— **单轮 PASS 是噪声**。
 * 只报一轮的话，任何改动都会被"这一轮刚好成了"骗过去。
 * 这里固定三个可比指标：**通过率 / 木头 中位 / 调用次数 中位**。
 */
function printSummary(results) {
  const n = results.length;
  const okN = results.filter((r) => r.pass).length;
  const woods = results.map((r) => Number(r.numbers?.invDelta ?? 0)).sort((a, b) => a - b);
  const calls = results.map((r) => Number(r.llm?.calls ?? 0)).sort((a, b) => a - b);
  const pol = results.map((r) => Number(r.llm?.policy ?? 0)).sort((a, b) => a - b);
  const mid = (a) => (a.length ? a[Math.floor(a.length / 2)] : 0);
  console.log(`\n${'═'.repeat(62)}`);
  console.log(`  ${SCENARIO} · ${okN}/${n} 通过`);
  console.log(`  木头 +${woods.join(' / +')}（中位 +${mid(woods)}）`);
  console.log(`  模型调用 ${calls.join(' / ')} 次（中位 ${mid(calls)}）`
    + ` · 代码接管 ${pol.join(' / ')} 次（中位 ${mid(pol)}）`);
  console.log('  证据：');
  for (const r of results) console.log(`    ${r.pass ? '✓' : '✗'} ${r.runDir}`);
  console.log('═'.repeat(62));
}

async function main() {
  if (!scenarioNames().includes(SCENARIO)) {
    console.error(`不认识的考场：${SCENARIO}（有：${scenarioNames().join(' / ')}）`);
    process.exit(2);
  }
  if (REPLAY) return doReplay(String(REPLAY));

  const scene = SCENES[SCENARIO];
  const results = [];
  for (let i = 1; i <= REPEAT; i += 1) {
    if (REPEAT > 1) console.log(`\n${'─'.repeat(20)} 第 ${i}/${REPEAT} 轮 ${'─'.repeat(20)}`);
    results.push(await runOnce(scene, i));
  }
  if (REPEAT > 1) printSummary(results);
  process.exit(results.every((r) => r.pass) ? 0 : 1);
}

main().catch((e) => {
  console.error(e?.stack || String(e));
  process.exit(1);
});
