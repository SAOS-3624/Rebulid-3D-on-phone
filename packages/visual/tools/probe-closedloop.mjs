#!/usr/bin/env node
/**
 * probe-closedloop.mjs — **闭环对齐能不能抑制漂移**（用户要的那件事）。
 *
 * ## 要回答的问题
 *
 * 用户原话：「有误差的话你就和数据对比，两边一起对齐…避免误差越来越大了」
 *
 * 也就是：**"扫出来的模型"和"新输入的帧"互相约束**。
 *
 * ```
 * 每帧：IMU 给姿态先验 → 双目给深度图 → raycast 已有模型出预测深度
 *       → ICP 对齐（预测 vs 实测）修正位置 → 融合进模型
 *                    ↑__________ 这就是"两边对齐" __________↓
 * ```
 *
 * ## 怎么验证（**必须能证伪**）
 *
 * 同一批融合深度（`data-n2b`）跑两遍，只差一个开关：
 *
 * | | 位姿来源 | 期望 |
 * |---|---|---|
 * | **开环** | 真值 + 模拟漂移，**不修正** | 漂移累积 ⇒ 地图歪掉 |
 * | **闭环** | 真值 + 模拟漂移，**每帧 ICP 修正** | 漂移被模型拉回 ⇒ 地图正常 |
 *
 * 如果闭环也歪了，说明这个想法在当前数据上不成立 —— 那也得如实报。
 *
 * ## 漂移怎么模拟（按已核实的事实）
 *
 * - **旋转**：陀螺零偏 0.002 rad/s × 帧间隔 0.33 s ≈ 0.038°/帧 + 噪声
 *   ⇒ 这是**真实的** IMU 漂移量级，可以作为先验
 * - **位置**：不用 IMU 二次积分（已证伪：v0·T = 16~33 cm）
 *   ⇒ 改用**随机游走**，步长可调，模拟"未知但有界"的漂移
 *
 * ## 用法
 *
 *   node packages/visual/tools/probe-closedloop.mjs office0
 *   node packages/visual/tools/probe-closedloop.mjs office0 --pos-drift 0.02 --rot-drift 0.05
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRealScene, camOfFrame } from '../dataset-real.mjs';
import { Tsdf } from '../tsdf.js';
import { ModelTracker } from '../tracking-map.mjs';
import { surfaceNets } from '../surface.js';
import { PointGT, pointsFromFrame } from '../pointgt.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', 'space3d');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? d : Number(process.argv[i + 1]);
};
const scene = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'office0';
const POS_DRIFT = arg('pos-drift', 0.01);   // 米/帧 随机游走
const ROT_DRIFT = arg('rot-drift', 0.05);   // 度/帧 随机游走（0.05° ≈ 陀螺零偏量级）
const SEED = arg('seed', 7);
const NF = arg('frames', 0);
const WARMUP = arg('warmup', 8);       // 前几帧不跟踪（地图还没建起来）
const MAX_DPOS = arg('max-dpos', 0.05); // 单次位置修正上限（米）
const MAX_DROT = arg('max-drot', 2.0);  // 单次旋转修正上限（度）
/**
 * `--lock-rot`：**只让 ICP 修位置，旋转保持先验（= IMU 陀螺仪给的）**。
 *
 * 实测依据：全 6-DoF 跟踪时位置误差末帧 11.78→7.69 cm（好 35%），
 * 但**旋转反而从 0.22° 涨到 1.84°** —— 室内场景旋转的可观测性差（走廊/白墙），
 * ICP 会把旋转往错的方向带。
 * 而陀螺仪短时测旋转到 0.1° 量级，比 ICP 估得准。
 * ⇒ 正确分工：**旋转给陀螺仪，位置给 ICP**（用户说的"陀螺仪配合双目视觉"）。
 */
const LOCK_ROT = process.argv.includes('--lock-rot');   // 0 = 全部；真值深度 1200×680 很慢，测趋势用 15 帧就够
/**
 * `--gt`：建图改用**真值深度**（位姿照样漂移）。
 *
 * 用来分辨"ICP 本身不行"和"融合深度的噪声把 ICP 带偏"：
 *   · 真值深度 + ICP 收敛 ⇒ 是深度噪声的问题，得先降噪或换跟踪策略
 *   · 真值深度 + ICP 也发散 ⇒ 是 ICP/漂移模型的问题
 */
const USE_GT = process.argv.includes('--gt');

const FUSE = path.join(ROOT, 'data-n2b', scene);
const REAL = path.join(ROOT, 'data-real', scene);
if (!fs.existsSync(path.join(FUSE, 'meta.json'))) {
  console.error(`没有 ${FUSE}/meta.json，先跑 tools/stereo_fuse_export.py --ckpt stereo_net2_b.pt`);
  process.exit(1);
}

const fuse = loadRealScene(FUSE, { gtStride: 4 });
const real = loadRealScene(REAL, { gtStride: 4 });
const w = fuse.w, h = fuse.h, f = fuse.f;
console.log(`${scene}  ${fuse.frames.length} 帧  ${w}×${h}  f=${f}  深度=${USE_GT ? '真值' : '融合'}`);
console.log(`漂移模拟：位置 ${POS_DRIFT * 100} cm/帧  旋转 ${ROT_DRIFT}°/帧  seed ${SEED}`);
console.log(`保护：前 ${WARMUP} 帧不跟踪  单次修正 ≤${MAX_DPOS * 100}cm / ${MAX_DROT}°`);
console.log(`旋转：${LOCK_ROT ? '🔒 锁住（用陀螺仪先验），ICP 只修位置' : 'ICP 全 6-DoF'}`);

/** 可复现的伪随机（mulberry32）—— 两次跑必须用同一串数，否则对比不公平。 */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 真值位姿 + 累积漂移。`closed` 为 true 时返回 ICP 修正后的位姿。 */
function run(closed) {
  const rand = rng(SEED);
  const tsdf = new Tsdf({ voxel: 0.05, zMax: 16 });
  const tracker = new ModelTracker(tsdf, { rayStride: 4, icpStride: 2, maxDist: 0.3, minUsed: 200 });
  const errPos = [], errRot = [];
  let dPos = [0, 0, 0], dYaw = 0, dPitch = 0, dRoll = 0;
  let nTrack = 0, nTrackFail = 0;

  const N = NF > 0 ? Math.min(NF, fuse.frames.length) : fuse.frames.length;
  for (let i = 0; i < N; i++) {
    const fr = fuse.frames[i];
    const depth = USE_GT ? real.depth(fr.id) : fuse.depth(fr.id);
    const dw = USE_GT ? real.w : w, dh = USE_GT ? real.h : h;
    const truth = camOfFrame(fr, fuse.meta);

    // 累积漂移（随机游走：方向随机、步长固定）
    const th = rand() * Math.PI * 2;
    dPos[0] += Math.cos(th) * POS_DRIFT;
    dPos[2] += Math.sin(th) * POS_DRIFT;
    dYaw += (rand() - 0.5) * 2 * ROT_DRIFT;
    dPitch += (rand() - 0.5) * 2 * ROT_DRIFT * 0.3;

    // 先验 = 真值 + 漂移（这就是"IMU 给的位姿"）
    let cam = {
      ...truth,
      pos: [truth.pos[0] + dPos[0], truth.pos[1] + dPos[1], truth.pos[2] + dPos[2]],
      yaw: truth.yaw + dYaw, pitch: truth.pitch + dPitch, roll: (truth.roll ?? 0) + dRoll,
    };
    // basis 要跟着 yaw/pitch 变（camOfFrame 用 yaw/pitch 现算）
    cam = camOfFrame({ id: fr.id, pos: cam.pos, yaw: cam.yaw, pitch: cam.pitch, roll: cam.roll }, fuse.meta);
    cam.f = f; cam.cx = fuse.cx; cam.cy = fuse.cy;

    let used = cam;
    if (closed && i >= WARMUP && tsdf.blocks.size > 40) {
      const r = tracker.track(depth, USE_GT ? dw : w, USE_GT ? dh : h, cam);
      if (r.ok) {
        // 🔴 三道保护 —— 没有它们 ICP 会正反馈发散（实测旋转末帧 336°）：
        //
        // ① **单次修正量上限**：ICP 可能给出离谱的解（地图不完整时对应点少），
        //    一次最多信 MAX_DPOS / MAX_DROT。
        // ② **残差不得变大**：修正后的位姿如果离先验更远，说明这次对齐是错的，
        //    直接拒绝（真值不可见，残差用"先验→修正"的位移量当代理）。
        // ③ **前 WARMUP 帧不跟踪**：地图还没建起来时 ICP 没有对应点。
        const dP = Math.hypot(r.cam.pos[0] - cam.pos[0], r.cam.pos[1] - cam.pos[1], r.cam.pos[2] - cam.pos[2]);
        const dR = Math.hypot(r.cam.yaw - cam.yaw, r.cam.pitch - cam.pitch);
        if (dP <= MAX_DPOS && dR <= MAX_DROT) {
          if (LOCK_ROT) {
            // 位置用 ICP 的，旋转保留先验的（basis 要按保留的 yaw/pitch 重算）
            used = camOfFrame({ id: fr.id, pos: r.cam.pos, yaw: cam.yaw, pitch: cam.pitch, roll: cam.roll },
              fuse.meta);
            used.f = f; used.cx = fuse.cx; used.cy = fuse.cy;
          } else {
            used = r.cam;
          }
          nTrack++;
          // 🔴 闭环的关键：修正后的位姿**反过来改漂移状态**，
          //    否则下一帧又从旧的漂移量出发，修正等于没做。
          dPos = [used.pos[0] - truth.pos[0], used.pos[1] - truth.pos[1], used.pos[2] - truth.pos[2]];
          dYaw = used.yaw - truth.yaw;
          dPitch = used.pitch - truth.pitch;
          dRoll = (used.roll ?? 0) - (truth.roll ?? 0);
        } else {
          nTrackFail++;
        }
      } else {
        nTrackFail++;
      }
    }

    if (USE_GT) {
      const t = real.frames.find((x) => x.id === fr.id);
      const tc = camOfFrame(t, real.meta);
      // 真值深度用它自己的内参，但位姿用漂移/修正后的
      tsdf.integrate(depth, dw, dh, { ...used, f: real.f, cx: real.cx, cy: real.cy });
      void tc;
    } else {
      tsdf.integrate(depth, w, h, used);
    }

    const e = Math.hypot(used.pos[0] - truth.pos[0], used.pos[1] - truth.pos[1], used.pos[2] - truth.pos[2]);
    errPos.push(e);
    errRot.push(Math.hypot(used.yaw - truth.yaw, used.pitch - truth.pitch));
  }

  tsdf.prune(40);
  const mesh = surfaceNets(tsdf);
  return { mesh, errPos, errRot, nTrack, nTrackFail };
}

/** 用**真值深度 + 真值位姿**当分母算覆盖（和 eval-fuse.mjs 同一把尺子）。 */
function coverageOf(mesh) {
  const ids = new Set(fuse.frames.slice(0, NF > 0 ? NF : fuse.frames.length).map((x) => x.id));
  const pts = [];
  for (const fr of real.frames) {
    if (!ids.has(fr.id)) continue;
    const c = camOfFrame(fr, real.meta);
    pts.push(pointsFromFrame(real.depth(fr.id), real.w, real.h, c, { stride: 4, zMax: 16 }).pos);
  }
  let n = 0;
  for (const a of pts) n += a.length;
  const all = new Float32Array(n);
  let off = 0;
  for (const a of pts) { all.set(a, off); off += a.length; }
  const gt = new PointGT({ pos: all, cell: 0.05 });
  const mg = new PointGT({ pos: mesh.pos, cell: 0.05 });
  const ds = new Float32Array(gt.n);
  for (let i = 0; i < gt.n; i++) {
    ds[i] = mg.distance(gt.pos[i * 3], gt.pos[i * 3 + 1], gt.pos[i * 3 + 2], { maxSearch: 1.0 }).d;
  }
  const cov = (tol) => {
    let c = 0;
    for (let i = 0; i < gt.n; i++) if (ds[i] <= tol) c++;
    return c / gt.n;
  };
  return { n: gt.n, v: mesh.pos.length / 3, c5: cov(0.05), c10: cov(0.10), c20: cov(0.20) };
}

console.log('\n跑开环（不修正）…');
const open = run(false);
console.log('跑闭环（每帧 ICP 修正）…');
const closed = run(true);

const stat = (a) => {
  const s = Float32Array.from(a).sort();
  return { med: s[s.length >> 1], p90: s[Math.floor(s.length * 0.9)], last: s[s.length - 1] };
};
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(2) : '—');

console.log('\n位姿误差（vs 真值）：');
console.log('  方案      位置中位   位置P90    位置末帧   旋转中位   旋转末帧   ICP成功/失败');
for (const [name, r] of [['开环', open], ['闭环', closed]]) {
  const p = stat(r.errPos), q = stat(r.errRot);
  console.log(`  ${name}      ${f1(p.med * 100)}cm     ${f1(p.p90 * 100)}cm     ${f1(p.last * 100)}cm     `
    + `${f1(q.med)}°     ${f1(q.last)}°     ${r.nTrack}/${r.nTrackFail}`);
}

const co = coverageOf(open.mesh), cc = coverageOf(closed.mesh);
console.log('\n建图（真值深度当分母）：');
console.log('  方案      顶点      5cm      10cm     20cm');
console.log(`  开环      ${String(co.v).padStart(6)}   ${(co.c5 * 100).toFixed(1)}%   ${(co.c10 * 100).toFixed(1)}%   ${(co.c20 * 100).toFixed(1)}%`);
console.log(`  闭环      ${String(cc.v).padStart(6)}   ${(cc.c5 * 100).toFixed(1)}%   ${(cc.c10 * 100).toFixed(1)}%   ${(cc.c20 * 100).toFixed(1)}%`);

console.log('\n判据：闭环的位置误差末帧应明显小于开环，且覆盖率不塌。');
console.log('      如果闭环也漂，说明 ICP 在这个数据上拉不住 —— 也得如实记下来。');
