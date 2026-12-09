/**
 * overlay.js — 叠在**末帧**上的静态参考线。
 *
 * ## 它是什么、不是什么
 *
 * 是**尺子**：三分网格 + 角度刻度 + 透视地平线，每张图**完全一样**。
 * 不是记录：不读世界、不做"刚转了多少度"的动态标记（方案 §7、§12.2）。
 * 所以这里的每个函数都是纯几何（`refLines` 可以单测黄金值），不碰 driver、不碰 hub。
 *
 * ## 为什么静止反而有用
 *
 * 模型看的是**像素**：知道"画面中心偏左 10° 那块地砖在 3 米外"，
 * 就能把 `turn 10 / walk 3` 和眼前的画面接上。如果参考线跟着上一帧的旋转动，
 * 它会变成"上一帧发生了什么"的记录 —— 那个已经有格子编号和时间轴了，重复且更贵。
 *
 * ## 口径（写在明处，别当成世界坐标）
 *
 * - 角度是**屏幕坐标**的偏角，不是世界朝向；地平线不随抬头/低头动。
 * - 坡上、水下、镜头有 roll 时会错，只当构图参考。
 * - 移植到现实只换 `fovH / camHeightM / horizonY` 三个数。
 */

export const OVERLAY_DEFAULTS = Object.freeze({
  /** 水平视场角（度）。 */
  fovH: 70,
  /** 相机高度（米）。用来画地面距离线。 */
  camHeightM: 1.6,
  /** 地平线在画面高度的位置（0..1）。 */
  horizonY: 0.5,
  /**
   * 整体浓度。**0.20 = §7.3 表里那组百分比**（网格 18% / 准星 25% / 远线 10%）。
   *
   * 为什么不是"再乘一遍 0.2"：那会让网格落到 3.6%，在 800px 宽的一格里根本看不见，
   * 等于没画。所以这里的语义是"相对浓度"，1.0 = 5 倍浓（封顶 0.6，不会糊住画面）。
   */
  opacity: 0.20,
  /** 中心这块不画（占短边的比例）。 */
  safeCenter: 0.40,
  /** 低于这个 y 比例不画（HUD 区）。 */
  hudBottom: 0.85,
  /**
   * **线的颜色跟着底色走**：暗处画白线、亮处画黑线。
   *
   * 为什么必须这样：固定白线在洞里很清楚，但白天看天空/雪地/沙滩时会直接消失
   * （白纸白线），而那恰好是模型最需要判断方位的地方。固定黑线则反过来。
   * 自适应只读**线自己要覆盖的那个像素**的亮度 —— 不读世界、不读别处、每张图规则一样，
   * 所以它仍然是"静态的尺子"，不是"记录"。
   *
   * 阈值 128 是 Otsu 在自然图像上的经典分界，也是"白字黑底/黑字白底"的分水岭。
   */
  adaptiveColor: true,
});

const TAU = Math.PI * 2;
const rad = (deg) => (deg * Math.PI) / 180;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/**
 * 纯几何：给定一格（宽高）算出所有参考线的像素位置。
 *
 * **不做裁切、不写像素** —— 裁切在画的时候做，这样单测能直接比黄金值。
 *
 * @param {object} o
 * @param {number} o.width  格宽（像素）
 * @param {number} o.height 格高（像素）
 * @param {number} [o.fovH] 等（见 OVERLAY_DEFAULTS）
 * @returns {{
 *   f:number, fovV:number, horizon:number, cx:number, cy:number,
 *   safe:{x0:number,y0:number,x1:number,y1:number}, hudY:number,
 *   grid:Array<{x1:number,y1:number,x2:number,y2:number}>,
 *   cross:Array<{cx:number,cy:number,arm:number,r:number}>,
 *   hTicks:Array<{deg:number,x:number}>,
 *   vTicks:Array<{deg:number,y:number}>,
 *   ground:Array<{d:number,y:number,dotted:boolean,strong:boolean}>,
 *   radials:Array<{x0:number,y0:number,x1:number,y1:number}>
 * }}
 */
export function refLines({
  width, height, fovH, camHeightM, horizonY, safeCenter, hudBottom,
} = {}) {
  const w = Math.max(1, Math.round(Number(width) || 0));
  const h = Math.max(1, Math.round(Number(height) || 0));
  const o = {
    fovH: Number.isFinite(fovH) ? fovH : OVERLAY_DEFAULTS.fovH,
    camHeightM: Number.isFinite(camHeightM) && camHeightM > 0 ? camHeightM : OVERLAY_DEFAULTS.camHeightM,
    horizonY: Number.isFinite(horizonY) ? clamp(horizonY, 0, 1) : OVERLAY_DEFAULTS.horizonY,
    safeCenter: Number.isFinite(safeCenter) ? clamp(safeCenter, 0, 1) : OVERLAY_DEFAULTS.safeCenter,
    hudBottom: Number.isFinite(hudBottom) ? clamp(hudBottom, 0, 1) : OVERLAY_DEFAULTS.hudBottom,
  };
  // f = (w/2) / tan(fovH/2)  —— 焦距（像素），推导见 §7.2
  const f = (w / 2) / Math.tan(rad(o.fovH) / 2);
  // 垂直 FOV 由水平 FOV 和宽高比推：换分辨率不改视角
  const fovV = 2 * Math.atan(Math.tan(rad(o.fovH) / 2) * (h / w));
  const horizon = o.horizonY * h;
  const cx = w / 2;
  const cy = h / 2;

  // 安全区按**短边**取，保证横竖画面里都是"正中那块"
  const side = Math.min(w, h) * o.safeCenter;
  const safe = {
    x0: Math.round(cx - side / 2),
    y0: Math.round(cy - side / 2),
    x1: Math.round(cx + side / 2),
    y1: Math.round(cy + side / 2),
  };

  const grid = [
    { x1: Math.round(w / 3), y1: 0, x2: Math.round(w / 3), y2: h },
    { x1: Math.round((2 * w) / 3), y1: 0, x2: Math.round((2 * w) / 3), y2: h },
    { x1: 0, y1: Math.round(h / 3), x2: w, y2: Math.round(h / 3) },
    { x1: 0, y1: Math.round((2 * h) / 3), x2: w, y2: Math.round((2 * h) / 3) },
  ];

  // 准星画在安全区**边缘**：中心那块是被裁掉的（否则正好糊住模型的视线落点）
  const cross = [
    { cx: safe.x0, cy, arm: 6, r: 4 },
    { cx: safe.x1, cy, arm: 6, r: 4 },
    { cx, cy: safe.y0, arm: 6, r: 4 },
    { cx, cy: safe.y1, arm: 6, r: 4 },
  ];

  // 水平角度：每 10° 一格。70° 视场下就是 -30/-20/-10/0/+10/+20/+30
  const hTicks = [];
  for (let deg = -60; deg <= 60; deg += 10) {
    const x = cx + f * Math.tan(rad(deg));
    if (x < 0 || x > w) continue;
    if (Math.abs(deg) > 40) continue;       // 太靠边只当噪声
    hTicks.push({ deg, x });
  }

  // 垂直角度：每 10° 一格，-20/-10/0/+10/+20
  const vTicks = [];
  for (let deg = -40; deg <= 40; deg += 10) {
    const y = cy + f * Math.tan(rad(deg));
    if (y < 0 || y > h) continue;
    if (Math.abs(deg) > 20) continue;
    vTicks.push({ deg, y });
  }

  // 地面距离线：y = y0 + f·camM/d，d = 2h,4h,8h,16h
  const ground = [2, 4, 8, 16].map((k) => {
    const d = k * o.camHeightM;
    return {
      d: +d.toFixed(2),
      y: horizon + (f * o.camHeightM) / d,
      dotted: k >= 8,                       // 远线点线，免得和近线糊成一片
      strong: k <= 2,
    };
  });

  // 透视竖线：从灭点放射到底边
  const radials = [0.25, 0.5, 0.75, 1.0].flatMap((p) => ([
    { x0: cx, y0: horizon, x1: cx - p * w, y1: h },
    { x0: cx, y0: horizon, x1: cx + p * w, y1: h },
  ]));

  return { f, fovV, horizon, cx, cy, safe, hudY: o.hudBottom * h, grid, cross, hTicks, vTicks, ground, radials, opts: o };
}

/** 一条像素的 alpha 混合（白色）。越界、被裁、低于门槛都直接返回。 */
function put(buf, w, h, x, y, alpha, refs) {
  const xi = Math.round(x);
  const yi = Math.round(y);
  if (xi < 0 || yi < 0 || xi >= w || yi >= h) return;
  const { safe, hudY, box } = refs;
  // 中心那块不画
  if (xi >= safe.x0 && xi <= safe.x1 && yi >= safe.y0 && yi <= safe.y1) return;
  // HUD 区不画
  if (yi > hudY) return;
  /**
   * **不许画到自己那一格外面**。
   *
   * 透视竖线是 `cx ± 1.0·w` 放射出去的 —— 到格子的左右边界就已经出界了。
   * 只按画布裁的话，它会把线画到隔壁格子上（实测：px=320 那格的线爬到了 x=315）。
   */
  if (box && (xi < box.x0 || xi >= box.x1 || yi < box.y0 || yi >= box.y1)) return;
  if (alpha <= 0.004) return;
  const i = (yi * w + xi) * 3;
  const a = alpha > 1 ? 1 : alpha;
  /**
   * 目标色：暗底画白、亮底画黑（见 OVERLAY_DEFAULTS.adaptiveColor）。
   * `adaptive === false` 时退回纯白 —— 那是以前的唯一行为，留着做 A/B。
   */
  let target = 255;
  if (refs.adaptive) {
    const lum = buf[i] * 0.299 + buf[i + 1] * 0.587 + buf[i + 2] * 0.114;
    target = lum >= 128 ? 0 : 255;
  }
  buf[i] = Math.round(buf[i] * (1 - a) + target * a);
  buf[i + 1] = Math.round(buf[i + 1] * (1 - a) + target * a);
  buf[i + 2] = Math.round(buf[i + 2] * (1 - a) + target * a);
}

/** 1px 直线（Bresenham）。点线按步长跳。 */
function line(buf, w, h, x0, y0, x1, y1, alpha, refs, { dotted = false, step = 3 } = {}) {
  let x = Math.round(x0);
  let y = Math.round(y0);
  const xe = Math.round(x1);
  const ye = Math.round(y1);
  const dx = Math.abs(xe - x);
  const dy = Math.abs(ye - y);
  const sx = x < xe ? 1 : -1;
  const sy = y < ye ? 1 : -1;
  let err = dx - dy;
  let n = 0;
  for (let guard = 0; guard < 8192; guard += 1) {
    if (!dotted || n % step === 0) put(buf, w, h, x, y, alpha, refs);
    n += 1;
    if (x === xe && y === ye) break;
    const e2 = 2 * err;
    if (e2 > -dy) { err -= dy; x += sx; }
    if (e2 < dx) { err += dx; y += sy; }
  }
}

/** 空心圆（半径 r，1px）。 */
function circle(buf, w, h, ccx, ccy, r, alpha, refs) {
  const steps = Math.max(12, Math.round(TAU * r));
  for (let i = 0; i < steps; i += 1) {
    const a = (i / steps) * TAU;
    put(buf, w, h, ccx + Math.cos(a) * r, ccy + Math.sin(a) * r, alpha, refs);
  }
}

/**
 * 在**一格**（`cell` = `{px,py,pw,ph}`，画布坐标）上画参考线。
 *
 * 只动 `buf`，不做任何缩放：格子里已经是原始像素了。
 *
 * @param {Buffer} buf    RGB24 画布（行宽 `w`）
 * @param {number} w
 * @param {number} h
 * @param {{px:number,py:number,pw:number,ph:number}} cell
 * @param {object} [opts] 见 OVERLAY_DEFAULTS；`false`/null 由调用方判掉
 * @returns {{drawn:boolean, cell:{px:number,py:number,pw:number,ph:number}}}
 */
export function drawRefLines(buf, w, h, cell, opts = {}) {
  if (!buf || !cell || !(cell.pw > 4) || !(cell.ph > 4)) return { drawn: false, cell };
  const refs = refLines({
    width: cell.pw,
    height: cell.ph,
    fovH: opts.fovH,
    camHeightM: opts.camHeightM,
    horizonY: opts.horizonY,
    safeCenter: opts.safeCenter,
    hudBottom: opts.hudBottom,
  });
  // 浓度：默认 0.20 = 表里那组百分比（见 OVERLAY_DEFAULTS.opacity 的说明）
  const k = clamp((Number.isFinite(opts.opacity) ? opts.opacity : OVERLAY_DEFAULTS.opacity) / OVERLAY_DEFAULTS.opacity, 0, 3);
  const A = {
    grid: 0.18 * k,
    cross: 0.25 * k,
    tick: 0.18 * k,
    ground: 0.18 * k,
    far: 0.10 * k,
    radial: 0.12 * k,
    safe: 0.12 * k,
  };
  const ox = cell.px;
  const oy = cell.py;
  /**
   * 裁切范围要换成**画布坐标**：`refs.safe / refs.hudY` 是格内局部坐标，
   * 直接拿去比画布坐标会把整条线裁没（或者反过来，盖到 HUD 上）。
   */
  const clip = {
    safe: {
      x0: refs.safe.x0 + ox, y0: refs.safe.y0 + oy,
      x1: refs.safe.x1 + ox, y1: refs.safe.y1 + oy,
    },
    hudY: refs.hudY + oy,
    /** 一起带过去：`put()` 要用它决定画白还是画黑。 */
    adaptive: opts.adaptiveColor !== false,
    /** 本格范围（画布坐标）—— 线不许越界到隔壁格子。 */
    box: { x0: ox, y0: oy, x1: ox + cell.pw, y1: oy + cell.ph },
  };
  const P = (x, y) => [ox + x, oy + y];

  // 三分网格
  for (const g of refs.grid) {
    const [x1, y1] = P(g.x1, g.y1);
    const [x2, y2] = P(g.x2, g.y2);
    line(buf, w, h, x1, y1, x2, y2, A.grid, clip);
  }

  // 安全区（虚线描边，告诉模型"这块我没盖"）
  {
    const s = refs.safe;
    const pts = [[s.x0, s.y0, s.x1, s.y0], [s.x1, s.y0, s.x1, s.y1], [s.x1, s.y1, s.x0, s.y1], [s.x0, s.y1, s.x0, s.y0]];
    for (const [a, b, c, d] of pts) {
      const [x1, y1] = P(a, b);
      const [x2, y2] = P(c, d);
      line(buf, w, h, x1, y1, x2, y2, A.safe, clip, { dotted: true, step: 4 });
    }
  }

  // 准星（四个边缘十字 + 空心圆）
  for (const c of refs.cross) {
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const [x1, y1] = P(c.cx, c.cy);
      const [x2, y2] = P(c.cx + dx * c.arm, c.cy + dy * c.arm);
      line(buf, w, h, x1, y1, x2, y2, A.cross, clip);
    }
    const [cxp, cyp] = P(c.cx, c.cy);
    circle(buf, w, h, cxp, cyp, c.r, A.cross, clip);
  }

  // 水平角度刻度：跨在地平线上的短竖线
  for (const t of refs.hTicks) {
    const [x, y] = P(t.x, refs.horizon);
    line(buf, w, h, x, y - 3, x, y + 3, A.tick, clip);
  }

  // 垂直角度刻度：沿安全区左边缘，短横线向左伸（不压画面中心）
  for (const t of refs.vTicks) {
    const [x, y] = P(refs.safe.x0, t.y);
    line(buf, w, h, x - 5, y, x, y, A.tick, clip);
  }

  // 地面距离线（远的用点线）
  for (const g of refs.ground) {
    const alpha = g.strong ? A.ground : A.far;
    const [x1, y1] = P(0, g.y);
    const [x2, y2] = P(cell.pw, g.y);
    line(buf, w, h, x1, y1, x2, y2, alpha, clip, { dotted: g.dotted, step: 3 });
  }

  // 透视竖线（从灭点放射到底边）
  for (const r of refs.radials) {
    const [x1, y1] = P(r.x0, r.y0);
    const [x2, y2] = P(r.x1, r.y1);
    line(buf, w, h, x1, y1, x2, y2, A.radial, clip, { dotted: true, step: 5 });
  }

  return { drawn: true, cell: { ...cell }, alpha: A };
}

/** 给上层做开关用：`overlay` 参数是 `null/false` 就不画。 */
export function normalizeOverlay(opts) {
  if (opts === false || opts === null) return null;
  if (opts === true || opts === undefined) return { ...OVERLAY_DEFAULTS };
  return { ...OVERLAY_DEFAULTS, ...opts };
}
