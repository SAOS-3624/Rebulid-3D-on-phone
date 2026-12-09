/**
 * mc/canDo.mjs — **动作可行性判定器**（不是规划器，是校验器）。
 *
 * 为什么要有它：`mc/actions.mjs` 里那些阈值（跨几格空、几格高差）如果是从
 * pathfinder 源码抄的，就永远是"别人拍的数"。这里用 `prismarine-physics` 逐 tick 跑一遍，
 * 让每条边**算出来**。算不出来的边不该进图。
 *
 * ⚠️ 四条边界（别把它当仿真）：
 * 1. 只模拟玩家物理：没有服务器延迟、没有实体碰撞、没有反作弊回弹；
 * 2. 世界是静态的（挖/放要在外面重建 world 再跑）；
 * 3. 只判"跳跃类"边。`walk`/`stepUp`/`drop` 是 MC 客户端的自动行为，模拟它们没有意义；
 * 4. 结论确定：同一个 world + 同一串控制 = 永远同一个落点，可以进单测。
 */

import { blockWorld, makePlayer, simulate, VERSION } from './fake.mjs';

/** 用方块世界的 `solid()` 造一个物理世界。 */
export function physicsWorldOf(W, version = VERSION) {
  return blockWorld((x, y, z) => W.solid(x, y, z), version);
}

/**
 * 冲刺跳 / 跳上 1 格能不能成。
 *
 * 起跳点没法从格子上精确表述（MC 允许站在离边缘 0.3 格的地方），所以这里扫
 * 一档"起跳时机"，**任何一档成立就算这条边可行** —— 执行器（T4）负责挑那一档。
 *
 * @param {object} W 方块世界
 * @param {number[]} from 起跳格脚位 `[x,y,z]`
 * @param {{kind:'jumpGap'|'jumpUp', dir:number[], gap:number, sprint?:boolean}} action
 * @returns {{ok:boolean, land?:number[], ticks?:number, jumpAt?:number}}
 */
export function canDoJump(W, from, action) {
  const [dx, dz] = action.dir;
  const gap = action.gap ?? 2;
  const sprint = action.sprint ?? gap >= 2;
  const world = physicsWorldOf(W);
  const [x, y, z] = from;

  // 助跑：从起跳格往回退最多 3 格（没有地面就退到有地面为止），沿 +dir 冲过去
  let back = 0;
  for (let k = 3; k >= 1; k--) {
    if (W.standable(x - dx * k, y, z - dz * k)) { back = k; break; }
  }
  const sx = x - dx * back + 0.5;
  const sz = z - dz * back + 0.5;
  /** 从起点沿 dir 的行程（米）。起跳格是 `from`，它的远边在 `back + 0.5` 处。 */
  const along = (p) => (p.entity.position.x - sx) * dx + (p.entity.position.z - sz) * dz;
  const edgeAt = back + 0.5;

  // yaw：MC 里 yaw=0 朝 −z（见 mc/fake.mjs）；朝 +x 是 −π/2
  const yaw = Math.atan2(-dx, -dz);
  const landCell = [x + dx * (gap + 1), z + dz * (gap + 1)];

  // 起跳时机：贴着远边起跳最远；还可以更晚一点（身体半径 0.3，半个身子悬空仍算站着）。
  // 早 0.2 格就掉沟里 —— 这一档容差就是执行器（T4）最难的地方（§1.1）。
  //
  // 🔴 **落点必须离对岸边缘留出安全余量**：实测"4 格空"在身体半悬空（x=10.3）起跳时
  //    能落在 13.9x —— 看着过了，但执行器的起跳点误差就有 ±0.2 格，实际必掉。
  //    所以要 `cleared >= 0.35`，不是"落上就行"。这也正是 `mcNeighbors` 只到 `gap ≤ 3` 的依据。
  const MARGIN = 0.35;
  for (const e of [-0.45, -0.3, -0.15, 0, 0.15, 0.3]) {
    const triggerAt = edgeAt + e;
    const r = simulate({
      world,
      player: makePlayer([sx, y, sz], yaw),
      controls: { forward: true, sprint },
      jumpWhen: (p) => along(p) >= triggerAt,
      maxTicks: 80,
    });
    if (r.fall) continue;
    const lx = Math.floor(r.landX), lz = Math.floor(r.landZ);
    const cleared = dx ? (r.landX - landCell[0]) * dx : (r.landZ - landCell[1]) * dz;
    if (cleared >= MARGIN && W.standable(lx, Math.round(r.landY), lz)) {
      return { ok: true, land: [lx, +r.landY.toFixed(3), lz], ticks: r.airTicks, margin: +cleared.toFixed(2), takeoffM: +triggerAt.toFixed(2) };
    }
  }
  return { ok: false };
}

/**
 * 通用入口（T3 的验收脚本用它逐条核对）。
 * @returns {{ok:boolean, why?:string}}
 */
export function canDo(W, from, action) {
  switch (action.kind) {
    case 'jumpGap':
    case 'jumpUp':
      return canDoJump(W, from, action);
    case 'walk':
    case 'stepUp':
    case 'drop':
      return { ok: true, why: '客户端自动行为，不模拟' };
    case 'dig':
    case 'place':
      return { ok: true, why: '不依赖物理，由执行器带 deadline 试' };
    default:
      return { ok: false, why: `未知动作 ${action.kind}` };
  }
}
