/**
 * tools/probes/_cli.mjs — **让每个探针都能独立跑**（交接文档 §2 完成判据第 2 条）。
 *
 * 四个探针原来只能从 `vision-combat.mjs` 里的 `--xxx-probe` 进去，
 * 因为它们共享主文件里那堆 module-level 变量。抽完 `harness/env.mjs` 之后，
 * 独立跑只需要"解析参数 → 开环境 → 建场 → 造检测器"这四步，全在这里。
 *
 * ```
 * node apps/mc-now/tools/probes/nav-probe.mjs --probe-steps 6 --obstacle pit
 * node apps/mc-now/tools/probes/range-probe.mjs --range-probe 15
 * node apps/mc-now/tools/probes/mob-probe.mjs --mob-probe 18 --model …/best.onnx
 * node apps/mc-now/tools/probes/focus-probe.mjs --focus-probe --focus-n 4
 * ```
 *
 * 🔴 旧命令仍然可用（`vision-combat.mjs --range-probe N` 会转发到这里），否则
 * 交接文档里那些命令就全失效了。
 */

import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { openEnv, createLiveVision } from '../harness/env.mjs';
import { buildArena } from '../../arena/arena.mjs';
import { createMobDetector } from '../../../../packages/visual/semantic/detect-mob.mjs';

/** `--name value` / `--flag` 解析（和 `vision-combat` 里那套逐字一致） */
export function parseArgs(argv = process.argv.slice(2)) {
  const arg = (n, d) => {
    const i = argv.indexOf(`--${n}`);
    if (i < 0) return d;
    const v = argv[i + 1];
    return v === undefined || v.startsWith('--') ? true : v;
  };
  const hasFlag = (n) => argv.includes(`--${n}`);
  return { arg, hasFlag, argv };
}

/**
 * 探针的公共前半段：环境 → 建场 → 差分检测器 →（可选）认怪模型。
 *
 * @param {object} o
 * @param {object} o.cli            `parseArgs()` 的返回
 * @param {number} [o.baseline=0.5]
 * @param {boolean} [o.setup=true]  默认建场（`--no-setup` 关掉）
 * @param {boolean} [o.needModel=false]
 * @param {object} [o.visionOpts]   `createVision` 的 opts 覆盖
 */
export async function openProbeEnv(o) {
  const { cli } = o;
  const { arg, hasFlag } = cli;
  const user = String(arg('user', 'ai'));
  const env = await openEnv({ user, backend: String(arg('backend', 'window')), fov: Number(arg('fov', 70)) });

  let P = await env.posOf(user);
  if (o.setup !== false && !hasFlag('no-setup')) {
    await buildArena({
      rc: env.rc,
      user,
      opts: {
        x: Number(arg('ax', 0)),
        y: Number(arg('arena-y', 100)),
        z: Number(arg('az', 0)),
        obstacle: String(arg('obstacle', 'none')),
        wallHalf: Number(arg('wall-half', 1)),
        wallHeight: Number(arg('wall-height', 1)),
      },
    });
    env.yawBook.yaw = 0;
    P = (await env.posOf(user)) ?? P;
    env.truth.setOrigin(P);
  }

  const vision = createLiveVision(env, {
    baseline: Number(arg('baseline', o.baseline ?? 0.5)),
    vision: {
      gapMs: Number(arg('gap', 280)),
      downDegs: String(arg('down-degs', '25,45')).split(',').map(Number).filter((v) => v > 0),
      blobGrow: Number(arg('blob-grow', 5)),
      trace: hasFlag('trace'),
      ...(hasFlag('debug-scan') ? { debugBin: 16 } : {}),
      log: (s) => console.log(`    · ${s}`),
      ...(o.visionOpts ?? {}),
    },
  });

  let mobdet = null;
  const model = String(arg('model', ''));
  if (o.needModel && !model) throw new Error('这个探针需要 --model <onnx>');
  if (model) {
    const conf = Number(arg('mob-conf', 0.2));
    const confOther = Number(arg('mob-conf-other', 0.5));
    mobdet = await createMobDetector({
      model,
      conf: Math.min(conf, confOther),
      log: (s) => { if (/模型|error|Error|Traceback/.test(s)) console.log(`    · ${s}`); },
    });
  }
  const pickOpts = {
    conf: Number(arg('mob-conf', 0.2)),
    confOther: Number(arg('mob-conf-other', 0.5)),
    allMobs: hasFlag('all-mobs'),
  };

  return {
    env, vision, mobdet, pickOpts, cli, P,
  };
}

/**
 * 独立跑一个探针。
 * @param {string} moduleUrl `import.meta.url`（用来判"是不是被直接执行"）
 * @param {string} scriptPath `process.argv[1]`
 */
export function isMain(moduleUrl, scriptPath = process.argv[1]) {
  if (!scriptPath) return false;
  return path.resolve(scriptPath) === path.resolve(fileURLToPath(moduleUrl));
}

/** 收尾：关模型、关环境、按退出码退出 */
export async function closeProbe({ env, mobdet }, code = 0) {
  mobdet?.close();
  await env.dispose();
  process.exit(code);
}
