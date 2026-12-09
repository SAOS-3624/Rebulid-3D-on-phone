/**
 * games/platformer/game.mjs — **第四款，也是完全不同的一类**：横版跳跃。
 *
 * ## 为什么还要再做一款（三款 FPS 之后）
 *
 * 前三款都是**第一人称**：一份画面中心 + 转身 + 前进。它们共享的假设太多了，
 * 换个"视角"才是"能不能迁移"的真考题。这一款把那些假设全部推翻：
 *
 * | | 前三款 | 这一款 |
 * |---|---|---|
 * | 视角 | 第一人称，靠转身看四周 | 侧视，**没有转身**这个动作 |
 * | 移动 | 直接平移 | 重力 + 跳跃 + 落地 |
 * | 画面 | 整屏一次画完 | 相机横向滚动 |
 * | 难点 | 找路、对准 | 什么时候起跳 |
 *
 * 如果 `GameAdapter` 这三件事（画面/动作/判据）在侧视跳跃上也成立，
 * 那"任意游戏"就不是吹的。
 *
 * ## 画面里的两件事实
 *
 * | 事实 | 画面表现 |
 * |---|---|
 * | 收到两枚金币 | 左上角 HUD 数字变成 `2` |
 * | 到终点旗子 | 屏幕中央出现 LEVEL CLEAR 白字 |
 */

const W = 640;
const H = 360;
const WORLD_W = 2000;

const COL = {
  skyTop: [120, 170, 220],
  skyBot: [196, 220, 238],
  ground: [96, 82, 58],
  groundTop: [110, 150, 70],
  platform: [120, 104, 72],
  platformTop: [108, 148, 68],
  player: [60, 110, 220],
  coin: [250, 205, 60],
  flag: [200, 70, 210],
  pole: [220, 220, 226],
  hud: [246, 246, 246],
  hudBg: [16, 16, 20],
  text: [250, 250, 250],
  textBg: [12, 12, 16],
};

const FONT = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  // 🔴 HUD 写的是 "COIN n/2"，所以 O / I / N / 斜杠 必须有。
  //    第一版只放了 LEVEL CLEAR 用得到的字母，结果 HUD 显示成 "C    2/2" ——
  //    缺字形会退化成空格，看着像字被吞了，判据也就认不到数字前面的字。
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

/** 平台：`[x, y, w, h]`（y 向下，地面在 320） */
const PLATFORMS = [
  [0, 320, WORLD_W, 40],        // 地面
  [260, 250, 110, 16],
  [470, 200, 120, 16],
  [700, 262, 100, 16],
  [880, 262, 160, 16],
  [1120, 250, 110, 16],
];

const COINS = [{ x: 300, y: 285 }, { x: 940, y: 228 }];
const FLAG_X = 1500;
const FLAG_TOP = 200;

const GRAV = 1500;
const JUMP_V = -560;
const SPEED = 190;
const PW = 22;
const PH = 30;

const hudScale = (h) => Math.max(2, Math.round(h / 90));

function put(buf, x, y, c) {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 3;
  buf[i] = c[0]; buf[i + 1] = c[1]; buf[i + 2] = c[2];
}

const rect = (buf, x, y, w, h, c, top = null) => {
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) put(buf, x + i, y + j, top && j < 3 ? top : c);
  }
};

export function createGame() {
  const p = { x: 60, y: 280, vy: 0, onGround: false };
  let jumpLatch = false;
  let coinsGot = 0;
  let levelClear = false;
  const coins = COINS.map((c) => ({ ...c, got: false }));

  const solidAt = (x, y) => PLATFORMS.some(([px, py, pw, ph]) =>
    x + PW > px && x < px + pw && y + PH > py && y < py + ph);

  return {
    step(input, dt) {
      const { left = 0, right = 0, jump = false } = input ?? {};
      const vx = (right - left) * SPEED;
      const dx = vx * dt;
      if (dx) {
        const nx = p.x + dx;
        if (nx >= 0 && nx + PW <= WORLD_W && !solidAt(nx, p.y)) p.x = nx;
      }

      // 跳跃：只在落地那一瞬间生效（按住不会连跳）
      if (jump && !jumpLatch && p.onGround) { p.vy = JUMP_V; p.onGround = false; }
      jumpLatch = jump;

      p.vy += GRAV * dt;
      let ny = p.y + p.vy * dt;
      p.onGround = false;
      if (solidAt(p.x, ny)) {
        if (p.vy > 0) {                      // 下落砸到平台：贴上去
          const [px2, py2] = PLATFORMS.find(([px, py, pw]) => p.x + PW > px && p.x < px + pw && ny + PH > py && ny < py + PH) ?? [0, 0];
          void px2; ny = py2 - PH; p.onGround = true;
        } else ny = p.y;                     // 上升顶到平台：卡住
        p.vy = 0;
      }
      p.y = Math.max(-100, ny);

      for (const c of coins) {
        if (c.got) continue;
        if (Math.abs(p.x + PW / 2 - c.x) < 22 && Math.abs(p.y + PH / 2 - c.y) < 26) {
          c.got = true; coinsGot += 1;
        }
      }
      if (p.x + PW >= FLAG_X) levelClear = true;
      return { ok: true };
    },

    frame() {
      const buf = new Uint8Array(W * H * 3);
      renderInto(buf, p, { coins, coinsGot, levelClear });
      return { buf, width: W, height: H };
    },

    debug() {
      return { x: +p.x.toFixed(1), y: +p.y.toFixed(1), onGround: p.onGround, coinsGot, levelClear };
    },
  };
}

function renderInto(buf, p, st) {
  const camX = Math.max(0, Math.min(WORLD_W - W, p.x - W * 0.35));

  for (let y = 0; y < H; y++) {
    const t = Math.min(1, y / H);
    const c = [0, 1, 2].map((i) => Math.round(COL.skyTop[i] + (COL.skyBot[i] - COL.skyTop[i]) * t));
    for (let x = 0; x < W; x++) put(buf, x, y, c);
  }

  // 远山：给横向移动一点参照（否则滚动起来像静止）
  for (let k = 0; k < 8; k++) {
    const bx = ((k * 320 - camX * 0.35) % (WORLD_W)) | 0;
    if (bx < -200 || bx > W + 200) continue;
    for (let i = 0; i < 220; i++) {
      const hh = Math.round(90 * Math.sin((i / 220) * Math.PI));
      for (let j = 0; j < hh; j++) put(buf, bx + i, 300 - j, [156, 178, 200]);
    }
  }

  for (const [px, py, pw, ph] of PLATFORMS) {
    const sx = Math.round(px - camX);
    if (sx + pw < 0 || sx > W) continue;
    rect(buf, sx, py, pw, ph, COL.platform, COL.platformTop);
  }

  for (const c of st.coins) {
    if (c.got) continue;
    const sx = Math.round(c.x - camX), sy = Math.round(c.y);
    if (sx < -20 || sx > W + 20) continue;
    for (let dy = -9; dy <= 9; dy++) {
      for (let dx = -9; dx <= 9; dx++) {
        if (dx * dx + dy * dy <= 81) put(buf, sx + dx, sy + dy, COL.coin);
      }
    }
  }

  // 旗子
  const fx = Math.round(FLAG_X - camX);
  if (fx > -60 && fx < W + 60) {
    for (let y = FLAG_TOP; y < 320; y++) put(buf, fx, y, COL.pole);
    for (let j = 0; j < 26; j++) for (let i = 0; i < 34; i++) put(buf, fx + 1 + i, FLAG_TOP + 4 + j, COL.flag);
  }

  // 玩家
  rect(buf, Math.round(p.x - camX), Math.round(p.y), PW, PH, COL.player);

  drawHud(buf, st);
  if (st.levelClear) drawClear(buf);
}

function drawHud(buf, { coinsGot }) {
  const s = hudScale(H), gw = 5, gap = 1, adv = (gw + gap) * s;
  const text = `COIN ${coinsGot}/2`;
  const x0 = 8, y0 = 8;
  const wpx = text.length * adv + s, hpx = 7 * s + s;
  for (let y = y0 - (s >> 1); y < y0 + hpx; y++) for (let x = x0 - (s >> 1); x < x0 + wpx; x++) put(buf, x, y, COL.hudBg);
  for (let i = 0; i < text.length; i++) {
    const g = FONT[text[i]] ?? FONT[' '];
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 5; c++) {
        if (g[r][c] !== '1') continue;
        for (let dy = 0; dy < s; dy++) for (let dx = 0; dx < s; dx++) {
          put(buf, x0 + i * adv + c * s + dx, y0 + r * s + dy, COL.hud);
        }
      }
    }
  }
}

function drawClear(buf) {
  const text = 'LEVEL CLEAR';
  const scale = Math.max(3, Math.round(H / 60)), gw = 5, gap = 1;
  const tw = (text.length * (gw + gap) - gap) * scale, th = 7 * scale;
  const x0 = ((W - tw) / 2) | 0, y0 = ((H - th) / 2) | 0;
  for (let y = y0 - 8; y < y0 + th + 8; y++) for (let x = x0 - 12; x < x0 + tw + 12; x++) put(buf, x, y, COL.textBg);
  for (let i = 0; i < text.length; i++) {
    const g = FONT[text[i]] ?? FONT[' '];
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 5; c++) {
        if (g[r][c] !== '1') continue;
        for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
          put(buf, x0 + i * (gw + gap) * scale + c * scale + dx, y0 + r * scale + dy, COL.text);
        }
      }
    }
  }
}

export const LEVEL = { PLATFORMS, COINS, FLAG_X, FLAG_TOP, PW, PH, SPEED };
