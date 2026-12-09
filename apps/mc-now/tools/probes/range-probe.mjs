#!/usr/bin/env node
/**
 * tools/probes/range-probe.mjs — **双目测距探针**：僵尸慢速靠近，AI 站着不动，量"估计 vs 真值"。
 *
 * 为什么需要它：空场闭环 6 次只 PASS 1 次，失败模式是"5~7 m 处报远 60~75%"。
 * 但那是从战斗日志里反推出来的，样本只有几次，还混着"走位/转视角/贴脸"的干扰。
 * 这个探针把变量全部钉死（AI 不动、僵尸慢速直线走），只回答一个问题：
 * **不同距离上，双目到底偏多少、偏得有多散**。
 *
 * ```
 * node apps/mc-now/tools/probes/range-probe.mjs --range-probe 15 --range-speed 0.03 --range-dist 8
 * ```
 *
 * 僵尸速度默认 0.03（格/tick，正常 0.23）⇒ 0.6 m/s，够慢到每轮都能采一次。
 * AI 上 `resistance 5`（完全免伤），免得测到一半被打死；被击退不影响 —— 每轮都重新读真值。
 *
 * 🔴 **`resistance` 只免疫伤害，不免疫击退**。第一版只给了 resistance，结果僵尸贴到 1 m 时
 * 一拳把 AI 打退 0.5 m ⇒ 整个画面平移 ⇒ 差分报「整体在动 81%」⇒ 那一轮白丢。
 * 所以还要 `knockback_resistance 1.0`。
 */

import path from 'node:path';
import process from 'node:process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { parseArgs, openProbeEnv, isMain, closeProbe } from './_cli.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const OUT = path.join(ROOT, 'out', 'vision-combat');

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * @param {object} o
 * @param {object} o.env    `openEnv()` 的返回
 * @param {object} o.cli    `{arg, hasFlag}`
 * @param {object} o.vision 在线检测器
 * @param {number} o.count  `--range-probe N`
 */
export async function run({ env, cli, vision, count }) {
  const { rc, posOf, user, truth } = env;
  const P = await posOf(user);
  const RS = Number(cli.arg('range-speed', 0.03));
  const RD = Number(cli.arg('range-dist', 8));

  await rc('kill @e[type=minecraft:zombie]');
  await rc('kill @e[type=minecraft:item]');
  await rc(`effect give ${user} minecraft:resistance 9999 5 true`);
  await rc(`attribute ${user} minecraft:generic.knockback_resistance base set 1.0`);
  await sleep(500);
  await rc(`execute at ${user} run summon minecraft:zombie ^ ^ ^${RD} {PersistenceRequired:1b}`);
  await rc('execute as @e[type=minecraft:zombie] run item replace entity @s armor.head with minecraft:leather_helmet 1');
  await rc(`attribute @e[type=minecraft:zombie,limit=1] minecraft:generic.movement_speed base set ${RS}`);
  /**
   * **每轮把僵尸 tp 回固定距离**，否则它会一路贴到脸上，14 轮里后面 8 轮全是 1 m 内的贴脸。
   * 它自己还在走（`movement_speed` 0.03），所以 detect 期间画面里确实有运动 ——
   * 差分照样有信号，只是距离被钉在我们要测的那一档上。
   */
  const DISTS = String(cli.arg('range-dists', '2,3.5,5,7,9')).split(',').map(Number).filter((v) => v > 0);
  const PER = Number(cli.arg('range-per', 3));
  console.log(`\n测距探针：僵尸速度 ${RS}，距离档 ${DISTS.join('/')} m × ${PER} 次，AI 不动（免伤 + 免击退）`);

  const rows = [];
  let idx = 0;
  for (const d of DISTS) {
    for (let k = 0; k < PER; k++) {
      idx += 1;
      if (idx > count) break;
      // 每轮钉回固定距离（AI 朝 +z 站台面中央）
      await rc(`tp @e[type=minecraft:zombie,limit=1] ${(P.x).toFixed(2)} ${P.y.toFixed(2)} ${(P.z + d).toFixed(2)}`);
      await sleep(260);
      const v = await vision.detect({ withRange: true });
      const me = await posOf(user);
      const z = await posOf('@e[type=minecraft:zombie,limit=1,sort=nearest]');
      if (!v || !me || !z) { console.log(`  ${d} m 第 ${k + 1} 次：没数据`); continue; }
      const t = Math.hypot(z.x - me.x, z.z - me.z);
      const est = v.rangeM;
      const pct = est > 0 ? (100 * (est - t)) / t : null;
      rows.push({
        wantD: d, est, truth: t, pct, disp: v.disparity, wPx: v.wPx, n: v.n, big: v.big,
      });
      console.log(`  想 ${String(d).padStart(4)} m · 第 ${k + 1} 次：估 ${est === null ? '—' : est.toFixed(2)}`
        + `  真 ${t.toFixed(2)}  误差 ${pct === null ? '—' : `${pct > 0 ? '+' : ''}${pct.toFixed(0)}%`}`
        + `  视差 ${v.disparity === null ? '—' : v.disparity.toFixed(1)}px  宽 ${v.wPx}px`
        + `${v.big ? '  [贴脸]' : ''}`);
      await sleep(160);
    }
  }

  console.log('\n按**真值**分桶（误差 = 估计 − 真值，正数 = 报远）：');
  const buckets = [[0, 2], [2, 4], [4, 6], [6, 10]];
  for (const [a, b] of buckets) {
    const s = rows.filter((r) => r.pct !== null && r.truth >= a && r.truth < b);
    if (!s.length) continue;
    const pcts = s.map((r) => r.pct).sort((x, y) => x - y);
    const med = pcts[pcts.length >> 1];
    const dev = pcts.map((p) => Math.abs(p - med)).sort((x, y) => x - y);
    const mad = dev[dev.length >> 1];
    console.log(`  ${a}~${b} m: n=${s.length}  中位 ${med > 0 ? '+' : ''}${med.toFixed(0)}%`
      + `  MAD ${mad.toFixed(0)}%  范围 ${pcts[0].toFixed(0)}% ~ ${pcts[pcts.length - 1].toFixed(0)}%`);
  }
  const all = rows.filter((r) => r.pct !== null).map((r) => r.pct);
  const big = all.filter((p) => Math.abs(p) > 35).length;
  console.log(`  合计 ${all.length} 轮，|误差| > 35% 的有 **${big}** 轮`
    + `（${all.length ? Math.round((100 * big) / all.length) : 0}%）`);
  mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, 'range-probe.json');
  writeFileSync(file, `${JSON.stringify(rows, null, 2)}\n`);
  console.log(`  明细 → ${path.relative(ROOT, file)}`);
  void truth;
  return 0;
}

// ── 独立入口（`node probes/range-probe.mjs --range-probe 15`）
if (isMain(import.meta.url)) {
  const cli = parseArgs();
  const { env, vision, mobdet } = await openProbeEnv({ cli });
  const code = await run({ env, cli, vision, count: Number(cli.arg('range-probe', 6)) });
  await closeProbe({ env, mobdet }, code);
}
