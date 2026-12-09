/**
 * steps/fuse.mjs — **融合**：把观测喂进 TSDF 和三态占据栅格。
 *
 * ## 为什么单独一层
 *
 * 原来 `step1.mjs` 里有 **5 个 `tsdf.integrate` 调用点**（immediate / pending /
 * 两趟草图 / 两趟全量 / 最终），每处参数略有不同 —— 加一个参数要改 5 处，
 * 而且"哪一处漏了"看不出来。现在只有**一个** `feed()`，模式差异全部收进参数。
 *
 * ## 三种模式
 *
 * | 模式 | 怎么融 | 谁用 |
 * |---|---|---|
 * | 边算边融 | `feed()` 一帧一帧走 | 默认（内存不涨） |
 * | 两趟 | `seedPass()` 只用双基线一致的像素建草图 → `fullPass()` 用草图筛全量 | `--twopass 1` |
 *
 * 另外三态栅格 `OccGrid` 和 TSDF **平行**：它吃同一批深度图和遮罩，
 * 但不参与几何，所以放在这里一起喂，省一次遍历。
 */

import { Tsdf } from '../tsdf.js';
import { sgmWeight } from '../depthsrc.mjs';

/**
 * @param {object} o
 * @param {import('../tsdf.js').Tsdf} o.tsdf
 * @param {import('../occupancy.js').OccGrid|null} o.occ
 * @param {object} o.opts CLI 选项
 */
export function makeFuser({ tsdf, occ, opts }) {
  /** 每帧融合耗时（ms），统计用 */
  const times = [];
  const trunc0 = opts.trunc ?? 0.30;
  /** 截断随深度长（`--mugrow`，已证伪，留着是为了别人不用再试） */
  const muOf = opts.mugrow ? ((Z) => {
    const m = trunc0 * Math.pow(Math.max(Z, 1) / 2, opts.mugrow);
    return m > opts.mumax ? opts.mumax : m;
  }) : undefined;

  /** 一条观测 → `integrate` 的参数。**唯一**一处拼装，别在别处再拼一遍。 */
  const fuseOpts = (fd) => ({
    muOf,
    stride: opts.stride,
    weightOf: opts.uniform ? undefined : (fd.baseline > 0 ? sgmWeight(fd.cam.f, fd.baseline) : undefined),
    weightMap: opts.soft ? fd.conf : undefined,
    wInc: opts.soft ? 8 : opts.winc,
    wScale: fd.wScale ?? 1,
    mask: fd.mask, oblique: opts.oblique, obliqueMin: opts.obliqueMin,
  });

  /** 三态栅格用的观测（所有帧都收一份，最后统一喂一遍） */
  const occItems = [];
  let occInfo = null;

  return {
    times,
    occItems,
    get occInfo() { return occInfo; },

    /** 融一帧。`extra` 目前只有 `consistency`（两趟的第二趟）在用。 */
    feed(fd, extra) {
      const t = tsdf.integrate(fd.depth, fd.w, fd.h, fd.cam, { ...fuseOpts(fd), ...extra });
      times.push(t.ms);
      return t;
    },

    /**
     * 两趟的第一趟：只用**双基线一致**的像素（`agree==2`）建一张"草图"。
     *
     * 为什么是它：`consensusDepth` 的判据是长短两个独立估计互相印证，
     * 重复纹理锁错时两个基线很少错到同一个深度上 —— 这是整条链里最干净的一档。
     * 判据是"没有 consensus 就没有草图"，所以调用方必须先确保开了 `--consensus`。
     */
    seedPass(items) {
      const seed = new Tsdf({
        trunc: opts.trunc ?? 0.30, carve: false,
        maxBlocks: opts.maxBlocks, log: () => {},
      });
      let n = 0;
      for (const fd of items) {
        if (!fd.agreeMap) continue;
        const m2 = new Uint8Array(fd.mask.length);
        for (let i = 0; i < m2.length; i++) m2[i] = (fd.mask[i] || fd.agreeMap[i] !== 2) ? 1 : 0;
        const t = seed.integrate(fd.depth, fd.w, fd.h, fd.cam, { ...fuseOpts(fd), mask: m2 });
        times.push(t.ms); n++;
      }
      const prunedFwd = seed.prune(20);
      console.log(`  · 第一趟（只信双基线一致）：融合 ${n} 张，${seed.blocks.size} 块`);
      return { tsdf: seed, info: { frames: n, blocks: seed.blocks.size, prunedFwd } };
    },

    /**
     * 两趟的第二趟：全量 + 一致性门。地图说"这儿不是表面"的观测直接丢。
     */
    fullPass(items, seedTsdf) {
      const mu = opts.trunc ?? 0.30;
      const consFn = (x, y, z) => {
        const s = seedTsdf.sdfWorld(x, y, z);
        if (!Number.isFinite(s)) return true;          // 草图没覆盖到 → 放行
        return Math.abs(s) <= 0.90 * mu;               // 饱和度 = "离任何先验表面都超过 μ"
      };
      for (const fd of items) this.feed(fd, { consistency: consFn });
    },

    /** 三态栅格：所有帧统一喂一遍（和 TSDF 用同一批深度/遮罩，不额外算 SGM）。 */
    occPass() {
      if (!occ) return null;
      for (const fd of occItems) occ.integrate(fd.depth, fd.w, fd.h, fd.cam, { mask: fd.mask });
      occInfo = occ.statsOut();
      return occInfo;
    },
  };
}
