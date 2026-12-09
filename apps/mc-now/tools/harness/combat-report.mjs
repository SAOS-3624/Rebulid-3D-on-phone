/**
 * tools/harness/combat-report.mjs — **结算 + 报告**（`report.json` 的合同在这里）。
 *
 * 从 `vision-combat.mjs` 搬出来的第三块。搬的理由：这一段是**合同**（字段名/单位/含义），
 * 而 `batch-summary` / `harness/summary` / A/B 全都读它 —— 合同应该只有一个地方能改。
 *
 * ## 谁在用真值
 *
 * 只有这里：结束时看僵尸还在不在、血掉了多少。**决策早就做完了**，这一段只写报告。
 *
 * ## 🔴 字段不许改名
 *
 * `out/vision-combat/batch-v2e-*.json`（凌晨那 12 次基线）是按这套字段存的。
 * 加字段可以（`mode` / `servo` 就是新加的），改名/改单位不行。
 */

import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';

import { parseHealth } from '../../rcon.js';

/**
 * @param {object} o
 * @param {object} o.env            `openEnv()`
 * @param {object} o.cfg            `{outDir, root, dist, hitRange, model, mode, maxWallMs}`
 * @param {object} o.metrics        `{lockSeenAt, firstAttackAt, falseTargets, modelRows}`
 * @param {Array}  o.rows
 * @param {object} o.res            `fight()` 或 `runDuelServo()` 拼出来的 `{ok,ms,hits,phases,reason}`
 * @param {number} o.tStart
 * @param {number} o.wallMs
 * @param {object|null} [o.servoStats]
 * @param {Array|null}  [o.servoPhases]
 * @param {Array|null}  [o.traceRows]
 * @param {string} [o.zombie='minecraft:zombie']
 * @returns {Promise<{pass:boolean, summary:object, alive:boolean, hp0:number|null, hp1:number|null}>}
 */
export async function finishCombatRun(o) {
  const {
    env, cfg, metrics, rows, res, tStart, wallMs,
    servoStats = null, servoPhases = null, traceRows = null, hp0 = null,
    zombie = 'minecraft:zombie',
  } = o;
  const {
    rc, user, truth,
  } = env;

  // ── 结算（真值，只用于验收）
  await sleep(600);
  const probeZ = await rc(`execute if entity @e[type=${zombie},limit=1] run data get entity @e[type=${zombie},limit=1] Health`);
  const alive = /entity data/i.test(probeZ);
  const hp1 = parseHealth(await rc(`data get entity ${user} Health`));
  const minY = truth.minY === Infinity ? (truth.originY ?? 0) : truth.minY;
  const fellOff = truth.fellOff;
  const hpLost = hp0 !== null && hp1 !== null ? +(hp0 - hp1).toFixed(1) : null;

  const errs = rows.filter((r) => Number.isFinite(r.errBearing) && Number.isFinite(r.errRange));
  const maxBearing = errs.length ? Math.max(...errs.map((r) => Math.abs(r.errBearing))) : null;
  const maxRange = errs.length ? Math.max(...errs.map((r) => Math.abs(r.errRange))) : null;
  const resRows = errs.filter((r) => r.src === 'stereo');

  const summary = {
    at: new Date().toISOString(),
    screen: [env.W, env.H],
    fx: +env.FX.toFixed(1),
    startDist: cfg.dist,
    hitRangeM: cfg.hitRange,
    /** `discrete`（默认，对照组）/ `servo`（内环） */
    mode: cfg.mode ?? 'discrete',
    /** 内环指标（`--servo` 才有）：周期、挥击间隔、命中确认 */
    servo: servoStats
      ? {
        ticks: servoStats.ticks,
        frames: servoStats.frames,
        boxesSeen: servoStats.boxesSeen,
        attacks: servoStats.attacks,
        hitConfirmed: servoStats.hits,
        whiffs: servoStats.whiffs,
        periodP50: servoStats.periodP50,
        periodP95: servoStats.periodP95,
        attackGapP50: servoStats.attackGapP50,
        phases: servoPhases,
      }
      : null,
    /** 这一轮用的模型（`null` = 纯差分，A/B 对照） */
    model: cfg.model || null,
    /** 锁定耗时：第一次"模型给出目标" → 第一次挥击（目标 < 3 s） */
    lockMs: metrics.lockSeenAt !== null && metrics.firstAttackAt !== null
      ? Math.max(0, metrics.firstAttackAt - metrics.lockSeenAt) : null,
    /** 感知锁定耗时 = 开打 → 第一次看见目标（"8 m 外一帧锁住"那个数，实测 166~271 ms） */
    firstSeenMs: metrics.lockSeenAt !== null ? Math.max(0, metrics.lockSeenAt - tStart) : null,
    /** 挥击时真值距离 > 5 m 的次数（假目标；目标 0） */
    falseTargets: metrics.falseTargets,
    /** 由模型给出结果的轮数 */
    modelRows: metrics.modelRows,
    killed: !alive,
    hpLost,
    wallMs,
    fightMs: res.ms,
    fightOk: res.ok,
    reason: res.reason ?? null,
    hits: res.hits,
    phases: res.phases,
    fellOff,
    detects: rows.length,
    maxErrBearing: maxBearing,
    maxErrRange: maxRange,
    rows,
  };

  mkdirSync(cfg.outDir, { recursive: true });
  writeFileSync(path.join(cfg.outDir, 'report.json'), `${JSON.stringify(summary, null, 2)}\n`);
  if (cfg.trace && traceRows?.length) {
    const p = path.join(cfg.outDir, `blobs-${Date.now()}.jsonl`);
    writeFileSync(p, `${traceRows.map((r) => JSON.stringify(r)).join('\n')}\n`);
    console.log(`  候选团块明细 → ${path.relative(cfg.root, p)}（${traceRows.length} 轮）`);
  }

  const trackRows = rows.filter((r) => r.src === 'track').length;
  const PASS = !alive && res.ok && wallMs <= 20000 && (hpLost === null || hpLost < 8) && !fellOff;

  console.log('\n════ 闭环结算 ════');
  console.log(`  僵尸：${alive ? '还活着（失败）' : '打死了'}`);
  console.log(`  用时 ${(wallMs / 1000).toFixed(1)} s（判据 ≤ 20 s）  挥击 ${res.hits} 下  阶段 ${res.phases.join(' → ')}`);
  console.log(`  血 ${hp0} → ${hp1}（掉了 ${hpLost}，判据 < 8）`);
  console.log(`  最低 y ${Number.isFinite(minY) ? minY.toFixed(2) : '?'}（台上 ${truth.originY ?? '?'}）`
    + `  ${fellOff ? '❌ 掉下台子了' : '✅ 一直在台上'}`);
  console.log(`  视觉检测 ${rows.length} 轮（近身跟踪 ${trackRows} 轮${metrics.modelRows ? ` / 模型 ${metrics.modelRows} 轮` : ''}）；方位误差最大 ${maxBearing === null ? '—' : `${maxBearing}°`}`
    + `（判据 < 5°，其中双目有效 ${resRows.length} 轮）`);
  console.log(`  距离误差最大 ${maxRange === null ? '—' : `${maxRange} m`}（判据 < 15%）`);
  if (servoStats) {
    console.log(`  内环 ${servoStats.ticks} 拍 / ${servoStats.frames} 帧`
      + ` · 周期 p50 ${servoStats.periodP50 ?? '—'} ms / p95 ${servoStats.periodP95 ?? '—'} ms（判据 p50 ≤45、p95 ≤80）`
      + ` · 挥 ${servoStats.attacks} 刀（间隔中位 ${servoStats.attackGapP50 ?? '—'} ms，判据 650±80）`
      + ` · 命中确认 ${servoStats.hits} / 空 ${servoStats.whiffs}`);
  }
  if (cfg.model) {
    console.log(`  锁定耗时 ${summary.lockMs === null ? '—（没打出去过）' : `${(summary.lockMs / 1000).toFixed(1)} s（判据 < 3 s）`}`
      + `   感知锁定 ${summary.firstSeenMs === null ? '—' : `${summary.firstSeenMs} ms`}`
      + `   假目标 ${metrics.falseTargets} 次（判据 0）`);
  }
  console.log(`  ⇒ ${PASS ? '✓ 通过' : '✗ 未通过'}   报告 → ${path.relative(cfg.root, path.join(cfg.outDir, 'report.json'))}`);

  return {
    pass: PASS, summary, alive, hp0, hp1,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
