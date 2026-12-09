#!/usr/bin/env node
/**
 * stereo-range.mjs — **T1 测距实测**：横移一个已知基线，用视差量距离。
 *
 * ```
 * 3 / 5 / 8 m 各来一轮：
 *   清场 → tp 到 P0（读回实际位姿）→ 拍 A0（空场）
 *        → 召唤静止僵尸（NoAI + NoGravity + 头盔，防止晒太阳着火）
 *        → 拍 A1、A1b（间隔 300 ms，画面里只有"静止不动的新东西"才是目标）
 *        → 差分(A0,A1) 减去 差分(A1,A1b) ⇒ 目标 mask（**纯像素，没碰实体**）
 *        → tp 到 P0 + B·right → 拍 A2（同一只怪，相机只平移）
 *        → mask 内块匹配 → 视差中位数 d → Z = fx·B/d
 *        → 最后才读僵尸真坐标，**只用于打分**
 * ```
 *
 * ## 为什么基线用 `tp` 而不是让 AI 自己横移
 *
 * 这一步验的是**测距的数学**，基线必须是准的。`tp` 是精确平移（并读回真实位置
 * 算出实际基线），而 `strafe` 是开环的（±15%）—— 拿 ±15% 的基线去验 <15% 的
 * 指标，测出来的误差分不清是算法还是基线。真实闭环（T2）里没有 `tp`，
 * 那时基线偏差由闭环自己吸收。
 *
 * ## 真值只出现在**打分**那一行
 *
 * 决策链（差分 → mask → 视差 → 距离）里没有任何实体查询。僵尸坐标是在估计值
 * 已经算完之后才读的。
 *
 * 用法：
 *   node apps/mc-now/tools/stereo-range.mjs                    # 3/5/8 m，基线 0.5 m
 *   node apps/mc-now/tools/stereo-range.mjs --baseline 1 --dists 3,5
 *   node apps/mc-now/tools/stereo-range.mjs --no-platform      # 不铺平台（站在原地）
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { grabFrame, pressClientKey } from '../../../packages/core/shot.js';
import { connectRcon, parsePos, parseRotation } from '../rcon.js';
import { encodePNG } from '../../../packages/visual/png.mjs';
import {
  asFrame, diffChanged, biggestBlob, bearingOffsetDeg, fxFromFov,
} from '../../../packages/visual/semantic/detect.mjs';
import {
  toGray, disparityInMask, rangeFromDisparity, solveFx, solveFxOffset, point3dFrom, disparityForRange,
} from '../../../packages/visual/semantic/stereo.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, 'out', 'stereo-range');

const hasFlag = (n) => process.argv.includes(`--${n}`);
const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const USER = String(arg('user', 'ai'));
const BASELINE = Number(arg('baseline', 0.5));
const DISTS = String(arg('dists', '3,5,8')).split(',').map(Number);
const FOV = Number(arg('fov', 70));
const STRIDE = Number(arg('stride', 3));
const PLATFORM = !hasFlag('no-platform');
/** 收工要不要清场。默认清 —— 这些标本是 `Invulnerable` 的，留着会毒害下一次测试 */
const CLEANUP = !hasFlag('no-cleanup');
/**
 * 抓帧通道。**默认 window**（25 ms/帧，和 native 逐像素一致，而且不按 F2 ⇒ 不产生聊天行）。
 * native 要 690 ms/帧（按 F2 + 等游戏写盘 + 读盘），差异就是 25 倍。
 */
const BACKEND = String(arg('backend', 'window'));

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** 抓一帧（优先 window 通道，失败退回 native）。 */
async function shot() {
  const f = await grabFrame({ backend: BACKEND });
  if (f) return asFrame(f);
  return asFrame(await grabFrame({ backend: 'native' }));
}

/** MC 口径：yaw=0 朝 +Z，右手边 = (−cos yaw, 0, −sin yaw) */
function rightOf(yawDeg) {
  const r = (yawDeg * Math.PI) / 180;
  return [-Math.cos(r), 0, -Math.sin(r)];
}

const rcon = await connectRcon({ port: 25575, password: 'dsh-play-now-2026' });
const rc = async (c) => (await rcon.cmd(c)).trim();
const num = (s) => {
  const m = String(s).match(/\[([-\d.eEdDfF, ]+)\]/);
  return m ? m[1].split(',').map((v) => Number(v.replace(/[dDfF]/g, '').trim())) : null;
};
const posOf = async (who) => {
  const p = num(await rc(`data get entity ${who} Pos`));
  return p ? { x: p[0], y: p[1], z: p[2] } : null;
};

// ── 0. 场地：一块石台（不然怪要么悬空、要么掉到坡下，几何全是错的）
const rot0 = parseRotation(await rc(`data get entity ${USER} Rotation`));
if (!rot0) { console.error('读不到 ai 的朝向'); rcon.close(); process.exit(2); }
const YAW = rot0.yaw;
let rawP = await posOf(USER);
if (!rawP) { console.error('读不到 ai 的位置'); rcon.close(); process.exit(2); }

if (PLATFORM) {
  const cx = Math.round(rawP.x);
  const cz = Math.round(rawP.z);
  const y = Math.round(rawP.y);
  await rc(`fill ${cx - 10} ${y - 2} ${cz - 10} ${cx + 10} ${y - 1} ${cz + 10} minecraft:stone`);
  await rc(`tp ${USER} ${cx + 0.5} ${y} ${cz + 0.5} ${YAW} 0`);
  await sleep(700);
}

// 视线摆平（方位只该由 yaw 决定）；**tp 完再读回位姿** ——
// 🔴 `/tp` 会把整数 x/z 吸到格心 +0.5，拿 tp 前的坐标算基线就会偏
await rc(`tp ${USER} ${rawP.x} ${rawP.y} ${rawP.z} ${YAW} 0`);
await sleep(350);
const P0 = await posOf(USER);
await rc(`tp ${USER} ${P0.x} ${P0.y} ${P0.z} ${YAW} 0`);
await sleep(250);
const P0b = await posOf(USER);
// 如果这一下又被吸走了，就再对齐一次（最多两轮）
const P0final = (Math.abs(P0b.x - P0.x) > 1e-3 || Math.abs(P0b.z - P0.z) > 1e-3) ? P0b : P0;
Object.assign(P0, P0final);

const probe = await shot();
if (!probe) { console.error('截帧失败：客户端在跑吗？'); rcon.close(); process.exit(3); }
const W = probe.w;
const H = probe.h;

/**
 * 🔴 **把 HUD 关掉再量**（F1 = `hideGui`）。
 *
 * `native` 通道靠按 F2 让游戏自己截图，而 F2 每按一次就在聊天栏留一行
 * `Saved screenshot as …`。那半透明黑底正好压在裁剪区的下沿 ——
 * 它会（a）成为差分里最大的连通块，（b）在 A1/A1b 之间保持静止从而通过"稳定"判据。
 * 实测 8 m 那轮就是被它毁的：团块 690 px 宽，横跨半张画面。
 *
 * F1 是**开关**，所以不能无条件按（按两次 = 开回来）。这里的做法是
 * "看聊天框在不在 → 在就按一下 → 再看" ：万一误判成 chat（其实 HUD 已关），
 * 按一下会把 HUD 打开、于是 chat 出现、再按一下又关掉 —— 循环收敛到"没有 chat"。
 */
async function chatPresent() {
  const f = await shot();
  if (!f) return false;
  let dark = 0, total = 0;
  const y0 = Math.round(H * 0.60), y1 = Math.round(H * 0.80);
  const x1 = Math.round(W * 0.55);
  for (let y = y0; y < y1; y += 2) {
    for (let x = 0; x < x1; x += 2) {
      const o = (y * W + x) * 3;
      const luma = (f.data[o] * 77 + f.data[o + 1] * 150 + f.data[o + 2] * 29) >> 8;
      if (luma < 45) dark += 1;
      total += 1;
    }
  }
  return total > 0 && dark / total > 0.08;
}
for (let k = 0; k < 3; k++) {
  if (!(await chatPresent())) break;
  pressClientKey({ key: 'f1' });
  await sleep(700);
}

const FX_ASSUMED = fxFromFov(H, FOV);
const CX = W / 2;
const CY = H / 2;

// 上下各切一条：
//   上面 = 飘动的云；
//   下面 = HUD（聊天/血条/字幕）**以及第一人称的手/手持物** ——
//          手在屏幕上固定不动，会跟目标连成一块，而它离相机只有 0.5 m，
//          视差极大，一混进来就把中位数拉近（实测 3 m 那轮偏近 6%）。
// 砍到 0.70H 之后：3 m 的人还剩"头到胸"（264~492），够算视差。
const Y_TOP = Math.round(H * 0.10);
const Y_BOT = Math.round(H * 0.70);
const DMAX = Math.min(400, Math.ceil((FX_ASSUMED * BASELINE) / 1.5));

console.log(`机位 ${P0.x.toFixed(2)}, ${P0.y.toFixed(2)}, ${P0.z.toFixed(2)}  yaw ${YAW}°  画面 ${W}×${H}`);
console.log(`假设竖直 fov ${FOV}° ⇒ fx ${FX_ASSUMED.toFixed(1)}（跑完用实测视差反解来验证）`);
console.log(`基线 ${BASELINE} m  视差搜索 [0, ${DMAX}] px\n`);

mkdirSync(OUT, { recursive: true });
const rows = [];

for (const N of DISTS) {
  // ── 1. 清场 → 拍 A0（空场）
  //     掉落物也要清：僵尸死了会掉头盔/腐肉，那玩意儿静止、有纹理，
  //     会稳定地混进 mask，而且离相机更近（视差更大）
  await rc('kill @e[type=minecraft:zombie]');
  await rc('kill @e[type=minecraft:item]');
  // 🔴 等满 1.3 s：`/kill` 之后怪还有 20 tick 的"倒下"动画。等不够的话，
  //    上一只躺在 A0 里、A1 里没有 —— 那半秒的消失也会被差分算成"新东西"，
  //    而且它比 8 m 外那只大得多，最大连通块直接选错（8 m 那轮就是这么废的）。
  await sleep(1300);
  await rc(`tp ${USER} ${P0.x} ${P0.y} ${P0.z} ${YAW} 0`);
  await sleep(280);
  const A0 = await shot();
  if (!A0) { console.error('A0 截帧失败'); break; }

  // ── 2. 召唤**静止**僵尸：NoAI 不动、NoGravity 不掉，头盔防白天着火
  //     `^ ^ ^N` 沿实体自己的朝向（pitch 已摆平 ⇒ 水平正前方 N 米）
  await rc(`execute at ${USER} run summon minecraft:zombie ^ ^ ^${N} `
    + '{NoAI:1b,NoGravity:1b,Silent:1b,PersistenceRequired:1b,Invulnerable:1b}');
  await rc('execute as @e[type=minecraft:zombie] run item replace entity @s armor.head with minecraft:leather_helmet 1');
  await sleep(900);                       // 等召唤粒子散掉
  const A1 = await shot();
  await sleep(320);
  const A1b = await shot();  // 第二张：只用来判"哪些像素是静止的"
  if (!A1 || !A1b) { console.error('A1 截帧失败'); break; }

  // ── 3. 差分 → 目标 mask（纯像素，没碰任何实体）
  const d01 = diffChanged(A1, A0, { thr: 40, y0: Y_TOP, y1: Y_BOT });
  const d11 = diffChanged(A1, A1b, { thr: 40, y0: Y_TOP, y1: Y_BOT });
  const stable = new Uint8Array(W * H);
  let nStable = 0;
  for (let i = 0; i < stable.length; i++) {
    if (d01.mask[i] && !d11.mask[i]) { stable[i] = 1; nStable += 1; }
  }
  const blob = biggestBlob(stable, W, H, { minArea: 400 });
  if (!blob) {
    console.error(`  ${N} m：没找到稳定团块（新出现 ${d01.nChanged} px，其中静止 ${nStable} px）`);
    continue;
  }
  const bearingOff = bearingOffsetDeg(blob.cx, W, FX_ASSUMED);
  // 守卫：一个人不该占掉半张画面。占了就是 HUD/粒子混进来了，宁可报错也别出数
  if (blob.wPx > W * 0.45) {
    console.error(`  ${N} m：团块 ${blob.wPx} px 宽（>${Math.round(W * 0.45)}）——画面里有 HUD/粒子，跳过`);
    continue;
  }

  // ── 4. 相机横移一个基线，拍 A2（只有平移、没有旋转 ⇒ 标准立体像对）
  const [rx, , rz] = rightOf(YAW);
  await rc(`tp ${USER} ${P0.x + rx * BASELINE} ${P0.y} ${P0.z + rz * BASELINE} ${YAW} 0`);
  await sleep(320);
  const A2 = await shot();
  const p1 = await posOf(USER);
  await rc(`tp ${USER} ${P0.x} ${P0.y} ${P0.z} ${YAW} 0`);
  if (!A2 || !p1) { console.error('A2 截帧失败'); break; }

  // 实际基线：长度 + **方向**（有前向分量的话，这一对就不是纯横向像对）
  const bv = [p1.x - P0.x, 0, p1.z - P0.z];
  const baseActual = Math.hypot(bv[0], bv[2]);
  const along = baseActual > 1e-6 ? (bv[0] * rx + bv[2] * rz) / baseActual : 0;

  // ── 5. mask 内块匹配 → 视差 → 距离（**决策链到此结束**）
  const g1 = toGray(A1);
  const g2 = toGray(A2);
  const dis = disparityInMask(g1, g2, W, H, blob.mask, {
    stride: STRIDE,
    erode: 3,
    minSamples: 12,
    match: { half: 3, dMin: 0, dMax: DMAX, maxMeanSad: 26, minRatio: 1.12 },
  });

  // ── 6. 真值（**只用于打分**）
  const zP = await posOf('@e[type=minecraft:zombie,limit=1,sort=nearest]');
  const truthH = zP ? Math.hypot(zP.x - P0.x, zP.z - P0.z) : null;
  const truthBearing = zP ? (Math.atan2(-(zP.x - P0.x), zP.z - P0.z) * 180) / Math.PI : null;

  let depth = null, horiz = null;
  if (dis.medianDisparity) {
    depth = rangeFromDisparity(dis.medianDisparity, { fx: FX_ASSUMED, baseline: baseActual });
    const p = point3dFrom(blob.cx, blob.cy, depth, { fx: FX_ASSUMED, fy: FX_ASSUMED, cx: CX, cy: CY });
    horiz = p.horizontal;
  }

  const row = {
    target: N,
    blobPx: blob.n,
    box: [blob.x0, blob.x1, blob.y0, blob.y1],
    disparity: dis.medianDisparity,
    disparityPred: truthH ? disparityForRange(truthH, { fx: FX_ASSUMED, baseline: baseActual }) : null,
    fxImplied: dis.medianDisparity && truthH ? solveFx(dis.medianDisparity, truthH, baseActual) : null,
    depth: depth === null ? null : +depth.toFixed(2),
    horiz: horiz === null ? null : +horiz.toFixed(2),
    truth: truthH === null ? null : +truthH.toFixed(2),
    errM: horiz === null || truthH === null ? null : +(horiz - truthH).toFixed(2),
    errPct: horiz === null || truthH === null ? null : +((100 * (horiz - truthH)) / truthH).toFixed(1),
    bearingOff: +bearingOff.toFixed(1),
    bearing: +(YAW + bearingOff).toFixed(1),
    bearingTruth: truthBearing === null ? null : +truthBearing.toFixed(1),
    matchRate: +(100 * dis.matchRate).toFixed(0),
    samples: dis.n,
    mad: dis.mad === null ? null : +dis.mad.toFixed(2),
    baseActual: +baseActual.toFixed(3),
    baseAlong: +along.toFixed(3),
  };
  rows.push(row);

  // ── 7. 存档
  const tag = `${N}m_b${BASELINE}`;
  writeFileSync(path.join(OUT, `${tag}_A0.png`), encodePNG(A0.data, W, H, 'rgb'));
  writeFileSync(path.join(OUT, `${tag}_A1.png`), encodePNG(A1.data, W, H, 'rgb'));
  writeFileSync(path.join(OUT, `${tag}_A2.png`), encodePNG(A2.data, W, H, 'rgb'));
  {
    const rgb = Buffer.alloc(W * H * 3);
    for (let i = 0; i < W * H; i++) {
      const on = blob.mask[i];
      rgb[i * 3] = on ? 60 : 20; rgb[i * 3 + 1] = on ? 200 : 20; rgb[i * 3 + 2] = on ? 120 : 24;
    }
    // A4：把 A2 的 mask 区域也画出来（对照"横移之后它跑到哪去了"）
    writeFileSync(path.join(OUT, `${tag}_mask.png`), encodePNG(rgb, W, H, 'rgb'));
  }

  // ── 视差直方图（1 px 一档）：一个物体上有多个面时，看得到几个峰
  let histLine = '';
  if (dis.samples?.length) {
    const dMin = Math.floor(Math.min(...dis.samples));
    const dMaxS = Math.ceil(Math.max(...dis.samples));
    const bins = new Map();
    for (const d of dis.samples) {
      const k = Math.round(d);
      bins.set(k, (bins.get(k) ?? 0) + 1);
    }
    const top = [...bins.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
    histLine = `  视差分布 ${dMin}~${dMaxS} px，最密的几档：`
      + top.map(([k, v]) => `${k}(${v})`).join(' ');
  }

  console.log(`── ${N} m ────────────────────────────────`);
  console.log(`  团块 ${blob.n} px  框 x[${blob.x0},${blob.x1}] y[${blob.y0},${blob.y1}]  质心 u=${blob.cx.toFixed(0)},v=${blob.cy.toFixed(0)}`);
  console.log(`  视差 中位 ${dis.medianDisparity === null ? '—（没配上）' : `${dis.medianDisparity.toFixed(2)} px`}`
    + `（预期 ${row.disparityPred === null ? '?' : row.disparityPred.toFixed(2)}）`
    + `  MAD ${row.mad}  有效 ${dis.n}/${dis.nRaw}  匹配率 ${row.matchRate}%  MAD ${row.mad}`);
  console.log(`  估距 ${horiz === null ? '—' : `${horiz.toFixed(2)} m`}（前向 ${depth === null ? '—' : depth.toFixed(2)} m）`
    + `  真值 ${truthH === null ? '?' : truthH.toFixed(2)} m`
    + (row.errPct === null ? '' : `  误差 ${row.errM > 0 ? '+' : ''}${row.errM} m / ${row.errPct > 0 ? '+' : ''}${row.errPct}%`));
  console.log(`  方位 ${row.bearing}°  真值 ${row.bearingTruth}°  偏差 ${(row.bearing - row.bearingTruth).toFixed(1)}°`);
  console.log(`  基线 ${row.baseActual} m（横向分量 ${row.baseAlong}）`
    + (row.fxImplied ? `  反解 fx ${row.fxImplied.toFixed(1)}（假设 ${FX_ASSUMED.toFixed(1)}）` : ''));
  if (histLine) console.log(histLine);
  console.log('');
}

// ── 汇总
const pass = rows.filter((r) => r.errPct !== null && Math.abs(r.errPct) < 15
  && (r.target !== 8 || (r.errM !== null && Math.abs(r.errM) < 1.2)));
const fxList = rows.map((r) => r.fxImplied).filter((v) => v);
const fxMed = fxList.length ? fxList.slice().sort((a, b) => a - b)[Math.floor(fxList.length / 2)] : null;

console.log('════ 汇总 ════');
console.log('  距离   估距    真值    误差     视差    匹配率  反解fx');
for (const r of rows) {
  const f = (v, w, d = 2) => String(v === null ? '—' : v.toFixed(d)).padStart(w);
  console.log(`  ${String(r.target).padStart(2)} m ${f(r.horiz, 7)} ${f(r.truth, 6)}`
    + `  ${String(r.errPct === null ? '—' : `${r.errPct > 0 ? '+' : ''}${r.errPct}%`).padStart(6)}`
    + ` ${f(r.disparity, 6)}  ${String(`${r.matchRate}%`).padStart(5)}  ${f(r.fxImplied, 6, 0)}`);
}
console.log('');
console.log(`判据：误差 < 15%（8 m 那次 < 1.2 m）⇒ ${pass.length}/${rows.length} 通过`
  + (rows.length && pass.length === rows.length ? '  ✓' : rows.length ? '  ✗' : ''));
if (fxMed) {
  const spread = Math.max(...fxList) - Math.min(...fxList);
  console.log(`焦距自检：反解 fx 中位 ${fxMed.toFixed(1)}，极差 ${spread.toFixed(1)} px（${(100 * spread / fxMed).toFixed(1)}%）`);
}
/**
 * 两个参数一起解：`Z = fx·B/d + δ`。
 *
 * 单看"每个距离反解出的 fx"会一路递减 —— 那**不是**标定错了，是加性偏置的特征：
 * 双目量的是能看见的那个面（僵尸伸在前面的手臂），比实体 `Pos` 靠前 δ 米。
 * 分开解才能说清"内参对不对"和"物理上差多少"这两件事。
 */
const fit = solveFxOffset(rows.filter((r) => r.disparity && r.truth).map((r) => ({ d: r.disparity, z: r.truth })), BASELINE);
if (fit) {
  console.log(`联合解算 Z = fx·B/d + δ ⇒ fx ${fit.fx.toFixed(1)}（假设 ${FX_ASSUMED.toFixed(1)}），`
    + `表面偏置 ${fit.offset >= 0 ? '+' : ''}${fit.offset.toFixed(2)} m，残差 RMS ${fit.rms.toFixed(2)} m（${fit.n} 点）`);
  const dFx = 100 * (fit.fx - FX_ASSUMED) / FX_ASSUMED;
  console.log(`  ⇒ 内参${Math.abs(dFx) < 8 ? '基本可信' : '偏了'}（差 ${dFx.toFixed(1)}%）；`
    + `偏置 ${Math.abs(fit.offset) < 0.1 ? '≈0，量到的是实体中心' : '来自"看得见的面"比 Pos 更靠前'}`);
}
writeFileSync(path.join(OUT, 'report.json'),
  `${JSON.stringify({ at: new Date().toISOString(), W, H, fovAssumed: FOV, baseline: BASELINE, fxAssumed: FX_ASSUMED, rows }, null, 2)}\n`);
console.log(`报告 → ${path.relative(ROOT, path.join(OUT, 'report.json'))}`);

rcon.close();

// 🔴 **收工必须清场**：这些标本是 `Invulnerable:1b` 的，`/kill` 对它们无效 ——
// 留一只在场上，下一次"打怪"测的就是它（实测把 AI 打死了，日志还一切正常）。
if (CLEANUP) {
  const r2 = await connectRcon({ port: 25575, password: 'dsh-play-now-2026' });
  await r2.cmd('execute as @e[type=minecraft:zombie] run data merge entity @s {Invulnerable:0b}');
  await r2.cmd('kill @e[type=minecraft:zombie]');
  await r2.cmd('kill @e[type=minecraft:item]');
  r2.close();
}
process.exit(rows.length && pass.length === rows.length ? 0 : 1);
