/**
 * steps/mesh.mjs — **几何出口（视觉侧）**：TSDF → 三角网格。
 *
 * 只回答一个问题："**表面建得准不准**"（顶点交给 `steps/eval.mjs` 算距离）。
 *
 * ## 🔴 走行图/规划**不在这里**
 *
 * 2026-12-04 重排：`walkPlan()` 搬去了 `packages/plan/steps/walkplan.mjs`。
 * 原因很硬：**视觉包不许 import 规划包**（依赖单向：规划知道视觉，视觉不知道规划）。
 * 管线 `pipeline.mjs` 想顺便算走行图时，用 `run(scene, opts, { walkPlan })` 把函数**注入**进来。
 */

import { surfaceNets, meshArea } from '../surface.js';

/** TSDF → 网格（顶点 + 四边形）。`area` 是表面积，掉覆盖率时它先塌。 */
export function surface(tsdf, opts = {}) {
  const pruned = tsdf.prune(opts.prune ?? 40);
  const tn = surfaceNets(tsdf);
  return { tn, area: meshArea(tn), pruned };
}
