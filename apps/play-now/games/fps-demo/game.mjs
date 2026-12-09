/**
 * games/fps-demo/game.mjs — **一个自己写的第一人称游戏**（Wolfenstein 风格光线投射）。
 *
 * ## 为什么自己写一个游戏
 *
 * 交接 §4.2 的判断：如果 `GameAdapter` 撑不住第二个游戏，现在改比以后改便宜 100 倍。
 * 所以先拿一个**完全受控**的游戏把契约压一遍 —— 它没有窗口、没有渲染管线，
 * 一帧就是一块 RGB 缓冲，跑起来几毫秒，能进单测。
 *
 * ## 🔴 这个游戏的"合规"边界
 *
 * 对外**只给画面**（`frame()` 返回 `{buf,width,height}`）。判据（`adapter.mjs` 里的 tasks）
 * 拿到的也只有这块缓冲 —— 它不许问 `switchOn`、不许问 `doorsOpen`。
 * 状态全在闭包里，外面**拿不到**，这比"约定不读"硬。
 *
 * ## 画面里的三件事实（任务判据只认这三样）
 *
 * | 事实 | 画面表现 | 颜色 |
 * |---|---|---|
 * | 开关按下了 | 正面墙上出现一块**绿灯** | (40,220,70) |
 * | 门开了 | 门框里露出**蓝色地砖** | (60,130,225) |
 * | 到终点了 | 屏幕中央出现 **LEVEL CLEAR** 白字 | (250,250,250) |
 *
 * 这三种颜色在场景别处**不会出现**，所以判据用"数像素"就够。
 * 这是刻意设计的：先把"纯视觉判定"这条路走通，再谈识别难度。
 */

const W = 640;
const H = 360;

/** 地图：`#`墙 `.`空 `S`开关面板（墙） `D`门 `G`终点地板 */
const MAP = [
  '######################',
  '#......#......#......#',
  '#......#......#......#',
  '#......#......#......#',
  'S......D......D..G...#',
  '#......D......D......#',   // ← 门洞两格宽：一格宽时稍微歪一点就撞门框，实测会来回卡死
  '#......#......#......#',
  '######################',
];

export const MAP_W = MAP[0].length;
export const MAP_H = MAP.length;

/** 墙高 1.9 格、眼高 0.95：这样 3 米外的墙能占大半屏，看着才像屋子 */
const EYE = 0.95;
const WALL_H = 1.9;

const COL = {
  ceilingTop: [26, 28, 42],
  ceilingBot: [44, 46, 64],
  floor: [62, 48, 38],
  goal: [255, 214, 0],
  passage: [60, 130, 225],
  wallA: [124, 122, 130],
  wallB: [98, 96, 104],
  door: [200, 60, 210],
  switchOff: [210, 45, 45],
  switchOn: [40, 220, 70],
  text: [250, 250, 250],
  textBg: [12, 12, 16],
};

/** 门后的"通道区"：这几格的地板是蓝的，门一开就看得见，门关着被门挡住 */
const PASSAGE = new Set(['7,4', '8,4', '9,4', '14,4', '15,4', '16,4']);
const passageKey = (x, z) => `${x},${z}`;

function at(x, z) {
  if (x < 0 || z < 0 || z >= MAP_H || x >= MAP_W) return '#';
  return MAP[z][x] ?? '#';
}

/** 5×7 点阵字体，只含 "LEVEL CLEAR" 用到的字母 */
const FONT = {
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

/**
 * 建一个游戏。状态全在闭包里。
 * @returns {{step:(input:object,dt:number)=>object, interact:()=>object, frame:()=>{buf:Uint8Array,width:number,height:number}, debug:()=>object}}
 */
export function createGame() {
  const p = { x: 3.5, z: 4.5, yaw: Math.PI };   // 面朝西，正对开关
  let switchOn = false;
  let doorsOpen = false;
  let levelClear = false;
  let lastInteract = null;

  function solid(x, z) {
    const c = at(x, z);
    if (c === '#' || c === 'S') return true;
    if (c === 'D') return !doorsOpen;
    return false;
  }

  /** 撞墙检测：把玩家当半径 0.25 的圆，分轴推，能贴墙走 */
  function move(dx, dz) {
    const R = 0.25;
    if (dx) {
      const nx = p.x + dx;
      if (!solid(Math.floor(nx + Math.sign(dx) * R), Math.floor(p.z))) p.x = nx;
    }
    if (dz) {
      const nz = p.z + dz;
      if (!solid(Math.floor(p.x), Math.floor(nz + Math.sign(dz) * R))) p.z = nz;
    }
  }

  /** 按开关：必须站得够近、而且大致朝着开关那面墙（0.3 = ±72°） */
  function doInteract() {
    const dx = 0.5 - p.x, dz = 4.5 - p.z;
    const d = Math.hypot(dx, dz);
    if (d > 2.2) return (lastInteract = { ok: false, reason: 'too-far' });
    const dot = (dx / d) * Math.cos(p.yaw) + (dz / d) * Math.sin(p.yaw);
    if (dot < 0.3) return (lastInteract = { ok: false, reason: 'not-facing' });
    switchOn = true;
    doorsOpen = true;                     // 按开关 = 两扇门一起开（同一个电路）
    return (lastInteract = { ok: true });
  }

  return {
    step(input, dt) {
      const { forward = 0, strafe = 0, turn = 0, interact = false } = input ?? {};
      p.yaw += turn * dt * 2.4;            // 约 137°/s
      const sp = 2.2 * dt;                 // 2.2 格/秒
      const c = Math.cos(p.yaw), s = Math.sin(p.yaw);
      if (forward) move(c * forward * sp, s * forward * sp);
      if (strafe) move(-s * strafe * sp, c * strafe * sp);
      if (interact) doInteract();
      if (at(Math.floor(p.x), Math.floor(p.z)) === 'G') levelClear = true;
      return { ok: true };
    },

    interact: doInteract,

    /**
     * **一次调用走完整条路** —— 这就是"小地图点一下"的执行端。
     *
     * 为什么值得有：模型用 `forward`/`turn` 拼位移，每转一次弯就要一次独立决策，
     * 8 步里有 5 步是"转身找路"。把"去哪儿"和"怎么走"分开之后，
     * 模型只管选目的地，转向/贴墙/对齐全由代码做（和 MC 那边的 `goto` 一个思路）。
     *
     * 🔴 这**不算读状态**：它是动作层的实现细节，跟 `forward` 一样只是"替玩家按键"。
     * 模型拿到的还是只有画面 —— 只不过画面上多了一张小地图（真游戏也都这么干）。
     *
     * @param {number} cx 目标格列
     * @param {number} cz 目标格行
     * @returns {{ok:boolean, reason?:string, path?:number, meters?:number}}
     */
    gotoCell(cx, cz) {
      const from = [Math.floor(p.x), Math.floor(p.z)];
      if (solid(Math.floor(cx), Math.floor(cz))) return { ok: false, reason: 'target-blocked' };
      const path = bfs(from, [cx, cz], solid);
      if (!path) return { ok: false, reason: 'no-path' };

      let meters = 0;
      for (const [wx, wz] of path) {
        const tx = wx + 0.5, tz = wz + 0.5;
        let guard = 0;
        for (;;) {
          if (guard++ > 900) return { ok: false, reason: 'stuck', meters: +meters.toFixed(2) };
          const dx = tx - p.x, dz = tz - p.z;
          const d = Math.hypot(dx, dz);
          if (d < 0.14) break;
          // 先转向（误差 < 3° 才开始走），再走一小步
          let delta = Math.atan2(dz, dx) - p.yaw;
          while (delta > Math.PI) delta -= Math.PI * 2;
          while (delta < -Math.PI) delta += Math.PI * 2;
          if (Math.abs(delta) > 0.05) {
            p.yaw += Math.sign(delta) * Math.min(Math.abs(delta), 2.4 / 60);
            continue;
          }
          const step = Math.min(d, 2.2 / 60);
          move(Math.cos(p.yaw) * step, Math.sin(p.yaw) * step);
          meters += step;
        }
        if (at(Math.floor(p.x), Math.floor(p.z)) === 'G') levelClear = true;
      }
      return { ok: true, path: path.length, meters: +meters.toFixed(2) };
    },

    /**
     * 小地图上的地标 → **能站的那一格**。
     *
     * 🔴 开关在墙上（`S` 是实心格），人站不上去。所以地标指的不是开关本身，
     * 而是它正前方那一格（站位）。第一版直接指了 (0,4)，`goto-place switch` 报
     * `target-blocked` —— 地标得是"脚能落地的地方"，不是"东西在的地方"。
     */
    places() {
      return {
        switch: [1, 4],     // 开关墙前一步
        door1: [6, 4],      // 第一道门前
        door2: [13, 4],     // 第二道门前
        goal: [17, 4],      // 终点那格（黄地砖，能站）
      };
    },

    /** 只给画面。**这是 adapter 唯一能看到的东西。** */
    frame() {
      const buf = new Uint8Array(W * H * 3);
      renderInto(buf, p, { switchOn, doorsOpen, levelClear });
      return { buf, width: W, height: H };
    },

    /** 人玩/自检时看状态用；adapter 故意不碰它 */
    debug() {
      return {
        x: +p.x.toFixed(2), z: +p.z.toFixed(2),
        yawDeg: Math.round((p.yaw * 180) / Math.PI),
        switchOn, doorsOpen, levelClear, lastInteract,
      };
    },
  };
}

/**
 * 网格 BFS（四邻域，代价一样，不需要 A* 的启发式）。
 * 返回**不含起点**的路径；走不通返回 null。
 */
function bfs(from, to, blocked) {
  const key = (x, z) => `${x},${z}`;
  const prev = new Map([[key(...from), null]]);
  const q = [from];
  while (q.length) {
    const [x, z] = q.shift();
    if (x === to[0] && z === to[1]) {
      const path = [];
      let cur = key(x, z);
      while (cur) {
        const [px, pz] = cur.split(',').map(Number);
        path.push([px, pz]);
        cur = prev.get(cur);
      }
      path.reverse();
      return path.slice(1);
    }
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, nz = z + dz;
      const k = key(nx, nz);
      if (prev.has(k)) continue;
      // 这里用"格子能不能站"，和 move() 的半径碰撞是两套判断：
      // 走路仍然走 move()，BFS 只负责给一条粗略路线
      if (blocked(nx, nz)) continue;
      prev.set(k, key(x, z));
      q.push([nx, nz]);
    }
  }
  return null;
}

// ─────────────────────────────────────────────── 渲染：状态 → 像素（纯函数）

function put(buf, x, y, c) {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 3;
  buf[i] = c[0]; buf[i + 1] = c[1]; buf[i + 2] = c[2];
}

function renderInto(buf, p, st) {
  const horizon = H >> 1;
  const dirX = Math.cos(p.yaw), dirZ = Math.sin(p.yaw);
  const planeLen = Math.tan(((66 * Math.PI) / 180) / 2);
  const planeX = -dirZ * planeLen, planeZ = dirX * planeLen;

  // 天花板：竖向渐变（免得一片死黑，也让"不是黑屏"这条判据有意义）
  for (let y = 0; y < horizon; y++) {
    const t = y / horizon;
    const c = [0, 1, 2].map((i) => Math.round(COL.ceilingTop[i] + (COL.ceilingBot[i] - COL.ceilingTop[i]) * t));
    for (let x = 0; x < W; x++) put(buf, x, y, c);
  }

  // 墙：逐列 DDA
  const zbuf = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    const camX = (2 * x) / W - 1;
    const rdX = dirX + planeX * camX;
    const rdZ = dirZ + planeZ * camX;

    let mapX = Math.floor(p.x), mapZ = Math.floor(p.z);
    const dX = Math.abs(1 / (rdX || 1e-9)), dZ = Math.abs(1 / (rdZ || 1e-9));
    const stepX = rdX < 0 ? -1 : 1, stepZ = rdZ < 0 ? -1 : 1;
    let sideX = (rdX < 0 ? p.x - mapX : mapX + 1 - p.x) * dX;
    let sideZ = (rdZ < 0 ? p.z - mapZ : mapZ + 1 - p.z) * dZ;
    let side = 0, cell = '#', wallDist = 1, guard = 0;

    for (;;) {
      if (guard++ > 256) break;
      if (sideX < sideZ) { sideX += dX; mapX += stepX; side = 0; }
      else { sideZ += dZ; mapZ += stepZ; side = 1; }
      cell = at(mapX, mapZ);
      if (cell === 'D' && st.doorsOpen) { cell = '.'; continue; }   // 开了的门当空气
      if (cell === '#' || cell === 'S' || cell === 'D') { wallDist = side === 0 ? sideX - dX : sideZ - dZ; break; }
    }

    const dist = Math.max(0.08, wallDist);
    zbuf[x] = dist;
    const lineH = Math.floor((H * WALL_H) / dist);
    const y0 = horizon - (lineH >> 1);
    const y1 = y0 + lineH;

    // 命中点的横向位置（0..1）—— 用来在墙上画"开关面板"
    const hitX = side === 0 ? p.z + dist * rdZ : p.x + dist * rdX;
    const tx = hitX - Math.floor(hitX);

    let base = (side === 1 ? COL.wallB : COL.wallA).slice();
    if (cell === 'D') base = COL.door.slice();
    const fog = Math.max(0.35, Math.min(1, 1.6 / (1 + dist * 0.12)));
    base = base.map((v) => Math.round(v * fog));

    for (let y = Math.max(0, y0); y < Math.min(H, y1); y++) {
      let c = base;
      // 砖纹：横向 4 块/格 + 纵向错缝。纯程序化，不依赖贴图，也让"这是面墙"一眼看得出
      const bx = Math.floor(tx * 4);
      const seamX = tx * 4 - bx < 0.14;
      const seamY = ((y + (bx % 2) * 5) % 10) < 1.6;
      if (seamX || seamY) c = base.map((v) => Math.round(v * 0.82));
      if (cell === 'S' && tx > 0.36 && tx < 0.64) {
        const v = (y - y0) / Math.max(1, lineH);
        if (v > 0.36 && v < 0.64) c = st.switchOn ? COL.switchOn : COL.switchOff;
      }
      put(buf, x, y, c);
    }
  }

  // 地板：逐行反投影（这样才能画出"门后那块蓝地砖"和"终点黄地砖"）
  for (let y = horizon; y < H; y++) {
    const rowDist = (EYE * H) / (y - horizon + 0.5);
    const lx = p.x + rowDist * (dirX - planeX);
    const lz = p.z + rowDist * (dirZ - planeZ);
    const rx = p.x + rowDist * (dirX + planeX);
    const rz = p.z + rowDist * (dirZ + planeZ);
    const fog = Math.max(0.3, Math.min(1, 1.6 / (1 + rowDist * 0.12)));
    for (let x = 0; x < W; x++) {
      // 🔴 遮挡测试：地板画在墙之后，必须比墙近才画。
      //    少了这一句，墙的下半截会被地板整个盖掉（第一版就是这么错的）。
      if (rowDist >= zbuf[x]) continue;
      const t = x / W;
      const wx = Math.floor(lx + (rx - lx) * t);
      const wz = Math.floor(lz + (rz - lz) * t);
      const cell = at(wx, wz);
      let base = COL.floor;
      if (cell === 'G') base = COL.goal;
      else if (cell === 'D') base = st.doorsOpen ? COL.passage : COL.door;
      else if (PASSAGE.has(passageKey(wx, wz))) base = COL.passage;
      // 地板砖缝：每 1 格一条暗线，走近了能看出自己在移动
      const fx = wx - Math.floor(wx), fz = wz - Math.floor(wz);
      const grout = fx < 0.04 || fz < 0.04;
      const shade = grout ? 0.78 : 1;
      put(buf, x, y, [0, 1, 2].map((i) => Math.round(base[i] * fog * shade)));
    }
  }

  if (st.levelClear) drawClear(buf);
  drawMinimap(buf, p, st);
}

/**
 * 右上角的小地图（俯视）。**画进画面里**，所以它仍然是"像素"，不是往外面递状态。
 *
 * 真游戏都这么干（LOL/CS/MC 的地图都在屏幕上），所以这不破坏"游戏可以交画面"的规矩：
 * 我们只是把一张本该在屏幕上的图**画出来**，然后让模型点它。
 *
 * 🔴 配色刻意避开三种判据色（绿/蓝/白-只在中央带），否则小地图会把判据带偏：
 * 绿 → 会被当成"开关按下"；蓝 → 会被当成"门开了"。
 */
const MM = { cell: 6, margin: 8 };

function drawMinimap(buf, p, st) {
  const w = MAP_W * MM.cell, h = MAP_H * MM.cell;
  const x0 = W - w - MM.margin, y0 = MM.margin;

  // 底 + 边框
  for (let y = y0 - 2; y < y0 + h + 2; y++) {
    for (let x = x0 - 2; x < x0 + w + 2; x++) put(buf, x, y, [24, 24, 30]);
  }
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const cx = Math.floor((x - x0) / MM.cell), cz = Math.floor((y - y0) / MM.cell);
      const c = at(cx, cz);
      let col = [120, 124, 132];                       // 空地
      if (c === '#' || c === 'S') col = [54, 56, 62];   // 墙
      else if (c === 'D') col = st.doorsOpen ? [96, 120, 150] : [150, 120, 70];
      // 格线：一格一暗，方便数格
      if ((x - x0) % MM.cell === 0 || (y - y0) % MM.cell === 0) col = col.map((v) => Math.round(v * 0.72));
      put(buf, x, y, col);
    }
  }

  const dot = (cx, cz, col, size = 4) => {
    const bx = x0 + cx * MM.cell + ((MM.cell - size) >> 1);
    const bz = y0 + cz * MM.cell + ((MM.cell - size) >> 1);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) put(buf, bx + x, bz + y, col);
  };

  // 地标：开关（琥珀实心）/ 门（白竖条）/ 终点（白空心）
  const places = { switch: [0, 4], door1: [7, 4], door2: [14, 4], goal: [17, 4] };
  dot(places.switch[0], places.switch[1], [250, 200, 60]);
  for (const d of [places.door1, places.door2]) dot(d[0], d[1], [235, 235, 240], 2);
  dot(places.goal[0], places.goal[1], [235, 235, 240], 4);
  dot(places.goal[0], places.goal[1], [120, 124, 132], 2);   // 挖空 = 空心方块

  // 玩家：白点（放在最后画，压在格线上）
  dot(Math.floor(p.x), Math.floor(p.z), [255, 255, 255], 4);
}

function drawClear(buf) {
  const text = 'LEVEL CLEAR';
  // 字号跟着画面高度走（原来写死 3，分辨率一换字就变成小蚂蚁）
  const scale = Math.max(3, Math.round(H / 60)), gw = 5, gap = 1;
  const tw = (text.length * (gw + gap) - gap) * scale;
  const th = 7 * scale;
  const x0 = ((W - tw) / 2) | 0;
  const y0 = ((H - th) / 2) | 0;
  // 黑底：让白字干净，也保证判据不会把亮墙误当文字
  for (let y = y0 - 8; y < y0 + th + 8; y++) {
    for (let x = x0 - 12; x < x0 + tw + 12; x++) put(buf, x, y, COL.textBg);
  }
  for (let i = 0; i < text.length; i++) {
    const g = FONT[text[i]] ?? FONT[' '];
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 5; c++) {
        if (g[r][c] !== '1') continue;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            put(buf, x0 + i * (gw + gap) * scale + c * scale + dx, y0 + r * scale + dy, COL.text);
          }
        }
      }
    }
  }
}
