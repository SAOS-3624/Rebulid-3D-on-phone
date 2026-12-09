/**
 * steps/eval.mjs — **验收**：精度 / 覆盖率 / 三态占位 / 位姿对齐。
 *
 * 🔴 这一层是**验收**，不是产品。它做的事（363 万采样点、O(帧×点) 的可见性判定、
 * GT 距离查询）在真机上一样都不会跑。所以 `--eval 0` 可以整层跳过 ——
 * 跑消融表时这是最省的一刀（natopen 373 上约 4 s / 一次）。
 *
 * ## 两个口径上的讲究（不写下来一定会算错）
 *
 * 1. **覆盖率的分母是"看得见的表面"，不是"整个世界的表面"。**
 *    柜子背面、地被底下那些从 20 个视角根本看不见的东西永远重建不出来，
 *    拿它们当分母只会得到一条永远达不标的线。
 * 2. **"看得见"用 GT 深度图判**（投影过去深度对得上），不用射线求交 ——
 *    后者会把"被自身背面挡住的面"算成可见。
 *
 * ## 位姿脏化时的第二个精度数
 *
 * 位姿一脏，地图整体会相对真值被**转/移/缩放**。那部分不是几何错误，是坐标系
 * 没对齐 —— 真实的机器人靠回环/重定位把它消掉。所以再报一个"先用轨迹拟合
 * yaw+尺度+平移，再用它搬一遍顶点"的精度，两个数一起看才能分清
 * "世界歪了"和"几何糊了"。
 */

import { accuracy, visibleSamples, coverage, occupancyScore } from '../measure.mjs';
import { fitAlign2D } from '../pose.mjs';

/**
 * @param {object} o
 * @param {object} o.scene   干净位姿的 scene（评测一律用它，见下）
 * @param {object} o.views   `pipe.views()` 的结果（位姿脏化后就是它）
 * @param {object} o.tn      `surface()` 的网格
 * @param {import('../tsdf.js').Tsdf} o.tsdf
 * @param {import('../occupancy.js').OccGrid|null} o.occ
 * @param {object[]} o.occItems 三态栅格用过的观测（取相机位置做分档 + 圈定评估范围）
 * @param {boolean} o.dirty  位姿是否脏化
 * @param {object} o.opts
 */
export function evaluate({ scene, views, tn, tsdf, occ, occItems, dirty, opts }) {
  const out = {};

  out.acc = accuracy(tn, scene.gt);

  // ── 对齐后的精度（只有脏位姿才有意义）
  out.accAligned = null;
  out.alignInfo = null;
  if (dirty) {
    const est = [], tru = [];
    for (const v of views) {
      const t = scene.frame(v.a.id);
      if (!t) continue;
      est.push({ pos: v.a.pos, yaw: v.a.yaw });
      tru.push({ pos: t.pos, yaw: t.yaw });
    }
    if (est.length >= 3) {
      const T = fitAlign2D(est, tru);
      const d = new Float32Array(tn.nv);
      let s = 0, b5 = 0, gh = 0;
      for (let i = 0; i < tn.nv; i++) {
        const q = T.apply([tn.pos[i * 3], tn.pos[i * 3 + 1], tn.pos[i * 3 + 2]]);
        const r = scene.gt.distance(q[0], q[1], q[2]);
        d[i] = r.d; s += r.d;
        if (r.d > 0.05) b5++;
        if (r.d > 0.10 && q[1] > 0.25) gh++;
      }
      const so = Float32Array.from(d).sort();
      out.accAligned = {
        med: so[tn.nv >> 1] ?? NaN, p90: so[Math.floor(tn.nv * 0.9)] ?? NaN,
        mean: s / tn.nv, bad5: b5, ghost: gh,
      };
      out.alignInfo = { scale: +T.scale.toFixed(5), yawDeg: +T.yawDeg.toFixed(3), trajRms: +T.rms.toFixed(4) };
    }
  }

  // 采样步长：合成集/自建房间用 8 cm（表面干净、面积小）。
  // 自然地形有 8 万个表面方块，8 cm 会生成 2600 万个采样点 —— 数据集可以用
  // `meta.gtStep` 指定更粗的步长（默认写 0.3 m，覆盖率口径仍然一致，只是分辨率粗）。
  const stepSample = opts.sampleStep ?? (scene.meta?.gtStep ?? 0.08);
  out.samples = scene.gt.surfaceSamples(stepSample);
  out.visInfo = visibleSamples(scene, out.samples, { maxZ: opts.zmax });
  out.cov = coverage(tsdf, out.samples, out.visInfo);

  out.occScore = occ
    ? occupancyScore(occ, scene.gt, { step: 1, views: occItems.map((f) => ({ pos: f.cam.pos })) })
    : null;

  return out;
}
