/**
 * mc/perceive/mobs.mjs — **认怪模型的门面**：一帧 → `mobs[]` → 一个目标。
 *
 * 侧车本身在 `mc/detect-mob.mjs`（`createMobDetector`，进程长活、每帧 15~40 ms）。
 * 这里只做"从一堆框里挑一个，并把它换算成方位/距离/俯仰"这件事。
 *
 * ## 为什么这条链可以进内环（而差分不行）
 *
 * 模型是**单帧**的：不需要目标动，也不需要相机停住。所以它满足
 * 架构文档那条铁律——"内环只信单帧可得的量"。差分（`diff.mjs`）和视差（`range.mjs`）
 * 天生要两帧，只能降频挂在边上。
 *
 * ## 🔴 三条踩出来的规矩
 *
 * 1. **距离必须用"框高 + 类别真实身高"**（`mobRangeOf`），别套差分那套 `BODY_W` 宽度公式 ——
 *    那是给拖影校准的（天然宽 1.6 倍），套到精确框上会系统性偏远 60%。
 * 2. **门槛分两级**：威胁类 0.2（8 m 外才来得及锁）、其它类 0.5（兔子/鱿鱼/村民永远不该成为目标）。
 * 3. **按框高排序 = 按距离排序**，不是按分数 —— 模型会同时框出"远处的僵尸"和"近处的尸壳"。
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { wrap180, bearingOffsetDeg } from '../detect.mjs';
import {
  mobRangeOf, rankMobBoxes, THREAT_CLASSES,
} from '../detect-mob.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * **往上找仓库根，别数 `../`**。
 *
 * `minecraft-data` 只装在 `drivers/mineflayer/node_modules`（那是唯一允许装第三方包的
 * 独立子包），所以要 `createRequire` 到那个目录去借。
 *
 * 🔴 原来写的是 `resolve(HERE, '..', '..')` —— 这个文件 2026-12-04 从
 * `packages/visual/semantic/perceive/` 搬到 `packages/visual/semantic/perceive/`，深度变了，
 * 于是它算出来的"仓库根"变成了 `packages/`，require 的路径指向不存在的
 * `packages/drivers/mineflayer/index.js`。**数层级一定会错，找标志文件不会。**
 */
function findRepoRoot(from) {
  let dir = from;
  for (let i = 0; i < 8; i++) {
    // 标志文件：sidecar 的 package.json（它一直在，且在仓库里唯一）
    if (existsSync(path.join(dir, 'apps', 'mc-now', 'drivers', 'mineflayer-sidecar', 'package.json'))) return dir;
    // 兼容老位置（别人 clone 的历史分支 / 就地跑）
    if (existsSync(path.join(dir, 'drivers', 'mineflayer', 'package.json'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return path.resolve(from, '..');
}
const REPO_ROOT = findRepoRoot(HERE);

let _mcData = null;
/** `minecraft-data` 走 drivers 那份依赖（版本 1.21.11），**惰性加载** —— 不用模型时别付这个钱 */
function mcData() {
  if (!_mcData) {
    const sidecar = existsSync(path.join(REPO_ROOT, 'apps', 'mc-now', 'drivers', 'mineflayer-sidecar', 'package.json'))
      ? path.join(REPO_ROOT, 'apps', 'mc-now', 'drivers', 'mineflayer-sidecar', 'package.json')
      : path.join(REPO_ROOT, 'drivers', 'mineflayer', 'package.json');
    const requireMc = createRequire(sidecar);
    _mcData = requireMc('minecraft-data')('1.21.11');
  }
  return _mcData;
}

const _dims = new Map();
/**
 * **类别 → 碰撞箱尺寸（米）**。这是"框高反推距离"的物理依据：
 * `d = h_m · fx / h_px`（僵尸 h=1.95、fx=514；3 m 时 h_px≈334）。
 *
 * ⚠️ 史莱姆/岩浆怪：`minecraft-data` 给的是 **size 1**（0.52），而数据集是按 `Size:2b`
 * 召唤的（1.04）—— 这一类的距离**天生不可信**，所以按 2 倍修正后再用。
 */
export function dimsOf(name) {
  if (!_dims.has(name)) {
    const e = mcData().entitiesByName[name];
    let dim = e ? { w: e.width, h: e.height } : { w: 0.6, h: 1.95 };
    if (name === 'slime' || name === 'magma_cube') dim = { w: 1.04, h: 1.04 };
    _dims.set(name, dim);
  }
  return _dims.get(name);
}

/**
 * 侧车给的一堆框 → **这一轮该打谁**。
 *
 * @param {Array} boxes worker 的 `boxes`
 * @param {{W:number,H:number}} scr
 * @param {{conf:number, confOther:number, allMobs?:boolean}} o
 * @returns {Array} 过滤后的候选（由近到远）
 */
export function pickMobTarget(boxes, scr, o) {
  const keep = [];
  for (const b of boxes ?? []) {
    const lim = THREAT_CLASSES.has(b.name) ? o.conf : o.confOther;
    if (b.conf >= lim) keep.push(b);
  }
  return rankMobBoxes(keep, scr, { threatOnly: !o.allMobs });
}

/**
 * 一个框 → 方位 / 距离 / 该瞄多低。
 *
 * @param {object} b 框（原图像素坐标）
 * @param {{w:number,h:number}} f 帧（要 `W`/`H` 判裁边）
 * @param {number} fx
 * @param {number} yawDeg 自己记账的朝向（框是相对的，方位要加上它）
 * @returns {{bearingDeg:number, rangeM:number, clipped:boolean, src:'h'|'w',
 *            offDeg:number, pitchTarget:number, dim:{w:number,h:number}}}
 */
export function describeMobTarget(b, f, fx, yawDeg) {
  const dim = dimsOf(b.name);
  const r = mobRangeOf(b, dim, fx, { W: f.w, H: f.h });
  const offDeg = bearingOffsetDeg((b.x0 + b.x1) / 2, f.w, fx);
  const cy = (b.y0 + b.y1) / 2;
  return {
    ...r,
    dim,
    offDeg,
    bearingDeg: wrap180(yawDeg + offDeg),
    /** 瞄身体中心（MC 口径：正 = 低头） */
    pitchTarget: Math.max(-10, Math.min(25, (Math.atan2(cy - f.h / 2, fx) * 180) / Math.PI)),
  };
}
