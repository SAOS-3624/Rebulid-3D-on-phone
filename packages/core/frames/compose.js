/**
 * frames/compose.js — **出图只有这一条路**：帧列表 → 装箱 → 拼图 → 参考线 → PNG。
 *
 * 为什么单独一个文件：动作窗口（`pipeline.flushNow`）和待机（`window.idleEvent`）
 * 两处都要出图，但几何/装箱必须**完全相同** —— 两份实现迟早会漂，
 * 到时候"动作图"和"待机图"的格数/比例对不上，模型读图的习惯就废了。
 *
 * 这里**不实现任何几何算法**：档位向量交给 `pack.packTiers`、矩形交给 `pack.toRects`、
 * 画布裁切交给 `sheet.lay`、贴图交给 `sheet.composePacked`。
 * 它只负责三件 see-now 原来没做的事：
 *
 * 1. **丢帧有优先级**：只丢"非强制、非末帧"里分数最低的（方案 §5.1）。
 * 2. **一格都不许裁**（`crop: {0,0}`）—— 裁掉的画面模型永远看不到。
 * 3. **出图后把 `t` / `role` 回填到 `cells`**：overlay 要知道哪一格是末帧。
 */

import { packTiers, toRects } from './pack.js';
import { lay, composePacked } from './sheet.js';
import { encodePng } from './png.js';
import { drawRefLines } from '../overlay.js';

/** 默认箱子代价：实时一次只发一张，必须"往一个箱子里压"（见 see-now pack.js 的注释）。 */
export const BIN_COST = 1000;

/**
 * 这一帧能不能丢。
 *
 * 首帧和末帧**永远不能丢**（方案硬约束 7、§14.10 第 9 条）：
 * 首帧是"做之前"、末帧是"做完之后"，模型判因果全靠这两张。
 * `protect` 让调用方额外标出强制帧（force）。
 */
function droppable(f, i, n) {
  if (f.protect) return false;
  if (i === 0 || i === n - 1) return false;
  return true;
}

/** 在可丢的帧里挑分数最低的。分数是"这一帧比上一帧变了多少"，越低越没信息。 */
function lowestDroppable(list) {
  let best = -1;
  let bestScore = Infinity;
  for (let i = 0; i < list.length; i += 1) {
    if (!droppable(list[i], i, list.length)) continue;
    const s = Number.isFinite(list[i].score) ? list[i].score : 0;
    if (s < bestScore) { bestScore = s; best = i; }
  }
  return best;
}

/**
 * 裁到 `maxCells` 以内。
 * @returns {{list:Array, dropped:number}}
 */
function capTo(list, maxCells) {
  const out = list.slice();
  let dropped = 0;
  let guard = 0;
  while (out.length > maxCells && guard < 256) {
    guard += 1;
    const i = lowestDroppable(out);
    if (i < 0) break;           // 全是强制帧：不丢，宁可超格
    out.splice(i, 1);
    dropped += 1;
  }
  return { list: out, dropped };
}

/**
 * 压到"一箱"。
 *
 * `solve()` 的 DP 允许跨箱，`cells` 会带所有箱的格子、只靠 `bin` 区分；
 * 不过滤就画，第二箱的 y 会从 0 重新开始，直接盖在第一箱上（糊图）。
 * 所以"送进 composePacked 的批次必须单箱"是硬不变量，这里最后再兜一次。
 */
function oneBin(list, opts) {
  const out = list.slice();
  let dropped = 0;
  let guard = 0;
  while (out.length > 1 && guard < 64) {
    guard += 1;
    if (packTiers(out.map((f) => f.tier), opts).bins <= 1) break;
    const i = lowestDroppable(out);
    if (i < 0) break;
    out.splice(i, 1);
    dropped += 1;
  }
  return { list: out, dropped };
}

/**
 * 把一帧贴到某一格之前，先按 cover 缩进格子 —— 由 `composePacked` 内部做。
 * 这里只要保证 `{src, sw, sh}` 的源尺寸是**整帧**尺寸。
 */

/**
 * @param {object} o
 * @param {Array<{t:number, buf:Buffer, score?:number|null, tier:number, role:string, protect?:boolean}>} o.frames
 *        **时间顺序**，至少一帧；`tier` 是 1..8（1 最大）
 * @param {number} o.width   处理分辨率宽（= 源帧宽）
 * @param {number} o.height
 * @param {number} [o.maxCells] 最多几格
 * @param {number} [o.binCost]
 * @param {'rows'|'skyline'} [o.packMode]
 * @param {object|null} [o.overlay] 参考线参数（见 packages/core/overlay.js）；null = 不画
 * @param {'index'|'none'} [o.burn]
 * @param {number} [o.pipe] PNG 压缩级别
 * @returns {{png:Buffer,width:number,height:number,
 *            cells:Array<{px:number,py:number,pw:number,ph:number,t:number,tier:number,role:string}>,
 *            t0:number,t1:number,frames:Array<{t:number,role:string,tier:number}>,dropped:number}}
 */
export function composeSheet({
  frames, width, height, maxCells = 16, binCost = BIN_COST, packMode = 'rows',
  overlay = null, burn = 'index', pipe = 3,
}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new RangeError('composeSheet 至少要一帧');
  }
  const packOpts = { binCost, packMode, crop: { cropX: 0, cropY: 0 } };

  const capped = capTo(frames, maxCells);
  const single = oneBin(capped.list, packOpts);
  const used = single.list;
  let dropped = capped.dropped + single.dropped;

  const p = packTiers(used.map((f) => f.tier), packOpts);
  // 单箱不变量已经保证过；万一还是多箱，只画第一箱（宁可少画也不糊）
  const kept = p.cells.filter((c) => c.bin === 0);
  let list = used;
  if (kept.length < used.length) {
    // 理论上到不了；到了就是丢帧而不是糊图，并且让 dropped 反映出来
    dropped += used.length - kept.length;
    list = used.slice(0, kept.length);
  }
  if (!kept.length) throw new RangeError('composeSheet：装箱结果为空');

  const rects = toRects(kept, { width, height, gutter: 0 });
  const crop = lay(rects, width, height);

  const img = composePacked({
    frames: list.map((f) => ({ src: f.buf, sw: width, sh: height })),
    rects: crop.rects,
    width: crop.width,
    height: crop.height,
    burn,
  });

  const cells = crop.rects.map((r, i) => ({
    px: r.px, py: r.py, pw: r.pw, ph: r.ph,
    t: list[i] ? +Number(list[i].t).toFixed(3) : null,
    tier: list[i] ? list[i].tier : null,
    role: list[i] ? list[i].role : 'cover',
  }));

  // 参考线只叠在**末帧**那一格上：它是"下一步怎么操作"的尺子，不是历史记录。
  if (overlay) {
    let idx = cells.findIndex((c) => c.role === 'last');
    if (idx < 0) idx = cells.length - 1;
    drawRefLines(img.buffer, img.width, img.height, cells[idx], overlay);
  }

  const png = encodePng(img.buffer, img.width, img.height, { level: pipe });

  return {
    png,
    width: img.width,
    height: img.height,
    cells,
    t0: +Number(list[0].t).toFixed(3),
    t1: +Number(list[list.length - 1].t).toFixed(3),
    frames: list.map((f) => ({ t: +Number(f.t).toFixed(3), role: f.role, tier: f.tier })),
    dropped,
  };
}
