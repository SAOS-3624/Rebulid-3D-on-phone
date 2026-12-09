/**
 * tools/harness/env.mjs — **跑一次实验的运行环境**：RCON、驱动、抓帧、焦距、真值打分、自记账朝向。
 *
 * 从 `tools/vision-combat.mjs` 抽出来的。抽的理由很实在：四个探针和主流程
 * **每一件都要这同一套东西**，原来它们全靠"在同一个文件里共享 module-level 变量"，
 * 所以探针没法独立跑、主流程也没法瘦下来。
 *
 * ## 真值的边界（这条线不许挪）
 *
 * `truth.scoreLine()` 每轮读 3~4 次 RCON，**只用于日志**（"估计 vs 真值"）。
 * 决策链（`mc/sense.mjs` / `mc/act-discrete.mjs` / `mc/servo.mjs`）里一行实体查询都没有 ——
 * `truth` 是被显式传进去的，谁想拿它做决策，diff 里一眼就能看见。
 *
 * ## 🔴 窗口被最小化 = AI 突然瞎了
 *
 * `window` 通道抓不到帧时会悄悄退回 `native`（690 ms/帧），程序照跑、日志一点异常都没有，
 * 只是循环慢三倍、判定全乱。所以 `grab()` 失败就**救一次**（`reparkClient`），别默默降级。
 */

import { grabFrame, reparkClient } from '../../../../packages/core/shot.js';
import {
  connectRcon, parsePos, parseRotation, parseHealth,
} from '../../rcon.js';
import { createDriver } from '../../drivers/mcctp/index.js';
import { asFrame, fxFromFov, wrap180 } from '../../../../packages/visual/semantic/detect.mjs';
import { createVision } from '../../../../packages/visual/semantic/detect-live.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** RCON 的默认口令（和 `D:/Minecraft/server` 那份 server.properties 对齐） */
export const RCON_DEFAULT = Object.freeze({ port: 25575, password: 'dsh-play-now-2026' });

/** `data get entity <who> Pos` → `{x,y,z}`；读不到返回 null */
export function makePosOf(rc) {
  return async (who) => {
    const p = parsePos(await rc(`data get entity ${who} Pos`));
    return p ? { x: p.x, y: p.y, z: p.z } : null;
  };
}

/**
 * **死了先重生**（死了的话 tp 到台子也没用，重生点在世界出生点）。
 */
export async function ensureAlive({ rc, drv, user }) {
  const hp = parseHealth(await rc(`data get entity ${user} Health`));
  if (hp !== null && hp <= 0) {
    console.log(`AI 已经死了（血 ${hp}）——先重生`);
    await drv.run('respawn', {}, { timeoutMs: 8000 });
    await sleep(2000);
  }
  return hp;
}

/**
 * **真值打分**：估计值算完之后才读 —— 只填日志，不参与决策。
 *
 * @param {object} o
 * @param {(cmd:string)=>Promise<string>} o.rc
 * @param {(who:string)=>Promise<object|null>} o.posOf
 * @param {string} o.user
 * @param {string} [o.zombie='minecraft:zombie']
 */
export function createTruth({ rc, posOf, user, zombie = 'minecraft:zombie' }) {
  let origin = null;
  let minY = Infinity;
  let fellOff = false;

  /** 掉台判据的基准（建完场之后要重设：`/tp` 会把整数 x/z 吸到格心） */
  function setOrigin(p) { origin = p; }

  /** 记一次自己的位置（最低 y / 掉台） */
  function observe(me) {
    if (!me) return;
    if (me.y < minY) minY = me.y;
    if (origin && me.y < origin.y - 3) fellOff = true;
  }

  async function scoreLine(est) {
    const me = await posOf(user);
    observe(me);
    const z = await posOf(`@e[type=${zombie},limit=1,sort=nearest]`);
    const zHp = /entity data/i.test(await rc(`execute if entity @e[type=${zombie},limit=1] run data get entity @e[type=${zombie},limit=1] Health`))
      ? (await rc(`data get entity @e[type=${zombie},limit=1] Health`)).match(/([\d.]+)[fFdDsS]?$/)?.[1]
      : null;
    if (!me || !z) return { est, truth: null, zHp };
    const dTruth = Math.hypot(z.x - me.x, z.z - me.z);
    const bTruth = (Math.atan2(-(z.x - me.x), z.z - me.z) * 180) / Math.PI;
    return {
      est,
      truth: {
        range: +dTruth.toFixed(2),
        bearing: +bTruth.toFixed(1),
        hp: zHp === null ? null : Number(zHp),
      },
    };
  }

  return {
    scoreLine,
    observe,
    setOrigin,
    posOf,
    get originY() { return origin?.y ?? null; },
    get minY() { return minY; },
    set minY(v) { minY = v; },
    get fellOff() { return fellOff; },
    set fellOff(v) { fellOff = v; },
  };
}

/**
 * 打开一套环境：RCON → 读自己 → 驱动 → 确认活着 → 抓一帧定焦。
 *
 * @param {object} [o]
 * @param {string} [o.user='ai']
 * @param {'window'|'native'} [o.backend='window']
 * @param {number} [o.fov=70]         MC 的**竖直**视场
 * @param {string} [o.dir]            AI 客户端游戏目录（驱动只从这里读端口）
 * @param {number} [o.rconPort]
 * @param {string} [o.rconPassword]
 * @returns {Promise<object>}
 */
export async function openEnv(o = {}) {
  const user = String(o.user ?? 'ai');
  const backend = String(o.backend ?? 'window');
  const fov = Number(o.fov ?? 70);

  const rcon = await connectRcon({
    port: Number(o.rconPort ?? RCON_DEFAULT.port),
    password: String(o.rconPassword ?? RCON_DEFAULT.password),
  });
  const rc = async (c) => (await rcon.cmd(c)).trim();
  const posOf = makePosOf(rc);

  const rot = parseRotation(await rc(`data get entity ${user} Rotation`));
  if (!rot) { rcon.close(); throw new Error(`读不到 ${user} 的朝向（客户端进世界了吗？）`); }
  const p0 = await posOf(user);
  if (!p0) { rcon.close(); throw new Error(`读不到 ${user} 的位置`); }

  /** 本体感觉：初值读一次，之后只靠自己发过的转向累加 */
  const yawBook = { yaw: rot.yaw };

  const drv = createDriver({ dir: o.dir ?? 'D:\\Minecraft\\.ai' });
  await drv.init();
  await ensureAlive({ rc, drv, user });

  let reparked = 0;
  async function grab() {
    if (backend === 'window') {
      const f = await grabFrame({ backend: 'window' });
      if (f) return asFrame(f);
      if (reparked < 2 && reparkClient()) {
        reparked += 1;
        console.log('    （窗口被最小化了，已唤醒）');
        await sleep(500);
        const f2 = await grabFrame({ backend: 'window' });
        if (f2) return asFrame(f2);
      }
    }
    return asFrame(await grabFrame({ backend: 'native' }));
  }

  const probe = await grab();
  if (!probe) { rcon.close(); throw new Error('截帧失败：客户端在跑吗？'); }
  if (probe.w === 0 || probe.h === 0) { rcon.close(); throw new Error('截帧尺寸 0'); }
  const FX = fxFromFov(probe.h, fov);

  const truth = createTruth({ rc, posOf, user });
  truth.setOrigin(p0);

  /** 转到**绝对**朝向（自己记账；驱动只写不读） */
  async function turnTo(absYaw) {
    const d = wrap180(absYaw - yawBook.yaw);
    if (Math.abs(d) < 0.6) return { ok: true, skipped: true };
    const r = await drv.run('turn', { deg: d }, { timeoutMs: 6000 });
    if (r.ok) yawBook.yaw = wrap180(yawBook.yaw + d);
    return r;
  }

  return {
    user,
    backend,
    rcon,
    rc,
    posOf,
    drv,
    grab,
    frame: probe,
    W: probe.w,
    H: probe.h,
    FX,
    yawBook,
    turnTo,
    truth,
    async dispose() {
      await drv.dispose();
      rcon.close();
    },
  };
}

/**
 * 按 CLI 参数造一台"在线检测器"（四个探针和主流程共用同一套参数）。
 *
 * @param {object} env  `openEnv()` 的返回
 * @param {object} o
 * @param {number} [o.baseline=0.5]
 * @param {object} [o.vision] 透传给 `createVision` 的 `opts`
 */
export function createLiveVision(env, o = {}) {
  const baseline = Number(o.baseline ?? 0.5);
  return createVision({
    grab: env.grab,
    fx: env.FX,
    baseline,
    strafe: async (m) => env.drv.run('strafe', { m }, { timeoutMs: 6000 }),
    /** 低头扫描要镜头。`look` 是**相对**俯仰（正 = 抬头），`level` 是**绝对**放平 */
    look: async (deg) => env.drv.run('look', { deg }, { timeoutMs: 6000 }),
    level: async () => env.drv.run('level', {}, { timeoutMs: 5000 }),
    opts: o.vision ?? {},
  });
}
