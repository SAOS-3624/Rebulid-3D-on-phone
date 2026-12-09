/**
 * mc/combat.mjs — **打怪循环**：视觉给方位，导航负责靠近，近了就打。
 *
 * ```
 * detect()   ← 纯视觉（mc/vision.mjs）：{bearingDeg, rangeM, centroid}
 *    ↓
 * 转头（driver.look）→ 走近（driver.goto，导航仍是现有那套）
 *    ↓
 * range ≤ 3 → attack（driver.attack，原生挥击；这一步不涉及"看"）
 *    ↓
 * 目标消失 / 超时 / 血少 → 结束并**说清为什么**
 * ```
 *
 * ## 三件故意这么定的事
 *
 * 1. **检测器是注入的**。这个模块不认识"僵尸"，只认识"有人告诉我那有个东西、方位多少度"。
 *    所以换成真实双目、换成别的检测器，循环一行不用改。
 * 2. **不读 `bot.entities`**。方位只能从 `detect()` 来；`detect()` 返回 null 就当没看见
 *    （哪怕实体就在眼前）。这样"视觉瞎了"不会被原生数据偷偷兜住。
 * 3. **失败必须可见**：找不到、走不过去、打不掉，各自返回不同的 `reason`，
 *    不许"大概打完了"。
 */

import { wrapDeg } from '../planner.mjs';

/**
 * @param {object} deps
 * @param {(now:number)=>Promise<{bearingDeg:number, rangeM:number, centroid:number[]}|null>} deps.detect
 * @param {{run:(a:string,args:object,o?:object)=>Promise<object>}} deps.driver
 * @param {(pose:{yaw:number})=>Promise<{yaw:number}>} [deps.pose] 读当前朝向（缺省则用驱动内部状态）
 * @param {object} [o]
 * @param {number} [o.maxMs=60000]      整场上限
 * @param {number} [o.hitRangeM=3]      进这个距离才挥
 * @param {number} [o.lookIntervalMs=500] 转头的节流（截图慢，别每帧都转）
 * @param {number} [o.missLimit=3]      连续几轮看不见才认输
 * @param {number} [o.attackN=3]        一轮挥几下（近身跟踪模式下应该给 1：一下一挥、挥完重瞄）
 * @param {number} [o.noDataLimit=60]   "这一帧不可用"连续多少次才放弃（**不计入 missLimit**）
 * @param {(n:number)=>Promise<any>} [o.onMiss] 看不见时先问一句调用方要不要做点什么
 *   （`vision-combat` 用它**转身找** —— 僵尸会绕到侧后方，光等着永远等不到）
 * @param {(m:string)=>void} [o.log]
 * @returns {Promise<{ok:boolean, hits:number, reason?:string, ms:number, phases:string[]}>}
 */
export async function fight(deps, o = {}) {
  const { detect, driver } = deps;
  const maxMs = o.maxMs ?? 60000;
  const hitRange = o.hitRangeM ?? 3;
  const lookEvery = o.lookIntervalMs ?? 500;
  const missLimit = o.missLimit ?? 3;
  const attackN = o.attackN ?? 3;
  const noDataLimit = o.noDataLimit ?? 20;
  const onMiss = o.onMiss ?? null;
  const log = o.log ?? (() => {});
  const t0 = Date.now();
  const phases = [];
  let hits = 0;
  let lastLook = -1e9;
  let loses = 0;
  let noData = 0;

  while (Date.now() - t0 < maxMs) {
    /** 调用方可以随时叫停（掉下台子、目标不在了这类外部事实） */
    if (o.shouldStop && o.shouldStop()) {
      return { ok: hits > 0, hits, reason: o.stopReason ?? 'stopped', ms: Date.now() - t0, phases };
    }
    const tgt = await detect(Date.now());
    /**
     * 🔴 **"这一帧不可用" ≠ "目标没了"。**
     *
     * `mc/detect-live.mjs` 的 `null` 有两种含义：① 相机还在动/抓帧失败，这一帧根本不能用；
     * ② 真的没找到目标。原来两者都记成 `loses`，于是"走完一步要 398 ms 才静"这件事
     * 直接把 AI 判成 `target-gone`（连瞎三轮、一次没打）。
     *
     * 现在 ① 走单独的计数：不累加 `loses`、不触发 `onMiss`、只等一小会儿再试。
     */
    if (tgt && tgt.noData) {
      noData += 1;
      if (phases[phases.length - 1] !== 'nodata') phases.push('nodata');
      if (noData > noDataLimit) {
        return { ok: hits > 0, hits, reason: 'no-data', ms: Date.now() - t0, phases };
      }
      await driver.run('wait', { sec: 0.05 }, { timeoutMs: 2000 });
      continue;
    }
    if (!tgt) {
      loses += 1;
      /**
       * **看不见 ≠ 目标没了**。
       *
       * 僵尸会绕到侧后方（实测真值 −53°~−148° 都出现过）。原来连续 3 轮 null 就判
       * `target-gone` 收工 —— 可那 3 轮里 AI 一直朝着同一个方向看，什么都没变。
       *
       * 先给调用方一次"找"的机会（`onMiss`），找完再计数。
       */
      if (onMiss) await onMiss(loses);
      if (loses >= missLimit) {
        // 视觉上分不清"打死了"和"跑掉了"——只报"目标没了"，ok 取决于有没有打到过
        phases.push('target-gone');
        return {
          ok: hits > 0, hits,
          reason: hits > 0 ? 'target-gone' : 'lost-target',
          ms: Date.now() - t0, phases,
        };
      }
      await driver.run('wait', { sec: 0.2 }, { timeoutMs: 5000 });
      continue;
    }
    loses = 0;
    noData = 0;

    if (tgt.rangeM > hitRange) {
      // ① 先看它一眼（节流：截图很慢，转太勤会一直在转头）
      if (Date.now() - lastLook > lookEvery) {
        await driver.run('look', { yaw: tgt.bearingDeg }, { timeoutMs: 5000 });
        lastLook = Date.now();
        phases.push('look');
      }
      // ② 走过去。导航用现有那套（`goto`）；我们只提供"往哪走"，
      //    换成自己的规划器时把这一句换掉即可
      const [x, cy, z] = tgt.centroid;
      // 质心 → 脚位：质心在身体中间，往下 ~0.9 格
      const r = await driver.run('goto', {
        x, y: Math.floor(cy - 0.9), z, dist: Math.max(1.5, tgt.rangeM - 2),
      }, { timeoutMs: 20000 });
      if (!r.ok) {
        phases.push(`goto:${r.reason}`);
        // 走不过去不等于失败（可能是台阶）——再试一轮，但记账
        if (phases.filter((p) => p.startsWith('goto:')).length > 3) {
          return { ok: false, hits, reason: `unreachable:${r.reason}`, ms: Date.now() - t0, phases };
        }
      } else phases.push('approach');
      continue;
    }

    // ③ 够近了就打。挥击本身不依赖视觉（MC 判定只看朝向和距离）
    await driver.run('look', { yaw: tgt.bearingDeg }, { timeoutMs: 5000 });
    const a = await driver.run('attack', { n: attackN }, { timeoutMs: 15000 });
    if (a.ok) { hits += a.hits ?? 0; phases.push('attack'); } else phases.push(`attack:${a.reason}`);
  }
  return { ok: hits > 0, hits, reason: hits > 0 ? undefined : 'timeout', ms: Date.now() - t0, phases };
}

/** 把手里的朝向转到目标方位（最短路径，别绕 359°） */
export function bearingDelta(currentYaw, targetYaw) {
  return wrapDeg(targetYaw - currentYaw);
}
