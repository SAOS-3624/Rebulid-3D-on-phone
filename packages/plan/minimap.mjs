/**
 * minimap.mjs — 把 2.5D 走行图渲染成**给"看不见、算不准、会幻觉"的东西看的地图**。
 *
 * 交接：`docs/交接-小地图点选寻路-20261204.md`。这一层只做三件事：
 * **画得能读 · 点得准 · 走出去**。寻路不在这里（`planner.mjs::planPath`），
 * 走路也不在这里（`apps/robot/exec.mjs`）。
 *
 * ## 🔴 和 `walkmap.js::walkmapImage` 的区别（那一版为什么不能给模型看）
 *
 * | | `walkmapImage` | 这里 |
 * |---|---|---|
 * | 高度 | **连续渐变**（蓝→绿→黄） | **5 档离散 + 亮度递增 + 等高线** |
 * | 没观测 | 和"墙"一样是深色 | **斜纹**（必须一眼看出"这儿没数据"） |
 * | 图例 | 无 | 色条 + 数字 + 比例尺（模型对颜色没有先验） |
 * | 自己 | 一个点 | 箭头 + 视野锥 + 高度 + 所在标号 |
 * | 坐标 | 无 | 标号块 `A1..H8`（模型报符号，不报像素） |
 *
 * ## 三条决定（都是踩过的）
 *
 * 1. **"没观测"必须画得像"没观测"**。视觉重建最危险的错误是把空洞当成空地 ——
 *    模型会理直气壮地往那儿走。所以它用斜纹，**既不是空地色，也不是墙色**。
 * 2. **配色一个判据色都不许用**（绿 / 蓝 / 纯白）。fps-demo 原型踩过：小地图里一个
 *    绿点让"开关按下"的判据直接误判。`PALETTE` 里每个颜色都有注释说明为什么安全，
 *    `test/minimap.test.mjs` 会**逐像素**验这件事。
 * 3. **定点用地标块，不用像素**。模型报像素坐标实测差 4~5°，报 `"D7"` 只需要它
 *    把一格里的一坨颜色归到 8×8 的格子里 —— 差半个块也能吸附回来。
 *
 * ## 朝向与坐标（写死在文件头，别再各写一套）
 *
 * ```
 * 世界 → 格：col = (x − x0)/cell，row = (z − z0)/cell   （与 planner 建路一致）
 * 图上：上 = −Z（北），右 = +X（东）                       → 画罗盘
 * 朝向：yaw 0 = +Z，yaw 90 = −X                        → dir = (−sin yaw, cos yaw)
 * ```
 * 这套 yaw 口径来自 `planner.mjs::toWaypoints`（`atan2(-dx, dz)`），**不要**在这里
 * 换成图形学那套 `atan2(dz, dx)` —— 两个箭头会差 90°。
 */

import { planPath, toWaypoints } from './planner.mjs';
import { cellOf } from './walkmap.js';

// ────────────────────────────────────────────────────────── 调色板（每色一条理由）
/**
 * 🔴 判据色禁令：绿（`g>90 && g>1.8r && g>1.8b`）、蓝（`b>120 && b>1.6r && b>1.4g`）、
 * 纯白（`r,g,b > 200`）**一个都不许出现在这张图里**。`test/minimap.test.mjs` 逐像素扫。
 *
 * 三个"层"分开：
 *   底（可走性）：琥珀色阶（暖色，避开绿蓝） / 中性灰（实心） / 紫灰斜纹（没数据）
 *   中（高度）  ：琥珀 5 档，**亮度单调递增**（模型对明暗比色相敏感得多）
 *   上（标注）  ：品红=自己 · 红=目标 · 橙=路线 · 青=检测物
 */
export const PALETTE = Object.freeze({
  bg: [10, 10, 12],
  /** 画布边框 / 分隔线 */
  frame: [70, 66, 74],

  /**
   * 没观测：紫灰底 + 亮紫斜纹。
   * 🔴 第一版是 (26,22,32) + (96,84,124)，**平均色和"站不下"的深灰只差 14**
   *    —— 单测当场报"三态看不出区别"。拉开色彩的办法不是加亮，是**换色相**（紫）。
   */
  noData: [44, 36, 60],
  noDataStripe: [108, 88, 152],

  /** 不可走（实心/净空不够）：中性冷灰，**平的**（和斜纹形成对比） */
  solid: [58, 56, 62],
  /** 可走区边界描边，让"哪块能站"一眼看得出 */
  edge: [22, 18, 24],

  /** 高度 5 档：低=暗、高=亮（亮度单调） */
  levels: [
    [86, 58, 28],
    [124, 86, 34],
    [162, 116, 40],
    [200, 150, 46],
    [240, 192, 64],
  ],
  /** 等高线（档位交界） */
  contour: [46, 28, 12],

  /** 标号块线 + 轴标签 */
  grid: [74, 70, 80],
  text: [196, 190, 176],
  textDim: [150, 142, 128],

  /** 上：标注 */
  self: [255, 60, 220],
  cone: [255, 60, 220],
  goal: [235, 40, 36],
  path: [255, 140, 20],
  det: [0, 220, 220],
  trail: [170, 158, 190],
  /** 文字底衬（压在图上时保证可读） */
  plate: [14, 12, 16],
});

/** 高度分几档（交接 §2.1：离散 5 档，不是连续渐变） */
export const LEVELS = 5;

export const MINIMAP_DEFAULTS = Object.freeze({
  /** 地图区目标长边像素（越大越好读，模型读小字很吃力） */
  targetPx: 560,
  maxScale: 8,
  /** 每边最多几个标号块（交接：列 A..H、行 1..8） */
  labels: 8,
  /** 视野锥（交接 P0）：张角 = 真实 FOV，长度 = 能看清的距离 */
  fovDeg: 66,
  rangeM: 5,
  legend: true,
  grid: true,
  compass: true,
  /** 每块四角也印上标号（模型不必去轴上对齐，能直接把"我旁边这格"读出来） */
  blockLabels: true,
});

// ────────────────────────────────────────────────────────── 5×7 点阵字
/**
 * 为什么自己带一套字：零依赖（四包铁律），而且只要够画标号/图例。
 * 每个字形 7 行 × 5 列，'1' = 亮。
 */
const FONT = {
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11111', '00010', '00100', '00010', '00001', '10001', '01110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '00010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  '/': ['00001', '00001', '00010', '00100', '01000', '10000', '10000'],
  ':': ['00000', '01100', '01100', '00000', '01100', '01100', '00000'],
  '°': ['01100', '10010', '10010', '01100', '00000', '00000', '00000'],
  '#': ['01010', '01010', '11111', '01010', '11111', '01010', '01010'],
  '(': ['00010', '00100', '01000', '01000', '01000', '00100', '00010'],
  ')': ['01000', '00100', '00010', '00010', '00010', '00100', '01000'],
  '?': ['01110', '10001', '00001', '00110', '00100', '00000', '00100'],
};

const GW = 6;          // 字宽（5 + 1 间隔）
const GH = 7;

/** 文本像素宽度（给"右对齐 / 居中"用） */
export function textWidth(text, scale = 1) {
  return String(text).length * GW * scale - scale;
}

function drawText(img, x, y, text, o = {}) {
  const color = o.color ?? PALETTE.text;
  const s = o.scale ?? 1;
  const str = String(text).toUpperCase();
  const tw = textWidth(str, s), th = GH * s;
  let px = x;
  if (o.align === 'center') px = x - (tw >> 1);
  else if (o.align === 'right') px = x - tw;
  if (o.bg) fillRect(img, px - s, y - s, tw + 2 * s, th + 2 * s, o.bg);
  for (let i = 0; i < str.length; i++) {
    const g = FONT[str[i]] ?? FONT['?'];
    for (let r = 0; r < GH; r++) {
      const row = g[r];
      for (let c = 0; c < 5; c++) {
        if (row[c] !== '1') continue;
        for (let dy = 0; dy < s; dy++) {
          for (let dx = 0; dx < s; dx++) {
            setPx(img, px + c * s + dx, y + r * s + dy, color);
          }
        }
      }
    }
    px += GW * s;
  }
}

// ────────────────────────────────────────────────────────── 画布原语
function setPx(img, x, y, c) {
  if (x < 0 || y < 0 || x >= img.w || y >= img.h) return;
  const i = (y * img.w + x) * 3;
  img.rgb[i] = c[0]; img.rgb[i + 1] = c[1]; img.rgb[i + 2] = c[2];
}

function blendPx(img, x, y, c, a) {
  if (x < 0 || y < 0 || x >= img.w || y >= img.h) return;
  const i = (y * img.w + x) * 3;
  img.rgb[i] = Math.round(img.rgb[i] + (c[0] - img.rgb[i]) * a);
  img.rgb[i + 1] = Math.round(img.rgb[i + 1] + (c[1] - img.rgb[i + 1]) * a);
  img.rgb[i + 2] = Math.round(img.rgb[i + 2] + (c[2] - img.rgb[i + 2]) * a);
}

function fillRect(img, x, y, w, h, c) {
  for (let j = Math.max(0, y); j < Math.min(img.h, y + h); j++) {
    for (let i = Math.max(0, x); i < Math.min(img.w, x + w); i++) setPx(img, i, j, c);
  }
}

function hLine(img, x0, x1, y, c) {
  for (let x = Math.max(0, x0); x <= Math.min(img.w - 1, x1); x++) setPx(img, x, y, c);
}

function vLine(img, x, y0, y1, c) {
  for (let y = Math.max(0, y0); y <= Math.min(img.h - 1, y1); y++) setPx(img, x, y, c);
}

/** Bresenham；`dash` = [亮, 灭]（像素） */
function drawLine(img, x0, y0, x1, y1, c, o = {}) {
  const dash = o.dash ?? null;
  const thick = o.thick ?? 1;
  let ax = Math.round(x0), ay = Math.round(y0);
  const bx = Math.round(x1), by = Math.round(y1);
  const dx = Math.abs(bx - ax), dy = -Math.abs(by - ay);
  const sx = ax < bx ? 1 : -1, sy = ay < by ? 1 : -1;
  let err = dx + dy, k = 0;
  for (let guard = 0; guard < 100000; guard++) {
    const on = !dash || (k % (dash[0] + dash[1])) < dash[0];
    if (on) {
      for (let i = 0; i < thick; i++) {
        for (let j = 0; j < thick; j++) {
          if (o.alpha !== undefined) blendPx(img, ax + i, ay + j, c, o.alpha);
          else setPx(img, ax + i, ay + j, c);
        }
      }
    }
    if (ax === bx && ay === by) break;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; ax += sx; }
    if (e2 <= dx) { err += dx; ay += sy; }
    k++;
  }
}

function ring(img, cx, cy, r, c, o = {}) {
  const steps = Math.max(8, Math.round(r * 8));
  for (let i = 0; i < steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    const x = Math.round(cx + Math.cos(a) * r), y = Math.round(cy + Math.sin(a) * r);
    if (o.alpha !== undefined) blendPx(img, x, y, c, o.alpha);
    else setPx(img, x, y, c);
  }
}

function disc(img, cx, cy, r, c) {
  for (let y = -r; y <= r; y++) {
    for (let x = -r; x <= r; x++) if (x * x + y * y <= r * r) setPx(img, cx + x, cy + y, c);
  }
}

// ────────────────────────────────────────────────────────── 视图（世界 ↔ 像素 ↔ 标号）
/**
 * 建一份"坐标系描述"。**所有换算都从这里出**，别在渲染函数里各写一遍 ——
 * 之前踩过：地图用一个 x0、规划用另一个，路画出来偏半格。
 *
 * @param {object} wm 走行图
 * @param {object} [o] 见 `MINIMAP_DEFAULTS`
 */
export function makeView(wm, o = {}) {
  const O = { ...MINIMAP_DEFAULTS, ...o };
  const nx = wm.nx, nz = wm.nz;
  const span = Math.max(nx, nz);
  const scale = Math.max(1, Math.min(O.maxScale, Math.round(O.targetPx / span) || 1));
  const labels = Math.max(1, Math.min(26, O.labels));
  /** 标号块的边长（格）。列/行**共用**这个值 ⇒ 一块是个正方形 */
  const labelStep = Math.max(1, Math.ceil(span / labels));
  const cols = Math.ceil(nx / labelStep);
  const rows = Math.ceil(nz / labelStep);
  const mapW = nx * scale, mapH = nz * scale;
  /**
   * 上留 46 px：一行罗盘（2..17）+ 一行列标号（30..44）。
   * 之前留 30，罗盘的 "N" 和最后一列的字母叠在一起了。
   */
  const padL = 34, padT = 46, padR = 12;
  const legendH = O.legend ? 76 : 0;
  const padB = 12 + legendH;
  const w = mapW + padL + padR, h = mapH + padT + padB;
  const cell = wm.cell;

  const view = {
    wm, scale, labelStep, cols, rows, w, h,
    x0: padL, y0: padT, mapW, mapH, legendH,
    /** 每米多少像素（画比例尺、锥长、标记尺寸都用它） */
    pxPerM: scale / cell,
    /** 世界 → 像素（格中心落在像素块中心） */
    toPx(x, z) {
      return [
        padL + ((x - wm.x0) / cell + 0.5) * scale,
        padT + ((z - wm.z0) / cell + 0.5) * scale,
      ];
    },
    /** 像素 → 格下标（可能越界，调用方自己判） */
    cellAt(px, py) {
      return [Math.floor((px - padL) / scale), Math.floor((py - padT) / scale)];
    },
    /** 格下标 → 世界坐标（格中心） */
    worldOf(col, row) { return [wm.x0 + col * cell, wm.z0 + row * cell]; },
    /** 格 → 标号（"D7"） */
    labelOf(col, row) { return cellLabel(col, row, labelStep); },
    /** 世界点 → 标号 */
    labelAt(x, z) {
      const c = cellOf(wm, x, z);
      if (c < 0) return null;
      return cellLabel(c % nx, (c / nx) | 0, labelStep);
    },
    /** 标号 → 它覆盖的格范围（含端点） */
    blockOf(label) { return blockRect(label, labelStep, cols, rows, nx, nz); },
  };
  return view;
}

/** 第几列字母，0→A */
export function letterOf(i) { return i >= 0 && i < 26 ? String.fromCharCode(65 + i) : '?'; }

/** 格 → 标号：`cellLabel(4, 7, step=38)` → `"A1"` */
export function cellLabel(col, row, step = 1) {
  return `${letterOf(Math.floor(col / step))}${Math.floor(row / step) + 1}`;
}

/**
 * 标号 → 格范围。
 * @returns {{c0:number,r0:number,c1:number,r1:number,i:number,j:number}|null}
 *   `i/j` 是块的列/行序号（0 起）；超出地图返回 null
 */
export function blockRect(label, step, cols, rows, nx, nz) {
  const m = /^([A-Z])\s*([0-9]{1,2})$/i.exec(String(label).trim());
  if (!m) return null;
  const i = m[1].toUpperCase().charCodeAt(0) - 65;
  const j = Number(m[2]) - 1;
  if (i < 0 || i >= cols || j < 0 || j >= rows) return null;
  return {
    i, j,
    c0: i * step, r0: j * step,
    c1: Math.min(nx - 1, (i + 1) * step - 1),
    r1: Math.min(nz - 1, (j + 1) * step - 1),
  };
}

/**
 * 标号 → **能站的那一格**（交接 §1.3 的坑：地标指"能站的那一格"，不是"东西在的地方"）。
 *
 * 先在块内找离块中心最近的可走格；块内没有（整块是墙/没数据）就往外扩到
 * 1.5 倍块半径 —— 但**必须报 `moved`**，让上层知道"你想去的地方站不住，我挪了"。
 *
 * ## 🔴 `o.y`：多层世界必须说清"要哪一层"
 *
 * MC 里**墙顶也算能站**（跳上去确实站得住）。`mcroom5` 那种单层房间无所谓，
 * 但在 MC 考场里，标号块的几何中心常常落在墙顶上 —— 于是"去 G1"被解释成
 * "去那堵墙的顶上"，规划器按 0.15 m 台阶上限判不通，报"走不到"。
 * 实测就是这么错的一次（`drivers/mineflayer/minimap-live.mjs`）。
 * 给了 `o.y` 就先只找"同层（±1 m）"的格，找不到才放宽。
 *
 * @param {object} [o]
 * @param {number} [o.y] 想站的层高（世界坐标）。多层场景**必须给**。
 * @returns {{ok:boolean, x:number, z:number, col:number, row:number,
 *            label:string, moved:number, level?:number, why?:string}}
 */
export function standCellFor(wm, view, label, o = {}) {
  const b = view.blockOf(label);
  if (!b) return { ok: false, why: `没有这个标号：${label}（列 A..${letterOf(view.cols - 1)}，行 1..${view.rows}）` };
  const ccx = (b.c0 + b.c1) / 2, ccy = (b.r0 + b.r1) / 2;
  const maxR = Math.ceil(view.labelStep * 1.5);
  const pref = Number.isFinite(o.y) ? o.y : null;

  const search = (levelLimit) => {
    for (let r = 0; r <= maxR; r++) {
      for (let dz = -r; dz <= r; dz++) {
        for (let dx = -r; dx <= r; dx++) {
          if (r > 0 && Math.abs(dx) !== r && Math.abs(dz) !== r) continue;
          const col = Math.round(ccx + dx), row = Math.round(ccy + dz);
          if (col < 0 || row < 0 || col >= wm.nx || row >= wm.nz) continue;
          const i = row * wm.nx + col;
          if (!wm.walk[i]) continue;
          if (levelLimit !== null && Math.abs(wm.floor[i] - pref) > levelLimit) continue;
          // 块内优先：块外找到的，要求"离块不超过半个块"
          if (r > 0) {
            const inside = col >= b.c0 && col <= b.c1 && row >= b.r0 && row <= b.r1;
            if (!inside && r <= view.labelStep * 0.5) continue;
          }
          const [x, z] = view.worldOf(col, row);
          return {
            ok: true, x, z, col, row, label: cellLabel(col, row, view.labelStep),
            level: wm.floor[i],
            // 用**米**报偏移：日志里 "偏 5.32 格" 会被读成 5 米，实际才 0.53 m
            moved: +(Math.hypot(col - ccx, row - ccy) * wm.cell).toFixed(2),
          };
        }
      }
    }
    return null;
  };

  const same = pref === null ? null : search(1.0);
  const hit = same ?? search(null);
  if (hit) return hit;
  return { ok: false, why: `标号 ${label} 周围 ${maxR} 格里没有能站的地方（可能是没观测）` };
}

/**
 * **点选 → 寻路**（交接 S4）：标号 → 能站的格 → `planPath` → 航点。
 *
 * 只做"算"，不做"走"。走路归 `apps/robot/exec.mjs` / MC 的 `goto`。
 *
 * @param {object} wm 走行图
 * @param {string} label `"D7"`
 * @param {{x:number,z:number,yaw?:number}} pose 当前位置（规划起点）
 * @param {object} [o] 透传给 `planPath`（`wClear` / `clear` …）
 */
export function planToLabel(wm, label, pose, o = {}) {
  const view = o.view ?? makeView(wm, o);
  const cell = standCellFor(wm, view, label, { y: o.y ?? pose.y });
  if (!cell.ok) return { ok: false, label, why: cell.why };
  const r = planPath(wm, [pose.x, pose.z], [cell.x, cell.z], {
    wClear: o.wClear, clear: o.clear, maxStepUp: o.maxStepUp, cornerLevelEps: o.cornerLevelEps,
  });
  if (!r) {
    return { ok: false, label, cell, why: `从这里走不到 ${cell.label}（不通或没观测）` };
  }
  const wp = toWaypoints(r.path);
  return {
    ok: true, label, cell, path: r.path, points: wp.points,
    length: wp.length, steps: wp.steps, cost: +r.cost.toFixed(2),
  };
}

/**
 * **去一个精确坐标**（不是标号）。分段远行用这个 —— 标号只能精确到块（8×8 格）。
 *
 * 和 `planToLabel` 的区别只有一处：目标就是给的那个点，不做"吸附到块中心"。
 * 起点/终点仍然会被 `planPath` 吸附到最近的可走格（那是必要的，防止规划器吃 NaN）。
 */
export function planToPoint(wm, pose, goal, o = {}) {
  const r = planPath(wm, [pose.x, pose.z], [goal.x, goal.z], {
    wClear: o.wClear, clear: o.clear, maxStepUp: o.maxStepUp, cornerLevelEps: o.cornerLevelEps,
  });
  if (!r) return { ok: false, why: `从这里走不到 (${goal.x.toFixed(1)}, ${goal.z.toFixed(1)})` };
  const wp = toWaypoints(r.path);
  const last = r.path[r.path.length - 1] ?? [goal.x, 0, goal.z];
  return {
    ok: true,
    cell: { ok: true, x: last[0], z: last[2], level: last[1], label: `${goal.x.toFixed(1)},${goal.z.toFixed(1)}`, moved: 0 },
    path: r.path, points: wp.points, length: wp.length, steps: wp.steps, cost: +r.cost.toFixed(2),
  };
}

// ────────────────────────────────────────────────────────── 渲染
/**
 * 渲染一张小地图。
 *
 * @param {object} wm 走行图（`buildWalkmap` / `WalkmapBuilder.update` / `loadWalkmap`）
 * @param {object} [o]
 * @param {{x:number,z:number,y?:number,yaw?:number}} [o.pose] 自己（yaw 度，0=+Z）
 * @param {{x:number,z:number,label?:string}} [o.goal] 目标点
 * @param {Array<{x:number,z:number}>} [o.path] 路线（`planPath().path`，`[x,y,z]` 也行）
 * @param {Array<{x:number,z:number}>} [o.trail] 走过的轨迹
 * @param {Array<{x:number,z:number,n?:number|string,uncertain?:boolean}>} [o.dets] 检测物
 * @param {Array<{x:number,z:number,label:string,hollow?:boolean}>} [o.marks] 地标
 * @returns {{rgb:Uint8Array, w:number, h:number, view:object, meta:object}}
 */
export function renderMinimap(wm, o = {}) {
  const O = { ...MINIMAP_DEFAULTS, ...o };
  const view = makeView(wm, O);
  const img = { rgb: new Uint8Array(view.w * view.h * 3), w: view.w, h: view.h };
  fillRect(img, 0, 0, view.w, view.h, PALETTE.bg);

  const terrain = paintTerrain(img, view, O);
  if (O.grid) paintGrid(img, view, O);
  if (O.compass) paintCompass(img, view);
  if (Array.isArray(O.trail) && O.trail.length > 1) paintTrail(img, view, O.trail);
  if (O.pose) paintCone(img, view, O.pose, O);
  if (Array.isArray(O.path) && O.path.length > 1) paintPath(img, view, O.path);
  if (Array.isArray(O.marks)) for (const m of O.marks) paintMark(img, view, m);
  if (O.goal) paintGoal(img, view, O.goal);
  if (Array.isArray(O.dets)) paintDets(img, view, O.dets);
  if (O.pose) paintSelf(img, view, O.pose, O);
  if (O.legend) paintLegend(img, view, O, terrain);
  if (O.title) drawText(img, view.x0, 2, O.title, { color: PALETTE.textDim, scale: 1 });

  const meta = {
    w: view.w, h: view.h,
    cell: wm.cell,
    /** 世界坐标硬框（左上 = 西北角） */
    bounds: { x0: wm.x0 - wm.cell / 2, z0: wm.z0 - wm.cell / 2, x1: wm.x0 + (wm.nx - 0.5) * wm.cell, z1: wm.z0 + (wm.nz - 0.5) * wm.cell },
    /** 高度图例：5 档的区间与颜色 */
    height: {
      lo: +terrain.lo.toFixed(3), hi: +terrain.hi.toFixed(3), levels: LEVELS,
      bands: terrain.bands.map(([a, b]) => [+a.toFixed(2), +b.toFixed(2)]),
    },
    grid: { labelStep: view.labelStep, cols: view.cols, rows: view.rows, stepM: +(view.labelStep * wm.cell).toFixed(2) },
    /** 三态各多少格 —— 给"这张图的信息量"一个可核对的口径 */
    cells: { walkable: terrain.walkable, solid: terrain.solid, noData: terrain.noData, total: wm.nx * wm.nz },
    pose: O.pose ? {
      x: +O.pose.x.toFixed(2), z: +O.pose.z.toFixed(2),
      yaw: O.pose.yaw === undefined ? null : +O.pose.yaw.toFixed(1),
      label: view.labelOf(...view.cellAt(...view.toPx(O.pose.x, O.pose.z))),
    } : null,
  };
  return { rgb: img.rgb, w: img.w, h: img.h, view, meta };
}

/** 底：三态 + 5 档高度 + 等高线 */
function paintTerrain(img, view, o) {
  const { wm, scale, x0, y0 } = view;
  const { nx, nz, floor, walk } = wm;
  // 1) 高度范围（只按**可走**格算：不可走格的 floor 可能是天花板/树冠）
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < nx * nz; i++) {
    const f = floor[i];
    if (!(f === f) || !walk[i]) continue;
    if (f < lo) lo = f;
    if (f > hi) hi = f;
  }
  if (!Number.isFinite(lo)) { lo = 0; hi = 1; }
  // 高差太小（平地）时给个下限，否则 5 档全挤成一档、图例变成 "-0.0 .. +0.0"
  if (hi - lo < 0.4) { const m = (lo + hi) / 2; lo = m - 0.2; hi = m + 0.2; }
  const span = hi - lo;
  const levelOf = (f) => Math.max(0, Math.min(LEVELS - 1, Math.floor(((f - lo) / span) * LEVELS)));

  /** -1 = 没观测，-2 = 不可走，0..4 = 高度档 */
  const lv = new Int8Array(nx * nz);
  let nWalk = 0, nSolid = 0, nNo = 0;
  for (let row = 0; row < nz; row++) {
    for (let col = 0; col < nx; col++) {
      const i = row * nx + col;
      const f = floor[i];
      if (!(f === f)) { lv[i] = -1; nNo++; continue; }
      if (!walk[i]) { lv[i] = -2; nSolid++; continue; }
      lv[i] = levelOf(f); nWalk++;
    }
  }

  // 2) 铺色
  for (let row = 0; row < nz; row++) {
    for (let col = 0; col < nx; col++) {
      const i = row * nx + col;
      const px = x0 + col * scale, py = y0 + row * scale;
      const k = lv[i];
      if (k >= 0) {
        fillRect(img, px, py, scale, scale, PALETTE.levels[k]);
      } else if (k === -2) {
        fillRect(img, px, py, scale, scale, PALETTE.solid);
      } else {
        /**
         * 🔴 没观测 = **斜纹**，不是纯色。纯色会被读成"另一种地面"；
         * 斜纹有质感，配合图例就是"这儿没数据，别过去"。
         */
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            const gx = px + dx, gy = py + dy;
            const on = ((gx + gy) % 7) < 3;
            setPx(img, gx, gy, on ? PALETTE.noDataStripe : PALETTE.noData);
          }
        }
      }
    }
  }

  // 3) 等高线（只在**两个都可走**且档位不同的交界画）
  for (let row = 0; row < nz; row++) {
    for (let col = 0; col < nx; col++) {
      const i = row * nx + col;
      const k = lv[i];
      if (k < 0) continue;
      const px = x0 + col * scale, py = y0 + row * scale;
      const left = col > 0 ? lv[i - 1] : -1;
      const up = row > 0 ? lv[i - nx] : -1;
      if (left >= 0 && left !== k) vLine(img, px, py, py + scale - 1, PALETTE.contour);
      // 4) 可走区边界（可走 vs 不可走/没观测）：描一条深边，形状才看得清
      else if (left < 0) vLine(img, px, py, py + scale - 1, PALETTE.edge);
      if (up >= 0 && up !== k) hLine(img, px, px + scale - 1, py, PALETTE.contour);
      else if (up < 0) hLine(img, px, px + scale - 1, py, PALETTE.edge);
    }
  }

  const bands = [];
  for (let i = 0; i < LEVELS; i++) bands.push([lo + (span * i) / LEVELS, lo + (span * (i + 1)) / LEVELS]);
  return { lo, hi, bands, walkable: nWalk, solid: nSolid, noData: nNo };
}

/** 标号块线 + 轴标签（模型用符号坐标说话的唯一依据） */
function paintGrid(img, view, o) {
  const { wm, scale, x0, y0, labelStep } = view;
  const step = labelStep * scale;
  const mapW = wm.nx * scale, mapH = wm.nz * scale;
  // 块线：比等高线亮、比标注暗
  for (let x = 0; x <= mapW; x += step) vLine(img, x0 + x, y0, y0 + mapH - 1, PALETTE.grid);
  for (let y = 0; y <= mapH; y += step) hLine(img, x0, x0 + mapW - 1, y0 + y, PALETTE.grid);

  // 轴上标号：列 A.. 在上、行 1.. 在左（scale 2 = 10×14 px，模型才读得动）
  const s = 2;
  for (let i = 0; i < view.cols; i++) {
    const cx = x0 + i * step + step / 2;
    drawText(img, cx, y0 - 16, letterOf(i), { color: PALETTE.text, scale: s, align: 'center' });
  }
  for (let j = 0; j < view.rows; j++) {
    const cy = y0 + j * step + step / 2 - 7;
    drawText(img, x0 - 6, cy, String(j + 1), { color: PALETTE.text, scale: s, align: 'right' });
  }
  // 块角上再印一遍（模型不用去轴上对齐，也能读出"我旁边这块是 D3"）
  if (o.blockLabels) {
    for (let j = 0; j < view.rows; j++) {
      for (let i = 0; i < view.cols; i++) {
        if (step < 28) continue;      // 块太小就别印了，印了也是糊的
        drawText(img, x0 + i * step + 3, y0 + j * step + 2,
          `${letterOf(i)}${j + 1}`, { color: PALETTE.textDim, scale: 1 });
      }
    }
  }
}

function paintCompass(img, view) {
  const cx = view.x0 + view.mapW - 10;
  const up = 2;
  // 箭头（上 = 北 = −Z）
  for (let i = 0; i < 6; i++) hLine(img, cx - i, cx + i, up + i, PALETTE.text);
  drawText(img, cx, up + 8, 'N', { color: PALETTE.text, scale: 1, align: 'center' });
}

function paintTrail(img, view, trail) {
  let prev = null;
  for (const p of trail) {
    const [px, py] = view.toPx(p.x, p.z);
    if (prev) drawLine(img, prev[0], prev[1], px, py, PALETTE.trail, { alpha: 0.5 });
    disc(img, Math.round(px), Math.round(py), 1, PALETTE.trail);
    prev = [px, py];
  }
}

/**
 * 视野锥（交接 P0：**唯一能把"地图"和"画面"钉在一起的东西**）。
 *
 * 射程内**被墙挡住就截断** —— 不截断的话模型会以为"我看得到墙后面"，
 * 那比没有锥更糟。方向向量按 `yaw 0=+Z`、`dir=(−sin, cos)`，和 `toWaypoints` 同一套。
 */
function paintCone(img, view, pose, o) {
  const { wm, scale, pxPerM } = view;
  const fov = (o.fovDeg ?? MINIMAP_DEFAULTS.fovDeg) * Math.PI / 180;
  const range = o.rangeM ?? MINIMAP_DEFAULTS.rangeM;
  const yaw = (pose.yaw ?? 0) * Math.PI / 180;
  const N = 72;
  const dists = new Float32Array(N);
  const stepM = wm.cell * 0.5;
  for (let i = 0; i < N; i++) {
    const a = yaw + ((i / (N - 1)) - 0.5) * fov;
    const dx = -Math.sin(a), dz = Math.cos(a);
    let t = 0, hit = range;
    for (; t <= range; t += stepM) {
      const x = pose.x + dx * t, z = pose.z + dz * t;
      const c = cellOf(wm, x, z);
      // 起点那几格常常没测到（相机俯仰看不到脚下）⇒ 1.2 m 内不当作遮挡
      if (c < 0) { if (t > 1.2) { hit = t; break; } continue; }
      if (!wm.walk[c] && t > 1.2) { hit = t; break; }
    }
    dists[i] = Math.min(range, hit);
  }

  const [ox, oy] = view.toPx(pose.x, pose.z);
  const rPx = range * pxPerM + 2;
  const x0 = Math.max(view.x0, Math.floor(ox - rPx)), x1 = Math.min(view.x0 + view.mapW - 1, Math.ceil(ox + rPx));
  const y0 = Math.max(view.y0, Math.floor(oy - rPx)), y1 = Math.min(view.y0 + view.mapH - 1, Math.ceil(oy + rPx));
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const dxp = px - ox, dyp = py - oy;
      const d = Math.hypot(dxp, dyp) / pxPerM;
      if (d > range) continue;
      // 像素方向 → yaw（与 planner 同口径：yaw = atan2(−dx, dz)）
      const ang = Math.atan2(-dxp, dyp);
      let rel = ang - yaw;
      while (rel > Math.PI) rel -= Math.PI * 2;
      while (rel < -Math.PI) rel += Math.PI * 2;
      if (Math.abs(rel) > fov / 2) continue;
      const k = Math.round(((rel / fov) + 0.5) * (N - 1));
      const lim = dists[Math.max(0, Math.min(N - 1, k))] + wm.cell;
      if (d > lim) continue;
      /**
       * 🔴 填充只给 0.16，**边界射线和弧线给 0.55**。
       * 第一版整片 0.3，一进房间锥子就把地形色全盖住了 —— 模型看不出哪块高哪块低，
       * 而那正是它要读的东西。视野锥是"标注"，不是"涂层"。
       *
       * 每秒一圈**距离刻度**（只画在锥子里）：模型被问"左前方 2 米有没有东西"时，
       * 没有任何刻度就只能猜（实测它把 2 m 处的空地答成"有障碍"）。
       * 圈画在锥内，锥外地形保持干净 —— 这是"尺子长在眼睛上"，不是给整张图加网格。
       */
      const ringD = Math.abs(d - Math.round(d));
      blendPx(img, px, py, PALETTE.cone, ringD < 0.06 ? 0.5 : 0.16);
    }
  }
  /**
   * **左 / 右标在身侧 ±90°**，不标在锥子边缘（交接 P0 边界、§2.2 的那根线）。
   *
   * 🔴 这条是量出来的：把 L/R 挂在锥子两条边上时，"左前方 2 米有没有障碍"
   *    三次全答"有"（真值"没有"），而同一次里"正前方 2 米"答对了 ——
   *    说明它读对了距离、读错了左右（拿屏幕左边当自己的左边）。
   *    左右必须标在**身体两侧**，而且要垂直于朝向前方 1.2 m 处，离锥子边远一点。
   */
  for (const sgn of [-1, 1]) {
    const a = yaw + sgn * Math.PI / 2;          // −90° = 我的左，+90° = 我的右
    const r = 1.2 * pxPerM;
    drawText(img, ox - Math.sin(a) * r, oy + Math.cos(a) * r - 7,
      sgn < 0 ? 'L' : 'R', { color: PALETTE.cone, scale: 2, align: 'center', bg: PALETTE.plate });
  }

  // 边界射线 + 射程弧：让锥子的形状可辨（形状比填充重要）
  for (const sgn of [-1, 1]) {
    const a = yaw + sgn * fov / 2;
    const k = sgn < 0 ? 0 : N - 1;
    const r = Math.min(dists[k], range) * pxPerM;
    const ex = ox - Math.sin(a) * r, ey = oy + Math.cos(a) * r;
    drawLine(img, ox, oy, ex, ey, PALETTE.cone, { alpha: 0.55 });
    /**
     * 两条边界末端标 **L / R**。
     * 没这两个字母时，"左前方 2 米有没有东西"这道题模型只能猜哪边是左
     * （实测三次全错，且错得方向一致 = 不是随机噪声，是它认错了左右）。
     */
  }
  for (let i = 0; i < N; i += 2) {
    const a = yaw + ((i / (N - 1)) - 0.5) * fov;
    const r = Math.min(dists[i], range) * pxPerM;
    const x = ox - Math.sin(a) * r, y = oy + Math.cos(a) * r;
    blendPx(img, Math.round(x), Math.round(y), PALETTE.cone, 0.55);
  }
}

function paintPath(img, view, path) {
  let prev = null;
  for (const p of path) {
    const x = p.x ?? p[0], z = p.z ?? p[2];
    const [px, py] = view.toPx(x, z);
    if (prev) drawLine(img, prev[0], prev[1], px, py, PALETTE.path, { dash: [5, 4], thick: 2 });
    prev = [px, py];
  }
  // 终点圈出来（起点由"自己"那个箭头表示，不重复画）
  if (prev) {
    disc(img, Math.round(prev[0]), Math.round(prev[1]), 3, PALETTE.path);
    ring(img, prev[0], prev[1], 7, PALETTE.path);
  }
}

function paintGoal(img, view, goal) {
  const [px, py] = view.toPx(goal.x, goal.z);
  ring(img, px, py, 7, PALETTE.goal);
  ring(img, px, py, 6, PALETTE.goal);
  hLine(img, Math.round(px) - 9, Math.round(px) + 9, Math.round(py), PALETTE.goal);
  vLine(img, Math.round(px), Math.round(py) - 9, Math.round(py) + 9, PALETTE.goal);
  const t = goal.label ?? 'GOAL';
  const gx = Math.round(px), gy = Math.round(py) - 14;
  const tw = textWidth(t, 2) ;           // scale 2，模型才读得清是哪个标号
  const right = gx + 10 + tw > view.x0 + view.mapW;
  drawText(img, right ? gx - 10 : gx + 10, gy, t,
    { color: PALETTE.goal, scale: 2, align: right ? 'right' : 'left', bg: PALETTE.plate });
}

function paintMark(img, view, m) {
  const [px, py] = view.toPx(m.x, m.z);
  const r = 4;
  if (m.hollow) ring(img, px, py, r, PALETTE.text);
  else fillRect(img, Math.round(px) - r, Math.round(py) - r, r * 2, r * 2, PALETTE.text);
  if (m.label) {
    drawText(img, Math.round(px) + 6, Math.round(py) - 12, m.label, { color: PALETTE.text, scale: 1, bg: PALETTE.plate });
  }
}

/**
 * 检测物：带编号的点（`①..` 用数字，跨图对应靠**编号**，不靠颜色）。
 * 不确定的（深度缺失 / 太远）画**空心** —— 宁可显示"我知道那儿有东西但不确定"。
 */
function paintDets(img, view, dets) {
  for (const d of dets) {
    const [px, py] = view.toPx(d.x, d.z);
    if (d.uncertain) {
      ring(img, px, py, 5, PALETTE.det);
      ring(img, px, py, 4, PALETTE.det, { alpha: 0.5 });
    } else {
      disc(img, Math.round(px), Math.round(py), 3, PALETTE.det);
    }
    if (d.n !== undefined) {
      drawText(img, Math.round(px) + 6, Math.round(py) - 6, String(d.n),
        { color: PALETTE.det, scale: 1, bg: PALETTE.plate });
    }
  }
}

/**
 * 自己：**箭头（尖端 = 面朝方向）+ 高度 + 所在标号**。
 *
 * 只画一个点没用 —— 模型没法从"点在哪儿"推出"我朝哪"，
 * 而"朝哪"恰恰是它最容易搞错、也最影响下一步决策的量。
 */
function paintSelf(img, view, pose, o) {
  const [px, py] = view.toPx(pose.x, pose.z);
  const yaw = (pose.yaw ?? 0) * Math.PI / 180;
  const fx = -Math.sin(yaw), fz = Math.cos(yaw);      // 前
  const sx = -fz, sz = fx;                            // 右（垂直于前）
  /**
   * 🔴 箭头尺寸必须**按像素封顶**，不能只按米算。
   * 格 0.1 m、8 px/格 ⇒ 80 px/m，0.9 m 的箭头就是 72 px —— 比它所在那块地图还大，
   * 把地形全遮了（第一版就是这样）。视觉标记的尺寸归"界面"管，不归"物理"管。
   */
  const L = Math.max(11, Math.min(34, Math.round(view.pxPerM * 0.75)));
  const W = Math.max(5, Math.round(L * 0.46));

  const tip = [px + fx * L, py + fz * L];
  const b1 = [px - fx * L * 0.45 + sx * W, py - fz * L * 0.45 + sz * W];
  const b2 = [px - fx * L * 0.45 - sx * W, py - fz * L * 0.45 - sz * W];
  const bc = [px - fx * L * 0.25, py - fz * L * 0.25];
  // 三角填充（按扫描线：沿前后方向的插值）
  const minX = Math.floor(Math.min(tip[0], b1[0], b2[0])), maxX = Math.ceil(Math.max(tip[0], b1[0], b2[0]));
  const minY = Math.floor(Math.min(tip[1], b1[1], b2[1])), maxY = Math.ceil(Math.max(tip[1], b1[1], b2[1]));
  const inside = (x, y) => {
    const s = (a, b, c) => (a[0] - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (a[1] - c[1]);
    const d1 = s([x, y], tip, b1), d2 = s([x, y], b1, b2), d3 = s([x, y], b2, tip);
    const neg = d1 < 0 || d2 < 0 || d3 < 0, pos = d1 > 0 || d2 > 0 || d3 > 0;
    return !(neg && pos);
  };
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) if (inside(x, y)) setPx(img, x, y, PALETTE.self);
  }
  // 尖端点一颗亮圆："哪头是头"最省事的标示
  disc(img, Math.round(tip[0]), Math.round(tip[1]), 2, PALETTE.self);
  // 描边：压在亮色高度块上也看得见
  drawLine(img, tip[0], tip[1], b1[0], b1[1], PALETTE.plate);
  drawLine(img, b1[0], b1[1], b2[0], b2[1], PALETTE.plate);
  drawLine(img, b2[0], b2[1], tip[0], tip[1], PALETTE.plate);

  // 高度 + 标号，直接写出来（别让模型去比色块）
  const cell = view.cellAt(px, py);
  const label = cell[0] >= 0 && cell[0] < view.wm.nx && cell[1] >= 0 && cell[1] < view.wm.nz ? view.labelOf(cell[0], cell[1]) : '?';
  /**
   * 🔴 **不要加尾巴**。试过：加一根 1.25L 长的粗尾针想让"哪头是屁股"更清楚，
   *    结果整个标记变成**双头箭头**，模型把箭尾当成朝向（朝西北时答"东南"，正好 180°）。
   *    三角形 + 尖端亮点 + 旁边那个方位字母，已经够；加戏只会制造新的歧义。
   */

  const h = pose.y !== undefined && Number.isFinite(pose.y) ? ` ${pose.y >= 0 ? '+' : ''}${pose.y.toFixed(1)}M` : '';
  const txt = `${label} ${compassLetter(pose.yaw ?? 0)}${h}`;
  /**
   * 标签挂在**身体右侧**（垂直于朝向前方），不是"屏幕上方"。
   * 🔴 原来固定在箭头正上方：朝西北时箭头也朝上，标签正好压在箭头上，
   *    模型把箭尾当成朝向，答出"南"（真值"西北"）。标注不能和它要标注的东西抢地方。
   */
  /** 小图（<460 px 宽）上这行字用 scale 1：MC 考场那种 270 px 的图，scale 2 会把地图盖掉一半 */
  const ts = view.mapW >= 460 ? 2 : 1;
  const tw2 = textWidth(txt, ts);
  let tx = Math.round(px + sx * (L + 8)) - (sx < 0 ? tw2 : 0);
  let ty = Math.round(py + sz * (L + 8)) - 7;
  tx = Math.max(view.x0 + 2, Math.min(view.x0 + view.mapW - tw2 - 2, tx));
  ty = Math.max(view.y0 + 2, Math.min(view.y0 + view.mapH - 8 * ts - 2, ty));
  drawText(img, tx, ty, txt, { color: PALETTE.self, scale: ts, bg: PALETTE.plate });
  disc(img, Math.round(bc[0]), Math.round(bc[1]), 1, PALETTE.text);
}

/** 图例：色条 + 数字 + 三态样例 + 比例尺（交接 P0，没图例颜色就是噪声） */
function paintLegend(img, view, o, terrain) {
  const x0 = view.x0;
  const y = view.y0 + view.mapH + 8;

  // ── 高度色条（模型要能读出数字，所以端点用 scale 2）
  drawText(img, x0, y + 6, 'H(M)', { color: PALETTE.text, scale: 1 });
  const barX = x0 + textWidth('H(M)', 1) + 8;
  const sw = 34, sh = 20;
  for (let i = 0; i < LEVELS; i++) {
    fillRect(img, barX + i * sw, y, sw, sh, PALETTE.levels[i]);
    if (i) vLine(img, barX + i * sw, y, y + sh - 1, PALETTE.contour);
  }
  frameRect(img, barX - 1, y - 1, LEVELS * sw + 2, sh + 2, PALETTE.frame);
  const f1 = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}`;
  const barW = LEVELS * sw;
  drawText(img, barX, y + sh + 4, f1(terrain.lo), { color: PALETTE.text, scale: 2 });
  const loTxt = f1(terrain.lo), hiTxt = f1(terrain.hi);
  const loW = textWidth(loTxt, 2), hiW = textWidth(hiTxt, 2);
  // 中间那个数字只在**放得下**时才画（两端已经各占 loW/hiW）
  if (barW - loW - hiW > 46) {
    drawText(img, barX + barW / 2, y + sh + 6, f1((terrain.lo + terrain.hi) / 2), { color: PALETTE.textDim, scale: 1, align: 'center' });
  }
  drawText(img, barX + barW, y + sh + 4, f1(terrain.hi), { color: PALETTE.text, scale: 2, align: 'right' });

  // ── 三态样例（"斜纹 = 没观测"这条最要紧）
  const y2 = y + sh + 22;
  let x = x0;
  const chip = (paint, label) => {
    paint(x, y2);
    drawText(img, x + 19, y2 + 3, label, { color: PALETTE.text, scale: 1 });
    x += 19 + textWidth(label, 1) + 12;
  };
  chip((cx, cy) => fillRect(img, cx, cy, 14, 14, PALETTE.levels[2]), 'WALK');
  chip((cx, cy) => fillRect(img, cx, cy, 14, 14, PALETTE.solid), 'SOLID');
  chip((cx, cy) => {
    for (let j = 0; j < 14; j++) for (let i = 0; i < 14; i++) setPx(img, cx + i, cy + j, ((cx + i + cy + j) % 7) < 3 ? PALETTE.noDataStripe : PALETTE.noData);
  }, 'UNKNOWN');

  // ── 比例尺（"走过去要几步"全靠它）
  const barLen = Math.max(16, Math.round(view.pxPerM));
  drawText(img, x, y2 + 3, '1M', { color: PALETTE.text, scale: 1 });
  const bx = x + textWidth('1M', 1) + 6;
  hLine(img, bx, bx + barLen, y2 + 7, PALETTE.text);
  vLine(img, bx, y2 + 3, y2 + 11, PALETTE.text);
  vLine(img, bx + barLen, y2 + 3, y2 + 11, PALETTE.text);
}

function frameRect(img, x, y, w, h, c) {
  hLine(img, x, x + w - 1, y, c);
  hLine(img, x, x + w - 1, y + h - 1, c);
  vLine(img, x, y, y + h - 1, c);
  vLine(img, x + w - 1, y, y + h - 1, c);
}

// ────────────────────────────────────────────────────────── 给模型看的文字说明
/**
 * 图 + 这段文字。**文字里只放图上看不出、但决策必需的东西**（标号口径、图例含义、当前在哪）。
 * 不放血量/进度那种"状态"（交接 §3 的 ⚠️）。
 */
export function describeMinimap(view, o = {}) {
  const { labelStep, cols, rows } = view;
  const stepM = (labelStep * view.wm.cell).toFixed(1);
  const lines = [
    `小地图（俯视）：上=北(−Z)，右=东(+X)。每格 ${(view.wm.cell * 100).toFixed(0)}cm；`
    + `标号块 ${stepM}m 见方，列 A..${letterOf(cols - 1)}，行 1..${rows}，块名如 D7。`,
    `颜色：琥珀色是能走的地面，**越亮越高**（5 档，图例有数字）；`
    + `深灰平的是"有地面但站不下"（太矮/台阶太大）；`
    + `**斜纹是"没有可用数据"**（墙、或者没观测到）—— 一样别往里走。`,
  ];
  if (o.pose) {
    const [px, py] = view.toPx(o.pose.x, o.pose.z);
    const [col, row] = view.cellAt(px, py);
    const lab = col >= 0 && row >= 0 && col < view.wm.nx && row < view.wm.nz ? view.labelOf(col, row) : '?';
    const yaw = o.pose.yaw ?? 0;
    const dir = compassOf(yaw);
    const h = o.pose.y === undefined ? '' : `，脚下高度 ${o.pose.y >= 0 ? '+' : ''}${o.pose.y.toFixed(1)}m`;
    lines.push(`**这张图是北朝上、不跟着你转**（上永远=北，不是"你永远朝上"）。`
      + `你：在 **${lab}**${h}，朝${dir}——品红箭头尖端指向你面朝的方向，旁边那个字母就是方位。`
      + `品红扇形=视野：${o.fovDeg ?? MINIMAP_DEFAULTS.fovDeg}° / ${o.rangeM ?? MINIMAP_DEFAULTS.rangeM}m，被墙挡住的地方锥子进不去；`
      + '锥子里一圈圈淡线是**每 1 米**的距离刻度（由内往外 1/2/3/4…）。');
  }
  if (o.goal || o.path?.length) {
    lines.push('橙色虚线=已经算好的路线（画出来就是给你看"这条路穿不穿墙"），红圈=目标。');
  }
  if (o.dets?.length) lines.push('青色带编号的点=认出来的东西；**空心**=位置不确定。');
  return lines.join('\n');
}

/**
 * yaw（度）→ 罗盘字母（和 `compassOf` 同一张表：上=北）。
 *
 * 为什么要**在标记旁边印字母**（交接 P2 "朝向箭头 + 方位字"）：箭头只是个形状，
 * 而模型对形状有个强先验"角色箭头永远朝上"。实测 `yaw 0`（箭头指下 = 南）
 * 它答"北"；把方位字母写出来之后才稳定。
 * **能标号的不要只标形状** —— 交接 §8 原话。
 */
export function compassLetter(yaw) {
  const y = ((yaw % 360) + 360) % 360;
  return ['S', 'SW', 'W', 'NW', 'N', 'NE', 'E', 'SE'][Math.round(y / 45) % 8];
}

/**
 * yaw（度）→ 中文方位（模型没有"北"，给它一个锚）。
 *
 * 🔴 **这张表错过一次，错法是"照直觉写"**：`yaw 0 = +Z = 南`，yaw 增大是**顺时针**
 *    （南 → 西 → 北 → 东），因为 `dir = (−sin yaw, cos yaw)` 而地图右 = +X = 东。
 *    第一版写成 `南→东南→东→…`（以为是逆时针），于是 `yaw 90` 被标成"东"，
 *    而箭头明明指西 —— **模型读出"西"反而是对的，标注错了**。
 *    `test/minimap.test.mjs` 里那四条断言当时也是照错的表写的，一起改了。
 */
export function compassOf(yaw) {
  const y = ((yaw % 360) + 360) % 360;
  const dirs = ['南', '西南', '西', '西北', '北', '东北', '东', '东南'];
  return `${dirs[Math.round(y / 45) % 8]}（yaw ${Math.round(y)}°）`;
}

// ────────────────────────────────────────────────────────── 存盘 / 读盘
/**
 * 格式住在视觉包（`packages/visual/walkmap-io.mjs`），这里只是**再导出**一次：
 * 上层（drivers / apps）一直是 `from 'minimap.mjs'` 拿 `dumpWalkmap`，别让它们改 import。
 */
export { dumpWalkmap, loadWalkmap } from '../visual/walkmap-io.mjs';
