/**
 * robot/real/actions.mjs — **真机差速底盘**的腿脚。
 *
 * 存在的意义只有一个：证明"同一个规划器，换一份 ActionSet 就变成底盘能走的路"。
 * 重建和规划一行都不用动（§10 的判据）。
 *
 * 和 `grid8` 的差别全在 `spec` 里：
 *
 * | 项 | grid8（轮式/通用） | diffdrive（真机底盘） |
 * |---|---|---|
 * | 上台阶 | 0.62 m（能过门槛、能上矮台） | **0.15 m**（只过门槛，过不了台阶） |
 * | 掉落 | 1.2 m | **0.10 m**（底盘不能跳下去） |
 * | 跳跃 | ❌ | ❌ |
 * | 巡航速度 | 0.6 m/s（保守值） | **0.4 m/s**（实测标定后改这里） |
 *
 * 🔴 判断标准：`trajopen` 上的**路长应该比 grid8 长一点**（更保守 = 绕开台阶），
 * 而且路径里**不能出现"跨 1 格台阶"的边** —— 那说明底盘会卡在那儿。
 */

import { grid8ActionSet } from '../../../packages/plan/plan/actions.mjs';

export const DIFFDRIVE_SPEC = {
  radius: 0.35,
  height: 1.2,
  stepUp: 0.15,      // 实测：过门槛可以，过台阶不行
  maxDrop: 0.10,     // 底盘不下台阶
  jumpUp: 0,
  jumpGap: 0,
  canDig: false,
  canPlace: false,
  speed: 0.4,        // 真机巡航（保守；标定后改这里，A* 的代价不变，只有 costS 变）
};

export const diffDriveActionSet = {
  id: 'diffdrive',
  spec: DIFFDRIVE_SPEC,
  // 邻域规则和 grid8 完全一样，只是 `maxStep`/`maxDrop` 被 spec 收紧
  // （`planPath` 会用 `actions.spec.stepUp` 当默认值）
  neighbors: grid8ActionSet.neighbors,
  costS: grid8ActionSet.costS,
};

/** 名字 → ActionSet（CLI 用） */
export const ACTION_SETS = {
  grid8: grid8ActionSet,
  diffdrive: diffDriveActionSet,
};
