#!/usr/bin/env node
/**
 * tools/probes/mob-probe.mjs — **认怪测距探针**：僵尸 `NoAI` 冻在固定距离上，量两件事。
 *
 * 1. **模型能不能看见一个"不动"的僵尸** —— 这就是它相对于差分的全部价值。
 *    对照组（差分）在 `NoAI` 下必然看不见（没有像素变化），日志里会明确打出来。
 * 2. **框高反推的距离偏多少** —— `d = h·fx/h_px` 的实测账。
 *
 * ```
 * node apps/mc-now/tools/probes/mob-probe.mjs --model …/best.onnx --mob-probe 18
 * ```
 *
 * 🔴 `NoAI:1b` 是**故意**的：它让"差分看不见"这件事变成必然（没有运动就没有变化），
 * 于是同一帧上的两个检测器形成干净对照 —— 模型看见 = 它有"身份"。
 */

import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { asFrame } from '../../../../packages/visual/semantic/detect.mjs';
import { pickMobTarget, describeMobTarget } from '../../../../packages/visual/semantic/perceive/mobs.mjs';
import { parseArgs, openProbeEnv, isMain, closeProbe } from './_cli.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const OUT = path.join(ROOT, 'out', 'vision-combat');

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * @param {object} o
 * @param {object} o.env
 * @param {object} o.cli
 * @param {object} o.vision
 * @param {object} o.mobdet   `createMobDetector(...)`（必需）
 * @param {number} o.count    `--mob-probe N`
 * @param {{conf:number, confOther:number, allMobs:boolean}} o.pickOpts
 */
export async function run({
  env, cli, vision, mobdet, count, pickOpts,
}) {
  const {
    rc, posOf, user, grab, FX, truth,
  } = env;
  const P = await posOf(user);
  const PER = Number(cli.arg('mob-probe-per', 2));
  const DISTS = String(cli.arg('mob-probe-dists', '1.5,2.5,3.5,5,7,9')).split(',').map(Number).filter((v) => v > 0);

  await rc('kill @e[type=minecraft:zombie]');
  await rc('kill @e[type=minecraft:item]');
  await rc(`effect give ${user} minecraft:resistance 9999 5 true`);
  await rc(`attribute ${user} minecraft:generic.knockback_resistance base set 1.0`);
  await rc(`execute at ${user} run summon minecraft:zombie ^ ^ ^8 {NoAI:1b,NoGravity:1b,Silent:1b,Invulnerable:1b,PersistenceRequired:1b}`);
  await rc('execute as @e[type=minecraft:zombie] run item replace entity @s armor.head with minecraft:leather_helmet 1');
  await rc(`tp ${user} ${P.x.toFixed(2)} ${P.y.toFixed(2)} ${P.z.toFixed(2)} 0 0`);
  env.yawBook.yaw = 0;
  await sleep(700);
  console.log(`\n认怪测距探针：僵尸 NoAI 冻住 · ${DISTS.join('/')} m × ${PER} 次 · AI 站着不动`);

  const rows = [];
  let idx = 0;
  for (const want of DISTS) {
    for (let k = 0; k < PER; k += 1) {
      idx += 1;
      if (idx > count) break;
      await rc(`tp @e[type=minecraft:zombie,limit=1] ${P.x.toFixed(2)} ${P.y.toFixed(2)} ${(P.z + want).toFixed(2)}`);
      await sleep(240);
      const f = asFrame(await grab());
      if (!f) { console.log('  抓帧失败'); continue; }
      const r = await mobdet.detect(f, { conf: pickOpts.conf });
      const cands = r.ok ? pickMobTarget(r.boxes, { W: f.w, H: f.h }, pickOpts) : [];
      const me = await posOf(user);
      const z = await posOf('@e[type=minecraft:zombie,limit=1,sort=nearest]');
      const t = me && z ? Math.hypot(z.x - me.x, z.z - me.z) : NaN;
      // 对照：同一帧上的差分（NoAI 僵尸 ⇒ 预期"看不见"）
      const dv = await vision.detect({ withRange: false, stillTries: 0 });
      let est = null;
      let cls = '—';
      let conf = 0;
      let hpx = 0;
      let clip = false;
      if (cands.length) {
        const b = cands[0];
        cls = b.name;
        conf = b.conf;
        hpx = Math.round(b.y1 - b.y0);
        const rr = describeMobTarget(b, f, FX, env.yawBook.yaw);
        est = rr.rangeM;
        clip = rr.clipped;
      }
      const pct = est !== null && Number.isFinite(t) ? (100 * (est - t)) / t : null;
      rows.push({
        want, truth: +t.toFixed(2), est: est === null ? null : +est.toFixed(2), pct, cls, conf, hpx, clip, diffSaw: !!dv,
      });
      console.log(`  想 ${String(want).padStart(4)} m · 第 ${k + 1} 次：真 ${Number.isFinite(t) ? t.toFixed(2) : '?'}`
        + `  模型 ${est === null ? '**没框到**' : `${est.toFixed(2)} m（${pct > 0 ? '+' : ''}${pct.toFixed(0)}%）`}`
        + `  ${cls} conf ${conf} 框高 ${hpx}px${clip ? ' [被裁]' : ''}`
        + `  差分 ${dv ? '看见了' : '没看见'}`);
      await sleep(160);
    }
  }

  const ok = rows.filter((r) => r.pct !== null);
  if (ok.length) {
    const pcts = ok.map((r) => r.pct).sort((a, b) => a - b);
    const med = pcts[pcts.length >> 1];
    const mae = ok.reduce((a, r) => a + Math.abs(r.pct), 0) / ok.length;
    console.log(`\n  命中 ${ok.length}/${rows.length} 帧（模型）`
      + `  误差中位 ${med > 0 ? '+' : ''}${med.toFixed(0)}%  MAE ${mae.toFixed(0)}%`
      + `  差分看见 ${rows.filter((r) => r.diffSaw).length}/${rows.length}`);
    const byBucket = new Map();
    for (const r of ok) {
      const b = Math.floor(r.truth / 2) * 2;
      if (!byBucket.has(b)) byBucket.set(b, []);
      byBucket.get(b).push(r.pct);
    }
    for (const [b, arr] of [...byBucket.entries()].sort((a, c) => a[0] - c[0])) {
      const m = arr.slice().sort((x, y) => x - y)[arr.length >> 1];
      console.log(`    ${b}~${b + 2} m: n=${arr.length}  中位 ${m > 0 ? '+' : ''}${m.toFixed(0)}%`);
    }
  } else {
    console.log('\n  一帧都没框到 —— 模型在这个分辨率/场景下不可用');
  }

  mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, 'mob-probe.json');
  writeFileSync(file, `${JSON.stringify(rows, null, 2)}\n`);
  console.log(`  明细 → ${path.relative(ROOT, file)}`);
  void truth;
  return 0;
}

// ── 独立入口（`node probes/mob-probe.mjs --mob-probe 18 --model …/best.onnx`）
if (isMain(import.meta.url)) {
  const cli = parseArgs();
  const { env, vision, mobdet, pickOpts } = await openProbeEnv({ cli, needModel: true });
  const code = await run({
    env, cli, vision, mobdet, count: Number(cli.arg('mob-probe', 6)), pickOpts,
  });
  await closeProbe({ env, mobdet }, code);
}
