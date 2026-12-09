/**
 * sheet.js — 把排版结果画成一张 PNG。
 *
 * 只做三件事：分配画布、按格子 cover 缩放、编码 PNG。
 * 格子之间留底色（深灰），不画边框 —— 边框会吃掉本来就少的像素。
 */

import { encodePng } from './rules/png.js';
import { coverIntoAt } from './rules/scale.js';

/** 画布底色。比纯黑好一点：深色场景（矿洞）里的格子边界能看出来。 */
export const BG = [17, 18, 20];

/**
 * @param {{cells:Array, height:number}} plan `layout.js` 的输出
 * @param {object} [opts]
 * @param {number} [opts.width]
 * @param {number} [opts.longEdge]
 * @param {number[]} [opts.background]
 * @param {(rgb:Uint8Array, W:number, H:number, plan:object)=>void} [opts.decorate]
 *   在**编码之前**画辅助线。给的是原始 RGB 画布和排版（能算每一格的像素位置），
 *   这样 HUD 可以只画在"末帧"那一格里，而不是糊在整张图上。
 * @returns {{png:Buffer, width:number, height:number}}
 */
export function composeSheet(plan, opts = {}) {
  const target = Math.max(64, Math.round(opts.width ?? opts.longEdge ?? 1066));
  // 画布宽度固定成 target；高度按排版比例走，奇数也留着（不裁到偶数，避免丢行）
  const W = target;
  const H = Math.max(1, Math.round(plan.height * W));
  const bg = opts.background ?? BG;

  const rgb = new Uint8Array(W * H * 3);
  for (let i = 0; i < W * H; i += 1) {
    rgb[i * 3] = bg[0];
    rgb[i * 3 + 1] = bg[1];
    rgb[i * 3 + 2] = bg[2];
  }

  for (const cell of plan.cells) {
    const f = cell.pick?.frame;
    if (!f?.buf) continue;
    const dx = Math.round(cell.x * W);
    const dy = Math.round(cell.y * W);
    const dw = Math.max(1, Math.min(W - dx, Math.round(cell.w * W)));
    const dh = Math.max(1, Math.min(H - dy, Math.round(cell.h * W)));
    if (dw <= 0 || dh <= 0) continue;
    coverIntoAt(f.buf, f.width, f.height, rgb, W, dx, dy, dw, dh);
  }

  // 辅助线：在编码之前画进同一块画布，不额外跑一遍 PNG 解码/再编码
  if (typeof opts.decorate === 'function') {
    try {
      opts.decorate(rgb, W, H, plan);
    } catch {
      /* 画辅助线失败不许毁掉这张图 */
    }
  }

  return { png: encodePng(rgb, W, H), width: W, height: H };
}

/**
 * 像素坐标的排布（调试 / 画框 / 给前端用）。
 * 归一化坐标乘一次就行，但调用方老是忘了 y 要乘 `W` 而不是 `H` —— 这里替他们乘好。
 */
export function toPixelRects(plan, width) {
  const W = Math.round(width);
  return plan.cells.map((c) => ({
    x: Math.round(c.x * W),
    y: Math.round(c.y * W),
    w: Math.round(c.w * W),
    h: Math.round(c.h * W),
    role: c.pick.role,
    t: c.pick.frame?.t ?? null,
  }));
}
