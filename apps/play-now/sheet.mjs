/**
 * apps/play-now/sheet.mjs — 把**刚才几步**拼成一张"过程图"给模型看。
 *
 * ## 为什么过程图里不含"现在"那一帧
 *
 * 送模型的是**两张图**：
 *
 * ```
 * 第 1 张  过程图：第 n-4 … 第 n-1 步（按时间从左到右，一行最多 4 格）
 * 第 2 张  现在：第 n 步，**原尺寸**，不缩
 * ```
 *
 * 早先的版本把"现在"也排进过程图（用 see-now 的「末帧优先」档位给它通栏）。
 * 但既然现在这帧本来就单独发原图，再在拼图里放一份就是**重复投喂**：
 * 白花 token，还让过程格被迫压小。
 *
 * ⇒ 分工定死：**过程看拼图，细节看原图。** 两张图各司其职，谁也不重复谁。
 *
 * ## 为什么单帧不够
 *
 * 单帧答不了"我刚才那一手有没有效果"。实测就是这样失败的：撞墙之后连着做同一个动作。
 * 拼上刚才几帧，它自己会说"连续前进 3 次画面几乎没变，可能被台阶卡住"。
 * 而且过程图**本身就是过程记录**：每一步存一张，事后能回看。
 */

import { composeSheet } from '../../packages/core/sheet.js';

/** 一行最多几格：4 个已经 1/4 宽，再多就认不出画面了（和 see-now 的约定一致） */
const MAX_PER_ROW = 4;
/** 格子间距（以画布宽度为 1） */
const GUTTER = 0.006;

const chunks = (arr, n) => {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};

/**
 * @param {Array<{buf:Uint8Array,width:number,height:number}>} frames **只放"之前"的帧**，旧→新
 * @param {object} [o]
 * @param {number} [o.width=1066] 画布宽度
 * @param {number} [o.maxPerRow=4]
 * @returns {{png:Buffer, width:number, height:number, cells:number, rows:number, layout:object}}
 */
export function buildSheet(frames, o = {}) {
  const list = (frames ?? []).filter((f) => f?.buf && f.width > 0);
  if (!list.length) throw new Error('buildSheet：没有可用的帧（"现在"那一帧不走这里）');

  const W = Math.max(320, Math.round(o.width ?? 1066));
  const perRow = Math.max(1, Math.min(MAX_PER_ROW, Number(o.maxPerRow) || MAX_PER_ROW));

  /** 格子高度按第一帧的宽高比算；坐标系是"画布宽度 = 1"，所以 y 也按宽度归一化 */
  const f0 = list[0];
  const ar = f0.width > 0 && f0.height > 0 ? f0.height / f0.width : 9 / 16;

  const plan = { height: 0, cells: [] };
  const rows = chunks(list, perRow);
  let y = 0;

  for (const row of rows) {
    const n = row.length;
    const cw = (1 - GUTTER * (n - 1)) / n;
    const ch = cw * ar;
    row.forEach((f, i) => {
      plan.cells.push({
        x: i * (cw + GUTTER),
        y,
        w: cw,
        h: ch,
        pick: { frame: f, role: 'past' },
      });
    });
    y += ch + GUTTER;
  }
  plan.height = Math.max(0, y - GUTTER);   // 最后一行下面不要多一条缝

  const { png, width, height } = composeSheet(plan, { width: W });
  return { png, width, height, cells: list.length, rows: rows.length, layout: plan };
}

/** 拼图 → data URL（给多模态消息用） */
export function sheetToDataUrl(sheet) {
  return `data:image/png;base64,${Buffer.from(sheet.png).toString('base64')}`;
}
