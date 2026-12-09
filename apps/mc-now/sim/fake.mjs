/**
 * mc/fake.mjs — **假玩家 + 假世界**：不连服务器，用 `prismarine-physics` 逐 tick 跑。
 *
 * 为什么要有它：动作集里每一条边的条件（能跳几格、跳上 1 格要不要助跑、斜跳落点在哪）
 * 都不该从 pathfinder 源码里"抄阈值"——那是别人拍的数，换个版本就错。
 * 这里用**官方物理引擎**把每条边算出来，算不出来的边就不该进图（T3 的 `canDo()` 用它）。
 *
 * 三个已知边界（说清楚，免得被当成"仿真"）：
 * 1. 只模拟**玩家物理**：没有服务器延迟、没有实体碰撞、没有反作弊回弹。
 * 2. 世界是**静态**的：一次模拟里方块不会变（挖/放要在外面重建 world 再跑）。
 * 3. 结论**确定**：同一个 world + 同一串控制 = 永远同一个落点，所以可以直接进单测。
 *
 * 🔴 `getBlock` 里的 `b.position = pos` 是**照抄**探针的写法（探针的 1.252 格 / 3.78 格
 * 就是这版量出来的）。改成整数坐标会让碰撞盒整体偏移，历史数字全部作废 —— 要改先重测。
 */

import { createRequire } from 'node:module';

// 🔴 物理引擎从 `drivers/mineflayer/node_modules` 借（那里是唯一装了 prismarine-* 的地方）。
// 本文件从 `space3d/mc/`（3 层）搬到 `apps/mc-now/sim/`（4 层）。
const require = createRequire(new URL('../../../../drivers/mineflayer/package.json', import.meta.url));

export const VERSION = '1.21.11';

let CACHE = null;

/** 惰性加载物理引擎（`prismarine-physics` 走 drivers 的 node_modules）。 */
export function loadPhysics(version = VERSION) {
  if (CACHE && CACHE.version === version) return CACHE;
  const { Physics, PlayerState } = require('prismarine-physics');
  const minecraftData = require('minecraft-data');
  const { Vec3 } = require('vec3');
  const BlockMod = require('prismarine-block');
  const mcData = minecraftData(version);
  CACHE = {
    version,
    mcData,
    Physics,
    PlayerState,
    Vec3,
    Block: BlockMod(version),
    AIR: mcData.blocksByName.air.id,
    STONE: mcData.blocksByName.stone.id,
  };
  return CACHE;
}

/**
 * 用一个谓词当世界。
 * @param {(x:number,y:number,z:number)=>boolean} isSolid 方块坐标是不是实心
 */
export function blockWorld(isSolid, version = VERSION) {
  const { Block, AIR, STONE } = loadPhysics(version);
  return {
    getBlock(pos) {
      const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
      const b = new Block(isSolid(x, y, z) ? STONE : AIR, 0, 0);
      b.position = pos;
      return b;
    },
  };
}

/**
 * 假玩家：站姿、无装备、无药水。`yaw` 是 MC 口径（弧度，-π/2 = 朝 +x）。
 * @param {number[]} pos 脚位（世界浮点，`[0.5, 100, 0.5]` = 站在 (0,·,0) 那格中心）
 */
export function makePlayer(pos, yaw = -Math.PI / 2, version = VERSION) {
  const { Vec3, mcData } = loadPhysics(version);
  return {
    entity: {
      position: new Vec3(pos[0], pos[1], pos[2]), velocity: new Vec3(0, 0, 0), onGround: true,
      isInWater: false, isInLava: false, isInWeb: false, isUsingItem: false,
      elytraFlying: false, isCollidedHorizontally: false, isCollidedVertically: false,
      isCollided: false, yaw, pitch: 0, effects: [], attributes: {},
    },
    inventory: { slots: [] },
    jumpTicks: 0, jumpQueued: false, fireworkRocketDuration: 0,
    version: mcData.version.version,
  };
}

/**
 * 跑到"落地 / 掉下去 / 超时"为止。
 *
 * @param {object} o
 * @param {object} o.world  `blockWorld(...)`
 * @param {object} o.player `makePlayer(...)`
 * @param {object} o.controls `{forward,back,left,right,jump,sprint,sneak}`
 * @param {number} [o.jumpAtX] 走到这个 x 才起跳（`undefined` = 一直不跳）
 * @param {'left'|'right'|null} [o.strafeAt] 起跳后第 2 tick 按哪个侧向键
 * @param {number} [o.maxTicks]
 * @param {(p:object,tick:number)=>boolean} [o.stopWhen] 自定义终止条件
 * @returns {{landX:number,landY:number,landZ:number,jumpX:number|null,airTicks:number|null,peak:number,fall:boolean,ticks:number}}
 */
export function simulate(o) {
  const v = o.version ?? VERSION;
  const { Physics, PlayerState, mcData } = loadPhysics(v);
  const physics = Physics(mcData, o.world);
  const p = o.player;
  const c = { back: false, left: false, right: false, jump: false, sneak: false, sprint: false, ...o.controls };
  const st = new PlayerState(p, c);
  const maxTicks = o.maxTicks ?? 300;
  const startY = p.entity.position.y;

  let peak = startY;
  let jumped = false;
  let jumpTick = -1;
  let jumpX = null;
  let airTicks = null;
  let fall = false;

  for (let tick = 0; tick < maxTicks; tick++) {
    const wantJump = o.jumpWhen
      ? o.jumpWhen(p, tick)
      : (o.jumpAtX !== undefined && p.entity.position.x >= o.jumpAtX);
    if (!jumped && wantJump && p.entity.onGround) {
      c.jump = true; jumped = true; jumpTick = tick;
      // 🔴 真实起跳点：不是 `jumpAtX`（那是命令阈值，实际总晚 1 tick 才落下）
      jumpX = +p.entity.position.x.toFixed(3);
    } else if (jumped && tick === jumpTick + 1) {
      c.jump = false;
      if (o.strafeAt === 'left') c.left = true;
      if (o.strafeAt === 'right') c.right = true;
    }
    physics.simulatePlayer(st, o.world).apply(p);
    peak = Math.max(peak, p.entity.position.y);

    if (o.stopWhen && o.stopWhen(p, tick)) break;
    if (p.entity.position.y < startY - 5) { fall = true; break; }
    if (jumped && p.entity.onGround && tick > jumpTick + 2) { airTicks = tick - jumpTick; break; }
  }

  return {
    landX: +p.entity.position.x.toFixed(3),
    landY: +p.entity.position.y.toFixed(3),
    landZ: +p.entity.position.z.toFixed(3),
    jumpX,
    airTicks,
    peak: +peak.toFixed(3),
    fall,
    ticks: maxTicks,
  };
}
