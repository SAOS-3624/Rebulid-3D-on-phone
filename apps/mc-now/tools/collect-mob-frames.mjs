#!/usr/bin/env node
/**
 * collect-mob-frames.mjs — **给"认怪"模型自动造数据集**。
 *
 * ## 为什么这件事几乎免费
 *
 * 我们手里有别人没有的东西：**真值**。RCON 能直接读到每只生物的三维坐标，
 * 再加上已知的内参（fx=502、画面 1495×703）和自己发的 yaw/pitch，
 * 就能把三维碰撞箱**投影成精确的 2D 框** —— 不需要人画一笔。
 *
 * 于是"多训练几种怪"的边际成本几乎为零：
 * - 采样：多 summon 一只
 * - 训练：输出头多 4 列（1 类的 logits 变 N 类）
 *
 * ## 一次采样长什么样
 *
 * ```
 * 摆一批生物（NoAI 冻住，位置已知）
 *    ↓ 逐个视角：tp 把相机摆到 (yaw, pitch)
 * 抓一帧 → 对每只生物投影 8 个角点 → min/max → 裁剪 → 写 YOLO 标签
 * ```
 *
 * ## 用法
 *
 * ```bash
 * node apps/mc-now/tools/collect-mob-frames.mjs --plan                 # 只看要采什么
 * node apps/mc-now/tools/collect-mob-frames.mjs --verify 6             # 采 6 帧并画出框，人工核
 * node apps/mc-now/tools/collect-mob-frames.mjs --views 20 --scenes 3  # 正式采
 * ```
 */

import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  mkdirSync, writeFileSync, existsSync, readdirSync, rmSync, copyFileSync,
} from 'node:fs';
import zlib from 'node:zlib';

import { grabFrame, reparkClient } from '../../../packages/core/shot.js';
import { connectRcon, parsePos } from '../rcon.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const require = createRequire(path.join(ROOT, '..', 'drivers', 'mineflayer', 'index.js'));
const mcData = require('minecraft-data')('1.21.11');

// ── 参数 ────────────────────────────────────────────────────────────────
const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const has = (n) => process.argv.includes(`--${n}`);

const OUT = String(arg('out', path.join(ROOT, 'datasets', 'mobs-v1')));
const VIEWS = Number(arg('views', 20));
const SCENES = Number(arg('scenes', 3));
const VERIFY = Number(arg('verify', 0));      // >0 = 只采这么多帧，并画框
const BATCH = Number(arg('batch', 9));        // 一批放几只
const ONLY = String(arg('only', '')).split(',').filter(Boolean);
const PLAN = has('plan');
/** `--neg-only`：只补空镜（不出怪），用来给已有数据集加负样本 */
const NEG_ONLY = has('neg-only');
const NO_SETUP = has('no-setup');
/**
 * `--moving`：**怪不冻住**（去掉 `NoAI`），它们会朝 AI 走；AI 和怪之间砌一道玻璃墙，
 * 怪走到墙边仍在播放走路/挥臂动画，但打不到人。
 *
 * 为什么需要：v1 的训练集全是 `NoAI:1b` 的标本 —— 模型从没见过"走路/挥臂"的形态。
 *
 * 🔴 代价是**标签必须逐帧重读坐标**：怪在动，摆位时的坐标几分钟后就过期了。
 *   所以每个怪打 `Tags:["dsh<i>"]`，每帧抓图前重新读一次 `Pos`。
 */
const MOVING = has('moving');
/** 槽位表：`mix`（默认 1.5~12.5 m）/ `near`（1.5~3 m，打斗距离）/ `moving` */
const SLOTSET = String(arg('slots', MOVING ? 'moving' : 'mix'));
/**
 * `--tag <前缀>`：**分轮采集必须带**。帧名是 `s<场景>-<序号>`，两轮采集都从 0 开始编号，
 * 不带前缀时第二轮会**静默覆盖**第一轮（交接文档 §6 的坑，踩过一次）。
 */
const TAG = String(arg('tag', ''));
const USER = String(arg('user', 'ai'));

const ARENA = { x: 0, y: 100, z: 0 };
const FOV_V = 70;
const EYE = 1.62;
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

// ── 生物清单：**尽量全**（用 minecraft-data 的精确碰撞箱）────────────────
/**
 * 分两档：
 * - `CORE`：近战真会遇到的（僵尸/骷髅/苦力怕/蜘蛛/末影人/女巫/pillager 系/史莱姆…）
 * - `EXTRA`：能看见但不是主要威胁的（动物、水生、飞行、Boss）
 *
 * 顺序 = 类别号（写进 data.yaml），**不要随便改顺序**，否则旧标签全错。
 */
const CORE = [
  'zombie', 'husk', 'drowned', 'skeleton', 'stray', 'bogged', 'wither_skeleton',
  'creeper', 'spider', 'cave_spider', 'enderman', 'witch',
  'pillager', 'vindicator', 'evoker', 'ravager', 'vex',
  'slime', 'magma_cube', 'blaze', 'phantom', 'silverfish', 'endermite',
  'zombified_piglin', 'piglin', 'piglin_brute', 'hoglin', 'zoglin',
  'guardian', 'elder_guardian', 'shulker', 'warden', 'breeze',
  'iron_golem', 'snow_golem',
];
const EXTRA = [
  'cow', 'pig', 'sheep', 'chicken', 'rabbit', 'horse', 'donkey', 'wolf', 'cat', 'fox',
  'villager', 'wandering_trader', 'panda', 'polar_bear', 'goat', 'camel', 'llama',
  'bee', 'allay', 'bat', 'parrot', 'frog', 'tadpole', 'axolotl', 'turtle',
  'squid', 'glow_squid', 'dolphin', 'strider', 'sniffer', 'armadillo',
  'ghast', 'happy_ghast', 'creaking', 'wither', 'ender_dragon',
];

/**
 * 🔴 **类别号必须**始终**按 `CORE + EXTRA` 的完整顺序算**。
 *
 * 踩过的坑：`--only zombie,skeleton,creeper` 时把 `CLASSES` 当成全集来编号，
 * 于是 skeleton 拿到 1（全局其实是 3）、creeper 拿到 2（全局 7）——
 * 标签和 `names.json` 全错位，模型把骷髅认成尸壳。
 * 现在 `CLASS_INDEX` 固定由**完整清单**生成，`--only` 只决定"摆哪些怪"，
 * 不动编号；`data.yaml` 也永远写 71 类，避免微调时把输出头缩成 3 类。
 */
const ALL_CLASSES = [...CORE, ...EXTRA].filter((n) => mcData.entitiesByName[n]);
const CLASS_INDEX = new Map(ALL_CLASSES.map((n, i) => [n, i]));
const CLASSES = (ONLY.length
  ? ONLY.filter((n) => CLASS_INDEX.has(n))
  : ALL_CLASSES);

/** 每种生物的碰撞箱（1.21.11 精确值）。
 *
 * 🔴 **史莱姆/岩浆怪必须按 `Size` 缩放**。`minecraft-data` 给的是 size 1（0.52），
 * 而这里一律召唤 `Size:2b`（1.04）。v1 没缩放 ⇒ 标签框只有实际的一半大，
 * 模型学到的"史莱姆"是个半截影子（交接文档 §5 里说的正是这条）。
 */
function hitboxOf(name) {
  const e = mcData.entitiesByName[name];
  const size = (name === 'slime' || name === 'magma_cube') ? 2 : 1;
  return { w: e.width * size, h: e.height * size };
}

/**
 * 摆位：极坐标扇面，避免互相遮挡。
 *
 * ## 🔴 v1 的距离分布是错的（这一版的核心修正）
 *
 * v1 的扇面是 **2.2~14 m**，于是数据集里"0~1.6 m"只有 52 个标签、1.6~3 m 有 235 个，
 * 而 8 m 以上有 477 个。**可打斗发生在 1.5~3 m** —— 实测（`--mob-probe`）：
 * ```
 * 1.5 m   框不到（或 0.22 分认成 wither_skeleton）
 * 2.5 m   **一个框都没有**
 * 3.5 m   **一个框都没有**
 * 12 m    0.60 分，认得挺准
 * ```
 * 模型不是"认不出怪"，是**没学过"怪离你这么近"长什么样**。
 *
 * 所以这一版把**一半以上的槽位压到 1.5~4 m**，其余铺到 12 m 保住远距。
 *
 * `beta` 正 = 右侧；`r` = 米。
 */
const SLOTS = [
  { beta: -34, r: 1.5 }, { beta: -6, r: 1.9 }, { beta: 18, r: 2.4 },
  { beta: 38, r: 3.1 }, { beta: -22, r: 3.8 }, { beta: 4, r: 5.0 },
  { beta: 26, r: 6.5 }, { beta: -40, r: 9.0 }, { beta: 44, r: 12.5 },
];
/** 近距离专用：一批只放 3~4 只，全贴在 1.5~3 m（打斗真正发生的地方） */
const SLOTS_NEAR = [
  { beta: -26, r: 1.5 }, { beta: 0, r: 1.9 }, { beta: 24, r: 2.4 }, { beta: -8, r: 3.0 },
];
/**
 * 远距专用：6~14 m。
 *
 * 为什么单独补一轮：v2 把一半槽位压到 1.5~3 m 之后，远景召回从 88.7% 掉到 30%
 * （模型把"近大"学透了，"远小"反而退化 —— 检测框尺寸先验被近距样本带偏）。
 * 远景不是"锦上添花"：**8 m 外一帧锁住**是这一轮的核心指标。
 */
const SLOTS_FAR = [
  { beta: -36, r: 6.0 }, { beta: -18, r: 7.5 }, { beta: 0, r: 9.0 },
  { beta: 20, r: 10.5 }, { beta: 38, r: 12 }, { beta: -44, r: 14 },
  { beta: -8, r: 11 }, { beta: 10, r: 13 }, { beta: 28, r: 8.2 },
];
/**
 * 会动的怪用这套：拉远到 5~13 m，中间砌一道玻璃墙。
 * 怪会一直朝 AI 走、走到墙边还在"走"，但打不到人 —— 这就是"带走路动画的样本"。
 */
const SLOTS_MOVING = [
  { beta: -30, r: 6.0 }, { beta: -12, r: 7.5 }, { beta: 6, r: 8.5 },
  { beta: 24, r: 9.5 }, { beta: 38, r: 11 }, { beta: -42, r: 12 },
  { beta: -20, r: 10.5 }, { beta: 12, r: 11.5 }, { beta: 30, r: 13 },
];
/** 玻璃墙离 AI 多远（怪的落脚带，也是"会动的样本"主要覆盖的距离） */
const MOVING_WALL_R = 4.5;

// ── 场景：换地面/时间/背景，防止只学会一个台子 ──────────────────────────
const GROUNDS = ['minecraft:stone', 'minecraft:grass_block', 'minecraft:coarse_dirt',
  'minecraft:sand', 'minecraft:deepslate_tiles', 'minecraft:snow_block'];
const TIMES = ['day', 'night', 'noon', 'midnight'];

function scenePlan() {
  const out = [];
  for (let s = 0; s < SCENES; s += 1) {
    out.push({
      id: s,
      ground: GROUNDS[s % GROUNDS.length],
      time: TIMES[s % TIMES.length],
      wall: s % 2 === 1,          // 一半场景背后有墙（背景多样性）
    });
  }
  return out;
}

// ══════════════════════════════════════════════════════════════════════
// 最小 PNG 编码（Node 自带 zlib，不引第三方）
// ══════════════════════════════════════════════════════════════════════
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** @param {Uint8Array} rgb 长 w*h*3 */
function encodePNG(w, h, rgb) {
  const stride = w * 3;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y += 1) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgb.buffer, rgb.byteOffset + y * stride, stride)
      .copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 3 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ══════════════════════════════════════════════════════════════════════
// 投影：3D 碰撞箱 → 2D 框
// ══════════════════════════════════════════════════════════════════════
const wrap180 = (d) => {
  let x = ((d + 180) % 360 + 360) % 360 - 180;
  if (x === -180) x = 180;
  return x;
};
const D2R = Math.PI / 180;

/**
 * @param {{x,y,z,w,h}} m 生物（y = 脚底）
 * @param {{x,y,z,yaw,pitch}} cam 相机（y = 脚底；yaw 单位度，pitch 正=低头）
 * @returns {{u0,v0,u1,v1}|null} 像素框；完全在视锥外返回 null
 */
function projectMob(m, cam, W, H, fx) {
  const ex = cam.x;
  const ey = cam.y + EYE;
  const ez = cam.z;
  const xs = [m.x - m.w / 2, m.x + m.w / 2];
  const zs = [m.z - m.w / 2, m.z + m.w / 2];
  const ys = [m.y, m.y + m.h];
  let u0 = Infinity; let u1 = -Infinity; let v0 = Infinity; let v1 = -Infinity;
  let n = 0;
  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const dx = x - ex;
        const dy = y - ey;
        const dz = z - ez;
        const dh = Math.hypot(dx, dz);
        if (dh < 0.15) continue;
        const beta = Math.atan2(-dx, dz) / D2R;
        const du = wrap180(beta - cam.yaw);
        if (Math.abs(du) > 82) continue;         // 视锥外（tan 会爆）
        const u = W / 2 + fx * Math.tan(du * D2R);
        const eps = Math.atan2(dy, dh) / D2R;
        const v = H / 2 - fx * Math.tan((eps + cam.pitch) * D2R);
        n += 1;
        if (u < u0) u0 = u;
        if (u > u1) u1 = u;
        if (v < v0) v0 = v;
        if (v > v1) v1 = v;
      }
    }
  }
  if (n < 4) return null;
  return { u0, v0, u1, v1 };
}

/** 投影结果 → YOLO 行（归一化 cx cy w h）。不可用返回 null。 */
function toYolo(box, W, H, minH) {
  const x0 = Math.max(0, box.u0);
  const y0 = Math.max(0, box.v0);
  const x1 = Math.min(W, box.u1);
  const y1 = Math.min(H, box.v1);
  const bw = x1 - x0;
  const bh = y1 - y0;
  if (bh < minH || bw < 8) return null;          // 太小：640 下看不见，别喂垃圾
  // 大部分出画就不要（框会被裁得比例失真）
  const fullH = box.v1 - box.v0;
  const fullW = box.u1 - box.u0;
  if (bh / fullH < 0.55 || bw / fullW < 0.45) return null;
  const cx = (x0 + x1) / 2 / W;
  const cy = (y0 + y1) / 2 / H;
  return { cx, cy, w: bw / W, h: bh / H, px: [x0, y0, bw, bh] };
}

// ══════════════════════════════════════════════════════════════════════
// 主流程
// ══════════════════════════════════════════════════════════════════════
const rcon = await connectRcon({ port: 25575, password: 'dsh-play-now-2026' });
const rc = async (c) => (await rcon.cmd(c)).trim();
const posOf = async (who) => {
  const p = parsePos(await rc(`data get entity ${who} Pos`));
  return p ? { x: p.x, y: p.y, z: p.z } : null;
};

console.log(`类别 ${CLASSES.length} 个：${CLASSES.join(', ')}`);
const plan = scenePlan();
if (PLAN) {
  console.log('场景：');
  for (const s of plan) console.log(`  #${s.id} 地面=${s.ground} 时间=${s.time} 墙=${s.wall}`);
  console.log(`每场景 ${BATCH} 只 × ${Math.ceil(CLASSES.length / BATCH)} 批 × ${VIEWS} 视角`
    + ` ⇒ 约 ${plan.length * Math.ceil(CLASSES.length / BATCH) * VIEWS} 帧`);
  rcon.close();
  process.exit(0);
}

const imagesDir = path.join(OUT, 'images');
const labelsDir = path.join(OUT, 'labels');
if (!NO_SETUP && !VERIFY) {
  mkdirSync(imagesDir, { recursive: true });
  mkdirSync(labelsDir, { recursive: true });
} else {
  mkdirSync(imagesDir, { recursive: true });
  mkdirSync(labelsDir, { recursive: true });
}

// 相机放到台子中心，脚底 = ARENA.y
const cam = { x: ARENA.x + 0.5, y: ARENA.y, z: ARENA.z + 0.5, yaw: 0, pitch: 0 };

async function setupScene(sc) {
  await rc(`kill @e[type=!minecraft:player]`);
  await sleep(500);
  await rc(`fill ${ARENA.x - 20} ${ARENA.y - 1} ${ARENA.z - 6} ${ARENA.x + 20} ${ARENA.y + 6} ${ARENA.z + 26} minecraft:air`);
  await rc(`fill ${ARENA.x - 20} ${ARENA.y - 2} ${ARENA.z - 6} ${ARENA.x + 20} ${ARENA.y - 1} ${ARENA.z + 26} ${sc.ground}`);
  if (sc.wall) {
    await rc(`fill ${ARENA.x - 20} ${ARENA.y} ${ARENA.z + 22} ${ARENA.x + 20} ${ARENA.y + 5} ${ARENA.z + 22} minecraft:oak_planks`);
  }
  await rc(`time set ${sc.time}`);
  await rc(`weather clear`);
  await rc(`tp ${USER} ${cam.x} ${ARENA.y} ${cam.z} 0 0`);
  await rc(`effect give ${USER} minecraft:resistance 9999 5 true`);
  /**
   * 🔴 **手里必须有剑**。打怪闭环里 AI 拿的是铁剑，那把剑占了右下角一大块像素；
   * 采集时空着手的话，模型学到的"画面里没有剑"，实机上就多了一个没见过的物体。
   */
  await rc(`item replace entity ${USER} weapon.mainhand with minecraft:iron_sword`);
  await sleep(300);
}

/** 摆一批生物，返回 [{name, cls, x,y,z,w,h,tag}] */
async function placeBatch(names, sc, batchNo = 0) {
  const placed = [];
  const table = SLOTSET === 'near' ? SLOTS_NEAR
    : SLOTSET === 'far' ? SLOTS_FAR
      : SLOTSET === 'moving' ? SLOTS_MOVING : SLOTS;
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i];
    /**
     * **槽位轮转**：`i + 场景号*3 + 批号*5`。
     * 不轮转的话"第 0 只"永远是 1.5 m、"第 8 只"永远是 12.5 m，
     * 于是排在列表末尾的类（动物、Boss）永远只有远景样本。
     */
    const slot = table[(i + sc.id * 3 + batchNo * 5) % table.length];
    const beta = slot.beta * D2R;
    const x = cam.x - Math.sin(beta) * slot.r;
    const z = cam.z + Math.cos(beta) * slot.r;
    const { w, h } = hitboxOf(name);
    const faceYaw = Math.round(wrap180(slot.beta + 180));
    const tag = `dsh${i}`;
    /**
     * 静止档：`NoAI` 冻住（位置绝对可靠）。
     * 会动档：**去掉 `NoAI` 和 `NoGravity`**，其余不变 —— 怪会朝 AI 走。
     */
    const base = `Silent:1b,Invulnerable:1b,PersistenceRequired:1b,Tags:["${tag}"],Rotation:[${faceYaw}f,0f]`;
    const nbt = `{${MOVING ? '' : 'NoAI:1b,NoGravity:1b,'}${base}`
      + `${name === 'slime' || name === 'magma_cube' ? ',Size:2b' : ''}`
      + `}`;
    const r = await rc(`summon minecraft:${name} ${x.toFixed(2)} ${ARENA.y} ${z.toFixed(2)} ${nbt}`);
    if (/error|unknown|failed/i.test(r)) {
      console.log(`    跳过 ${name}（${r.slice(0, 60)}）`);
      continue;
    }
    placed.push({ name, cls: CLASS_INDEX.get(name), x, y: ARENA.y, z, w, h, tag });
  }
  // 头盔：白天不烧起来（否则满屏烟，还会烧死）
  await rc('execute as @e[type=!minecraft:player] run item replace entity @s armor.head with minecraft:leather_helmet 1');
  /**
   * 会动档：**把速度压到 0.08**（正常 0.23）。
   * 原因不是"让它慢"，是**标签精度**：抓帧比读坐标晚 100~200 ms，
   * 正常速度下这一瞬间它已经走了 0.5 m —— 3 m 处就是 80 px 的标签误差。
   */
  if (MOVING) await rc('attribute @e[type=!minecraft:player] minecraft:generic.movement_speed base set 0.08');
  await sleep(250);
  return placed;
}

/** 会动档：抓图前把每只怪的真实坐标读回来（摆位坐标已经过期了） */
async function refreshMobs(mobs) {
  for (const m of mobs) {
    const p = await posOf(`@e[tag=${m.tag},limit=1]`);
    if (p) { m.x = p.x; m.y = p.y; m.z = p.z; }
  }
  return mobs;
}

/** 视角网格：水平扫 + 俯仰扫 */
function viewGrid(n) {
  const vs = [];
  const yaws = [-26, -13, 0, 13, 26];
  const pitches = [-8, 0, 8];
  for (let i = 0; i < n; i += 1) {
    const y = yaws[Math.floor(i / pitches.length) % yaws.length];
    const p = pitches[i % pitches.length];
    vs.push({ yaw: y, pitch: p });
  }
  return vs;
}

let frameNo = 0;
let labelCount = 0;
const perClass = new Map();

async function captureAt(view, mobs, sc, allowEmpty = false, tag = '') {
  cam.yaw = view.yaw;
  cam.pitch = view.pitch;
  await rc(`tp ${USER} ${cam.x} ${cam.y} ${cam.z} ${view.yaw} ${view.pitch}`);
  await sleep(Number(arg('settle', 110)));
  let f = await grabFrame({ backend: 'window' });
  if (!f) { reparkClient(); await sleep(400); f = await grabFrame({ backend: 'window' }); }
  if (!f) return null;
  const W = f.width;
  const H = f.height;
  const fx = (H / 2) / Math.tan((FOV_V * D2R) / 2);

  const lines = [];
  const boxes = [];
  for (const m of mobs) {
    if (m.cls === undefined) continue;
    const pb = projectMob(m, cam, W, H, fx);
    if (!pb) continue;
    const y = toYolo(pb, W, H, Number(arg('min-h', 28)));
    if (!y) continue;
    lines.push(`${m.cls} ${y.cx.toFixed(6)} ${y.cy.toFixed(6)} ${y.w.toFixed(6)} ${y.h.toFixed(6)}`);
    boxes.push({ name: m.name, ...y });
    perClass.set(m.name, (perClass.get(m.name) ?? 0) + 1);
  }
  if (!lines.length && !allowEmpty) return null;   // 空帧默认不写（负样本时显式允许）

  const name = `s${sc.id}${TAG}${tag}-${String(frameNo).padStart(5, '0')}`;
  const png = encodePNG(W, H, f.buf ? new Uint8Array(f.buf) : f.data);
  writeFileSync(path.join(imagesDir, `${name}.png`), png);
  writeFileSync(path.join(labelsDir, `${name}.txt`), `${lines.join('\n')}\n`);
  frameNo += 1;
  labelCount += lines.length;
  return { W, H, boxes };
}

/** 把框画上去（--verify 用），直接看对不对 */
function drawBoxes(f, boxes) {
  const W = f.width;
  const H = f.height;
  const buf = Buffer.from(f.buf ?? f.data);
  const palette = [[255, 60, 60], [60, 255, 90], [80, 160, 255], [255, 220, 60],
    [255, 80, 255], [80, 255, 255], [255, 150, 60], [180, 120, 255], [120, 255, 160]];
  for (const [i, b] of boxes.entries()) {
    const [xf, yf, wf, hf] = b.px;
    // 🔴 必须是**整数下标**：TypedArray 上 buf[3.5] 是静默 no-op（踩过，图上一个框都没有）
    const x0 = Math.round(xf); const y0 = Math.round(yf);
    const x1 = Math.round(xf + wf); const y1 = Math.round(yf + hf);
    const c = palette[i % palette.length];
    const put = (xx, yy) => {
      if (xx < 0 || xx >= W || yy < 0 || yy >= H) return;
      const o = (yy * W + xx) * 3;
      buf[o] = c[0]; buf[o + 1] = c[1]; buf[o + 2] = c[2];
    };
    for (let t = 0; t < 3; t += 1) {
      for (let xx = Math.max(0, x0); xx <= Math.min(W - 1, x1); xx += 1) {
        put(xx, y0 + t);
        put(xx, y1 - t);
      }
      for (let yy = Math.max(0, y0); yy <= Math.min(H - 1, y1); yy += 1) {
        put(x0 + t, yy);
        put(x1 - t, yy);
      }
    }
  }
  return encodePNG(W, H, new Uint8Array(buf));
}

// ── 开跑 ────────────────────────────────────────────────────────────────
const t0 = Date.now();
const scenes = plan.slice(0, VERIFY ? 1 : SCENES);
const views = viewGrid(VERIFY ? Math.min(VERIFY, 9) : VIEWS);
const batches = [];
for (let i = 0; i < CLASSES.length; i += BATCH) batches.push(CLASSES.slice(i, i + BATCH));

let verifyLeft = VERIFY;

for (const sc of scenes) {
  console.log(`\n场景 #${sc.id} 地面=${sc.ground} 时间=${sc.time} 墙=${sc.wall}`);
  await setupScene(sc);
  if (!NEG_ONLY) for (const [bi, batch] of batches.entries()) {
    const mobs = await placeBatch(batch, sc, bi);
    console.log(`  这批 ${mobs.length}/${batch.length} 只`);
    /**
     * 会动档：摆完立刻砌**玻璃墙**（在 AI 和怪之间）。
     * 玻璃是透明的 —— 相机看得见怪，怪走不过去，会一直顶着墙"走"。
     */
    if (MOVING && mobs.length) {
      const wz = (cam.z + MOVING_WALL_R).toFixed(0);
      await rc(`fill ${ARENA.x - 16} ${ARENA.y} ${wz} ${ARENA.x + 16} ${ARENA.y + 2} ${wz} minecraft:glass`);
      await sleep(200);
      console.log(`    玻璃墙 z=${wz}（怪被挡在 ${MOVING_WALL_R} m 外，但仍在走）`);
    }
    for (const v of views) {
      if (MOVING) await refreshMobs(mobs);       // 会动 ⇒ 每帧重读坐标（标签靠它）
      const got = await captureAt(v, mobs, sc);
      if (VERIFY && got && verifyLeft > 0) {
        verifyLeft -= 1;
        const f = await grabFrame({ backend: 'window' });
        const p = path.join(OUT, `verify-${sc.id}-${verifyLeft}.png`);
        console.log('      框样例', JSON.stringify(got.boxes[0]));
        writeFileSync(p, drawBoxes(f, got.boxes));
        console.log(`    核验图 ${path.relative(ROOT, p)}  ${got.boxes.map((b) => b.name).join(',')}`);
      }
    }
    await rc('kill @e[type=!minecraft:player]');
    await sleep(400);
  }

  /**
   * **负样本**（空镜）：把怪全清掉，随便看几个方向。
   *
   * 不采这批的话模型从没见过"画面里没有怪"，会对着树/墙开火 ——
   * 而这正是它要替代的那套差分最容易犯的错，别让它继承。
   */
  const NEG = Number(arg('neg', 8));
  if (NEG > 0) {
    await rc('kill @e[type=!minecraft:player]');
    await sleep(600);
    for (let i = 0; i < NEG; i += 1) {
      const v = { yaw: -40 + (80 * i) / Math.max(1, NEG - 1), pitch: [-10, 0, 10][i % 3] };
      await captureAt(v, [], sc, true, 'n');
    }
    console.log(`  负样本 ${NEG} 帧（空标签）`);
  }
}

// ── data.yaml + 统计 ────────────────────────────────────────────────────
const yaml = [
  `path: ${OUT.replace(/\\/g, '/')}`,
  'train: images',
  'val: images',
  `nc: ${ALL_CLASSES.length}`,
  'names:',
  ...ALL_CLASSES.map((n, i) => `  ${i}: ${n}`),
  '',
].join('\n');
writeFileSync(path.join(OUT, 'data.yaml'), yaml);

const stat = [...perClass.entries()].sort((a, b) => b[1] - a[1]);
console.log(`\n════ 采集结算 ════`);
console.log(`  帧 ${frameNo}  标签 ${labelCount}  用时 ${((Date.now() - t0) / 1000).toFixed(0)} s`);
console.log(`  覆盖类别 ${perClass.size}/${CLASSES.length}`);
console.log(`  样本最多的前 5：${stat.slice(0, 5).map(([k, v]) => `${k}=${v}`).join(' ')}`);
const missing = CLASSES.filter((n) => !perClass.has(n));
if (missing.length) console.log(`  ⚠ 一条都没采到：${missing.join(', ')}`);
console.log(`  数据集 → ${path.relative(process.cwd(), OUT)}`);

rcon.close();
process.exit(0);
