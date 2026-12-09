/**
 * perceive/visible-probe.mjs — 每轮决策前问一句：**它眼睛里现在有什么？**
 *
 * 底层是 `apps/mc-now/world/visible.mjs`（视锥 + 射线遮挡，只给视野内的），
 * 这里负责三件工程上的脏活：
 *
 * ## 1. region 文件不是实时的
 *
 * MC 只在**区块卸载**或 `/save-all` 时把改动写进 `.mca`。玩家站着不动时，
 * 刚砍掉的树还留在文件里 —— 会报"树还在"。
 * 所以定期 `save-all`（异步那种，不是 `flush`），并让缓存跟着过期。
 *
 * ## 2. 读盘 0.8 s，不能每轮都读
 *
 * 缓存两层：**玩家挪了 ≥ `refreshM` 米** 或 **超过 `ttlMs`** 才重读。
 * 找树这种慢决策（1~3 s 一轮）完全够用。
 *
 * ## 3. 读不到就说读不到
 *
 * 服务端没开 / RCON 密码不对 / 区块还没生成 —— 一律返回 `{ok:false, reason}`，
 * **绝不让"没读到"变成"视野里什么都没有"**（那会让模型以为前面是空地）。
 */

import { connectRcon, parsePos } from '../rcon.js';
import { loadArea, makeKeep } from '../world/anvil.mjs';
import { visibleBlocks, clusterVisible, describeVisible } from '../world/visible.mjs';

const now = () => Date.now();

/**
 * @param {object} o
 * @param {string} o.regionDir   服务端 `world/region` 目录
 * @param {string} [o.user='ai'] 玩家名（读位置/朝向用）
 * @param {number} [o.port=25575]
 * @param {string} [o.password]
 * @param {number} [o.radius=24]  读多少范围（格）。越大越慢，24 约 0.2~0.3 s
 * @param {number} [o.maxDist=32] 视锥最远看多少米
 * @param {number} [o.fovH=105]
 * @param {number} [o.fovV=72]
 * @param {number} [o.refreshM=8] 玩家挪这么多米就重读
 * @param {number} [o.ttlMs=15000] 缓存最多用这么久
 * @param {number} [o.saveEveryMs=15000] 隔多久让服务端 `save-all` 一次
 * @param {(m:string)=>void} [o.log]
 */
export function createVisibleProbe(o = {}) {
  const {
    regionDir, user = 'ai', port = 25575, password = '',
    radius = 24, maxDist = 32, fovH = 105, fovV = 72,
    refreshM = 8, ttlMs = 15000, saveEveryMs = 15000,
    log = () => {},
  } = o;
  if (!regionDir) throw new Error('createVisibleProbe 要 regionDir');

  let rcon = null;
  let cache = null;          // { blocks, stats, eye, at }
  let lastSaveAt = 0;
  const stats = { queries: 0, reads: 0, failed: 0, msRead: 0, msQuery: 0 };

  async function ensure() {
    if (rcon) return rcon;
    rcon = await connectRcon({ port, password });
    return rcon;
  }

  /** 读位置和朝向（RCON，准；不用 `pose()` 的账本 —— 那个会飘） */
  async function poseOf(rc) {
    const p = parsePos(await rc.cmd(`data get entity ${user} Pos`));
    const rot = await rc.cmd(`data get entity ${user} Rotation`);
    const m = String(rot).match(/\[([-\d.]+)f?,\s*([-\d.]+)f?\]/);
    if (!p) return null;
    return { eye: [p.x, p.y + 1.62, p.z], yaw: m ? Number(m[1]) : 0, pitch: m ? Number(m[2]) : 0 };
  }

  function readWorld(eye) {
    const r = Math.max(radius, maxDist + 4);
    const t0 = now();
    const { blocks, stats: st } = loadArea(regionDir, {
      x0: Math.floor(eye[0] - r), z0: Math.floor(eye[2] - r),
      x1: Math.floor(eye[0] + r), z1: Math.floor(eye[2] + r),
      y0: Math.floor(eye[1] - 24), y1: Math.floor(eye[1] + 24),
      keep: makeKeep({ water: false }),
    });
    stats.reads += 1;
    stats.msRead += now() - t0;
    return { blocks, stats: st };
  }

  /**
   * @returns {Promise<{ok:boolean, line?:string, clusters?:Array, pose?:object,
   *                    reason?:string, cached?:boolean, ms?:number}>}
   */
  async function query() {
    const t0 = now();
    stats.queries += 1;
    let rc;
    try {
      rc = await ensure();
      /**
       * 定期落盘。用 `save-all`（异步排队）不用 `save-all flush` ——
       * 后者要等世界写完，每 15 秒卡一下服务端，没必要。
       */
      if (now() - lastSaveAt > saveEveryMs) {
        lastSaveAt = now();
        await rc.cmd('save-all');
      }
      const pose = await poseOf(rc);
      if (!pose) return { ok: false, reason: 'no_player', detail: `读不到 ${user} 的位置（它进世界了吗？）` };

      const moved = cache ? Math.hypot(
        pose.eye[0] - cache.eye[0], pose.eye[1] - cache.eye[1], pose.eye[2] - cache.eye[2],
      ) : Infinity;
      const stale = !cache || moved >= refreshM || now() - cache.at > ttlMs;

      let blocks = cache?.blocks;
      let cached = true;
      if (stale) {
        try {
          const w = readWorld(pose.eye);
          blocks = w.blocks;
          cache = { blocks, stats: w.stats, eye: pose.eye, at: now() };
          cached = false;
          log(`  👁 读世界 ${w.stats.blocks} 个表面方块（${w.stats.chunks} 区块，${stats.msRead}ms 累计）`);
        } catch (e) {
          /** 读盘失败但还有旧缓存：用它，但**必须标出来** */
          if (!blocks) {
            stats.failed += 1;
            return { ok: false, reason: 'region_read_failed', detail: e?.message ?? String(e) };
          }
          cached = true;
          log(`  ⚠️ 读 region 失败（用旧缓存）：${e?.message ?? e}`);
        }
      }

      const vis = visibleBlocks({
        blocks, eye: pose.eye, yaw: pose.yaw, pitch: pose.pitch, maxDist, fovH, fovV,
      });
      const clusters = clusterVisible(vis, undefined, 1, blocks);
      const line = describeVisible(clusters, { maxItems: 8, maxDist });

      stats.msQuery += now() - t0;
      return { ok: true, line, clusters, pose, visible: vis.length, cached, ms: now() - t0 };
    } catch (e) {
      stats.failed += 1;
      return { ok: false, reason: 'probe_failed', detail: e?.message ?? String(e) };
    }
  }

  return {
    query,
    stats: () => ({ ...stats, avgReadMs: stats.reads ? Math.round(stats.msRead / stats.reads) : 0 }),
    /** 强制下次重读（比如刚挖完，想让世界刷新） */
    invalidate() { cache = null; },
    close() { try { rcon?.close(); } catch { /* 已经断了 */ } rcon = null; },
  };
}
