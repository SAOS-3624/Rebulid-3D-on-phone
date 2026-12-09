#!/usr/bin/env node
/**
 * tools/probes/nav-probe.mjs — **纯导航探针**：不打架，只朝一个方向走 N 步。
 *
 * 为什么需要它：打怪场景验不出"会不会掉进坑" —— 怪会自己走过来，AI 走两步就够着了，
 * 根本到不了坑边（实测开关避障的最低 y 都是 100，完全没区分度）。
 * 导航的验收必须把"打怪"摘掉，只看"走"。
 *
 * ```
 * node apps/mc-now/tools/probes/nav-probe.mjs --probe-steps 6 --obstacle pit
 * node apps/mc-now/tools/probes/nav-probe.mjs --probe-steps 10 --obstacle wall --wall-half 6
 * ```
 *
 * 🔴 **必须低头扫**。平视时画面下沿只对应 3 m 外的地面，坑边进了 3 m 就从画面里消失 ——
 * `--no-lookdown` 那一轮就是这么走进坑的（对照组用）。
 */

import { pickHeading, scanLine, binOf } from '../../../../packages/visual/scan.mjs';
import { parseArgs, openProbeEnv, isMain, closeProbe } from './_cli.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const fmt = (v) => (Number.isFinite(v) ? v.toFixed(2) : '∞');

/**
 * @param {object} o
 * @param {object} o.env
 * @param {object} o.cli
 * @param {object} o.vision
 * @param {number} o.steps   `--probe-steps N`
 * @param {{noHop:boolean, avoid:boolean, debugScan:boolean, lookDown:boolean, obstacle:string}} o.cfg
 * @returns {Promise<number>} 退出码（掉下台子 = 1）
 */
export async function run({
  env, cli, vision, steps, cfg,
}) {
  const {
    rc, posOf, user, drv, yawBook, turnTo, truth,
  } = env;
  const {
    noHop: NO_HOP, avoid: AVOID, debugScan: DEBUG_SCAN, lookDown: LOOK_DOWN, obstacle: OBSTACLE,
  } = cfg;
  const P = await posOf(user);
  let avoidSign = 0;
  let minY = Infinity;

  console.log(`\n导航探针：朝 0° 走 ${steps} 步（每步 1.2 m）`
    + `${LOOK_DOWN ? '  平视+低头双扫' : '  只平视（对照组）'}`);
  let blocked = 0;
  const startPos = await posOf(user);
  for (let i = 0; i < steps; i++) {
    const sc = await vision.scanOnly({ lookDown: LOOK_DOWN });
    const me = await posOf(user);
    if (me && me.y < minY) minY = me.y;
    if (!sc) { console.log(`  第 ${i + 1} 步：没扫到，停`); break; }
    const v = { scan: sc };
    console.log(`  第 ${i + 1} 步 y=${me ? me.y.toFixed(1) : '?'}`
      + `${sc.merged ? `（合并 ${sc.merged} 张：平视 ${sc.flatPts} 点 / 低头 ${sc.downPts} 点）` : ''}`);
    console.log(`           障碍 ${scanLine(v.scan, { step: 2 })}`);
    console.log(`           地面断点 ${scanLine(v.scan, { step: 2, mode: 'pit' })}`
      + `  [障碍 ${sc.obstaclePts} · 地面 ${sc.groundPts} · 坑底 ${sc.pitPts}]`);
    if (DEBUG_SCAN) {
      const bin0 = binOf(sc, 0);
      for (const [tag, s] of [['合并', sc], ...(sc.parts ?? []).map((p, idx) => [`单${idx + 1}(${p.pitchDeg ?? 0}°)`, p])]) {
        console.log(`           ${tag} 0°档: near ${fmt(s.near?.[bin0])} topH ${fmt(s.topH?.[bin0])}`
          + ` pitAt ${fmt(s.pitAt?.[bin0])} floorTo ${fmt(s.floorTo?.[bin0])}`
          + ` pts ${s.pts?.[bin0]} pitCnt ${s.pitCnt?.[bin0]} groundNear ${fmt(s.groundNear?.[bin0])}`);
        if (s.debug) {
          console.log(`              地面距离: ${s.debug.floor.join(' ')}`);
          console.log(`              坑底距离: ${s.debug.pit.join(' ')}`);
        }
      }
    }
    let deg = 0;
    if (AVOID) {
      const h = pickHeading(v.scan, {
        goalDeg: 0, needM: 2.5, maxTurnDeg: 45, preferSide: avoidSign, hopMaxH: NO_HOP ? 0 : 1.3,
      });
      if (!h) {
        /**
         * **T6 兜底：全堵死时不能站着不动**。原地不动 ⇒ 下一轮扫出来一模一样 ⇒ 永远卡在这儿。
         * 后退一步 + 转 60° 换个角度看，才可能找到路。
         */
        console.log('           本方向全堵死 ⇒ 后退 1 m、转 60° 换条路（T6 兜底）');
        await drv.run('walk', { m: -1.0 }, { timeoutMs: 8000 });
        await sleep(200);
        avoidSign = -avoidSign || 1;
        await turnTo(yawBook.yaw + 60 * avoidSign);
        blocked += 1;
        if (blocked >= 3) { console.log('           连续三次全堵死，停'); break; }
        continue;
      }
      if (h.action === 'hop') {
        await turnTo(yawBook.yaw + h.turnDeg);
        await drv.run('hop', { m: 1.2, n: 2 }, { timeoutMs: 12000 });
        console.log(`           跳坎 ${(h.topH ?? 0).toFixed(1)} m`);
        await sleep(250);
        continue;
      }
      deg = h.turnDeg;
      console.log(`           走 ${deg >= 0 ? '+' : ''}${deg}°（地面到 ${Number.isFinite(h.pitAt) ? `${h.pitAt.toFixed(1)} m` : '∞'}）`);
    }
    if (Math.abs(deg) >= 5) await turnTo(yawBook.yaw + deg);
    await drv.run('walk', { m: 1.2 }, { timeoutMs: 8000 });
    await sleep(250);
    // 走完再采一次 —— 只在走之前采会漏掉"最后一步掉下去"
    const after = await posOf(user);
    if (after && after.y < minY) minY = after.y;
  }
  const end = await posOf(user);
  if (end && end.y < minY) minY = end.y;
  const moved = end && startPos ? Math.hypot(end.x - startPos.x, end.z - startPos.z) : 0;
  truth.minY = Math.min(truth.minY, minY);
  console.log('');
  console.log('════ 导航探针结算 ════');
  console.log(`  最低 y ${Number.isFinite(minY) ? minY.toFixed(2) : '?'}（台上 ${P.y.toFixed(0)}，掉坑会少 1）`
    + `  ${minY >= P.y - 0.05 ? '✅ 没掉下去' : '❌ 掉下去了'}`);
  // 位移只在"该动"的场景（长墙绕障）才是判据；坑边停住是**正确行为**，不能算卡死
  console.log(`  位移 ${moved.toFixed(1)} m${OBSTACLE === 'wall' ? `（卡死判据 ≥ 3 m）  ${moved >= 3 ? '✅ 一直在动' : '❌ 卡住了'}` : ''}`);
  console.log(`  终点 ${end ? `${end.x.toFixed(1)}, ${end.y.toFixed(1)}, ${end.z.toFixed(1)}` : '?'}`);
  void rc;
  void cli;
  return minY >= P.y - 0.05 ? 0 : 1;
}

// ── 独立入口（`node probes/nav-probe.mjs --probe-steps 6 --obstacle pit`）
if (isMain(import.meta.url)) {
  const cli = parseArgs();
  const { env, vision, mobdet } = await openProbeEnv({ cli });
  const code = await run({
    env,
    cli,
    vision,
    steps: Number(cli.arg('probe-steps', 6)),
    cfg: {
      noHop: cli.hasFlag('no-hop'),
      avoid: !cli.hasFlag('no-avoid'),
      debugScan: cli.hasFlag('debug-scan'),
      lookDown: !cli.hasFlag('no-lookdown'),
      obstacle: String(cli.arg('obstacle', 'none')),
    },
  });
  await closeProbe({ env, mobdet }, code);
}
