/**
 * actions/heading.mjs — 朝向的纯算术（没有 IO，能直接单测）。
 *
 * ## 为什么单独一个文件
 *
 * "朝目标走"这件事里唯一容易错的就是**角度**：MC 的 yaw 不是数学课上的极角，
 * 它 0° 朝 +z、90° 朝 **−x**（顺时针，俯视），而且会让 350° 和 −10° 变成"差 40°"这种坑。
 * 这些算式一旦写错，表现是"走过去的方向偏了几十度"——看起来像"模型不会走路"，
 * 其实是代码算错了。所以抽出来，钉死。
 *
 * 实测确认（2026-12-04，盔甲架探针）：
 * ```
 * rotate 0 0  +3 格 → z+3    （yaw 0 = +z）
 * rotate 90 0 +3 格 → x−3    （yaw 90 = −x）
 * ```
 *
 * 于是前向量是 `(-sin θ, cos θ)`，反过来由 `(dx, dz)` 求 θ 就是 `atan2(-dx, dz)`。
 */

/** 把任意角度折到 (-180, 180]，用来算"还差多少度"。 */
export function wrap180(deg) {
  const d = Number(deg);
  if (!Number.isFinite(d)) return 0;
  let v = ((d + 180) % 360 + 360) % 360 - 180;
  if (v === -180) v = 180;
  return v;
}

/**
 * 从 `from` 看向 `to` 的**绝对方位**（MC 的 yaw，度）。
 *
 * @param {{x:number,z:number}} from
 * @param {{x:number,z:number}} to
 * @returns {number} −180~180
 */
export function bearingTo(from, to) {
  const dx = Number(to?.x) - Number(from?.x);
  const dz = Number(to?.z) - Number(from?.z);
  if (!Number.isFinite(dx) || !Number.isFinite(dz)) return 0;
  if (dx === 0 && dz === 0) return 0;
  return wrap180((Math.atan2(-dx, dz) * 180) / Math.PI);
}

/**
 * 从当前朝向转到目标朝向，**还差多少度**（正 = 向右/顺时针）。
 *
 * @param {number} fromYaw 当前（MC 口径）
 * @param {number} toYaw   目标（MC 口径）
 */
export function headingDelta(fromYaw, toYaw) {
  return wrap180(Number(toYaw) - Number(fromYaw));
}

/**
 * 每一步最多转多少度（限速，免得一帧甩 90° 看不出在转身）。
 * @returns {number} 落在 [−maxDeg, maxDeg]
 */
export function stepToward(fromYaw, toYaw, maxDeg) {
  const d = headingDelta(fromYaw, toYaw);
  const lim = Math.max(0.01, Number(maxDeg) || 0);
  return Math.max(-lim, Math.min(lim, d));
}

/** 两点水平距离。 */
export function dist2d(a, b) {
  const dx = Number(b?.x) - Number(a?.x);
  const dz = Number(b?.z) - Number(a?.z);
  return Number.isFinite(dx) && Number.isFinite(dz) ? Math.hypot(dx, dz) : NaN;
}
