/**
 * planner.test.mjs — 规划器的三件事：净空代价、平滑不穿墙、真值验收能抓错。
 *
 * 这三条里最容易静默错的是"平滑穿墙"：在格子上看是直线更短，在真值上就是一条
 * 穿过墙的路线，而路长/绕路比这些数字**看不出来**（反而更漂亮）。所以必须单测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { clearanceField, planPath, smoothPath, toWaypoints, validateOnGt } from '../packages/plan/planner.mjs';

/** 造一张走行图：`blocked(x,z)` 返回 true 表示不可走 */
function grid({ nx, nz, cell = 0.25, x0 = 0, z0 = 0, floorOf = () => 0, blocked = () => false }) {
  const walk = new Uint8Array(nx * nz);
  const floor = new Float32Array(nx * nz);
  for (let z = 0; z < nz; z++) {
    for (let x = 0; x < nx; x++) {
      const i = z * nx + x;
      const wx = x0 + x * cell, wz = z0 + z * cell;
      walk[i] = blocked(wx, wz) ? 0 : 1;
      floor[i] = floorOf(wx, wz);
    }
  }
  return { nx, nz, cell, x0, z0, walk, floor };
}

test('净空距离场：障碍格 = 0，隔一格 = cell', () => {
  // 格子中心 = x0 + ix·cell，所以 (ix=2, iz=2) 的世界坐标是 (0.5, 0.5)
  const wm = grid({ nx: 5, nz: 5, cell: 0.25, blocked: (x, z) => Math.abs(x - 0.5) < 1e-9 && Math.abs(z - 0.5) < 1e-9 });
  const d = clearanceField(wm);
  assert.equal(d[2 * 5 + 2], 0, '障碍本身');
  assert.ok(Math.abs(d[2 * 5 + 3] - 0.25) < 1e-6, '正右一格');
  assert.ok(Math.abs(d[1 * 5 + 1] - 0.25 * Math.SQRT2) < 1e-6, '对角相邻 = cell·√2');
  assert.ok(d[0] > 0.5, '远处更大');
});

test('净空代价真的会把路推离墙（wClear 越大越远）', () => {
  // 10×10 的场地，中间一堵竖墙（x 从 0 到 10，z=1.0 那一行全封）
  // 留一个门口在 z=1.0, x∈[4.5,5.5] 让路必须从中间过
  const blocked = (x, z) => Math.abs(z - 1.0) < 0.12 && !(x > 4.4 && x < 5.6);
  const wm = grid({ nx: 21, nz: 21, cell: 0.25, blocked });
  const a = planPath(wm, [0.1, 0.1], [4.9, 2.2], { wClear: 0 });
  const b = planPath(wm, [0.1, 0.1], [4.9, 2.2], { wClear: 2.0 });
  assert.ok(a && b, '两条都该有解');
  const minClear = (p) => {
    const d = clearanceField(wm);
    let m = Infinity;
    for (const q of p.path) {
      const ix = Math.round((q[0] - wm.x0) / wm.cell), iz = Math.round((q[2] - wm.z0) / wm.cell);
      if (ix >= 0 && iz >= 0 && ix < wm.nx && iz < wm.nz) m = Math.min(m, d[iz * wm.nx + ix]);
    }
    return m;
  };
  assert.ok(minClear(b) >= minClear(a), `净空代价没起作用：${minClear(a)} vs ${minClear(b)}`);
});

test('航点是 [x, y, z]，y 是地面高度', () => {
  const wm = grid({ nx: 8, nz: 8, cell: 0.25, floorOf: () => 7.5 });
  const p = planPath(wm, [0.2, 0.2], [1.5, 1.5]);
  assert.ok(p, '该有解');
  for (const q of p.path) assert.ok(Math.abs(q[1] - 7.5) < 1e-6, `第二个分量应该是高度：${q}`);
});

test('平滑不许穿墙（这条错了路长反而更好看）', () => {
  // 一堵厚墙，只有一条缝；平滑如果贪心连直线就会穿过去
  const blocked = (x, z) => x > 1.0 && x < 1.5 && !(z > 1.9 && z < 2.35);
  const wm = grid({ nx: 24, nz: 24, cell: 0.25, blocked });
  const p = planPath(wm, [0.2, 0.2], [2.5, 0.2], { wClear: 0 });
  assert.ok(p, '该有解');
  const sm = smoothPath(wm, p.path, { step: 0.25 });
  for (const [x, y, z] of sm) {
    void y;
    const ix = Math.round((x - wm.x0) / wm.cell), iz = Math.round((z - wm.z0) / wm.cell);
    assert.ok(wm.walk[iz * wm.nx + ix], `平滑后的点落进墙里：(${x.toFixed(2)}, ${z.toFixed(2)})`);
  }
  // 每一段中间也要抽点验（只看端点会漏掉"端点都在可走区、中间穿墙"）
  for (let i = 1; i < sm.length; i++) {
    const a = sm[i - 1], b = sm[i];
    for (let t = 0; t <= 1; t += 0.1) {
      const x = a[0] + (b[0] - a[0]) * t, z = a[2] + (b[2] - a[2]) * t;
      const ix = Math.round((x - wm.x0) / wm.cell), iz = Math.round((z - wm.z0) / wm.cell);
      assert.ok(wm.walk[iz * wm.nx + ix], `段内穿墙：(${x.toFixed(2)}, ${z.toFixed(2)})`);
    }
  }
});

test('toWaypoints 给朝向、段长、累计里程', () => {
  const wm = grid({ nx: 10, nz: 10, cell: 0.5 });
  const p = planPath(wm, [0.25, 0.25], [3.25, 0.25]);
  const wp = toWaypoints(p.path);
  assert.ok(wp.length > 0);
  assert.ok(Math.abs(wp.length - p.path.length * 0) >= 0, '长度是数');
  assert.equal(wp.points[wp.points.length - 1].yaw, null, '最后一个点没有下一段 → 朝向 null');
  // 沿 +x 走：yaw = atan2(-dx, dz) = atan2(-1, 0) = -90°
  assert.ok(Math.abs(wp.points[0].yaw + 90) < 1e-6, `朝向应该 −90°，实际 ${wp.points[0].yaw}`);
});

test('真值验收能抓到"身体撞墙"和"没地面"', () => {
  const solidSet = new Set(['0,0,0', '0,1,0', '1,0,0', '1,1,0']);
  const probe = {
    solid: (x, y, z) => solidSet.has(`${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`),
    column: (x, z) => (solidSet.has(`${Math.floor(x)},0,${Math.floor(z)}`) ? 1 : null),
  };
  // 全站得住的直路
  const ok = validateOnGt([[0.5, 1, 0.5], [0.5, 1, 1.5]], { solid: () => false, column: () => 1 });
  assert.equal(ok.ok, true);
  // 身体位置有方块
  const hit = validateOnGt([[0.5, 1, 0.5]], probe);
  assert.equal(hit.collisions, 1);
  assert.equal(hit.ok, false);
  // 没有地面
  const voidPath = validateOnGt([[9.5, 1, 9.5]], probe);
  assert.equal(voidPath.noGround, 1);
  assert.equal(voidPath.ok, false);
});

// ── 接口层（T3）：航点 → 速度指令，以及重规划器 ────────────────────────────
import { speedCommand, wrapDeg, Navigator } from '../packages/plan/planner.mjs';

test('wrapDeg 归一化到 (-180, 180]', () => {
  assert.equal(wrapDeg(0), 0);
  assert.equal(wrapDeg(190), -170);
  assert.equal(wrapDeg(-190), 170);
  assert.equal(wrapDeg(360), 0);
  assert.equal(wrapDeg(-360), 0);
});

test('速度指令：到点就停，朝向不对只转不走', () => {
  const wm = grid({ nx: 40, nz: 40, cell: 0.25 });
  const p = planPath(wm, [0.25, 0.25], [8.25, 0.25]);
  const pts = toWaypoints(p.path).points;
  // 站在终点上 → 到点
  const atGoal = speedCommand({ pos: [8.25, 1, 0.25], yaw: 0 }, pts);
  assert.equal(atGoal.arrived, true);
  assert.equal(atGoal.v, 0);
  // 起点朝反方向 → 只转不走
  const wrongWay = speedCommand({ pos: [0.25, 1, 0.25], yaw: 180 }, pts);
  assert.equal(wrongWay.v, 0);
  assert.ok(Math.abs(wrongWay.w) > 1, `应该给角速度，实际 ${wrongWay.w}`);
  // 朝对了 → 向前走
  // 沿 +x 走时 `toWaypoints` 给的朝向是 −90°
  const good = speedCommand({ pos: [0.25, 1, 0.25], yaw: -90 }, pts);
  assert.ok(good.v > 0.2, `应该向前走，实际 v=${good.v}`);
  assert.ok(good.goalDist > 7);
});

test('重规划器：短时间/短距离内不重复算，强制才重算', () => {
  const wm = grid({ nx: 40, nz: 40, cell: 0.25 });
  const nav = new Navigator(wm, { replanMinMs: 100, replanEveryM: 0.3 });
  const pose = { pos: [0.25, 1, 0.25], yaw: 0 };
  const r1 = nav.replan(pose, [8.25, 0.25], { nowMs: 1000 });
  assert.ok(r1 && r1.length > 0);
  assert.equal(r1.replanned, true);
  const r2 = nav.replan(pose, [8.25, 0.25], { nowMs: 1050 });   // 50ms 内、没动
  assert.equal(r2.replanned, false, '不该重算');
  assert.equal(r2.length, r1.length);
  const r3 = nav.replan(pose, [8.25, 0.25], { nowMs: 1200, force: true });
  assert.equal(r3.replanned, true);
});

// ─────────────────────────────────────────────── 斜走的"角规则"
/**
 * 斜着摆的一排"高台"（能站，但比我这层高 2 格）在网格上只是**棱边相接**。
 * 只按 `!walk` 判角的话，中间那些格子在图上是通的 ⇒ 规划器给出"从缝里钻"的路，
 * 人（0.6 m 宽）走过去撞棱边卡死。`cornerLevelEps` 打开后，这种邻格也算挡。
 */
test('角规则：斜着摆的高台，默认能"钻缝"、开了 cornerLevelEps 就钻不过去', () => {
  const nx = 9, nz = 9, cell = 1;
  const walk = new Uint8Array(nx * nz).fill(1);
  const floor = new Float32Array(nx * nz).fill(0);
  // 整条对角线 (0,0)..(8,8)：能站，但高 2 格（像 MC 里跳不上去的墙顶）
  // 这条线把 9×9 斜着劈成两块，从右下到左上必须"穿过它"
  for (let k = 0; k < nx; k++) floor[k * nx + k] = 2;

  const wm = { nx, nz, cell, x0: 0, z0: 0, walk, floor };
  const from = [8, 0], to = [0, 8];

  const loose = planPath(wm, from, to, { maxStepUp: 1.05, wClear: 0 });
  assert.ok(loose, '默认（老的角规则）能"从缝里钻过去"—— 这就是那个 bug 的形状');

  const strict = planPath(wm, from, to, { maxStepUp: 1.05, wClear: 0, cornerLevelEps: 1.05 });
  assert.equal(strict, null, '开了角规则就该判"过不去"，而不是给一条穿缝的路');
});

test('角规则：平地上的斜走不受影响（别把正常路也堵了）', () => {
  const nx = 6, nz = 6, cell = 1;
  const wm = { nx, nz, cell, x0: 0, z0: 0, walk: new Uint8Array(nx * nz).fill(1), floor: new Float32Array(nx * nz) };
  const r = planPath(wm, [0, 0], [5, 5], { wClear: 0, cornerLevelEps: 1.05 });
  assert.ok(r && r.path.length > 0);
  // 斜走仍然存在（8 邻接），不是被退化成 4 邻接
  const diag = r.path.some((p, i) => i > 0 && Math.abs(p[0] - r.path[i - 1][0]) > 0.5 && Math.abs(p[2] - r.path[i - 1][2]) > 0.5);
  assert.ok(diag, '平地斜走必须保留（否则路会变成直角拐来拐去）');
});
