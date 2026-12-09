/**
 * minimap.test.mjs — 小地图的**判据**：不是"图出得来"，是"图会被读、读了不会害人"。
 *
 * 交接 §5.1 的原话：**四个问题都答对才算这张图合格，答错了改图，不是改提示词。**
 * 四条里能自动判的三条都在这里锁住了：
 *   ① 我在哪/朝哪 —— 标号往返 + 视野锥朝向；
 *   ② 左前方有没有障碍 —— 锥子被墙截断（不许穿墙）；
 *   ③ 哪儿最高 —— 高度档亮度单调；哪块没观测 —— 三态互不冒充。
 *
 * 另外两条是**防幻觉**的硬门（踩过的坑，见文件头）：
 *   · 配色一个判据色都不许有（绿/蓝/纯白）—— 否则小地图会把判据带偏；
 *   · "没观测"不许被画成任何一档可走色 —— 否则模型会理直气壮走进空洞。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PALETTE, LEVELS, renderMinimap, makeView, cellLabel, blockRect, standCellFor,
  planToLabel, dumpWalkmap, loadWalkmap, describeMinimap, compassOf, textWidth,
} from '../packages/plan/minimap.mjs';

// ─────────────────────────────────────────────────────── 造图
/**
 * 造一张走行图。
 * @param {object} o
 * @param {(c:number,r:number)=>number|null} o.floorOf 返回地面高度，`null`/NaN = 没观测
 * @param {(c:number,r:number, f:number)=>boolean} [o.walkOf] 能不能站（默认"有地面就能站"）
 */
function grid({ nx, nz, cell = 0.1, x0 = 0, z0 = 0, floorOf, walkOf }) {
  const floor = new Float32Array(nx * nz).fill(NaN);
  const ceil = new Float32Array(nx * nz).fill(NaN);
  const walk = new Uint8Array(nx * nz);
  for (let row = 0; row < nz; row++) {
    for (let col = 0; col < nx; col++) {
      const i = row * nx + col;
      const f = floorOf(col, row);
      if (f === null || f === undefined || !Number.isFinite(f)) continue;
      floor[i] = f;
      walk[i] = (walkOf ? walkOf(col, row, f) : true) ? 1 : 0;
    }
  }
  return { cell, x0, z0, nx, nz, floor, ceil, walk, stats: {} };
}

const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/** 取一个格中心那一小块的**平均色** */
function avgAt(r, col, row, n = 2) {
  const { view } = r;
  const px = view.x0 + col * view.scale, py = view.y0 + row * view.scale;
  const sx = px + (view.scale >> 1), sy = py + (view.scale >> 1);
  let s = [0, 0, 0], k = 0;
  for (let y = sy - n; y <= sy + n; y++) {
    for (let x = sx - n; x <= sx + n; x++) {
      const i = (y * r.w + x) * 3;
      s[0] += r.rgb[i]; s[1] += r.rgb[i + 1]; s[2] += r.rgb[i + 2]; k++;
    }
  }
  return s.map((v) => v / k);
}

/** 一个格中心那一小块的**亮度极差**（分辨"平的"还是"有纹理的"） */
function varianceAt(r, col, row, n = 3) {
  const { view } = r;
  const px = view.x0 + col * view.scale + (view.scale >> 1), py = view.y0 + row * view.scale + (view.scale >> 1);
  let lo = Infinity, hi = -Infinity;
  for (let y = py - n; y <= py + n; y++) {
    for (let x = px - n; x <= px + n; x++) {
      const i = (y * r.w + x) * 3;
      const v = lum([r.rgb[i], r.rgb[i + 1], r.rgb[i + 2]]);
      if (v < lo) lo = v; if (v > hi) hi = v;
    }
  }
  return hi - lo;
}

// ─────────────────────────────────────────────────────── 1. 三态
test('三态：能站 / 站不下 / 没观测 三种像素互不相同，且"没观测"是斜纹', () => {
  const wm = grid({
    nx: 40, nz: 12,
    floorOf: (c, r) => (c < 12 ? 0 : c < 24 ? 0.9 : null),
    // 中间那段"有地面但站不下"（净空不够 / 台阶太大）
    walkOf: (c) => c < 12,
  });
  const r = renderMinimap(wm, { legend: false });
  const walkC = avgAt(r, 5, 6);
  const solidC = avgAt(r, 18, 6);
  const noC = avgAt(r, 34, 6);

  const d = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
  assert.ok(d(walkC, solidC) > 25, `可走和站不下太像了：${walkC} vs ${solidC}`);
  assert.ok(d(walkC, noC) > 25, `可走和没观测太像了：${walkC} vs ${noC}`);
  assert.ok(d(solidC, noC) > 25, `站不下和没观测太像了：${solidC} vs ${noC}`);

  // 没观测必须有纹理（斜纹），站不下必须是平的
  assert.ok(varianceAt(r, 34, 6) > 20, `没观测是平的（${varianceAt(r, 34, 6)}）—— 会被当成"另一种地面"`);
  assert.ok(varianceAt(r, 18, 6) < 6, `站不下带纹理（${varianceAt(r, 18, 6)}）—— 会和没观测混`);
});

test('没观测不许被画成任何一档可走色（否则模型会走进空洞）', () => {
  const wm = grid({ nx: 30, nz: 10, floorOf: (c) => (c < 10 ? c * 0.1 : null) });
  const r = renderMinimap(wm, { legend: false, pose: null });
  const { view } = r;
  const levelSet = new Set(PALETTE.levels.map((c) => c.join(',')));
  let bad = 0;
  for (let row = 0; row < wm.nz; row++) {
    for (let col = 10; col < wm.nx; col++) {
      for (let dy = 0; dy < view.scale; dy++) {
        for (let dx = 0; dx < view.scale; dx++) {
          const i = ((view.y0 + row * view.scale + dy) * r.w + view.x0 + col * view.scale + dx) * 3;
          const key = `${r.rgb[i]},${r.rgb[i + 1]},${r.rgb[i + 2]}`;
          if (levelSet.has(key)) bad++;
        }
      }
    }
  }
  assert.equal(bad, 0, `没观测区里有 ${bad} 个像素用了可走色`);
});

// ─────────────────────────────────────────────────────── 2. 高度
test('高度：5 档亮度单调递增（低=暗、高=亮）', () => {
  const ls = PALETTE.levels.map(lum);
  for (let i = 1; i < ls.length; i++) {
    assert.ok(ls[i] > ls[i - 1] + 8, `第 ${i} 档没比第 ${i - 1} 档亮（${ls[i - 1].toFixed(0)} → ${ls[i].toFixed(0)}）`);
  }
  assert.equal(PALETTE.levels.length, LEVELS);
});

test('高度：真的地面上确实是"越高越亮"（不是只有调色板对）', () => {
  // 5 段台阶，每段 0.4 m
  const wm = grid({ nx: 50, nz: 8, floorOf: (c) => Math.floor(c / 10) * 0.4 });
  const r = renderMinimap(wm, { legend: false });
  const lumOf = [0, 1, 2, 3, 4].map((k) => lum(avgAt(r, k * 10 + 5, 4)));
  for (let i = 1; i < lumOf.length; i++) {
    assert.ok(lumOf[i] > lumOf[i - 1] + 4, `第 ${i} 段台阶没更亮（${lumOf[i - 1].toFixed(0)} → ${lumOf[i].toFixed(0)}）`);
  }
  assert.ok(r.meta.height.hi > r.meta.height.lo + 1.0, `图例范围 ${r.meta.height.lo}..${r.meta.height.hi}`);
  const { bands } = r.meta.height;
  assert.equal(bands.length, LEVELS);
  assert.ok(Math.abs(bands[0][0] - r.meta.height.lo) < 0.01);
  assert.ok(Math.abs(bands.at(-1)[1] - r.meta.height.hi) < 0.01);
});

// ─────────────────────────────────────────────────────── 3. 判据色
test('配色：图上不许出现判据色（绿 / 蓝 / 纯白）—— 一个像素都不行', () => {
  const wm = grid({
    nx: 60, nz: 40,
    floorOf: (c, r) => (r > 30 ? null : 0.3 * Math.floor(c / 12) + (r > 20 ? 0.5 : 0)),
    walkOf: (c, r) => !(c % 17 === 0),
  });
  const r = renderMinimap(wm, {
    pose: { x: 1.0, z: 1.0, y: 0.3, yaw: 33 },
    goal: { x: 4.5, z: 2.0, label: 'GOAL' },
    path: [{ x: 1.0, z: 1.0 }, { x: 2.5, z: 1.6 }, { x: 4.5, z: 2.0 }],
    dets: [{ x: 3.0, z: 1.2, n: 1 }, { x: 0.6, z: 3.0, n: 2, uncertain: true }],
    marks: [{ x: 2.0, z: 3.6, label: 'DOOR', hollow: true }],
    trail: [{ x: 0.5, z: 0.5 }, { x: 1.0, z: 1.0 }],
  });
  // 这三个谓词直接从 games/fps-demo/adapter.mjs 抄过来 —— 判据怎么认，这里就怎么禁
  const isGreen = (rr, g, b) => g > 90 && g > rr * 1.8 && g > b * 1.8;
  const isBlue = (rr, g, b) => b > 120 && b > rr * 1.6 && b > g * 1.4;
  const isWhite = (rr, g, b) => rr > 200 && g > 200 && b > 200;
  const hit = { green: 0, blue: 0, white: 0 };
  for (let i = 0; i < r.rgb.length; i += 3) {
    const [a, b, c] = [r.rgb[i], r.rgb[i + 1], r.rgb[i + 2]];
    if (isGreen(a, b, c)) hit.green++;
    if (isBlue(a, b, c)) hit.blue++;
    if (isWhite(a, b, c)) hit.white++;
  }
  assert.deepEqual(hit, { green: 0, blue: 0, white: 0 }, `小地图里出现了判据色：${JSON.stringify(hit)}`);
});

// ─────────────────────────────────────────────────────── 4. 标号
test('标号：cellLabel ↔ blockRect 往返，大小写都认，越界必须报 null', () => {
  assert.equal(cellLabel(0, 0, 8), 'A1');
  assert.equal(cellLabel(7, 15, 8), 'A2');
  assert.equal(cellLabel(8, 0, 8), 'B1');
  assert.equal(cellLabel(63, 63, 8), 'H8');

  const b = blockRect('D7', 8, 8, 8, 64, 64);
  assert.deepEqual([b.c0, b.r0, b.c1, b.r1], [24, 48, 31, 55]);
  assert.deepEqual(blockRect('d7', 8, 8, 8, 64, 64), b, '小写也要认（模型经常回小写）');
  assert.equal(blockRect('I1', 8, 8, 8, 64, 64), null, 'I 列不存在');
  assert.equal(blockRect('A9', 8, 8, 8, 64, 64), null, '第 9 行不存在');
  assert.equal(blockRect('乱写', 8, 8, 8, 64, 64), null);
});

test('标号：块的列/行数就是 canva 上印的那些（A..H / 1..8）', () => {
  const wm = grid({ nx: 64, nz: 64, floorOf: () => 0 });
  const view = makeView(wm, { targetPx: 512, maxScale: 8, labels: 8 });
  assert.equal(view.labelStep, 8);
  assert.equal(view.cols, 8);
  assert.equal(view.rows, 8);
  // 世界 → 标号
  const [x, z] = view.worldOf(28, 50);
  assert.equal(view.labelAt(x, z), 'D7');
  // 像素 → 格 → 标号，和上面一致（三条路必须给同一个答案）
  const [px, py] = view.toPx(x, z);
  assert.equal(view.labelOf(...view.cellAt(px, py)), 'D7');
});

test('地标 = 能站的那一格：块中心在墙里时要吸附，并且如实报偏移', () => {
  // 8×8 块的地图，D7（col 24..31 / row 48..55）整块是墙，只有边上一格能站
  const wm = grid({
    nx: 64, nz: 64,
    floorOf: () => 0.0,
    walkOf: (c, r) => !(c >= 24 && c <= 31 && r >= 48 && r <= 55) || (c === 24 && r === 50),
  });
  const view = makeView(wm, { targetPx: 512, maxScale: 8, labels: 8 });
  const s = standCellFor(wm, view, 'D7');
  assert.ok(s.ok, s.why);
  assert.ok(wm.walk[s.row * wm.nx + s.col], '吸附到的格必须能站');
  assert.ok(s.moved > 0, '整块都是墙，偏移必须 > 0（不报 = 上层以为点到了原地）');
  assert.ok(s.moved < 1.5, `吸得太远（${s.moved} m）—— 那就不是"附近"了`);

  // 整块没数据 → 老实失败，不许瞎指一个地方
  const wm2 = grid({ nx: 64, nz: 64, floorOf: (c, r) => (r >= 40 ? null : 0) });
  const s2 = standCellFor(wm2, makeView(wm2, { targetPx: 512, maxScale: 8, labels: 8 }), 'D7');
  assert.ok(!s2.ok || s2.row < 40, '没数据的地方不该"找到"站位');
});

// ─────────────────────────────────────────────────────── 5. 点选寻路
test('点选寻路：路线不穿墙（每一格都必须能站）', () => {
  // 一堵竖墙（col 20）中间留门（row 18..22），目标在墙东侧
  const wm = grid({
    nx: 60, nz: 40,
    floorOf: () => 0,
    walkOf: (c, r) => !(c === 20 && !(r >= 18 && r <= 22)),
  });
  const view = makeView(wm, { targetPx: 480, maxScale: 8, labels: 8 });
  const pose = { x: wm.x0 + 5 * wm.cell, z: wm.z0 + 20 * wm.cell, yaw: 90 };
  const plan = planToLabel(wm, 'H5', pose, { view });
  assert.ok(plan.ok, plan.why);
  assert.ok(plan.length > 0);
  for (const [x, , z] of plan.path) {
    const i = Math.round((z - wm.z0) / wm.cell) * wm.nx + Math.round((x - wm.x0) / wm.cell);
    assert.ok(wm.walk[i], `路线穿墙了：(${x.toFixed(2)}, ${z.toFixed(2)})`);
  }
  // 而且必须真的从门口过（不许从墙里"直线"过去）
  const throughDoor = plan.path.some(([, , z]) => {
    const r = Math.round((z - wm.z0) / wm.cell);
    return r >= 18 && r <= 22;
  });
  assert.ok(throughDoor, '路线没有经过门洞 —— 那是穿墙过来的');
});

// ─────────────────────────────────────────────────────── 6. 视野锥
/** 渲染两次（有 pose / 无 pose）相减 → "只有锥子和箭头会变的像素" */
function coneMask(wm, pose, o = {}) {
  const a = renderMinimap(wm, { ...o, pose });
  const b = renderMinimap(wm, { ...o, pose: null });
  const set = new Set();
  for (let i = 0; i < a.rgb.length; i += 3) {
    if (a.rgb[i] !== b.rgb[i] || a.rgb[i + 1] !== b.rgb[i + 1] || a.rgb[i + 2] !== b.rgb[i + 2]) set.add(i / 3);
  }
  return { set, view: a.view };
}

test('视野锥：墙前算"看得见"，墙后算"看不见"（不许穿墙）', () => {
  // 4×4 m 房间，正前方 1.5 m 处一堵墙
  const wm = grid({
    nx: 40, nz: 40,
    floorOf: () => 0,
    walkOf: (c, r) => !(r === 20),
  });
  const pose = { x: 2.0, z: 0.5, yaw: 0 };          // yaw 0 = +Z（南）= 图上向下
  const { set, view } = coneMask(wm, pose, { legend: false, compass: false, grid: false });
  const at = (x, z) => {
    const [px, py] = view.toPx(x, z);
    return set.has(Math.round(py) * view.w + Math.round(px));
  };
  assert.ok(at(2.0, 1.4), '墙前 0.9 m 应该看得见（锥内）');
  assert.ok(!at(2.0, 2.6), '墙后 1.1 m 不该被锥子覆盖 —— 那就是"穿墙看"');
  assert.ok(!at(2.0, -0.6), '背后不该在锥内');
  assert.ok(!at(3.6, 0.6), '右侧 90° 外不该在锥内（FOV 66°）');
});

test('视野锥：跟着朝向转（yaw 90 → 看 −X，不是 +X）', () => {
  const wm = grid({ nx: 60, nz: 60, floorOf: () => 0 });
  const pose = { x: 3.0, z: 3.0, yaw: 90 };         // 90 = −X（西）
  const { set, view } = coneMask(wm, pose, { legend: false, compass: false, grid: false });
  const at = (x, z) => {
    const [px, py] = view.toPx(x, z);
    return set.has(Math.round(py) * view.w + Math.round(px));
  };
  assert.ok(at(1.6, 3.0), 'yaw 90 应该朝 −X 看');
  assert.ok(!at(4.4, 3.0), 'yaw 90 不该朝 +X 看 —— 口径反了（atan2 写成图形学那套了）');
});

// ─────────────────────────────────────────────────────── 7. 存档
test('走行图存档：dump/load 往返逐位一致（含 NaN）', () => {
  const wm = grid({ nx: 33, nz: 17, floorOf: (c, r) => ((c + r) % 5 === 0 ? null : 0.1 * c) });
  wm.ceil[5] = 2.5;
  const back = loadWalkmap(JSON.parse(JSON.stringify(dumpWalkmap(wm))));
  assert.equal(back.nx, wm.nx);
  assert.equal(back.cell, wm.cell);
  for (let i = 0; i < wm.walk.length; i++) assert.equal(back.walk[i], wm.walk[i], `walk[${i}]`);
  for (let i = 0; i < wm.floor.length; i++) {
    const a = wm.floor[i], b = back.floor[i];
    if (!(a === a)) assert.ok(!(b === b), `floor[${i}] 应该是 NaN`);
    else assert.ok(Math.abs(a - b) < 0.0011, `floor[${i}] ${a} vs ${b}`);
  }
  assert.ok(Math.abs(back.ceil[5] - 2.5) < 0.0011);
});

// ─────────────────────────────────────────────────────── 8. 给模型的文字
test('文字说明：报到"我在哪个标号 / 朝哪 / 图例怎么读"，并且不报血量那种状态', () => {
  const wm = grid({ nx: 64, nz: 64, floorOf: () => 0 });
  const view = makeView(wm, { targetPx: 512, maxScale: 8, labels: 8 });
  const [x, z] = view.worldOf(28, 50);
  const txt = describeMinimap(view, { pose: { x, z, yaw: 0, y: 1.2 }, fovDeg: 66, rangeM: 5 });
  assert.match(txt, /D7/, '必须说出我在哪个标号');
  assert.match(txt, /朝南/, 'yaw 0 是 +Z 也就是南');
  assert.match(txt, /斜纹/, '必须解释斜纹');
  assert.match(txt, /越亮越高/, '必须解释亮度=高度');
  assert.doesNotMatch(txt, /血|弹药|进度/, '地图不是仪表盘');
});

test('方位换算：yaw 0=南 / 90=西 / 180=北 / 270=东（顺时针，见 compassOf 的注释）', () => {
  assert.match(compassOf(0), /^南/);
  assert.match(compassOf(90), /^西/, 'dir=(−sin,cos) ⇒ yaw 90 指 −X = 西');
  assert.match(compassOf(180), /^北/);
  assert.match(compassOf(270), /^东/);
  assert.match(compassOf(-90), /^东/, '负数也要归一（−90 = 270 = 东）');
  assert.equal(textWidth('AB', 2), 2 * 6 * 2 - 2);
});
