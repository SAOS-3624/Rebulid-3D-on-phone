/**
 * mc/sceneplan.mjs — **从重建场景到"我们的脚位路"**：深度帧 → TSDF → 走行图 → 规划 → 脚位。
 *
 * 这条链以前在两处各写了一遍（`tools/mc-plan-precheck.mjs` 和要新增的实跑入口）。
 * 两遍就会漂：改了一处忘了另一处，出现"预检说能走、实跑走不通"。所以收在这里。
 *
 * ⚠️ 它只做"我们自己的那一套"。`mc-plan-precheck` 另外还会跑 MC 合法 A*（pathfinder 代理）
 * 做对照 —— 那是**验收**用的，不属于这条路，留在那个工具里。
 */

import { loadScene } from '../visual/dataset.mjs';
import { Tsdf } from '../visual/tsdf.js';
import { makeFront } from '../visual/steps/front.mjs';
import { buildWalkmap, seedWalkable } from './walkmap.js';
import { planPath, smoothPath, toWaypoints, clearanceField } from './planner.mjs';

/**
 * @param {string} dir 场景目录（`data/<scene>`）
 * @param {object} o
 * @param {string} [o.depth='gt']  深度来源
 * @param {number} [o.res=320]
 * @param {number} [o.cell=0.25]   走行图格边长（米）
 * @param {number} [o.step=0.62]   上一格台阶上限（MC 要给 1.05，底盘 0.62）
 * @param {number} [o.goalFrame=20] 终点取第几个视角（视角很散，首尾常常跨不过去）
 * @param {number[]} [o.goal]      直接给 `[x,z]`，优先于 goalFrame
 * @returns {Promise<{wm:object, our:object|null, ourSmooth:number[][], ourWp:object,
 *                    start:number[], goal:number[], views:object[], opts:object}>}
 */
export async function planFromScene(dir, frontOpts = {}, planOpts = {}) {
  const {
    cell = 0.25, step = 0.62, goalFrame = 20, wClear = 0.8, goal: goalXZ = null,
  } = planOpts;

  const scene = loadScene(dir);
  const views = scene.views();
  // 🔴 `frontOpts` 必须是**完整的 parseOpts 结果**（前端要吃 res/minz/front/python…），
  //    别在这里另造一份精简配置 —— 那样深度结果会变，历史数字全废。
  const front = makeFront(scene, scene, {
    ...frontOpts,
    consensus: frontOpts.depth === 'sgm',
    fill: frontOpts.depth === 'sgm',
  });
  const tsdf = new Tsdf({ trunc: 0.30, carve: true, zMax: frontOpts.zmax ?? 16, maxBlocks: 8000 });
  for await (const ob of front.observations()) {
    tsdf.integrate(ob.depth, ob.w, ob.h, ob.cam, {
      mask: ob.mask, oblique: true, obliqueMin: frontOpts.obliqueMin ?? 0.5, stride: frontOpts.stride ?? 1,
    });
  }
  front.close();

  const wm = buildWalkmap(tsdf, { cell });
  seedWalkable(wm, views.map((v) => ({ x: v.a.pos[0], y: v.a.pos[1], z: v.a.pos[2] })), { maxStepUp: step });

  const s0 = views[0].a.pos;
  const gsrc = views[Math.min(goalFrame, views.length - 1)];
  const goal = goalXZ ?? [gsrc.a.pos[0], gsrc.a.pos[2]];
  const our = planPath(wm, [s0[0], s0[2]], goal, {
    wClear, clear: clearanceField(wm), maxStepUp: step,
  });

  const ourSmooth = our ? smoothPath(wm, our.path, { step: 0.25 }) : [];
  const ourWp = our ? toWaypoints(ourSmooth) : { points: [], length: 0, steps: 0 };
  return { wm, our, ourSmooth, ourWp, start: [s0[0], s0[1], s0[2]], goal, views };
}
