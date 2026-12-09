#!/usr/bin/env node
/**
 * minimap-live.mjs — **在真 MC 里验一遍"点标号就走过去"**（交接 S4 的落地验收）。
 *
 * ```
 * node drivers/mineflayer/minimap-live.mjs                  # 搭考场 → 建图 → 出图 → 走到"内墙以东最远的一块"
 * node drivers/mineflayer/minimap-live.mjs --goto C5        # 指定标号
 * node drivers/mineflayer/minimap-live.mjs --dry            # 只出图不走路
 * ```
 *
 * ## 为什么这个验收必须进 MC
 *
 * 小地图的每一层（三态/高度/标号/寻路）在合成数据上都能"看起来对"。
 * MC 给的是**真值**：台阶就是台阶、门洞就是门洞、碰撞就是碰撞。
 * 交接 §7：**③ mc-now 只用来取真值做对照**，别为了让 MC 好看去改 MC。
 *
 * ## 考场（每次现搭，不碰别人的存档）
 *
 * ```
 *   25×25 石板地面（y=120），四周 2 格墙；x=0 一道内墙，只留 z 44..47 的门洞
 *   出发点 (-7.5, 120, 50.5)  ⇒  目标在内墙以东（必须穿门，直线是过不去的）
 * ```
 * 只有"必须绕一道墙"的场地才能区分"会走直线"和"会寻路"。
 *
 * ## 🔴 两个口径（都踩过，所以进来先自检 / 先写死）
 *
 * 1. **yaw**：`minimap.mjs` 用 `dir=(−sinθ, cosθ)`，θ=0 指 +Z（等于 MC `/tp … 0 0` 那个 yaw）。
 *    mineflayer 的 `bot.entity.yaw` **不是**：实测 `θ_map = 180 − mf_yaw`。开场就 tp 到四个
 *    已知朝向读回来对一次，误差 > 25° 直接停 —— 方向错了后面全是错的。
 * 2. **取哪一层当地面**：必须取**最低的、上面能站人的**那层（`floorMode: 'lowest'`）。
 *    取"最高的实心"会把天花板/荧石当地面 —— 门洞上方的灯会让那一列变成"3 格高的可走格"，
 *    地图上看是通的，人走过去撞头。`walkmap.js` 的文件头为这事写过一整段。
 */

import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import mineflayer from 'mineflayer';
import { Vec3 } from 'vec3';

import { connectRcon, parsePos, parseRotation } from '../../rcon.js';
import { renderMinimap, makeView, describeMinimap, planToLabel, planToPoint, dumpWalkmap } from '../../../../packages/plan/minimap.mjs';
import { createSkills, describeSkillResult } from '../../actions/skills.js';
import {
  stepAction, shouldReplan, advanceIndex, pointAhead,
  paceOf, escalateDetour, pathLength, headingOf, pickLookahead,
} from '../../../../packages/plan/navloop.mjs';
import { encodePNG } from '../../../../packages/visual/png.mjs';

// ─────────────────────────────────────────────────────────── 参数
const argv = process.argv;
const flag = (n, d = null) => { const i = argv.indexOf(`--${n}`); if (i < 0) return d; const v = argv[i + 1]; return v === undefined || v.startsWith('--') ? true : v; };
const num = (n, d) => { const v = flag(n); return v === null ? d : Number(v); };

const RC = { host: '127.0.0.1', port: 25575, password: 'dsh-play-now-2026' };
const MC = { host: '127.0.0.1', port: 25565, version: '1.21.11', username: String(flag('user', 'dshmap')) };
/**
 * 一格 = 一块（1 m）。**不做亚格细分**：MC 的通行性本来就在方块粒度上，
 * 拆成 0.5 m 只是把同一个结论抄四遍，还会让"台阶 1 格"看起来像两个半格台阶。
 */
const CELL = num('cell', 1.0);
const AR = {
  x0: -12, x1: 12, z0: 38, z1: 62, y: 120,
  /** 内墙门洞：z ∈ [44, 48) 四格宽 */
  doorZ: [44, 48],
  spawn: [-7.5, 120, 50.5],
};
/**
 * 产物统一落**仓库根的 runs/**：本文件住在 drivers/mineflayer/，直接用相对路径的话
 * 会在子目录里再长一个 runs/（第一版就这样，图差点没找到）。
 */
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const OUT = String(flag('out', path.join(REPO, 'runs', 'minimap', 'mc-live')));
const WALK = { hz: 10, wpTol: 0.55, timeoutMs: num('walk-ms', 60000) };
/**
 * **真实地形模式**（`--terrain`）：不搭考场，直接读 MC 生成的世界。
 *
 * 和考场的区别只有一个，但很致命：**考场是平的、封闭的、地面全是同一个高度**；
 * 天然地形有坡、有树、有水、有坑。这张图在那种地方能不能用，是另一回事。
 */
const TERRAIN = flag('terrain', false);
const AT = String(flag('at', '') || '').split(',').map(Number);   // 站到哪儿（不给就用出生点）
const RADIUS = num('radius', 22);                                  // 读多大一片（米）
/**
 * 规划时的台阶上限。
 * 🔴 MC 里 1 格台阶**能跳上去**，所以默认就是 1.05（允许"要跳"的边）。
 * 第一版默认 0.15（"人不许跳"），结果真实地形上一有台阶就"5 个候选全规划不通" ——
 * 那不是地形不行，是**参数把人当成不会跳**。`--step 0.15` 可以退回"只走平地"。
 */
const STEP = num('step', 1.05);
/** 节奏：`walk` 走 / `run` 跑 / `sprint` 疾跑连跳（速度 4.3 / 5.6 / 7.1 m/s） */
const PACE = paceOf(flag('pace', 'walk'));
/** 大改道的叫停阈值：新路 / 老路 ≥ 它就叫醒上层（0 = 关掉，自己闷头走） */
const ESCALATE_RATIO = num('escalate', 1.6);
/**
 * 节奏 → 规划时的**贴墙惩罚**。跑起来转向半径大、落地会飘，
 * 所以"贴着门框钻"的路只适合走。这一步是**在规划层**拉开距离，
 * 不是执行时再补（补不回来：路线本身就擦着墙）。
 */
const W_CLEAR = { walk: 0.8, run: 1.6, sprint: 2.6 };

/** 服务端真值（`bot.entity.position` 在 `tp` 之后要靠位置包才更新，会滞后好几秒） */
async function truthPos() {
  for (let k = 0; k < 5; k++) {
    const p = parsePos(await rc(`data get entity ${MC.username} Pos`));
    if (p) return p;
    await sleep(200);
  }
  return null;
}
async function truthRot() {
  return parseRotation(await rc(`data get entity ${MC.username} Rotation`));
}

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─────────────────────────────────────────────────────────── 1. RCON
const rc0 = await connectRcon(RC);
const rc = async (c) => String(await rc0.cmd(c)).trim();
log(`RCON ok：${await rc('list')}`);

// ─────────────────────────────────────────────────────────── 2. 连 bot
const bot = mineflayer.createBot({ host: MC.host, port: MC.port, username: MC.username, auth: 'offline', version: MC.version });
bot.on('kicked', (r) => log('被踢：', JSON.stringify(r).slice(0, 200)));
bot.on('error', (e) => log('bot 错误：', e.message));
await new Promise((res, rej) => {
  bot.once('spawn', res);
  setTimeout(() => rej(new Error('连不上 MC（10 s）')), 10000);
});
log(`bot 进服：${bot.entity.position}`);

// ─────────────────────────────────────────────────────────── 3. 搭考场
async function buildArena() {
  const { x0, x1, z0, z1, y, doorZ, spawn } = AR;
  await rc('gamerule doMobSpawning false');
  await rc('gamerule doDaylightCycle false');
  await rc('time set day');
  await rc('weather clear');
  await rc('kill @e[type=!player]');
  await rc(`fill ${x0} ${y} ${z0} ${x1} ${y + 6} ${z1} minecraft:air`);
  await rc(`fill ${x0} ${y - 1} ${z0} ${x1} ${y - 1} ${z1} minecraft:smooth_stone`);
  for (let h = 0; h < 2; h++) {
    await rc(`fill ${x0} ${y + h} ${z0} ${x1} ${y + h} ${z0} minecraft:stone_bricks`);
    await rc(`fill ${x0} ${y + h} ${z1} ${x1} ${y + h} ${z1} minecraft:stone_bricks`);
    await rc(`fill ${x0} ${y + h} ${z0} ${x0} ${y + h} ${z1} minecraft:stone_bricks`);
    await rc(`fill ${x1} ${y + h} ${z0} ${x1} ${y + h} ${z1} minecraft:stone_bricks`);
    // 内墙：门洞以外全封
    await rc(`fill 0 ${y + h} ${z0} 0 ${y + h} ${doorZ[0] - 1} minecraft:stone_bricks`);
    await rc(`fill 0 ${y + h} ${doorZ[1]} 0 ${y + h} ${z1} minecraft:stone_bricks`);
  }
  /**
   * 地标：门**上方**横一根灯（地图上画 DOOR，也照亮门口）。
   * 🔴 第一版把灯放在 `y`（门洞里，z=43/48）—— 那是"可走格"上的一个 1 格台阶：
   *    bot 卡住时按跳，跳上灯就下不来了（实测停在 y=121.25 原地）。
   *    场地里的**任何一块额外方块都在改难度**，要放就放到头顶以上。
   */
  await rc(`setblock 0 ${y + 2} ${doorZ[0]} minecraft:glowstone`);
  await rc(`setblock 0 ${y + 2} ${doorZ[1] - 1} minecraft:glowstone`);

  /**
   * `--stairs`：东半边铺四级台阶（每级 1 格高、2 格深），目标在顶上。
   * 这是"台阶怎么过"的对照场地 —— 平地上永远测不出这件事。
   */
  if (flag('stairs', false)) {
    /**
     * 台阶必须**铺满整个宽度**（z 从墙到墙），否则规划会从边上绕过去 ——
     * 第一版留了 2 格余量，实测它绕着走，只跳了 1 次，"台阶怎么过"根本没被测到。
     */
    for (let k = 0; k < 4; k++) {
      const sx = k * 2;
      await rc(`fill ${sx} ${y} ${z0 + 1} ${sx + 1} ${y + k} ${z1 - 1} minecraft:smooth_stone`);
    }
    // 台阶顶上再接一块平台（高度 = 最高那级），目标落在这里，必须爬上去才到得了
    await rc(`fill 8 ${y} ${z0 + 1} ${x1 - 1} ${y + 3} ${z1 - 1} minecraft:smooth_stone`);
    log('台阶场地：x=0..7 四级台阶 + 东侧平台（顶高 3 格），台阶铺满宽度、绕不过去');
  }
  await rc(`gamemode survival ${MC.username}`);
  await rc(`tp ${MC.username} ${spawn[0]} ${spawn[1]} ${spawn[2]} 0 0`);
  log(`考场：${x1 - x0 + 1}×${z1 - z0 + 1} 格，内墙 x=0，门洞 z=${doorZ[0]}..${doorZ[1] - 1}`);
}
if (TERRAIN) {
  const [ax, az] = Number.isFinite(AT[0]) && Number.isFinite(AT[1])
    ? [AT[0], AT[1]]
    : [Math.floor(bot.entity.position.x) + 0.5, Math.floor(bot.entity.position.z) + 0.5];
  await rc('gamerule doMobSpawning false');
  await rc('time set day');
  await rc('weather clear');
  await rc('kill @e[type=!player]');
  /**
   * 🔴 从 y=140 掉到地表 **会摔死**（第一次跑就死了，重生回出生点，
   *    结果"地图建在新位置、人标在旧位置"，整张图错位 200 米）。
   *    所以空中用创造模式落，落地后再切回生存（生存才有掉落伤害/饥饿这些真实约束）。
   */
  await rc(`gamemode creative ${MC.username}`);
  const tpReply = await rc(`tp ${MC.username} ${ax} 140 ${az} 180 0`);
  log(`tp → ${JSON.stringify(tpReply)}`);
  /**
   * 等**真的站稳**（y 连续两次不动）再切生存。
   * 固定 `sleep(2500)` 会切在半空中 —— 剩下的几十格坠落照样摔死。
   */
  let prevY = null, stable = 0;
  for (let k = 0; k < 30; k++) {
    await sleep(300);
    const p = await truthPos();
    if (!p) continue;
    if (prevY !== null && Math.abs(p.y - prevY) < 0.01) stable++; else stable = 0;
    prevY = p.y;
    if (stable >= 2) break;
  }
  /**
   * 🔴 **等区块真的加载**。人还在 y=140 悬着 = 这一片没发块（服务器 view-distance 之外）。
   * 不判这个，`blockAt` 全返回 null ⇒ 地图 100% "没观测" ⇒ 看着像"地形不可用"，
   * 其实是"我压根没看到" —— 那是假阴性，比报错更坏。
   */
  let loaded = false, land = null;
  for (let k = 0; k < 25; k++) {
    await sleep(400);
    land = await truthPos();
    if (!land) continue;
    if (land.y > 120) continue;                                   // 还在半空 = 没块可落
    if (bot.blockAt(new Vec3(Math.floor(land.x), Math.floor(land.y) - 1, Math.floor(land.z)), false)) { loaded = true; break; }
  }
  if (!loaded) {
    log(`❌ 这一片没加载（人停在 y=${land?.y?.toFixed?.(1) ?? '?'}，脚下没有方块）—— 换个 --at，或者先让人走进去`);
    await bot.quit(); rc0.close(); process.exit(2);
  }
  await rc(`gamemode survival ${MC.username}`);
  await sleep(300);
  globalThis.__truth = land ?? null;
  log(`落地后（服务端真值）：${land ? `(${land.x.toFixed(1)}, ${land.y.toFixed(1)}, ${land.z.toFixed(1)})` : '读不到'}`);
  log(`真实地形模式：站到 (${ax}, ${az})，读 ${RADIUS * 2}×${RADIUS * 2} m`);
} else {
  await buildArena();
}
await sleep(1500);

// ─────────────────────────────────────────────────────────── 4. yaw 口径自检
const mapYawFromMf = (mfYaw) => ((180 - (mfYaw * 180) / Math.PI) % 360 + 360) % 360;
/**
 * yaw 自检要 `tp` 到考场四个朝向 —— **真实地形模式下必须跳过**：
 * 第一版没跳过，tp 把 bot 从 (200,200) 拽回考场，于是"地图建在新位置、人标在旧位置"，
 * 整张图错位 200 米（图看起来还挺正常，因为方块确实是新位置读的）。
 * 地形模式下朝向直接取 RCON 的 Rotation，本来也不需要这套换算。
 */
if (!TERRAIN && !flag('skip-calib', false)) {
  const rows = [];
  for (const want of [0, 90, 180, 270]) {
    await rc(`tp ${MC.username} ${AR.spawn[0]} ${AR.spawn[1]} ${AR.spawn[2]} ${want} 0`);
    await sleep(220);
    const got = mapYawFromMf(bot.entity.yaw);
    const err = Math.abs(((got - want + 540) % 360) - 180);
    rows.push({ want, mf: +((bot.entity.yaw * 180) / Math.PI).toFixed(0), map: +got.toFixed(0), err: +err.toFixed(0) });
  }
  log(`yaw 自检：${JSON.stringify(rows.map((r) => `want ${r.want}→map ${r.map}(err ${r.err})`))}`);
  if (rows.some((r) => r.err > 25)) {
    log('❌ yaw 口径对不上，停（方向错了后面全错）');
    await bot.quit(); rc0.close(); process.exit(1);
  }
  await rc(`tp ${MC.username} ${AR.spawn[0]} ${AR.spawn[1]} ${AR.spawn[2]} 180 0`);   // 面朝北，对着内墙
  await sleep(300);
}

// ─────────────────────────────────────────────────────────── 5. 方块 → 走行图
/** 这一块能不能站人 / 挡不挡路 */
function blockKind(x, y, z) {
  const b = bot.blockAt(new Vec3(x, y, z), false);
  if (!b) return 'unknown';                       // 区块没加载 = 没观测（不许当成空）
  if (b.name === 'water' || b.name === 'lava') return 'solid';
  if (b.boundingBox === 'empty') return 'air';
  return 'solid';
}

/**
 * 逐列找"能站的那一层"。
 *
 * ## 考场 vs 真实地形：同一条规则会选出完全不同的东西
 *
 * 考场只有一层，取哪层都一样。**真实地形不一样**：一列里有洞穴顶/洞底/地表/树冠好几层。
 * 第一版用"**最低**那个能站的层"（vision 的 `floorMode:'lowest'`，那是为了避开树冠），
 * 结果在天然地形上整张图取到了 **y=38 的洞底**，而人站在 y=71 ——
 * 地图看着"全都能走、100% 覆盖"，实际是**脚下一米都没有**，规划全报"走不到"。
 *
 * 所以这里改成：**取离参照高度（＝我在哪）最近的那一层**。
 * 参照都找不到（±`maxJump` 以外）就判这列站不了 —— 别硬给一个洞底。
 *
 * @param {number} refY 我在的层（一般就是 pose.y）
 * @param {number} [maxJump] 只接受离 refY 多远的层（米）
 */
function columnFloor(bx, bz, yLo, yHi, refY = null, maxJump = 4) {
  let sawUnknown = false;
  const levels = [];
  for (let y = yLo; y <= yHi; y++) {
    const k = blockKind(bx, y, bz);
    if (k === 'unknown') sawUnknown = true;
    if (k !== 'solid') continue;
    const a1 = blockKind(bx, y + 1, bz), a2 = blockKind(bx, y + 2, bz);
    if (a1 === 'air' && a2 === 'air') {
      levels.push(y + 1);
      if (refY === null) return { floor: y + 1, y, levels };
    }
  }
  if (refY === null) return { floor: null, sawUnknown, levels };
  let best = null;
  for (const f of levels) if (!best || Math.abs(f - refY) < Math.abs(best - refY)) best = f;
  if (best === null || Math.abs(best - refY) > maxJump) return { floor: null, sawUnknown, levels };
  return { floor: best, y: best - 1, levels };
}

/**
 * 填**一格**（建图和"边走边刷图"共用同一份代码 —— 两边算出不一样的图才是灾难）。
 * 直接写进 `wm` 的数组里（原地改，`view` 引用的就是它）。
 */
function fillCell(wm, col, row, band, refY) {
  const { x0, z0, cell, nx } = wm;
  // 🔴 yLo/yHi 在 `band` 参数里（挂在 wm.band 上），**不是** wm 的顶层字段。
  //    第一版在这里解构错了，于是循环一次都不跑 ⇒ 整张图"站不下 784"、
  //    而日志里只是"可走 0" —— 看起来像地形问题，其实是参数取错。
  const { yLo, yHi } = band ?? wm.band ?? {};
  const i = row * nx + col;
  const bx = Math.floor(x0 + col * cell), bz = Math.floor(z0 + row * cell);
  wm.floor[i] = NaN; wm.ceil[i] = NaN; wm.walk[i] = 0;
  const c = columnFloor(bx, bz, yLo, yHi, refY);
  if (c.floor === null) {
    if (c.sawUnknown) return 'noData';
    if (c.levels.length) {
      let near = c.levels[0];
      for (const f of c.levels) if (Math.abs(f - (refY ?? f)) < Math.abs(near - (refY ?? near))) near = f;
      wm.floor[i] = near;
    }
    return 'solid';
  }
  wm.floor[i] = c.floor;
  let cy = null;
  for (let y = c.floor + 2; y <= yHi; y++) {
    if (blockKind(bx, y, bz) === 'solid') { cy = y; break; }
  }
  if (cy !== null) wm.ceil[i] = cy;
  const a1 = blockKind(bx, c.floor, bz), a2 = blockKind(bx, c.floor + 1, bz);
  if (a1 !== 'air' || a2 !== 'air') return 'solid';
  wm.walk[i] = 1;
  return 'walkable';
}

/**
 * 重新扫一块矩形区域（轮转刷新的单位）。
 * @returns {{walkable:number, solid:number, noData:number}}
 */
function refreshRegion(wm, c0, r0, c1, r1, band, refY) {
  let walkable = 0, solid = 0, noData = 0;
  for (let row = Math.max(0, r0); row <= Math.min(wm.nz - 1, r1); row++) {
    for (let col = Math.max(0, c0); col <= Math.min(wm.nx - 1, c1); col++) {
      const k = fillCell(wm, col, row, band, refY);
      if (k === 'walkable') walkable++; else if (k === 'solid') solid++; else noData++;
    }
  }
  return { walkable, solid, noData };
}

function walkmapFromWorld({ x0, z0, nx, nz, cell, yLo, yHi, refY = null }) {
  const n = nx * nz;
  const wm = {
    cell, x0, z0, nx, nz,
    floor: new Float32Array(n).fill(NaN),
    ceil: new Float32Array(n).fill(NaN),
    walk: new Uint8Array(n),
    /** 刷新上下文：整图建和轮转刷新必须用同一份 band/refY */
    band: { yLo, yHi }, refY, version: 0,
    stats: {},
  };
  // 整图 = 一次"扫全区"，和边跑边刷用的是**同一个函数**
  const s = refreshRegion(wm, 0, 0, nx - 1, nz - 1, wm.band, refY);
  wm.stats = { walkable: s.walkable, solid: s.solid, noData: s.noData, unloaded: s.noData };
  return wm;
}

const band = TERRAIN
  ? { yLo: Math.max(-60, Math.floor(bot.entity.position.y) - 40), yHi: Math.floor(bot.entity.position.y) + 30 }
  : { yLo: AR.y - 1, yHi: AR.y + 5 };
{
  /**
   * 🔴 **格坐标必须落在方块中心**，不是方块角。
   *
   * MC 的方块 (bx) 占 `[bx, bx+1)`，中心是 `bx+0.5`。地图的 `worldOf(col)` 给出
   * `x0 + col·cell`，所以 `x0` 要取"第一格的中心"。
   *
   * 第一版取的是方块角（`AR.x0 - 2`），于是**所有航点都偏 0.5 m**：
   * 路线贴着门框走（x=1.0 正好压在两块的分界上），人 0.6 m 宽，
   * 一侧的碰撞盒卡在墙角 (0,48) 上 ⇒ 实测原地卡 36 次、60 s 超时。
   * 规划图上完全看不出问题（格子是对的），是执行器用坐标时才知道。
   */
  /**
   * 地形模式：以"我"为中心取 `RADIUS` 米见方（**这一片必须整块加载过**，
   * 否则 `blockAt` 返回 null，那一圈会全变成"没观测" —— 那是没加载，不是没数据）。
   */
  const cx = TERRAIN ? Math.floor(globalThis.__truth?.x ?? bot.entity.position.x) : 0;
  const cz = TERRAIN ? Math.floor(globalThis.__truth?.z ?? bot.entity.position.z) : 0;
  const x0 = (TERRAIN ? cx - RADIUS : AR.x0 - 2) + CELL / 2;
  const z0 = (TERRAIN ? cz - RADIUS : AR.z0 - 2) + CELL / 2;
  const nx = Math.round((TERRAIN ? RADIUS * 2 : AR.x1 + 2 - (AR.x0 - 2)) / CELL);
  const nz = Math.round((TERRAIN ? RADIUS * 2 : AR.z1 + 2 - (AR.z0 - 2)) / CELL);
  const tB = Date.now();
  /**
   * 参照高度：地形模式用"我脚下的 y"，考场用台面（y=120）。
   * 有它，一列里的洞穴层/树冠层会被跳过（见 `columnFloor`）。
   */
  const refY = TERRAIN
    ? Math.floor(globalThis.__truth?.y ?? bot.entity.position.y)
    : AR.y;
  const wm = walkmapFromWorld({ x0, z0, nx, nz, cell: CELL, refY, ...band });
  log(`建图 ${wm.nx}×${wm.nz} 格（${CELL} m）${Date.now() - tB} ms：`
    + `可走 ${wm.stats.walkable} / 站不下 ${wm.stats.solid} / 没数据 ${wm.stats.noData}（其中没加载 ${wm.stats.unloaded}）`);
  globalThis.__wm = wm;
}
const wm = globalThis.__wm;
const view = makeView(wm, { targetPx: 620 });

/**
 * **把地图窗口挪到"我"身上**（重读整片，但数组和 view 都复用）。
 *
 * 这一条就是"能走很远"的机制：窗口就 2×RADIUS 米，走到边上就没数据了；
 * 每走 `--roll`（默认 10 m）把窗口重新摆一次，就能一直走下去。
 * `wm.x0/z0` 是普通字段、`view` 里的换算都是**调用时**读它们，所以改字段即可，
 * 不用重建 view、也不用让上层换对象。
 *
 * @returns {boolean} 真的滚了没有
 */
function rollWindow(cx, cz, refYOverride) {
  const px = Math.floor(cx) - Math.floor(wm.nx / 2) + wm.cell / 2;
  const pz = Math.floor(cz) - Math.floor(wm.nz / 2) + wm.cell / 2;
  if (Math.abs(px - wm.x0) < wm.cell * 0.5 && Math.abs(pz - wm.z0) < wm.cell * 0.5) return false;
  wm.x0 = px; wm.z0 = pz;
  if (Number.isFinite(refYOverride)) wm.refY = Math.round(refYOverride);
  const st = refreshRegion(wm, 0, 0, wm.nx - 1, wm.nz - 1, wm.band, wm.refY);
  wm.version++;
  wm.stats = { walkable: st.walkable, solid: st.solid, noData: st.noData, unloaded: st.noData };
  return true;
}
/**
 * 🔴 姿态取**服务端真值**。踩过：`tp` 到 (200,200) 之后 `bot.entity.position` 还是旧坐标，
 * 于是地图按旧位置建、人在图上标在旧位置，而方块是从新位置读的 —— 整张图错位 200 米。
 * （`skills.js::syncPose()` 里那句"驱动账本会撒谎"就是这个。）
 */
const tPos = await truthPos();
const tRot = await truthRot();
const pose = {
  x: tPos ? tPos.x : bot.entity.position.x,
  z: tPos ? tPos.z : bot.entity.position.z,
  /** 服务端给的 y（真值），下面用它当"我在哪一层"的参照 */
  yTruth: tPos ? tPos.y : null,
  // RCON 的 Rotation.yaw 就是本图的 θ（口径见文件头）；拿不到才退回 mineflayer 换算
  yaw: tRot && Number.isFinite(tRot.yaw) ? tRot.yaw : mapYawFromMf(bot.entity.yaw),
};
if (tPos) globalThis.__truth = tPos;
{
  const c = columnFloor(Math.floor(pose.x), Math.floor(pose.z), band.yLo, band.yHi,
    Math.floor(pose.yTruth ?? pose.y ?? 64), 4);
  if (c.floor !== null) pose.y = c.floor;
}
log(`我在 (${pose.x.toFixed(2)}, ${pose.z.toFixed(2)}) y=${pose.y ?? '?'} yaw=${pose.yaw.toFixed(0)}° → 标号 ${view.labelAt(pose.x, pose.z)}`);
log(`   [调试] tPos=${JSON.stringify(tPos)} mf=(${bot.entity.position.x.toFixed(1)},${bot.entity.position.z.toFixed(1)}) `
  + `地图 x0..x1=${wm.x0.toFixed(1)}..${(wm.x0 + wm.nx * wm.cell).toFixed(1)} z0..z1=${wm.z0.toFixed(1)}..${(wm.z0 + wm.nz * wm.cell).toFixed(1)}`);

if (flag('ascii', false)) {
  // 直接看走行图（排查"为什么不通"最快的手段：一行一格，别去猜）
  const gut = ' .:-=+*#%@';
  for (let row = 0; row < wm.nz; row++) {
    let line = '';
    for (let col = 0; col < wm.nx; col++) {
      const i = row * wm.nx + col;
      if (!wm.walk[i]) { line += wm.floor[i] === wm.floor[i] ? '#' : ' '; continue; }
      const lv = Math.max(0, Math.min(9, Math.round(((wm.floor[i] - (pose.y ?? 120)) + 1) * 4)));
      line += gut[lv];
    }
    console.log(String(row).padStart(2), line);
  }
  console.log('   ' + Array.from({ length: wm.nx }, (_, i) => String(i % 10)).join(''));
}

const MARKS = [{ x: 0.5, z: AR.doorZ[0], label: 'DOOR', hollow: true }];
fs.mkdirSync(OUT, { recursive: true });
/**
 * 地图存档：**app 的 `--minimap` 吃这个文件**（`gotoLabel` 的输入）。
 * 每次跑都写，别加开关 —— 少了它，那一局的 `gotoLabel` 就只能回 `no_map`。
 */
fs.writeFileSync(path.join(OUT, 'walkmap.json'), JSON.stringify(dumpWalkmap(wm, { source: 'mineflayer', scene: 'mc-live' })));
log(`地图存档 → ${path.join(OUT, 'walkmap.json')}`);

const base = renderMinimap(wm, { pose, view, marks: MARKS });
fs.writeFileSync(path.join(OUT, 'mc-live.png'), encodePNG(base.rgb, base.w, base.h, 'rgb'));
log(`出图 ${path.join(OUT, 'mc-live.png')}（${base.w}×${base.h}）`);
console.log('\n' + describeMinimap(view, { pose, fovDeg: 66, rangeM: 8 }) + '\n');

// ─────────────────────────────────────────────────────────── 6. 点选 → 寻路
/**
 * 候选目标：内墙以东、**和我同一层**、离我最远的那些。
 *
 * 🔴 "墙顶也算能站"（MC 里跳上去确实站得住），所以不能只挑"最远的可走格" ——
 *    第一版挑到了 x=12 的墙顶（高 2 格），规划器按 `maxStepUp 0.15` 判不通。
 *    这里按"同层 + 由远及近"给一串候选，逐个试，第一个规划得通的就是目标。
 */
function candidates() {
  const list = [];
  const pf = pose.y ?? 0;
  for (let row = 0; row < wm.nz; row++) {
    for (let col = 0; col < wm.nx; col++) {
      const i = row * wm.nx + col;
      if (!wm.walk[i]) continue;
      // 台阶模式允许不同层（目标就在台阶顶上）；平地模式仍然只要同层（墙顶不要）
      if (!flag('stairs', false) && Math.abs(wm.floor[i] - pf) > 0.3) continue;
      const [x, z] = view.worldOf(col, row);
      if (!TERRAIN && x < 5) continue;                          // 考场：内墙以东（必须穿门才到得了）
      list.push({ d: Math.hypot(x - pose.x, z - pose.z), label: view.labelOf(col, row) });
    }
  }
  // 同一个标号块只留最远的那个（块里 16 格都试一遍纯属浪费）
  const byLabel = new Map();
  for (const c of list) if (!byLabel.has(c.label) || byLabel.get(c.label).d < c.d) byLabel.set(c.label, c);
  return [...byLabel.values()].sort((a, b) => b.d - a.d);
}
const argTo = String(flag('to', '') || '').split(',').map(Number);
const FAR = Number.isFinite(argTo[0]) && Number.isFinite(argTo[1]) ? { x: argTo[0], z: argTo[1] } : null;
const argGoto = flag('goto', null);
let targetLabel = argGoto && argGoto !== true ? String(argGoto) : null;
let plan = null;
if (targetLabel) {
  log(`目标标号（指定）：${targetLabel}`);
  plan = planToLabel(wm, targetLabel, pose, { view, y: pose.y, maxStepUp: STEP, cornerLevelEps: STEP, wClear: W_CLEAR[PACE.id] });
} else {
  for (const c of candidates().slice(0, 6)) {
    const p = planToLabel(wm, c.label, pose, { view, y: pose.y, maxStepUp: STEP, cornerLevelEps: STEP, wClear: W_CLEAR[PACE.id] });
    log(`  试 ${c.label}（${c.d.toFixed(1)} m）→ ${p.ok ? `通，${p.length} m` : p.why}`);
    if (p.ok) { targetLabel = c.label; plan = p; break; }
  }
}
if (!plan || !plan.ok) {
  log(`❌ 规划失败：${plan?.why ?? '没有候选'}`);
  await bot.quit(); rc0.close(); process.exit(1);
}
log(`目标：${targetLabel}`);
log(`路线 ${plan.length} m / ${plan.steps} 航点；站位 ${plan.cell.label}（格 ${plan.cell.col},${plan.cell.row}，偏 ${plan.cell.moved} m）`);

const shot = renderMinimap(wm, {
  pose, view, marks: MARKS,
  goal: { x: plan.cell.x, z: plan.cell.z, label: targetLabel },
  path: plan.path,
});
fs.writeFileSync(path.join(OUT, 'mc-live-goto.png'), encodePNG(shot.rgb, shot.w, shot.h, 'rgb'));
log(`出图 ${path.join(OUT, 'mc-live-goto.png')}（带路线）`);

// ─────────────────────────────────────────────────────────── 7. 真的走
/**
 * **远行模式**（`--to x,z`）：一次点选走不到的地方，就分腿走。
 *
 * 每腿做三件事：
 * 1. 把地图窗口滚到脚下（`rollWindow`）—— 否则下一腿的窗口还停在起点，边上全是"没数据"
 * 2. 在窗口里挑**离终点最近的可站格**，取它的标号，交给 `skills.gotoLabel`
 * 3. 到了就看离终点还有多远，够近就停
 *
 * 为什么这能"不用老是唤醒 AI"：模型只下一次"去那个方向"，剩下的腿、窗口滚动、
 * 地图刷新、重规划全在这一层自己循环。
 */
async function walkFar(target) {
  const legs = [];
  const maxLegs = num('legs', 10);
  for (let leg = 0; leg < maxLegs; leg++) {
    const p0 = await truthPos();
    if (!p0) break;
    const d0 = Math.hypot(target.x - p0.x, target.z - p0.z);
    if (d0 <= 3) break;
    rollWindow(p0.x, p0.z, p0.y);
    /**
     * 候选 = 窗口里"离终点最近"的一批可走格（每块只留最远的那个，别一堆同一格的邻居）。
     * 🔴 **必须试规划**：光看"离终点最近"会挑到走不过去的格（河对岸/崖上），
     *    那一腿直接失败、整趟就断了（实测第 2 腿选了个 2.4 m 外的格、第 3 腿就 stuck）。
     *    试算一笔 A* 很便宜（毫秒级），比"走半步再失败"划算得多。
     */
    const cand = new Map();
    for (let row = 0; row < wm.nz; row++) {
      for (let col = 0; col < wm.nx; col++) {
        const i = row * wm.nx + col;
        if (!wm.walk[i]) continue;
        const [x, z] = view.worldOf(col, row);
        const dSelf = Math.hypot(x - p0.x, z - p0.z);
        if (dSelf < 3) continue;
        const dTgt = Math.hypot(target.x - x, target.z - z);
        const label = view.labelOf(col, row);
        const cur = cand.get(label);
        if (!cur || dTgt < cur.dTgt) cand.set(label, { dTgt, dSelf, label, x, z });
      }
    }
    const ranked = [...cand.values()].sort((a, b) => a.dTgt - b.dTgt).slice(0, 5);
    let picked = null;
    for (const c of ranked) {
      const dry = planToPoint(wm, { x: p0.x, z: p0.z }, { x: c.x, z: c.z }, { maxStepUp: STEP });
      // 路至少要 4 m —— 否则那一腿就是"原地挪一下"，会打转
      if (dry.ok && dry.length >= 4) { picked = { ...c, planLen: dry.length }; break; }
    }
    if (!picked) { legs.push({ leg, why: '窗口里 5 个候选都规划不通' }); break; }
    log(`腿 ${leg + 1}：离终点 ${d0.toFixed(1)} m → 先去 ${picked.label}（那格离终点 ${picked.dTgt.toFixed(1)} m，路 ${picked.planLen} m）`);
    // 用**坐标**而不是标号：标号会被吸附到块中心，分段走的时候会"原地打转"
    const r = await skills.gotoLabel({ x: picked.x, z: picked.z, pace: PACE.id });
    legs.push({
      leg, label: picked.label, ok: r.ok, reason: r.reason ?? null, length: r.length ?? null,
      // 每腿的"自己救了自己几次"：卡住/跳/重规划/刷图
      ...(lastFollow ? {
        stuck: lastFollow.stuck, jumps: lastFollow.jumps,
        replans: lastFollow.replans, replanWhy: lastFollow.replanWhy,
        escalations: lastFollow.escalations, esc: lastFollow.escalation ?? null,
        refreshes: lastFollow.refreshes, wp: `${lastFollow.wpReached}/${lastFollow.wpTotal}`,
      } : {}),
    });
  }
  return legs;
}

const report = {
  at: new Date().toISOString(), arena: AR, cell: CELL,
  map: { nx: wm.nx, nz: wm.nz, ...wm.stats },
  pose, target: targetLabel,
  plan: { length: plan.length, steps: plan.steps, stand: plan.cell, points: plan.points },
  walk: null,
};

/**
 * `skills` 要在**两个分支之前**建好：单腿和"远行"用的是同一个 skill
 * （`walkFar` 每一腿都是一次 `gotoLabel`）。第一版把它建在 else 分支里，
 * 远行模式直接 `skills is not defined`。
 */
let lastFollow = null;
const skills = createSkills({
  grab: async () => null,
  run: async (id, args) => {
    if (id !== 'followPath') return { ok: false, reason: 'unsupported', detail: `本脚本只接 followPath，收到 ${id}` };
    lastFollow = await navigate((args.points ?? []).map(([x, y, z]) => ({ x, y, z })), { goal: args.goal });
    return { ...lastFollow, ok: lastFollow.reason === 'arrived', detail: `走到 ${lastFollow.wpReached}/${lastFollow.wpTotal}` };
  },
  getPos: async () => {
    const p = await truthPos();
    return p ? { x: p.x, y: p.y, z: p.z } : { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z };
  },
  getMap: async () => ({ wm, view }),
});

/**
 * `--block-at <秒>`：走起来之后**在前方 3.5 m 砌一堵墙**。
 *
 * 这是"地图刷新 → 自动改道"的实证：墙是走的过程中才出现的，地图必须**重新观测**到它，
 * 规划必须在**没有人叫它**的情况下自己改。看不到 `replanWhy: {map-blocked: n}` 就说明
 * 这条路是死的（地图是快照、或者版本变了也不重算）。
 */
const BLOCK_AT = num('block-at', NaN);
if (Number.isFinite(BLOCK_AT) && !flag('dry', false)) {
  log(`--block-at ${BLOCK_AT}s：定时器已挂上`);
  setTimeout(async () => {
    log('🧱 timer fired');
    const p = bot.entity.position;
    /**
     * 🔴 墙必须砌在**路上**，不是"我朝的方向 5 m 处"：
     * 第一版按朝向铺，结果它从旁边绕过去了（重规划 0 次、PASS），
     * 看起来"过了"，其实什么也没测到。这里直接取路径上往前第 5 个航点。
     */
    const path = globalThis.__navPath ?? null;
    const k = (globalThis.__navIdx ?? 0) + 5;
    const anchor = path && path[Math.min(k, path.length - 1)];
    if (!anchor) { log('砌墙：还没有路径，跳过'); return; }
    const wx = Math.floor(anchor.x), wz = Math.floor(anchor.z);
    log(`🧱 定时器响了：砌在路径第 ${k} 个航点 (${wx}, ${wz})`);
    const y = Math.floor(p.y);
    /**
     * 🔴 墙必须**轴对齐**（沿 z 一整段），不能"垂直于行进方向铺"：
     * 斜着铺出来的 5 格在对角上只是**棱边相接**，而 1 m 格的走行图会认为
     * 中间那些格子是通的 ⇒ 规划器给出一条"从缝里钻过去"的路 ⇒ 人撞棱边卡住
     * （实测：墙就砌在眼前，规划器还是照直穿，最后 no-progress）。
     * 这不是规划器的错，是**1 m 格表达不了对角相邻的障碍**。
     */
    const half = Math.max(1, Math.round(num('wall-len', 5) / 2));
    await rc(`fill ${wx} ${y} ${wz - half} ${wx} ${y + 1} ${wz + half} minecraft:stone_bricks`);
    log(`🧱 ${BLOCK_AT}s：在 (${wx}, ${wz}) 前方砌了一堵 5×2 的墙（走的过程中才出现的）`);
  }, BLOCK_AT * 1000);
}

if (flag('dry', false)) {
  log('--dry：不走路');
  report.walk = { skipped: true };
} else if (FAR) {
  const tW = Date.now();
  const legs = await walkFar(FAR);
  report.legs = legs;
  report.walk = { ms: Date.now() - tW, legs: legs.length, reason: 'far-done' };
  log(`远行结束：${legs.length} 腿，${((Date.now() - tW) / 1000).toFixed(1)} s`);
} else {
  const tW = Date.now();
  const r = await skills.gotoLabel({ label: targetLabel });
  report.skill = r;
  report.walk = {
    ms: Date.now() - tW,
    reason: r.ok ? 'arrived' : (r.reason ?? 'failed'),
    ...(lastFollow ?? {}),
    end: [+bot.entity.position.x.toFixed(2), +bot.entity.position.y.toFixed(2), +bot.entity.position.z.toFixed(2)],
  };
  log(`gotoLabel(${targetLabel}) → ${r.ok ? '到了' : r.reason}`);
  log(`   ${describeSkillResult('gotoLabel', r)}`);
  if (lastFollow) {
    log(`   航点 ${lastFollow.wpReached}/${lastFollow.wpTotal}，穿门 ${lastFollow.throughDoor ? '是' : '否'}`
      + `，节奏 ${lastFollow.pace}，卡住 ${lastFollow.stuck}，跳 ${lastFollow.jumps}（${lastFollow.jumpMode}）`
      + `+连跳 ${lastFollow.hops ?? 0}，重规划 ${lastFollow.replans} ${JSON.stringify(lastFollow.replanWhy)}`
      + `，叫醒 ${lastFollow.escalations ?? 0}，刷图 ${lastFollow.refreshes}`);
  }
}

// ─────────────────────────────────────────────────────────── 8. 真值（RCON 独立再读一次）
const posOut = await rc(`data get entity ${MC.username} Pos`);
const rotOut = await rc(`data get entity ${MC.username} Rotation`);
const truth = parsePos(posOut);
const rot = parseRotation(rotOut);
report.server = { pos: posOut, rot: rotOut };
if (truth) {
  report.truth = { pos: [+truth.x.toFixed(2), +truth.y.toFixed(2), +truth.z.toFixed(2)], yaw: rot?.yaw ?? null };
  /**
   * 远行模式的"到点误差"要对着**最终目标**算，不是对着第一腿的站位算
   * （第一版这里沿用单腿的算法，明明已经只剩 17 m，却报"34 m"）。
   */
  const goalPt = FAR ?? plan.cell;
  report.truthErrM = +Math.hypot(truth.x - goalPt.x, truth.z - goalPt.z).toFixed(2);
  log(`服务端：Pos ${posOut}`);
  log(`到点误差（真值 vs ${FAR ? '终点' : '目标格'}）：${report.truthErrM} m`);
}
/**
 * 判据要按"点选"的语义来：点的是一个**标号块**（几米见方），不是"精确到厘米的点"。
 * 所以"到了那一块"就算到 —— 重规划可能落在同一块里的另一格，那不叫失败
 * （实测：台阶那趟 5 次重规划后落在同块的邻格，按"离原格 ≤1.2 m"判就误报 FAIL）。
 */
const landedLabel = view.labelAt(report.truth?.[0] ?? NaN, report.truth?.[2] ?? NaN);
report.landedLabel = landedLabel;
report.pass = report.walk?.skipped
  ? null
  : (report.walk.reason === 'arrived'
    && (FAR ? (report.truthErrM <= 3) : (report.truthErrM <= 1.2 || landedLabel === targetLabel)));
log(report.pass === true ? '✅ PASS' : report.pass === false ? '❌ FAIL' : '— 只出图（--dry）');

fs.writeFileSync(path.join(OUT, 'mc-live.json'), JSON.stringify(report, null, 1));
await bot.quit();
rc0.close();
log(`报告 → ${path.join(OUT, 'mc-live.json')}`);
setTimeout(() => process.exit(report.pass === false ? 1 : 0), 200);

// ─────────────────────────────────────────────────────────── 跟随航点
/**
 * 沿航点走，**不交给 pathfinder**：它会自己重规划，那测的就不是"我们的地图 + 我们的路线"
 * （和 `apps/robot/exec.mjs` 同一个理由）。
 *
 * 每 100 ms：转向 → 按住 W → 到点判定。卡住（1.2 s 没挪动）先跳一次
 * （MC 里半格台阶/边沿要跳），再卡就停 —— 停的时候把航点下标带回去，能看出卡在第几个。
 */
/**
 * **导航循环**：边走边刷图，必要时重规划，台阶提前跳。
 *
 * 这是这一轮的重点 —— 上一版是"读一次块 → 规划一次 → 走完"，
 * 相当于把地图当**快照**。真实用起来必须是**活的**：
 *
 * ```
 * 每 100 ms：
 *   取位姿（走动用 bot 的，判重规划用 RCON 真值）
 *   刷一块地图（轮转：每拍刷 1/8 窗口，摊平到 10~30 ms，不卡走路）→ version++
 *   shouldReplan()：版本变了**且**前方被挡 / 偏离 >0.6 m / 没有路 → 就地重算
 *   advanceIndex()：甩在身后的航点跳掉
 *   台阶：看前方 0.8 m 那格的高度差（stepAction）→ 要跳就提前跳
 *   按住 W，朝当前航点
 * ```
 *
 * 🔴 为什么"刷图"和"重规划"要分开：
 * 地图每刷新一版就重算路，是最差的做法（10 Hz 刷新 ⇒ 10 Hz 换路 ⇒ 身体一直追），
 * 实测表现是"走得像醉汉"。所以只有**路真的坏了**才重算，见 `navloop.shouldReplan`。
 */
async function navigate(points, o = {}) {
  let pts = points.slice();
  let idx = 0;
  let plannedVersion = wm.version;
  let lastPlanMs = Date.now();
  let lastPose = { x: bot.entity.position.x, z: bot.entity.position.z };
  let movedAt = Date.now();
  let stuck = 0, escapes = 0, jumps = 0, replans = 0, refreshes = 0, throughDoor = false;
  let lastJumpMs = 0;
  /** 连续"重算了还是原地"的次数（防御：地图和现实不一致时别耗满 60 s） */
  let barren = 0;
  let lastProgressAt = Date.now();
  let lastProgressPos = { x: bot.entity.position.x, z: bot.entity.position.z };
  /** 给"半路砌墙"实验用：当前在追哪个航点 */
  globalThis.__navTarget = null;
  const replanWhy = {};
  const startX = bot.entity.position.x;
  const deadline = Date.now() + WALK.timeoutMs;
  const period = 1000 / WALK.hz;
  const jumpMode = String(flag('jump', 'pre'));      // `pre` = 预判主动跳；`stuck` = 卡住才跳
  /** 节奏 → 按键状态。三档的差别就在这儿（sprint 加速、hop 连跳） */
  const pace = o.pace ?? PACE;
  /**
   * 这次的**目标**（重规划用）。`{label}` 走标号，`{x,z}` 走精确点。
   * 🔴 第一版重规划直接用外层那个 `targetLabel` —— 分段远行（传的是坐标）时，
   *    每次重算都把人拽回**最初那个标号**，于是 5 腿只挪了 2 m。
   */
  const goal = o.goal ?? null;
  const planFrom = (px, pz, py) => {
    const opts = { view, y: py, maxStepUp: STEP, cornerLevelEps: STEP, wClear: W_CLEAR[pace.id] };
    if (goal && Number.isFinite(goal.x) && Number.isFinite(goal.z) && !goal.label) {
      return planToPoint(wm, { x: px, z: pz, y: py }, { x: goal.x, z: goal.z, y: py }, opts);
    }
    const lab = goal?.label ?? targetLabel;
    return planToLabel(wm, lab, { x: px, z: pz, y: py }, { ...opts, y: py });
  };
  let hops = 0, escalations = 0, lastEscalation = null;
  let lastHopMs = 0;

  // 轮转刷新的格子分片：把窗口切成 8 条，每拍刷一条
  const slices = 8;
  let slice = 0;
  const refreshOneSlice = () => {
    const rowsPer = Math.ceil(wm.nz / slices);
    const r0 = slice * rowsPer, r1 = Math.min(wm.nz - 1, r0 + rowsPer - 1);
    if (r0 <= r1) {
      refreshRegion(wm, 0, r0, wm.nx - 1, r1, wm.band, wm.refY);
      wm.version++;
      refreshes++;
    }
    slice = (slice + 1) % slices;
  };

  bot.setControlState('sprint', pace.sprint);
  while (idx < pts.length && Date.now() < deadline) {
    const pos = bot.entity.position;
    /**
     * 🔴 `y` 必须带上：`isWalkable` 要按"层"判（墙顶在 XZ 上也是可走格）。
     * 少了 y，`Math.abs(f - undefined)` 恒为 NaN 比较失败 ⇒ 墙永远"不挡路"，
     * 于是"前方被挡"这条判据形同虚设（实测墙就砌在眼前，重规划理由却一直是 off-path）。
     */
    const pose = { x: pos.x, y: pos.y, z: pos.z };
    /**
     * 🔴 "我在哪一层"要用**脚下那格的地面高度**，不是 `pos.y`。
     * `pos.y` 在跳跃/上台阶的瞬间会飘（实测 72.25，而脚下是 71），
     * 拿它去和路径格比"高度差"，就会把**平路判成"挡路"** —— 于是每拍都 map-blocked、
     * 每 0.1 s 重算一次、三次没进展就 no-progress（实测每腿 0.3 s 就"结束"）。
     */
    const myCell = (() => {
      const c = Math.round((pos.x - wm.x0) / wm.cell), r = Math.round((pos.z - wm.z0) / wm.cell);
      return c >= 0 && r >= 0 && c < wm.nx && r < wm.nz ? r * wm.nx + c : -1;
    })();
    const myFloor = myCell >= 0 && Number.isFinite(wm.floor[myCell]) ? wm.floor[myCell] : Math.round(pos.y);
    pose.floor = myFloor;

    // ── 1. 刷一块地图（不阻塞：只扫一条）
    refreshOneSlice();

    // ── 2. 要不要重算路线
    const probe = shouldReplan({
      version: wm.version,
      plannedVersion,
      pose,
      points: pts,
      idx,
      /**
       * 🔴 光看 `walk` 不够：**墙顶在 XZ 上也是"可走格"**（MC 里跳上去确实站得住）。
       * 只按 XZ 判，一堵 2 m 高的墙会被判成"路还通"（因为墙顶那格 walk=1），
       * 于是"前方被挡"永远不成立，人一直朝墙走。必须连**层**一起判。
       */
      /**
       * 前方这段路还通不通 —— 按**相邻两格的高度差**判（不是"比我高多少"）。
       *
       * 这一条改过两次，两次都是真机发现的：
       * 1. 只看 XZ 的 `walk`：墙顶也算可走 ⇒ 一堵 2 m 高的墙被当成"路还通"。
       * 2. 改成"和我脚下比"：**连续上台阶**的路（每格 +1，合法的）被当成挡路 ⇒
       *    爬坡时每 0.1 s 重算一次，三次没进展就 no-progress。
       * 正解是看**路径相邻两格**：既抓得到"路上突然立起一堵墙"（高度差 2），
       * 又不会误判"一级一级往上爬"。
       */
      isPathBlocked: (points, from, ahead) => {
        const cellOf = (x, z) => {
          const c = Math.round((x - wm.x0) / wm.cell), r = Math.round((z - wm.z0) / wm.cell);
          return c >= 0 && r >= 0 && c < wm.nx && r < wm.nz ? r * wm.nx + c : -1;
        };
        let prev = myFloor;
        for (let k = from; k < Math.min(points.length, from + (ahead ?? 6)); k++) {
          const i = cellOf(points[k].x, points[k].z);
          if (i < 0) return true;
          if (wm.walk[i] !== 1) return true;                    // 整列都没法站 = 真挡住
          const f = wm.floor[i];
          if (Number.isFinite(f) && Math.abs(f - prev) > STEP + 0.05) return true;  // 这段台阶跨不过去
          if (Number.isFinite(f)) prev = f;
        }
        return false;
      },
      nowMs: Date.now(),
      lastPlanMs,
      // 到点距离：前方看 1.5 m 就够（MC 1 m 格）
      nextStepM: 1.5,
      /**
       * 偏离阈值比默认 0.6 放宽到 1.0：**我们现在故意抄近路**（`pickLookahead` 瞄最远
       * 看得见的点），拐弯时"离折线 0.7 m"是正常走法，不是走偏。
       * 不放宽的话门洞那趟 5 s 里重算 7 次（实测）。
       */
      devM: 1.0,
    });
    if (probe.replan) {
      /**
       * 🔴 **先重扫身边 6 m，再规划**。
       *
       * 轮转刷新是 8 拍走一遍窗口（0.8 s），所以"刚出现的东西"有可能还没进地图 ——
       * 这时候重算出来的路还是老的，人又撞回同一个地方。
       * 实测：在正前方砌一堵墙，62 s 里 31 次"卡住 + 重规划"，就是在这个空档里打转。
       *
       * 代价很小（12×12 格 ≈ 5 ms），而且只在真要重算时做。
       */
      // 身边 ±10 格（10 m）：变化常常出现在"再往前几百毫秒"的地方，
      // 只刷 ±6 会漏掉它 —— 于是重算出来的路还是老的（实测长墙砌在 9 m 外，重算只多 2.4 m）。
      const rr0 = Math.floor((pos.z - wm.z0) / wm.cell) - 10, rr1 = rr0 + 20;
      const cc0 = Math.floor((pos.x - wm.x0) / wm.cell) - 10, cc1 = cc0 + 20;
      refreshRegion(wm, cc0, rr0, cc1, rr1, wm.band, wm.refY);
      wm.version++;

      const oldPts = pts.slice(idx);
      const oldRemaining = pathLength(oldPts);
      const oldHeading = headingOf(oldPts);
      const replan = planFrom(pos.x, pos.z, pos.y);
      replans++;
      replanWhy[probe.why] = (replanWhy[probe.why] ?? 0) + 1;
      if (!replan.ok) { bot.setControlState('forward', false); break; }

      /**
       * **大改道 ⇒ 停下来问一句**（用户要的那条）。
       *
       * 小绕（躲块石头）自己改就行；大改意味着"原来的意图可能不成立了"——
       * 要继续走是**上层**的决定，不是执行层的。这里只负责把"变大了多少"算清楚并交上去。
       */
      if (ESCALATE_RATIO > 0) {
        const flatNew = replan.points.map((q) => ({ x: q.x, z: q.z }));
        const esc = escalateDetour({
          oldRemainingM: oldRemaining,
          newRemainingM: pathLength(flatNew),
          oldHeadingDeg: oldHeading,
          newHeadingDeg: headingOf(flatNew),
          ratioMin: ESCALATE_RATIO,
          absMinM: num('escalate-extra', 8),
        });
        if (process.env.DSH_NAV_DEBUG) {
          log(`  [dbg-esc] ${probe.why} 旧剩 ${oldRemaining.toFixed(1)} → 新剩 ${pathLength(flatNew).toFixed(1)} `
            + `ratio ${esc.ratio} extra ${esc.extraM} idx ${idx}/${pts.length} esc=${esc.escalate}`);
        }
        if (esc.escalate) {
          escalations++;
          lastEscalation = { ...esc, oldRemainingM: +oldRemaining.toFixed(1), mapBlocks: wm.stats };
          bot.setControlState('forward', false);
          bot.setControlState('jump', false);
          bot.setControlState('sprint', false);
          return {
            reason: 'detour', escalation: lastEscalation,
            wpReached: idx, wpTotal: pts.length,
            throughDoor, stuck, jumps, hops, replans, refreshes, replanWhy, jumpMode,
            pace: pace.id, escalations,
            end: [+pos.x.toFixed(2), +pos.y.toFixed(2), +pos.z.toFixed(2)],
          };
        }
      }
      pts = replan.points.map((p) => ({ x: p.x, y: p.y, z: p.z }));
      idx = 0;
      plannedVersion = wm.version;
      lastPlanMs = Date.now();
      if (process.env.DSH_NAV_DEBUG) {
        let why = '';
        for (let k = idx; k < Math.min(pts.length, idx + 6); k++) {
          const q = pts[k];
          const c = Math.round((q.x - wm.x0) / wm.cell), r = Math.round((q.z - wm.z0) / wm.cell);
          const i2 = r * wm.nx + c;
          const inb = c >= 0 && r >= 0 && c < wm.nx && r < wm.nz;
          const wk = inb ? wm.walk[i2] : -1;
          const fl = inb ? wm.floor[i2] : NaN;
          if (wk !== 1 || (Number.isFinite(fl) && Math.abs(fl - pose.y) > STEP + 0.05)) {
            why = `第 ${k} 点 (${q.x.toFixed(1)},${q.z.toFixed(1)}) walk=${wk} floor=${Number.isFinite(fl) ? fl : 'NaN'} 我在 y=${pose.y}`;
            break;
          }
        }
        log(`  [dbg-blocked] ${why || '（没找到挡的点？）'}`);
        log(`  [dbg] ${probe.why} 重规划 ${pts.length} 点；我在 (${pos.x.toFixed(2)},${pos.z.toFixed(2)}) `
          + `pts[0..2]=${pts.slice(0, 3).map((q) => `(${q.x.toFixed(1)},${q.z.toFixed(1)}@${q.y})`).join(' ')}`);
      }
      /**
       * 重算之后**有没有真的往前走**。连着 3 次"算了还在原地"就收手：
       * 那不是"再试一次就好"，是地图和现实对不上（或者目标根本到不了）。
       * 不设这条，实测会在门口打转整整 60 s 才被墙钟掐掉。
       */
      if (Math.hypot(pos.x - lastProgressPos.x, pos.z - lastProgressPos.z) > 1) {
        lastProgressPos = { x: pos.x, z: pos.z };
        lastProgressAt = Date.now();
        barren = 0;
      } else if (++barren >= 3) {
        bot.setControlState('forward', false);
        return {
          reason: 'no-progress', wpReached: idx, wpTotal: pts.length,
          throughDoor, stuck, jumps, replans, refreshes, replanWhy, jumpMode,
          end: [+pos.x.toFixed(2), +pos.y.toFixed(2), +pos.z.toFixed(2)],
        };
      }
      continue;
    }

    // ── 3. 甩在身后的航点跳掉
    idx = advanceIndex(pose, pts, idx);
    if (idx >= pts.length) break;

    // ── 4. 台阶：沿**行进方向**看 1.2 m 那一格要不要跳
    if (jumpMode === 'pre') {
      const tgt = pts[idx];
      const dx = tgt.x - pos.x, dz = tgt.z - pos.z;
      const L = Math.hypot(dx, dz) || 1;
      /**
       * 🔴 采样点**不能**用"路径点往前数 0.9 m"：MC 一格 1 m、路径点 0.25 m 一个，
       *    那个点经常还落在**我脚下这一格**里 ⇒ 高度差恒为 0 ⇒ 一次都不跳
       *    （实测 pre 模式 0 次跳、卡住 30 次、60 s 超时）。
       *    正确的是"沿我要去的方向，跨到下一格"：`pos + dir × 1.2 m`。
       */
      const px = pos.x + (dx / L) * 1.2, pz = pos.z + (dz / L) * 1.2;
      const cellAt = (x, z) => {
        const c = Math.round((x - wm.x0) / wm.cell), r = Math.round((z - wm.z0) / wm.cell);
        return c >= 0 && r >= 0 && c < wm.nx && r < wm.nz ? r * wm.nx + c : -1;
      };
      const act = stepAction(wm.floor[cellAt(pos.x, pos.z)], wm.floor[cellAt(px, pz)]);
      // 只在"落地 + 够得着 + 刚跳过不久没跳"时起跳（按住不动会连跳，既浪费又乱）
      if (act.kind === 'jump' && bot.entity.onGround !== false && Date.now() - lastJumpMs > 350) {
        bot.setControlState('jump', true);
        await sleep(110);
        bot.setControlState('jump', false);
        lastJumpMs = Date.now();
        jumps++;
      }
    }

    // ── 5. 朝**最远的"看得见"的那一点**走（纯追踪，别瞄墙后的航点）
    const isClearAt = (x, z) => {
      const c = Math.round((x - wm.x0) / wm.cell), r = Math.round((z - wm.z0) / wm.cell);
      if (!(c >= 0 && r >= 0 && c < wm.nx && r < wm.nz)) return false;
      const i = r * wm.nx + c;
      if (wm.walk[i] !== 1) return false;
      const f = wm.floor[i];
      return !Number.isFinite(f) || Math.abs(f - myFloor) <= STEP + 0.05;
    };
    const aim = pickLookahead(pose, pts, idx, isClearAt, { maxAhead: 10, sampleM: 0.5 });
    const p = pts[aim];
    globalThis.__navTarget = { x: p.x, z: p.z };
    globalThis.__navPath = pts; globalThis.__navIdx = idx;
    await bot.lookAt(new Vec3(p.x, (Number.isFinite(p.y) ? p.y : pos.y) + 1.4, p.z), true);
    bot.setControlState('forward', true);
    /**
     * `sprint` 档 = 疾跑 + **连跳**（MC 里连跳比纯跑快 ~27%，而且不需要台阶）。
     * 每 300 ms 起跳一次；落地那一刻按最划算（`onGround` 判一下）。
     */
    if (pace.hop && bot.entity.onGround !== false && Date.now() - lastHopMs > 300) {
      bot.setControlState('jump', true);
      await sleep(80);
      bot.setControlState('jump', false);
      lastHopMs = Date.now();
      hops++;
    }
    await sleep(period);

    // ── 6. 卡住处理（跳 / 退 / 就地重规划）
    const now = bot.entity.position;
    if (Math.hypot(now.x - lastPose.x, now.z - lastPose.z) > 0.06) {
      lastPose = { x: now.x, z: now.z };
      movedAt = Date.now();
      escapes = 0;
    } else if (Date.now() - movedAt > 1000) {
      stuck++; escapes++;
      bot.setControlState('forward', false);
      if (escapes === 1 && jumpMode === 'stuck') {
        // 老办法：撞上了再跳（对照组）
        bot.setControlState('jump', true);
        await sleep(200);
        bot.setControlState('jump', false);
        jumps++;
      } else if (escapes <= 2) {
        /**
         * 退一步 **+ 侧移**：只后退的话会"退回去、再撞同一处"（实测在门口被堵时
         * 这就是死循环）。侧移选"哪边格子更能走"的那边 —— 贴墙的东西方向往往是通的。
         */
        bot.setControlState('back', true);
        bot.setControlState(bot.entity.position.x < 0 ? 'right' : 'left', true);
        await sleep(340);
        bot.setControlState('back', false);
        bot.setControlState('right', false);
        bot.setControlState('left', false);
        await sleep(120);
      } else {
        const rp = planFrom(now.x, now.z, now.y);
        replans++;
        replanWhy['stuck'] = (replanWhy['stuck'] ?? 0) + 1;
        if (!rp.ok) break;
        pts = rp.points.map((q) => ({ x: q.x, y: q.y, z: q.z }));
        idx = 0; plannedVersion = wm.version; lastPlanMs = Date.now(); escapes = 0;
      }
      movedAt = Date.now();
    }
    if (startX < 0 && bot.entity.position.x > 0.5) throughDoor = true;
  }

  bot.setControlState('forward', false);
  bot.setControlState('jump', false);
  bot.setControlState('back', false);
  const pos = bot.entity.position;
  return {
    reason: idx >= pts.length ? 'arrived' : (Date.now() >= deadline ? 'timeout' : 'stuck'),
    wpReached: idx, wpTotal: pts.length,
    throughDoor, stuck, jumps, hops, replans, refreshes, replanWhy,
    jumpMode, pace: pace.id, escalations, escalation: lastEscalation,
    end: [+pos.x.toFixed(2), +pos.y.toFixed(2), +pos.z.toFixed(2)],
  };
}
