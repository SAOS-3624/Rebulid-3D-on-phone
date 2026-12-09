/**
 * games/fps-range/game.mjs — **第二种第一人称**：靶场射击。
 *
 * ## 它和 `fps-demo` 不是同一类东西
 *
 * | | fps-demo | fps-range（这个） |
 * |---|---|---|
 * | 场景 | 室内走廊，墙是几何 | 开阔靶场，天/地 + 几个悬空靶 |
 * | 核心能力 | 开关→门→终点的**因果链** | 瞄准 + **读 HUD 数字** |
 * | 判据靠什么 | 三种专属颜色 | **在像素里认出"3"这个数字** |
 *
 * 为什么专门做这个：`fps-demo` 的判据是"数颜色"，换个皮肤就失效。
 * 真正要证明的是"能从画面里读出信息"——数字是最小、最硬的一种。
 *
 * ## 🔴 合规边界（和 fps-demo 同一条）
 *
 * 对外只给 `frame()`（RGB 缓冲）。`hits` / `ammo` / 靶子在不在，**外面拿不到**。
 * 判据要判"打中几个"，只能去 HUD 那块像素里**认字**。
 */

const W = 640;
const H = 360;
const EYE = 1.6;          // 眼高（米）
const FOV = 75;

const COL = {
  skyTop: [92, 132, 186],
  skyBot: [176, 198, 220],
  groundNear: [120, 104, 82],
  groundFar: [86, 78, 64],
  target: [214, 62, 62],
  targetDown: [56, 52, 58],
  hud: [246, 246, 246],
  hudBg: [16, 16, 20],
  cross: [255, 255, 255],
};

/** 5×7 点阵字体：数字 + 几个字母（HUD 用） */
const FONT = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

/** 三个靶：方位角（度，0=正前）、距离、半边宽（米） */
const TARGETS = [
  { az: -22, dist: 6.5, half: 0.55, hit: false },
  { az: 0, dist: 7.5, half: 0.6, hit: false },
  { az: 26, dist: 6.0, half: 0.5, hit: false },
];

const TOTAL = TARGETS.length;

/**
 * @returns {{step, shoot, reload, frame, debug}}
 */
export function createGame() {
  let yaw = 0;              // 度，正 = 向右转
  let ammo = 6;
  let hits = 0;
  let shots = 0;

  const targets = TARGETS.map((t) => ({ ...t }));

  /** 打一枪：命中判定 = 靶心的屏幕横向偏移 < 靶子半宽对应的角度 */
  function shoot() {
    if (ammo <= 0) return { ok: false, reason: 'no-ammo' };
    ammo -= 1;
    shots += 1;
    for (const t of targets) {
      if (t.hit) continue;
      const halfDeg = (Math.atan2(t.half, t.dist) * 180) / Math.PI;
      if (Math.abs(t.az - yaw) <= halfDeg) {
        t.hit = true;
        hits += 1;
        return { ok: true, hit: true };
      }
    }
    return { ok: true, hit: false };
  }

  return {
    step(input, dt) {
      const { turn = 0, forward = 0, fire = false, reload = false } = input ?? {};
      yaw = (((yaw + turn * dt * 90) + 540) % 360) - 180;   // 90°/s
      void forward;                                          // 这个关卡站位固定，不移动
      if (fire) shoot();
      if (reload) ammo = 6;
      return { ok: true };
    },

    shoot,
    reload() { ammo = 6; return { ok: true }; },

    frame() {
      const buf = new Uint8Array(W * H * 3);
      renderInto(buf, yaw, targets, { hits, ammo, total: TOTAL });
      return { buf, width: W, height: H };
    },

    debug() { return { yaw: +yaw.toFixed(1), ammo, hits, shots }; },
  };
}

// ─────────────────────────────────────────────── 渲染

function put(buf, x, y, c) {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 3;
  buf[i] = c[0]; buf[i + 1] = c[1]; buf[i + 2] = c[2];
}

function renderInto(buf, yaw, targets, hud) {
  const horizon = Math.floor(H * 0.52);

  // 天空
  for (let y = 0; y < horizon; y++) {
    const t = y / horizon;
    const c = [0, 1, 2].map((i) => Math.round(COL.skyTop[i] + (COL.skyBot[i] - COL.skyTop[i]) * t));
    for (let x = 0; x < W; x++) put(buf, x, y, c);
  }
  // 地面（带远近渐变 + 每 2 米一条暗线，让人看得出在转）
  for (let y = horizon; y < H; y++) {
    const t = (y - horizon) / (H - horizon);
    const c = [0, 1, 2].map((i) => Math.round(COL.groundFar[i] + (COL.groundNear[i] - COL.groundFar[i]) * t));
    for (let x = 0; x < W; x++) {
      put(buf, x, y, t > 0.02 && (y - horizon) % 14 === 0 ? c.map((v) => Math.round(v * 0.86)) : c);
    }
  }

  // 靶：按方位角投影成方块（离得越远越小），远的先画
  const sorted = [...targets].sort((a, b) => b.dist - a.dist);
  for (const t of sorted) {
    const rel = t.az - yaw;
    if (Math.abs(rel) > FOV / 2 + 8) continue;
    const f = (W / 2) / Math.tan((FOV * Math.PI) / 180 / 2);
    const cx = W / 2 + Math.tan((rel * Math.PI) / 180) * f;
    const halfPx = (t.half / t.dist) * f;
    /**
     * 🔴 靶心**必须落在准星那条线（地平线）上**。
     * 第一版把靶心放在离地 1.2 m（眼高 1.6 m），于是靶子总是画在准星上方 ——
     * 而命中判定只看水平角，模型永远对不准：它一直说"靶子在准星右上方"，说的全是实话。
     * 竖着的偏差在这个关卡里无解（没有俯仰），所以只能让它们同高。
     */
    const cy = horizon;
    const x0 = Math.round(cx - halfPx), x1 = Math.round(cx + halfPx);
    const y0 = Math.round(cy - halfPx), y1 = Math.round(cy + halfPx);
    const col = t.hit ? COL.targetDown : COL.target;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        // 边框亮一点，看着像个靶而不是一块色
        const edge = x === x0 || x === x1 || y === y0 || y === y1;
        put(buf, x, y, edge ? col.map((v) => Math.min(255, v + 40)) : col);
      }
    }
  }

  drawCrosshair(buf);
  drawHud(buf, hud);
}

function drawCrosshair(buf) {
  const cx = W >> 1, cy = Math.floor(H * 0.52);
  // 准星按画面高度缩放（原来写死 3~7 px，放大后就成了一个点）
  const k = H / 180;
  for (let d = Math.round(3 * k); d <= Math.round(7 * k); d++) {
    put(buf, cx - d, cy, COL.cross); put(buf, cx + d, cy, COL.cross);
    put(buf, cx, cy - d, COL.cross); put(buf, cx, cy + d, COL.cross);
  }
}

/** HUD：左上 `HIT n/3`，右上 `AMMO n`。**判据要靠认这块字** */
function drawHud(buf, { hits, ammo, total }) {
  // HUD 字号按高度缩放：180 → 2，360 → 4
  const s = Math.max(2, Math.round(H / 90)), gw = 5, gap = 1;
  const adv = (gw + gap) * s;
  const text = (str, x0, y0) => {
    // 先铺底，保证白字周围是黑的（判据才好二值化）
    const wpx = str.length * adv + s * 2, hpx = 7 * s + s * 2;
    for (let y = y0 - s; y < y0 + hpx - s; y++) for (let x = x0 - s; x < x0 + wpx; x++) put(buf, x, y, COL.hudBg);
    for (let i = 0; i < str.length; i++) {
      const g = FONT[str[i]] ?? FONT[' '];
      for (let r = 0; r < 7; r++) {
        for (let c = 0; c < 5; c++) {
          if (g[r][c] !== '1') continue;
          for (let dy = 0; dy < s; dy++) for (let dx = 0; dx < s; dx++) {
            put(buf, x0 + i * adv + c * s + dx, y0 + r * s + dy, COL.hud);
          }
        }
      }
    }
  };
  text(`HIT ${hits}/${total}`, 8, 8);
  text(`AMMO ${ammo}`, W - 8 - 8 * adv, 8);
}
