/**
 * TSDF 的单元测试。**全部用解析可算的几何**（一个平面），不依赖数据集。
 *
 * 关键约定（改代码前先读）：
 *   · 相机 yaw=0 pitch=0 看向 +z；深度图是**前向深度** Z
 *   · 常数深度图 == 垂直于视轴的平面 z = Z0
 *   · sdf > 0 = 空（在表面前，即 z < Z0 一侧）；sdf < 0 = 实体
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Tsdf, blockKey } from '../packages/visual/tsdf.js';

const W = 64, H = 48, F = 60;
const CAM = { pos: [0, 0, 0], yaw: 0, pitch: 0, f: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 };

function constDepth(z, w = W, h = H) {
  const d = new Float32Array(w * h).fill(z);
  return d;
}

test('blockKey 唯一且可逆边界', () => {
  const seen = new Set();
  for (let x = -2; x <= 2; x++) for (let y = -2; y <= 2; y++) for (let z = -2; z <= 2; z++) {
    const k = blockKey(x, y, z);
    assert.ok(k >= 0);
    assert.ok(!seen.has(k), `撞 key ${x},${y},${z}`);
    seen.add(k);
  }
  assert.equal(blockKey(512, 0, 0), -1);
  assert.equal(blockKey(0, 0, -513), -1);
});

test('常数深度图 → 平面 z=Z0，符号正确', () => {
  const t = new Tsdf({ voxel: 0.1 });
  const Z0 = 2.0;
  const r = t.integrate(constDepth(Z0), W, H, CAM);
  assert.ok(r.rays > 0, '应该有光线');

  // 中心附近：视轴方向
  const s0 = t.sdfWorld(0, 0, Z0);
  assert.ok(Math.abs(s0) < 0.02, `表面处 sdf 应≈0，实际 ${s0}`);
  const near = t.sdfWorld(0, 0, Z0 - 0.2);
  assert.ok(near > 0.1, `表面前（z<Z0）应为空，实际 ${near}`);
  const far = t.sdfWorld(0, 0, Z0 + 0.2);
  assert.ok(far < -0.1, `表面后（z>Z0）应为实体，实际 ${far}`);
});

test('平面整体位置误差 < 1 cm（不含视场边缘）', () => {
  const t = new Tsdf({ voxel: 0.1 });
  const Z0 = 2.0;
  t.integrate(constDepth(Z0), W, H, CAM);
  const errs = [];
  for (let x = -0.4; x <= 0.4; x += 0.02) {
    for (let y = -0.3; y <= 0.3; y += 0.02) {
      // 沿 +z 找零交叉
      let prev = t.sdfWorld(x, y, 0.5), zc = NaN;
      for (let z = 0.55; z < 4; z += 0.01) {
        const s = t.sdfWorld(x, y, z);
        if (Number.isNaN(s)) { prev = NaN; continue; }
        if (prev === prev && (prev > 0) !== (s > 0)) { zc = z - 0.01 * s / (s - prev); break; }
        prev = s;
      }
      if (zc === zc) errs.push(Math.abs(zc - Z0));
    }
  }
  assert.ok(errs.length > 200, `有效点太少 ${errs.length}`);
  errs.sort((a, b) => a - b);
  const med = errs[errs.length >> 1], p90 = errs[Math.floor(errs.length * 0.9)];
  assert.ok(med < 0.01, `中位 ${med}`);
  assert.ok(p90 < 0.02, `P90 ${p90}`);
});

test('重复融合同一帧不改变表面位置（加权平均正确）', () => {
  const t = new Tsdf({ voxel: 0.1 });
  t.integrate(constDepth(2.0), W, H, CAM);
  const a = t.sdfWorld(0, 0, 2.0);
  for (let i = 0; i < 5; i++) t.integrate(constDepth(2.0), W, H, CAM);
  const b = t.sdfWorld(0, 0, 2.0);
  assert.ok(Math.abs(a - b) < 1e-3, `${a} → ${b}`);
});

test('两帧深度不一致时按权重平均，不会跳到其中一帧', () => {
  const t = new Tsdf({ voxel: 0.1 });
  t.integrate(constDepth(2.0), W, H, CAM);
  t.integrate(constDepth(2.2), W, H, CAM);
  // 表面应落在 2.0 与 2.2 之间
  let zc = NaN, prev = NaN;
  for (let z = 1.5; z < 2.6; z += 0.01) {
    const s = t.sdfWorld(0, 0, z);
    if (Number.isNaN(s)) { prev = NaN; continue; }
    // prev 是 NaN 时不能当成"符号变了" —— 那是带子边界，不是零交叉
    if (prev === prev && (prev > 0) !== (s > 0)) { zc = z; break; }
    prev = s;
  }
  assert.ok(zc > 2.02 && zc < 2.18, `零交叉应在中间，实际 ${zc}`);
});

test('NaN / 太近太远的深度被忽略', () => {
  const t = new Tsdf({ voxel: 0.1 });
  const d = constDepth(2.0);
  for (let i = 0; i < 100; i++) d[i] = NaN;
  d[200] = 0.05;          // 比 zMin 近
  d[201] = 40;            // 比 zMax 远
  const r = t.integrate(d, W, H, CAM);
  assert.ok(r.rays < W * H);
  assert.ok(r.rays > W * H * 0.9);
});

test('mask 生效', () => {
  const t = new Tsdf({ voxel: 0.1 });
  const mask = new Uint8Array(W * H);
  mask.fill(1, 0, W * H / 2);
  const r = t.integrate(constDepth(2.0), W, H, CAM, { mask });
  assert.ok(Math.abs(r.rays - W * H / 2) < 2, `${r.rays}`);
});

test('stride 跳采样：光线数按平方下降', () => {
  const t = new Tsdf({ voxel: 0.1 });
  const r1 = t.integrate(constDepth(2.0), W, H, CAM, { stride: 1 });
  const t2 = new Tsdf({ voxel: 0.1 });
  const r2 = t2.integrate(constDepth(2.0), W, H, CAM, { stride: 2 });
  assert.ok(Math.abs(r2.rays - r1.rays / 4) < r1.rays * 0.02, `${r1.rays} vs ${r2.rays}`);
});

test('滚动窗口：跑远之后老块被淘汰，并且打了日志', () => {
  const logs = [];
  const t = new Tsdf({ voxel: 0.1, windowM: 20, log: (m) => logs.push(m) });
  t.integrate(constDepth(2.0), W, H, CAM);
  const before = t.blocks.size;
  assert.ok(before > 0);
  const far = { ...CAM, pos: [300, 0, 300] };
  for (let i = 0; i < 10; i++) {
    t.center = far.pos;                       // 触发窗口判定
    t.integrate(constDepth(2.0), W, H, far);
  }
  assert.ok(logs.some((m) => m.includes('滚动窗口淘汰')), '应该有淘汰日志');
  assert.equal(t.stats.evictedWindow > 0, true);
});

test('容量上限：块数不超过 maxBlocks', () => {
  const logs = [];
  const t = new Tsdf({ voxel: 0.1, maxBlocks: 12, log: (m) => logs.push(m) });
  const box = { ...CAM, pos: [0, 0, 1.5], yaw: 30, pitch: 25 };
  for (let i = 0; i < 8; i++) {
    t.center = [Math.cos(i) * 6, 0, Math.sin(i) * 6];
    t.integrate(constDepth(4.0), W, H, box);
  }
  assert.ok(t.blocks.size <= 12, `块数 ${t.blocks.size}`);
});

test('存盘 / 读盘 往返一致', () => {
  const t = new Tsdf({ voxel: 0.1 });
  t.integrate(constDepth(2.0), W, H, CAM);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsdf-'));
  const file = path.join(dir, 'w.tsdf');
  const r = t.save(file);
  assert.ok(fs.existsSync(file));
  assert.ok(!fs.existsSync(`${file}.tmp`), '临时文件应已 rename');
  assert.ok(r.bytes > 0);

  const t2 = Tsdf.load(file);
  assert.equal(t2.blocks.size, t.blocks.size);
  assert.equal(t2.voxel, t.voxel);
  for (const [x, y, z] of [[0, 0, 2], [0.05, -0.1, 1.9], [0.2, 0.2, 2.1]]) {
    const a = t.sdfWorld(x, y, z), b = t2.sdfWorld(x, y, z);
    assert.ok(Math.abs(a - b) < 1e-6, `${x},${y},${z}: ${a} vs ${b}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('性能冒烟：640×360 单帧融合不炸（真实节奏看 tools/bench.mjs）', () => {
  const w = 640, h = 360, f = 257;
  const cam = { pos: [0, 1.6, 0], yaw: 0, pitch: 0, f, cx: w / 2 - 0.5, cy: h / 2 - 0.5 };
  const d = new Float32Array(w * h).fill(4.0);
  const t = new Tsdf({ voxel: 0.1, carve: false });
  // 先跑一小帧预热 JIT（冷启动那一下包含编译，不是真实节奏；真实节奏看 tools/bench.mjs）
  t.integrate(new Float32Array(160 * 90).fill(4.0), 160, 90,
    { ...cam, f: 64, cx: 79.5, cy: 44.5 }, { stride: 4 });
  const r = t.integrate(d, w, h, cam);
  // 全分辨率 stride1 本来就不是运行档（实测 255 ms，见 bench）。这里只防突然变几十倍。
  assert.ok(r.ms < 900, `单帧 ${r.ms.toFixed(1)} ms`);
});

test('性能：自由空间侵蚀的代价（320×180 stride2，含侵蚀 < 60 ms）', () => {
  // 侵蚀是沿着**整条光线**走的（不是 4 体素的带子），所以它比融合本身还贵。
  // 换来的是"挖掉的方块会消失"（probe-change.mjs：幽灵 235 → 0）。
  const w = 320, h = 180, f = 128;
  const cam = { pos: [0, 1.6, 0], yaw: 0, pitch: 0, f, cx: w / 2 - 0.5, cy: h / 2 - 0.5 };
  const d = new Float32Array(w * h).fill(4.0);
  const t = new Tsdf({ voxel: 0.1, carve: true });
  t.integrate(d, w, h, cam, { stride: 2 });          // 预热
  const r = t.integrate(d, w, h, cam, { stride: 2 });
  assert.ok(r.ms < 60, `单帧含侵蚀 ${r.ms.toFixed(1)} ms`);
});
// 🔴 回归：块池在**帧中途扩容**时，不能把后半帧的体素写进已被换掉的老数组。
// 背景：cap 初始 512 块，_reserve 会 new 一对新数组；integrate 里缓存的 S/W 若不重取，
// 那一帧剩下的所有写入都落进垃圾数组 —— 不报错、不报警，只是地图缺一大块。
// 实测代价：natopen 真值覆盖率 82.4% → 68.5%（修好窗口 bug 之后才露出来）。
// 造法：一帧宽视场（f=120，512×384）的远处平面，独占 1500+ 块 ⇒ 必然在帧中途跨过 512。
test('块池帧中途扩容后，同帧剩下的面不能丢', () => {
  const w = 512, h = 384, f = 120, far = 20;
  const cam = { pos: [0, 0, 0], yaw: 0, pitch: 0, f, cx: w / 2 - 0.5, cy: h / 2 - 0.5 };
  const t = new Tsdf({ voxel: 0.1, trunc: 0.3, zMax: 48 });
  t.integrate(constDepth(far, w, h), w, h, cam);
  assert.ok(t.used > 1000, `这一帧必须独占上千块，实际 ${t.used}`);
  let hit = 0, tot = 0;
  for (let x = -28; x <= 28.001; x += 1) for (let y = -18; y <= 18.001; y += 1) {
    const s = t.sdfWorld(x, y, far);
    tot++;
    if (Number.isFinite(s) && Math.abs(s) < 0.03) hit++;
  }
  assert.ok(hit / tot > 0.95, `扩容后这面墙不该有洞，命中 ${hit}/${tot}`);
});

/**
 * 走格子必须**只走截断带**（2026-12-02 修的那个静默浪费）。
 *
 * 原来的上界写的是绝对深度 `Z + μ`，而 `tmx/tmy/tmz` 是相对起点的距离 ⇒
 * 每根光线都要从 `Z − μ` 再往前走 `Z + μ`，一般多走 ~100 格空路。
 * 症状只有"慢 5~10 倍"，看不出错 —— 所以用两个深度对比：
 * 更新数只该随**带体积**变，不该随 Z 变。
 */
test('走格子只走截断带：迭代数不随深度线性增长', () => {
  // 🔴 注意看的是 `iters`（走格子次数）不是 `updates`（带内体素数）：
  //    空跑的那些迭代**不产生更新**，所以拿 updates 完全看不出这个 bug（实测 1.00×）。
  const perRay = (Z) => {
    const t = new Tsdf({ voxel: 0.1, trunc: 0.2 });
    const r = t.integrate(constDepth(Z), W, H, CAM);
    return r.iters / r.rays;
  };
  const near = perRay(2.0);
  const far = perRay(14.0);
  // 带子只有 ±μ=0.2 m ⇒ 每根光线最多几格。带子长度和 Z 无关，比值该 ≈1。
  assert.ok(far < near * 1.5, `每根光线的迭代数不该随深度涨：Z=2 → ${near.toFixed(1)}，Z=14 → ${far.toFixed(1)}`);
});

/**
 * 带外不能有数据：`Z0 ± (μ + 两格)` 之外必须没分配（W=0 ⇒ sdfWorld 是 NaN）。
 * 这条是上面的正确性半边 —— 上界收得太狠会把带子边缘削掉。
 */
test('截断带完整：带内有一侧数据，带外没数据', () => {
  const t = new Tsdf({ voxel: 0.1, trunc: 0.2 });
  const Z0 = 3.0;
  t.integrate(constDepth(Z0), W, H, CAM);
  for (const dz of [-0.15, 0, 0.15]) {
    const s = t.sdfWorld(0, 0, Z0 + dz);
    assert.ok(Number.isFinite(s), `带内 z=${Z0 + dz} 应该有数据`);
  }
  // 视轴方向 ±0.8 m 已经在带外（μ=0.2，留足余量避开斜向光线的覆盖）
  for (const dz of [-0.8, 0.8]) {
    const s = t.sdfWorld(0, 0, Z0 + dz);
    assert.ok(Number.isNaN(s), `带外 z=${Z0 + dz} 不该有数据，实际 ${s}`);
  }
});
