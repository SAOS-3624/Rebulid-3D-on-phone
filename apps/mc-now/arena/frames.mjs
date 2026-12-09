/**
 * mc/frames.mjs — 把**真帧**（PNG + 位姿）包装成 `depthsrc` 认识的那个 `scene`。
 *
 * ## 为什么需要这一层
 *
 * `depthsrc.sgmDepth(scene, view)` 要的 `scene` 只有三样东西：
 * `w` / `h` / `f` 和 `gray(id)`。合成数据集里它们来自 `meta.json` + `gray/*.u8.z`；
 * 真帧里来自 **一张 PNG + 一次位姿查询**。中间差的就是这个适配器。
 *
 * ## 两个单位坑（都要命，写死在这）
 *
 * 1. **`f` 是像素焦距，要用垂直 FOV 算**：`f = (h/2) / tan(vfov/2)`。
 *    MC 的 `fov` 设置就是**垂直** FOV（默认 70）。640×360 下 f = 257.07 ——
 *    和合成数据集的 `meta.f` 一模一样，所以 `SIDE=1.0` / `minZ` / `dmax` 全部照搬，
 *    不用重标。
 * 2. **yaw 是度**。RCON `/data get entity Rotation` 给度；mineflayer 的
 *    `entity.yaw` 是**弧度**。混了以后基线符号会翻，`depthsrc` 里"哪台是左相机"
 *    就判反了 —— 深度图整张是错的但看不出错。弧度请先过 `degFromRad()`。
 *
 * ## 位姿从哪来（运行时）
 *
 * 交接里写死了：**RCon 给的是精确值，必须弄脏**（Δyaw 1° → 8 m 外偏 0.74 格）。
 * 脏化不在这里做（这是纯几何适配层），在 `mc/pose.mjs` 里。
 */

import { decodePNG, lumaOf, grayFromPNG } from '../../../packages/visual/pngread.mjs';

/** 弧度 → 度（mineflayer → RCON 口径） */
export const degFromRad = (r) => (r * 180) / Math.PI;

/** 度 → 弧度 */
export const radFromDeg = (d) => (d * Math.PI) / 180;

/**
 * 垂直 FOV → 像素焦距。
 *
 * @param {number} vfovDeg MC 的 fov 设置（度）。**注意**：1.21 的 `options.txt` 里
 *   `fov:0.0` 是**偏移量**，0.0 就是默认 70°，不是 FOV=0（旧坑）。
 * @param {number} h 图像高度（像素）
 */
export function focalFromVfov(vfovDeg, h) {
  return (h / 2) / Math.tan(radFromDeg(vfovDeg) / 2);
}

/**
 * 帧描述：
 * ```
 * { id, pos: [x,y,z], yaw, pitch, offset?, png? , gray? }
 * ```
 * - `pos` 用 RCON 口径（米，MC 坐标）
 * - `yaw/pitch` 用**度**
 * - `offset` 是"相对基准帧走了多远"（合成集里是 0 / 1 / 0.31），真帧里可不填
 *
 * @param {Array<object>} frames 至少 2 帧，其中一帧是基准
 * @param {{vfov?:number, f?:number}} [opts] 给了 `f` 就不按 FOV 算
 */
export function sceneFromFrames(frames, opts = {}) {
  if (!Array.isArray(frames) || frames.length < 2) throw new Error('至少要两帧');

  const byId = new Map();
  let w = 0, h = 0;
  for (const fr of frames) {
    if (!fr.id) throw new Error('每帧都要 id');
    if (!Array.isArray(fr.pos) || fr.pos.length !== 3) throw new Error(`${fr.id} 缺 pos`);
    if (!Number.isFinite(fr.yaw)) throw new Error(`${fr.id} 缺 yaw（度）`);

    let gray = fr.gray ?? null;
    let fw = w, fh = h;
    if (!gray) {
      if (!fr.png) throw new Error(`${fr.id} 既没有 png 也没有 gray`);
      const img = fr.decoded ?? decodePNG(fr.png);
      fw = img.w; fh = img.h;
      gray = fr.decodedGray ?? lumaOf(img);
    }
    if (!w) { w = fw; h = fh; }
    if (fw !== w || fh !== h) throw new Error(`${fr.id} 尺寸 ${fw}×${fh} 和第一帧 ${w}×${h} 不一致`);
    if (gray.length !== w * h) throw new Error(`${fr.id} 灰度长 ${gray.length} ≠ ${w * h}`);

    byId.set(fr.id, {
      id: fr.id,
      pos: fr.pos,
      yaw: fr.yaw,
      pitch: fr.pitch ?? 0,
      offset: fr.offset ?? 0,
      gray,
    });
  }

  const f = opts.f ?? focalFromVfov(opts.vfov ?? 70, h);

  return {
    w, h, f,
    cx: w / 2 - 0.5, cy: h / 2 - 0.5,
    source: 'frames',
    frames: [...byId.values()].map(({ id, pos, yaw, pitch, offset }) => ({ id, pos, yaw, pitch, offset })),
    frame: (id) => byId.get(id),
    gray(id) {
      const fr = byId.get(id);
      if (!fr) throw new Error(`没有这帧：${id}`);
      return fr.gray;
    },
    /**
     * 组一个 `sgmDepth` 认识的 view：`{ view, a, b, c }`。
     * `a` 是基准（不一定是左相机 —— 左右由实际横向位移的符号判，见 `depthsrc` 文件头）。
     */
    view(aId, bId, extra = {}) {
      const a = byId.get(aId), b = byId.get(bId);
      if (!a || !b) throw new Error(`view 缺帧：${!a ? aId : bId}`);
      return { view: extra.name ?? `${aId}-${bId}`, a, b, c: extra.c ? byId.get(extra.c) : undefined };
    },
  };
}

export { grayFromPNG };
