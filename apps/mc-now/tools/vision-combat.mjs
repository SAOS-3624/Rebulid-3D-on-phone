#!/usr/bin/env node
/**
 * vision-combat.mjs — **跑一次「看见就打」的实验**：建场 → 打 → 结算 → 写报告。
 *
 * 原来这个文件 1699 行，同时是场地搭建、4 个探针、感知、动作适配、报表。
 * 今天是 2026-12-04 的拆分之日（交接文档 `交接-伺服化改造-20261204.md` §2~§3），
 * 现在只剩"跑一次"这件事：
 *
 * ```
 * 解析参数 → openEnv → buildArena → （可选）探针 → fight() → 结算 → out/vision-combat/report.json
 * ```
 *
 * ## 各块现在在哪
 *
 * | 想知道什么 | 去哪 |
 * |---|---|
 * | 场地、清场、召唤 | `mc/arena.mjs` |
 * | 感知（模型 → 跟踪 → 差分） | `mc/sense.mjs` + `mc/perceive/*` |
 * | 动作（look/goto/attack 的纯视觉翻译） | `mc/act-discrete.mjs` |
 * | 离散策略本身 | `mc/combat.mjs` |
 * | RCOn/驱动/抓帧/真值 | `tools/harness/env.mjs` |
 * | 4 个探针 | `tools/probes/*.mjs`（各自能独立跑） |
 * | 连跑 N 次 + 汇总 | `tools/harness/run.mjs` / `summary.mjs` |
 *
 * ## 谁在用真值
 *
 * 只有两处，且都在**决策之后**：① 每轮把手/怪的坐标读出来填日志（"估计 vs 真值"），
 * ② 结束时看僵尸还在不在、血掉了多少。决策链（`mc/sense.mjs` / `mc/act-discrete.mjs` /
 * `mc/perceive/*`）里一行实体查询都没有 —— 真值是**显式注入**的，谁想拿它做决策一眼能看见。
 *
 * ## 用法
 *
 * ```
 * node apps/mc-now/tools/vision-combat.mjs --dist 8 --max 25 --model space3d/runs/mobs/mobs-v2b/weights/best.onnx
 * node apps/mc-now/tools/vision-combat.mjs --obstacle pit --probe-steps 6      # 导航（已改用 probes/nav-probe）
 * node apps/mc-now/tools/vision-combat.mjs --range-probe 15                   # 测距（已改用 probes/range-probe）
 * ```
 */

import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { parseRotation, parseHealth } from '../rcon.js';
import { openEnv, createLiveVision } from './harness/env.mjs';
import { finishCombatRun } from './harness/combat-report.mjs';
import { buildArena, spawnMob, clearMobs } from '../arena/arena.mjs';
import { createMobDetector } from '../../../packages/visual/semantic/detect-mob.mjs';
import { createSense } from '../../../packages/visual/semantic/sense.mjs';
import { createDiscreteAct } from '../../../packages/plan/servo/act-discrete.mjs';
import { fight } from '../../../packages/plan/servo/combat.mjs';
import { createState } from '../../../packages/plan/servo/agent-state.mjs';
import { createServo } from '../../../packages/plan/servo/servo.mjs';
import { createSafety } from '../../../packages/plan/servo/safety.mjs';
import { runDuelServo } from '../../../packages/plan/servo/tasks/duel-servo.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, 'out', 'vision-combat');

const hasFlag = (n) => process.argv.includes(`--${n}`);
const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const cli = { arg, hasFlag };

const USER = String(arg('user', 'ai'));
const FOV = Number(arg('fov', 70));
const BASELINE = Number(arg('baseline', 0.5));
const HIT_RANGE = Number(arg('hit', 2.5));
const MAX_S = Number(arg('max', 45));
/** `none` / `pillar` / `wall` / `pit` / `u`：在正前方砌障碍，用来验导航 */
const OBSTACLE = String(arg('obstacle', 'none'));
const PROBE_STEPS = Number(arg('probe-steps', 0));
const LOOK_DOWN = !hasFlag('no-lookdown');
const NO_HOP = hasFlag('no-hop');
const DEBUG_SCAN = hasFlag('debug-scan');
const NO_TRACK = hasFlag('no-track');
const NO_ENGAGE = hasFlag('no-engage');
const ENGAGE_R = Number(arg('engage-r', 6.5));
const TRACK_MIN = Number(arg('track-score', 0.45));
const TRACE = hasFlag('trace');
const MOB_CONF = Number(arg('mob-conf', 0.2));
const MOB_CONF_OTHER = Number(arg('mob-conf-other', 0.5));
const ALL_MOBS = hasFlag('all-mobs');
const MOB_PROBE = Number(arg('mob-probe', 0));
/** 🔴 差分团的"宽度"不是身体的 0.62 m，实测 ≈1.0 m（含拖影，见交接文档 §3.5） */
const BODY_W = Number(arg('body-w', 1.0));
const MODEL = String(arg('model', ''));
/**
 * `--servo`：**内环伺服**（M3）。默认关 —— 离散模式（`combat.mjs`）是对照组，
 * A/B 两边都要能跑。
 *
 * 🔴 伺服模式**必须**有模型：内环只信"单帧可得的量"，差分/视差天生要两帧。
 */
const SERVO = hasFlag('servo');
const DIST0 = Number(arg('dist', 8));
const ARENA = {
  x: Number(arg('ax', 0)),
  z: Number(arg('az', 0)),
  y: Number(arg('arena-y', 100)),
};
/** U 形通道把怪放在 7 m（通道最里面），8 m 会落在后墙上 */
const DIST = OBSTACLE === 'u' ? Number(arg('dist', 7)) : DIST0;

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * 环境没起来时**说人话**：RCON 连不上是这条链路最常见的失败
 * （服务端没起 / 客户端还在主菜单 / 客户端窗口被最小化到 0×0）。
 */
let env;
try {
  env = await openEnv({
    user: USER,
    backend: String(arg('backend', 'window')),
    fov: FOV,
  });
} catch (e) {
  console.error(`\n起不来：${e?.message ?? e}`);
  console.error('要先起两样东西（见交接文档 §1）：');
  console.error('  1) MC 服务端：cd /d/Minecraft/server && java -jar server.jar nogui（RCON 25575）');
  console.error('  2) AI 客户端：node apps/mc-now/tools/launch-ai.mjs --mc auto --no-subtitles（窗口不能最小化）');
  process.exit(2);
}
const {
  rc, posOf, drv, grab, FX, yawBook, turnTo, truth,
} = env;

// ── 0. 场地（固定坐标 + 悬空 + 清空上方；细节和踩过的坑都在 `mc/arena.mjs`）
let P = (await posOf(USER)) ?? { x: ARENA.x, y: ARENA.y, z: ARENA.z };
if (!hasFlag('no-setup')) {
  await buildArena({
    rc,
    user: USER,
    opts: {
      x: ARENA.x,
      y: ARENA.y,
      z: ARENA.z,
      obstacle: OBSTACLE,
      wallHalf: Number(arg('wall-half', 1)),
      wallHeight: Number(arg('wall-height', 1)),
    },
  });
  yawBook.yaw = 0;
  P = (await posOf(USER)) ?? P;
  truth.setOrigin(P);
}

// ── 1. 检测器（差分那套；探针和主流程共用）
const vision = createLiveVision(env, {
  baseline: BASELINE,
  vision: {
    gapMs: Number(arg('gap', 280)),
    downDegs: String(arg('down-degs', '25,45')).split(',').map(Number).filter((v) => v > 0),
    blobGrow: Number(arg('blob-grow', 5)),
    trace: TRACE,
    ...(DEBUG_SCAN ? { debugBin: 16 } : {}),
    log: (s) => console.log(`    · ${s}`),
  },
});

// ── 1.5 认怪模型（可选，`--model`）
let MOBDET = null;
const MOB_CONF_WORKER = Math.min(MOB_CONF, MOB_CONF_OTHER);
if (MODEL) {
  MOBDET = await createMobDetector({
    model: MODEL,
    conf: MOB_CONF_WORKER,
    log: (s) => { if (/模型|error|Error|Traceback/.test(s)) console.log(`    · ${s}`); },
  });
  console.log(`认怪模型就绪：${MOBDET.names.length} 类 · ${path.relative(ROOT, MOBDET.model)}`
    + `（威胁类≥${MOB_CONF} / 其它≥${MOB_CONF_OTHER}）`);
}

const pickOpts = { conf: MOB_CONF, confOther: MOB_CONF_OTHER, allMobs: ALL_MOBS };

/**
 * ── 2. 探针（各自一个文件，`node apps/mc-now/tools/probes/xxx.mjs` 也能单独跑）
 *
 * 这里留着转发，是为了让**旧命令仍然可用**（交接文档 §2 完成判据第 2 条）。
 */
const finishAndExit = async (code) => {
  MOBDET?.close();
  await env.dispose();
  process.exit(code);
};

if (Number(arg('range-probe', 0)) > 0) {
  const { run } = await import('./probes/range-probe.mjs');
  await run({ env, cli, vision, count: Number(arg('range-probe', 0)) });
  await finishAndExit(0);
}
if (MOB_PROBE > 0) {
  if (!MOBDET) { console.error('--mob-probe 需要 --model <onnx>'); await finishAndExit(2); }
  const { run } = await import('./probes/mob-probe.mjs');
  await run({
    env, cli, vision, mobdet: MOBDET, count: MOB_PROBE, pickOpts,
  });
  await finishAndExit(0);
}
if (hasFlag('focus-probe')) {
  const { run } = await import('./probes/focus-probe.mjs');
  await run({ env, cli, vision });
  await finishAndExit(0);
}
if (PROBE_STEPS > 0) {
  const { run } = await import('./probes/nav-probe.mjs');
  const code = await run({
    env,
    cli,
    vision,
    steps: PROBE_STEPS,
    cfg: {
      noHop: NO_HOP, avoid: !hasFlag('no-avoid'), debugScan: DEBUG_SCAN, lookDown: LOOK_DOWN, obstacle: OBSTACLE,
    },
  });
  await finishAndExit(code);
}

// ── 3. 摆场：清场 → 召唤一只**会追人**的僵尸
await clearMobs(rc);
await sleep(1200);
const hp0 = parseHealth(await rc(`data get entity ${USER} Health`));
await spawnMob({
  rc, user: USER, dist: DIST, helmet: true,
});
const z0 = await posOf('@e[type=minecraft:zombie,limit=1]');
console.log(`场地就绪：画面 ${env.W}×${env.H}  fx ${FX.toFixed(1)}  yaw ${yawBook.yaw}°  血 ${hp0}`);
console.log(`僵尸放在正前方 ${DIST} m${z0 ? `（实际 ${Math.hypot(z0.x - P.x, z0.z - P.z).toFixed(2)} m）` : ''}\n`);

// ── 4. 打
const rows = [];
const traceRows = [];
const metrics = { lockSeenAt: null, firstAttackAt: null, falseTargets: 0, modelRows: 0 };

/** 动作层要先建出来，感知层"刚进近身"的回调要指回它（3 m 额度重置） */
let act = null;
const sense = createSense({
  grab,
  vision,
  mobdet: MOBDET,
  fx: FX,
  bodyW: BODY_W,
  screen: { w: env.W, h: env.H },
  yaw: () => yawBook.yaw,
  backOff: async (m) => drv.run('walk', { m: -m }, { timeoutMs: 8000 }),
  truth: (est) => truth.scoreLine(est),
  metrics,
  rows,
  traceRows: TRACE ? traceRows : null,
  onLog: (s) => console.log(s),
  opts: {
    engageR: ENGAGE_R,
    trackMin: TRACK_MIN,
    allMobs: ALL_MOBS,
    conf: MOB_CONF,
    confOther: MOB_CONF_OTHER,
    noTrack: NO_TRACK,
    noEngage: NO_ENGAGE,
    startRange: DIST,
    trace: TRACE,
    onCloseEnter: () => act?.onCloseEnter(),
  },
});
act = createDiscreteAct({
  drv,
  yawBook,
  turnTo,
  sense,
  metrics,
  rc,
  posOf,
  parseRotation,
  user: USER,
  onLog: (s) => console.log(s),
  cfg: {
    hitRange: HIT_RANGE,
    dist: DIST,
    noHop: NO_HOP,
    avoid: !hasFlag('no-avoid'),
    debugScan: DEBUG_SCAN,
    fx: FX,
  },
});

const tStart = Date.now();
sense.reset(tStart);
let res;
/** 伺服模式额外要往报告里写的数（离散模式为 null） */
let servoStats = null;
let servoPhases = null;

if (SERVO) {
  if (!MOBDET) { console.error('--servo 需要 --model <onnx>（内环只信单帧可得的量）'); await finishAndExit(2); }
  const state = createState({ now: () => Date.now() });
  const servo = createServo({
    /** 挥击距离：铁的剑打到 3 格；`--hit` 是"认为够近了"的线，再放 0.4 给测距误差 */
    attackRangeM: HIT_RANGE + 0.4,
  });
  const safety = createSafety();
  safety.setOrigin(P);
  const phases = [];
  const out = await runDuelServo({
    env,
    detect: (f, opt) => MOBDET.detect(f, opt),
    state,
    servo,
    safety,
    fx: FX,
    pickOpts,
    metrics,
    cfg: {
      maxMs: MAX_S * 1000,
      periodMs: Number(arg('period', 33)),
      selfEveryMs: Number(arg('self-every', 500)),
    },
    onEvent: (e) => {
      phases.push(e.ev);
      if (e.ev === 'hit' || e.ev === 'whiff' || e.ev === 'stop') {
        console.log(`    · 事件 ${e.ev}${e.reason ? `（${e.reason}）` : ''}`);
      }
    },
    onLog: (s) => console.log(s),
  });
  rows.push(...out.rows);
  servoStats = out.stats;
  /** 伺服模式的"掉台/最低 y"也从自位置采样里取（真值只用于验收） */
  if (out.reason === 'fell-off') truth.fellOff = true;
  if (Number.isFinite(out.stats.minY)) truth.minY = Math.min(truth.minY, out.stats.minY);
  servoPhases = phases;
  /** 拼一个和 `combat.fight` 同形的结果，结算那段一行都不用改 */
  res = {
    ok: out.ok, ms: out.wallMs, hits: out.stats.attacks, phases, reason: out.reason,
  };
} else {
  res = await fight(
    { detect: sense.detect, driver: act.driver },
    {
      maxMs: MAX_S * 1000,
      hitRangeM: HIT_RANGE,
      lookIntervalMs: 400,
      /** 近身跟踪时"一下一挥、挥完重瞄"（见 `mc/act-discrete.mjs` 的 attack 分支） */
      attackN: 1,
      /** 掉下台子就别再空转了：立刻停，结算成失败（否则实测会白跑 30 s） */
      shouldStop: () => truth.fellOff,
      stopReason: 'fell-off',
      /**
       * 🔴 **"看不见就转身"试过，结果是负的**（10 次 PASS 0/10、用时 22.9~36.2 s）。
       * 原因不在转身本身，在于它把"一次偶发的没看见"放大成"转 100° 再花 0.7 s"。
       * 正确顺序是先让**感知**稳，再谈找。
       */
      log: (m) => console.log(`    · ${m}`),
    },
  );
}
const wallMs = Date.now() - tStart;

// ── 5. 结算 + 报告（合同在 tools/harness/combat-report.mjs）
const out = await finishCombatRun({
  env,
  cfg: {
    outDir: OUT, root: ROOT, dist: DIST, hitRange: HIT_RANGE, model: MODEL, mode: SERVO ? 'servo' : 'discrete', trace: TRACE,
  },
  metrics, rows, res, tStart, wallMs, servoStats, servoPhases,
  traceRows: TRACE ? traceRows : null,
  hp0,
});

if (truth.fellOff) {
  // 掉下去了就送回台上，否则下一轮从半山腰开始，几何全错
  await rc(`tp ${USER} ${ARENA.x + 0.5} ${ARENA.y + 2} ${ARENA.z + 0.5} 0 0`);
  await sleep(400);
}

await finishAndExit(out.pass ? 0 : 1);
