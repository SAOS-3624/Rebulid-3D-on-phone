#!/usr/bin/env node
/**
 * probe-loopclosure.mjs — **回环能不能把旋转拉回来**（自由镜头的关键）。
 *
 * ## 为什么做这个
 *
 * `probe-closedloop.mjs` 的结论是"单帧 ICP 旋转不可观，锁旋转更好"——
 * 那是**单帧**的缺陷。用户说得对：锁旋转等于要求人别转，这做不到。
 *
 * 单帧 ICP 旋转退化的原因是**平面退化**：墙和地面上，沿平面滑动和绕法线转
 * 都是自由的，对应点不提供约束。
 *
 * **解药是全局约束**：缓存历史关键帧，等镜头转回来时做**回环**——
 * 远距离的对应关系把旋转钉住。这是"缓存 10~30 帧、和之前的帧对比"的直接实现。
 *
 * ## 怎么验证（必须能证伪）
 *
 * 三组对照，**旋转漂移放大到 0.3°/帧**（模拟自由拍摄，比上次严 6 倍）：
 *
 * | 方案 | 期望 |
 * |---|---|
 * | 开环 | 旋转漂移累积 ⇒ 地图歪 |
 * | 单帧 ICP（v1） | 位置修好但旋转被带偏 |
 * | **单帧 ICP + 回环** | 旋转被回环拉回 |
 *
 * 如果回环也拉不住，就如实记下来 —— 那说明这条路在当前数据上不成立。
 *
 * ## 回环怎么实现（最小可验证版）
 *
 * 1. 关键帧缓存：每 `KF_EVERY` 帧存一份（深度 + 位姿）
 * 2. 候选：从缓存里挑**时间距离 > `LOOP_GAP`** 的关键帧
 * 3. 精配：把候选帧 integrate 到一个**临时 TSDF**，当前帧对齐它
 *    （复用 `ModelTracker`，不用新写 ICP）
 * 4. 门限：内点率 / RMS 不达标就丢弃这次回环
 *
 * 用法：
 *   node packages/visual/tools/probe-loopclosure.mjs office0
 *   node packages/visual/tools/probe-loopclosure.mjs office0 --rot-drift 0.5 --kf-every 5
 *
 * ## `--only`：一次只跑一个模式
 *
 * 第一版把 open / icp / loop 绑在一起跑，46 帧 ×（几何 ICP + 多次光度 ICP）
 * 600 秒连 15 帧都跑不完。现在默认**只跑 `icp`**：
 *
 *   --only open            开环（不修正，只看 IMU 漂移累积）
 *   --only icp             单帧 ICP（几何 + 光度）
 *   --only loop            单帧 ICP + 回环
 *   --only open,icp        逗号分隔也可以（一次进程跑两组，省重复加载数据）
 *
 * ## 降速参数（默认值已按 15 帧 / 300 秒调过）
 *
 *   --ray-stride 4     几何 ICP 的 raycast 步长（**不能到 8**，见下方常量注释）
 *   --icp-stride 2     几何 ICP 的点云采样步长
 *   --photo-stride 6   光度 ICP 的像素步长（4 → 6，像素数 ~1/2.3）
 *   --photo-iter 8     光度 ICP 的最大迭代（6~8）
 *   --cover-stride 8   覆盖率真值点云采样步长（4 → 8，覆盖率耗时 335 s → 20 s）
 *   --frames 15        只跑前 N 帧
 *   --no-cover         跳过建图覆盖率（省约 20 s）
 *   --dbg              逐帧打印 ICP 的 ok/dP/dR/内点，用来定位是哪一帧断的
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRealScene, camOfFrame } from '../dataset-real.mjs';
import { Tsdf } from '../tsdf.js';
import { ModelTracker } from '../tracking-map.mjs';
import { photometricIcp } from '../photometric-icp.mjs';
import { surfaceNets } from '../surface.js';
import { PointGT, pointsFromFrame } from '../pointgt.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', 'space3d');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? d : Number(process.argv[i + 1]);
};
const scene = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'office0';
const POS_DRIFT = arg('pos-drift', 0.01);
const ROT_DRIFT = arg('rot-drift', 0.3);     // 🔴 0.3°/帧 = 自由拍摄量级（v1 用的是 0.05）
const SEED = arg('seed', 7);
const NF = arg('frames', 0);   // 0 = 全部；真值深度 1200×680 很慢，测趋势用 20 帧
const KF_EVERY = arg('kf-every', 1);         // 每几帧存一个关键帧（🔴 1：真实帧间转动 13°，隔 4 帧就是 50° 基线，光度 ICP 对不上）
const LOOP_GAP = arg('loop-gap', 12);        // 关键帧至少隔多少帧才当回环候选
const LOOP_EVERY = arg('loop-every', 3);     // 每几帧试一次回环（省时间）
const WARMUP = arg('warmup', 1);             // 第几帧开始 ICP（🔴 1：8 帧不做 ICP 会让先验落后 8×22cm=1.7m，永远拉不回来）
// ── 速度参数（默认值按 600×340 / 15 帧 / 300 秒内调过）──
// 🔴 rayStride 不能到 8：`tracking-map.mjs` 里 `rc.hits < max(50, w*h*0.02)` 这个门限
//    是按**全分辨率**算的（600×340 ⇒ 4080 条射线），stride=8 总共只有 75×42=3150 条射线，
//    命中数永远到不了 4080 ⇒ 几何 ICP 0 次成功（实测 0/7）。所以默认 4。
const RAY_STRIDE = arg('ray-stride', 4);     // 几何 ICP：raycast 步长
const ICP_STRIDE = arg('icp-stride', 2);     // 几何 ICP：点云采样步长
const PHOTO_STRIDE = arg('photo-stride', 6); // 光度 ICP：像素步长（原 4）
const PHOTO_ITER = arg('photo-iter', 8);     // 光度 ICP：最大迭代（原 8，留 6~8）
const PHOTO_MIN = arg('photo-min', 500);     // 光度 ICP：内点下限（步长变大后相应下调）
const NO_COVER = process.argv.includes('--no-cover');
const COVER_STRIDE = arg('cover-stride', 8);   // 真值点云采样步长（4 → 8，点数 1/4，覆盖率只差 0.x 个点）
const DBG = process.argv.includes('--dbg');
/**
 * `--only open|icp|loop`（默认 `icp`）。逗号分隔可一次跑多组。
 *
 * 🔴 第一版三个模式绑死在一起跑 ⇒ 46 帧连 15 帧都跑不完（>600 s）。
 *    拆开之后单模式才能进 300 s 预算。
 */
const ONLY = (() => {
  const i = process.argv.indexOf('--only');
  const raw = i < 0 ? 'icp' : String(process.argv[i + 1] ?? 'icp');
  const ms = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const bad = ms.filter((m) => !['open', 'icp', 'loop'].includes(m));
  if (bad.length || !ms.length) {
    console.error(`--only 只认 open|icp|loop（逗号分隔），收到：${raw}`);
    process.exit(1);
  }
  // 去重、固定顺序，保证输出表稳定
  return ['open', 'icp', 'loop'].filter((m) => ms.includes(m));
})();
/**
 * `--gt`：建图改用**真值深度**（位姿照样漂移）。
 * 用来分辨"闭环逻辑错"和"融合深度的噪声把 ICP 带偏"：
 *   · 真值深度下闭环有效 ⇒ 逻辑对，瓶颈是融合深度的噪声/空洞
 *   · 真值深度下也无效   ⇒ 闭环逻辑本身有问题
 */
const USE_GT = process.argv.includes('--gt');
const MAX_DPOS = arg('max-dpos', 0.6);   // 每帧真实位移 22cm（个别帧 2 帧并 1 帧 = 45cm），门限要放宽
const MAX_DROT = arg('max-drot', 45);    // 每帧真实转动中位 13°、最大 40°
const GEO_MAX_DIST = arg('geo-max-dist', 0.5);  // 几何 ICP 对应点上限（先验可能差半米）
const GEO_MIN_USED = arg('geo-min-used', 800);  // 几何 ICP 内点下限（200 太松，1285 那种解是错的）

const FUSE = path.join(ROOT, 'data-n2b', scene);
const REAL = path.join(ROOT, 'data-real', scene);
if (!fs.existsSync(path.join(FUSE, 'meta.json'))) {
  console.error(`没有 ${FUSE}/meta.json，先跑 tools/stereo_fuse_export.py --ckpt stereo_net2_b.pt`);
  process.exit(1);
}
const fuse = loadRealScene(FUSE, { gtStride: 4 });
// 🔴 `--gt` 用 **600×340 的真值深度**（data-gt600），不是 1200×680 的原始真值：
//    后者 raycast 慢到超时（实测 12 帧都跑不完），而闭环验证只需要逻辑正确。
const REAL_GT600 = path.join(ROOT, 'data-gt600', scene);
const real = loadRealScene(fs.existsSync(path.join(REAL_GT600, 'meta.json')) ? REAL_GT600 : REAL, { gtStride: 4 });
// 🔴 `--gt` 时深度是 1200×680，**所有 w/h/f/cx/cy 都得用 real 的**，
//    否则尺寸不匹配 ⇒ 几何 ICP 0/38 全失败（第一版就栽在这）。
const w = USE_GT ? real.w : fuse.w, h = USE_GT ? real.h : fuse.h, f = USE_GT ? real.f : fuse.f;
const cx = USE_GT ? real.cx : fuse.cx, cy = USE_GT ? real.cy : fuse.cy;
console.log(`${scene}  ${fuse.frames.length} 帧  ${w}×${h}  深度=${USE_GT ? '真值(gt600)' : '融合(n2b)'}  模式=${ONLY.join(',')}`);
console.log(`漂移：位置 ${POS_DRIFT * 100}cm/帧  旋转 ${ROT_DRIFT}°/帧（自由拍摄量级）`);
console.log(`速度：rayStride ${RAY_STRIDE} / icpStride ${ICP_STRIDE} / photoStride ${PHOTO_STRIDE} × ${PHOTO_ITER} iter / 前 ${NF > 0 ? NF : '全部'} 帧`);
if (ONLY.includes('loop')) console.log(`回环：每 ${KF_EVERY} 帧存关键帧，隔 ${LOOP_GAP} 帧以上才算候选，每 ${LOOP_EVERY} 帧试一次`);

// 🔴 `--gt` 前先查真值深度齐不齐：data-gt600 是**只转了一部分**的场景
//    （office0 51 帧里只有 29 帧，缺 00004/00006…），缺帧时 `real.depth()` 会抛 ENOENT，
//    堆栈里只看得到路径，看不出是"这个场景没转完"。这里提前报清楚。
if (USE_GT) {
  const have = new Set(fs.readdirSync(path.join(real.dir, 'depth')).map((s) => s.replace(/\.u16\.z$/, '')));
  const nfn = NF > 0 ? Math.min(NF, fuse.frames.length) : fuse.frames.length;
  const miss = fuse.frames.slice(0, nfn).filter((fr) => !have.has(fr.id)).map((fr) => fr.id);
  if (miss.length) {
    console.error(`\n✗ ${real.dir} 缺 ${miss.length}/${nfn} 帧真值深度（缺：${miss.slice(0, 8).join(',')}${miss.length > 8 ? ' …' : ''}）`);
    console.error(`  要么换有完整 gt600 的场景（当前只有 office2），要么去掉 --gt 用融合深度。`);
    process.exit(1);
  }
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** mode: 'open' 不修正 / 'icp' 单帧 ICP / 'loop' 单帧 ICP + 回环 */
function run(mode) {
  const rand = rng(SEED);
  const tsdf = new Tsdf({ voxel: 0.05, zMax: 16 });
  const tracker = new ModelTracker(tsdf, { rayStride: RAY_STRIDE, icpStride: ICP_STRIDE, maxDist: GEO_MAX_DIST, minUsed: GEO_MIN_USED });
  const kfs = [];                       // 关键帧缓存：{i, depth, gray, cam}
  const errPos = [], errRot = [];
  let nTrack = 0, nFail = 0, nLoopOk = 0, nLoopTry = 0, nPhoto = 0;

  // 🔴🔴 **估计位姿 `est` 自己递推，绝不碰 truth**。
  //    第一版用 `dPos = used.pos - truth.pos` 更新"漂移状态"——**那是作弊**：
  //    真值只能用来最后统计误差，绝不能进状态更新。而且逻辑也错：
  //    ICP 修正错了，重算出的漂移更大，下一帧先验更差 ⇒ 正反馈发散。
  //    正确做法：`est = est + 运动增量`，然后 `est = ICP(est)`。
  //
  // 🔴 运动增量**故意只给噪声**（= 位姿冻结），不给匀速外推。
  //    试过 CV（用自己最近两帧的修正量外推，不看真值）：**更差** ——
  //    office2 前 15 帧旋转中位从 0.57° 涨到 12.3°。
  //    原因：光度 ICP 在**大角度先验**下反而更准（13° 偏 → 修到 0.03°，实测），
  //    因为大偏差下它对参考帧的整幅图像做全局对齐；先验只差 1° 时它只做微调，
  //    几何 ICP 那 5~9° 的旋转错误就没人纠正、逐帧攒下来。
  //    冻结先验正好让光度 ICP 每帧都重新"全局对一次"，误差不累乘。
  const f0 = fuse.frames[0];
  const t0 = camOfFrame(f0, fuse.meta);
  let est = { pos: t0.pos.slice(), yaw: t0.yaw, pitch: t0.pitch, roll: t0.roll ?? 0 };

  const NFN = NF > 0 ? Math.min(NF, fuse.frames.length) : fuse.frames.length;
  for (let i = 0; i < NFN; i++) {
    const fr = fuse.frames[i];
    const depth = USE_GT ? real.depth(fr.id) : fuse.depth(fr.id);
    const gray = USE_GT ? real.gray(fr.id) : fuse.gray(fr.id);
    const truth = camOfFrame(fr, fuse.meta);          // 只用于统计误差

    // IMU 增量（模拟漂移）——每帧照加，ICP 修正不会"还回去"
    const th = rand() * Math.PI * 2;
    est = {
      pos: [
        est.pos[0] + Math.cos(th) * POS_DRIFT,
        est.pos[1],
        est.pos[2] + Math.sin(th) * POS_DRIFT,
      ],
      yaw: est.yaw + (rand() - 0.5) * 2 * ROT_DRIFT,
      pitch: est.pitch + (rand() - 0.5) * 2 * ROT_DRIFT * 0.3,
      roll: est.roll + (rand() - 0.5) * 2 * ROT_DRIFT * 0.3,
    };

    const mk = (p, y, pt, r) => {
      const c = camOfFrame({ id: fr.id, pos: p, yaw: y, pitch: pt, roll: r }, fuse.meta);
      c.f = f; c.cx = cx; c.cy = cy;
      return c;
    };
    const cam = mk(est.pos, est.yaw, est.pitch, est.roll);   // IMU 先验
    let used = cam;
    let trackFailed = false;

    /** 门限只是"别让荒谬修正进来"的保险丝，基准是**喂给这一步 ICP 的先验**。 */
    const accept = (nc, base) => {
      const dP = Math.hypot(nc.pos[0] - base.pos[0], nc.pos[1] - base.pos[1], nc.pos[2] - base.pos[2]);
      const dR = Math.hypot(angDiff(nc.yaw, base.yaw), angDiff(nc.pitch, base.pitch));
      if (dP > MAX_DPOS || dR > MAX_DROT) return false;
      used = nc;
      est = { pos: used.pos.slice(), yaw: used.yaw, pitch: used.pitch, roll: used.roll ?? 0 };
      return true;
    };

    // ── 前端 ①：光度 ICP 对**上一关键帧**（颜色管旋转）──
    // 🔴 顺序：**先光度、后几何**。实测两种顺序（office2 前 15 帧，真值深度）：
    //      先几何后光度：前 9 帧 4.8cm/0.37°，但第 10 帧（n2b 缺 id 00010，
    //                    实际是 2 帧并 1 帧 = 45cm/14°）崩掉后一路发散到 70cm/73°；
    //      先光度后几何：前 9 帧 4.2cm/0.61°，第 10 帧崩到 23cm/11°，
    //                    之后位置能回到 10cm、旋转钉在 11~12° 不动。
    //    原因：几何 ICP 的旋转在平面上不可观，误差 5~9°；光度 ICP 若排在后面，
    //    拿到的是"已被几何转歪"的位置去比灰度，只能小修小补；排在前面时，
    //    它从上一关键帧整幅对齐，13° 偏差也能收敛到 0.03°（单独实测），
    //    几何 ICP 随后只负责把位置钉住。
    //    代价：光度 ICP 内点率对**位置**敏感（位置偏 25cm → 内点 3888 掉到 608，
    //    偏 20cm 直接只剩 30 个）。所以它只能在"上一帧位置还准"时用，
    //    一旦上一帧崩了这一步也会失败 —— 这正是第 10 帧的情形，已如实记录。
    if (mode !== 'open' && kfs.length) {
      const kf = kfs[kfs.length - 1];
      const pr = photometricIcp({
        depth, gray, w, h, cam: used,
        refDepth: kf.depth, refGray: kf.gray, refCam: kf.cam,
        f, cx, cy, stride: PHOTO_STRIDE, maxIter: PHOTO_ITER, minUsed: PHOTO_MIN,
      });
      if (pr.ok) {
        // 只取旋转，位置留给几何 ICP（几何在位置上更可信）
        const dR = Math.hypot(angDiff(pr.cam.yaw, used.yaw), angDiff(pr.cam.pitch, used.pitch));
        if (dR <= MAX_DROT) {
          used = camOfFrame({ id: fr.id, pos: used.pos, yaw: pr.cam.yaw, pitch: pr.cam.pitch, roll: pr.cam.roll }, fuse.meta);
          used.f = f; used.cx = cx; used.cy = cy;
          est = { pos: used.pos.slice(), yaw: used.yaw, pitch: used.pitch, roll: used.roll ?? 0 };
          nPhoto++;
        }
        if (DBG) console.log(`    [${i}] photo ok dR=${dR.toFixed(2)}° used=${pr.used} rms=${pr.rms.toFixed(1)}${dR > MAX_DROT ? ' 拒(超门限)' : ''}`);
      } else if (DBG) {
        console.log(`    [${i}] photo FAIL ${pr.why ?? ''}`);
      }
    }

    // ── 前端 ②：几何 ICP 对模型（位置准，旋转在平面上不可观）──
    // 🔴 `trackFailed`：跟踪没成功时**不能融合**这一帧。
    //    实测（office2 第 10 帧）：ICP 给出 72 cm 的荒谬修正被门限拒掉，
    //    若照样用漂移位姿 integrate，地图就被污染，后面几帧再也咬不回来。
    //    跳过融合只是少一帧数据，地图干净，下一帧还能咬回来。
    if (mode !== 'open' && i >= WARMUP && tsdf.blocks.size > 40) {
      const r = tracker.track(depth, w, h, used);
      const acc = r.ok && accept(r.cam, used);
      if (acc) nTrack++; else { nFail++; trackFailed = true; }
      if (DBG) {
        console.log(`    [${i}] geom ${r.ok ? (acc ? 'ok' : '拒(超门限)') : 'FAIL'}`
          + (r.ok ? ` dP=${(r.dTransM * 100).toFixed(1)}cm dR=${r.dRotDeg.toFixed(2)}° used=${r.used} cov=${(r.coverage * 100).toFixed(0)}%`
            : ` ${r.why ?? ''}`));
      }
    }

    // ── 回环：当前帧 vs 历史关键帧 ──
    if (mode === 'loop' && i >= WARMUP && i % LOOP_EVERY === 0) {
      const cands = kfs.filter((k) => i - k.i >= LOOP_GAP);
      if (cands.length) {
        // 🔴 只取"位姿预测上最接近"的 3 个候选（绕柱一圈回到起点时，
        //    漂移会让预测位置偏离，所以放宽到 1.5 m 内全部试）
        const near = cands
          .map((k) => ({ k, d: Math.hypot(k.cam.pos[0] - used.pos[0], k.cam.pos[2] - used.pos[2]) }))
          .sort((a, b) => a.d - b.d)
          .slice(0, 3);
        for (const { k } of near) {
          nLoopTry++;
          // 🔴 回环用**帧对帧光度 ICP**（颜色管旋转，不需要经过模型）：
          //    第一版用"候选帧建临时 TSDF + 几何 ICP"，实测 3/30 成功且让结果更差
          //    —— 单个关键帧的 TSDF 太稀疏，平面退化把旋转带偏。
          const rr = photometricIcp({
            depth, gray, w, h, cam: used,
            refDepth: k.depth, refGray: k.gray, refCam: k.cam,
            f, cx, cy, stride: PHOTO_STRIDE, maxIter: PHOTO_ITER, minUsed: PHOTO_MIN,
          });
          if (!rr.ok) continue;
          // 回环是长基线约束：上限放宽（它比单帧 ICP 可信得多）
          const dP = Math.hypot(rr.cam.pos[0] - used.pos[0], rr.cam.pos[1] - used.pos[1], rr.cam.pos[2] - used.pos[2]);
          const dR = Math.hypot(rr.cam.yaw - used.yaw, rr.cam.pitch - used.pitch);
          if (dP > MAX_DPOS * 3 || dR > MAX_DROT * 3) continue;
          used = rr.cam;
          est = { pos: used.pos.slice(), yaw: used.yaw, pitch: used.pitch, roll: used.roll ?? 0 };
          nLoopOk++;
          break;                        // 一次成功就够
        }
      }
    }

    if (trackFailed) {
      if (DBG) console.log(`    [${i}] 跳过融合（跟踪失败，别污染地图）`);
    } else {
      tsdf.integrate(depth, w, h, used);
    }
    // 存关键帧（🔴 用户要求缓存，不丢）；跟踪失败的帧也不存，免得关键帧位姿本身就错
    if (!trackFailed && i % KF_EVERY === 0) {
      kfs.push({ i, depth, gray, cam: { ...used } });
      if (kfs.length > 30) kfs.shift();   // 留 30 帧够了
    }

    // 🔴 旋转误差用**旋转矩阵的测地角**，不是 ypr 分量差。
    //    实测 office2 第 10 帧：ICP 自己报 dRot=4.87°，而 ypr 分量差 hypot 出来 22.9°
    //    （yaw −16°、roll +13.7° 互相抵消）—— pitch 大时 ypr 三个分量不独立，
    //    分量差会把旋转误差放大 4 倍，拿它当指标会误判。
    const eP = Math.hypot(used.pos[0] - truth.pos[0], used.pos[1] - truth.pos[1], used.pos[2] - truth.pos[2]);
    const eR = rotErrDeg(used, truth);
    errPos.push(eP);
    errRot.push(eR);
    if (DBG) console.log(`  [${i}] 误差 ${(eP * 100).toFixed(1)}cm ${eR.toFixed(2)}°  ypr est=${used.yaw.toFixed(1)}/${used.pitch.toFixed(1)}/${(used.roll ?? 0).toFixed(1)}  gt=${truth.yaw.toFixed(1)}/${truth.pitch.toFixed(1)}/${(truth.roll ?? 0).toFixed(1)}`);
  }

  tsdf.prune(40);
  return {
    mesh: NO_COVER ? null : surfaceNets(tsdf),
    errPos, errRot, nTrack, nFail, nLoopOk, nLoopTry, nPhoto, nKf: kfs.length,
  };
}

/** 角度差绕回 ±180°。 */
function angDiff(a, b) {
  let d = (a - b) % 360;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d;
}

/**
 * 两个位姿之间的**测地旋转角**（度）。
 *
 * `cam.basis` 的列是 [right up fwd]，行列式 = **−1**（是反射不是旋转，见 tsdf.js），
 * 直接把两列矩阵当旋转去算 `acos((tr−1)/2)` 会得到 NaN/荒谬值。
 * 把 fwd 取反（R' = R·diag(1,1,−1)，det = +1）对两边做同一个变换，
 * `tr(R'ᵀR')` 与 `tr(RᵀR)` 相同 ⇒ 角度不变。
 */
function rotErrDeg(a, b) {
  const M = (c) => {
    const s = c.basis;
    return [
      [s[0][0], s[0][1], -s[0][2]],
      [s[1][0], s[1][1], -s[1][2]],
      [s[2][0], s[2][1], -s[2][2]],
    ];
  };
  const A = M(a), B = M(b);
  let tr = 0;
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) tr += A[i][j] * B[i][j];
  return Math.acos(Math.max(-1, Math.min(1, (tr - 1) / 2))) * 180 / Math.PI;
}

/** 覆盖率分母：真值点云（多模式共用一个，别每模式重建）。 */
let _gtPts = null;
function gtPoints() {
  if (_gtPts) return _gtPts;
  const ids = new Set(fuse.frames.map((x) => x.id));
  const pts = [];
  for (const fr of real.frames) {
    if (!ids.has(fr.id)) continue;
    pts.push(pointsFromFrame(real.depth(fr.id), real.w, real.h, camOfFrame(fr, real.meta), { stride: COVER_STRIDE, zMax: 16 }).pos);
  }
  let n = 0;
  for (const a of pts) n += a.length;
  const all = new Float32Array(n);
  let off = 0;
  for (const a of pts) { all.set(a, off); off += a.length; }
  _gtPts = new PointGT({ pos: all, cell: 0.05 });
  return _gtPts;
}

function coverageOf(mesh) {
  const gt = gtPoints();
  const mg = new PointGT({ pos: mesh.pos, cell: 0.05 });
  const ds = new Float32Array(gt.n);
  // 🔴 maxSearch 只到 0.5：指标只要 5cm / 10cm 两档，搜 1 m 会把环外扩扫到
  //    几十格，46 帧真值点云（十几万点）能跑 5 分钟以上（实测 >335 s 没跑完）。
  for (let i = 0; i < gt.n; i++) {
    ds[i] = mg.distance(gt.pos[i * 3], gt.pos[i * 3 + 1], gt.pos[i * 3 + 2], { maxSearch: 0.5 }).d;
  }
  const cov = (tol) => {
    let c = 0;
    for (let i = 0; i < gt.n; i++) if (ds[i] <= tol) c++;
    return c / gt.n;
  };
  return { v: mesh.pos.length / 3, c5: cov(0.05), c10: cov(0.10) };
}

const NAME = { open: '开环', icp: '单帧ICP', loop: 'ICP+回环' };
const R = {}, SEC = {};
const T_ALL = Date.now();
for (const m of ONLY) {
  console.log(`\n跑 ${m} …`);
  const t = Date.now();
  R[m] = run(m);
  SEC[m] = (Date.now() - t) / 1000;
  console.log(`  ${m} 完成：${SEC[m].toFixed(1)} s`);
}

const stat = (a) => {
  const s = Float32Array.from(a).sort();
  return { med: s[s.length >> 1], p90: s[Math.floor(s.length * 0.9)], last: s[s.length - 1] };
};
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(2) : '—');

console.log(`\n位姿误差（vs 真值，${w}×${h}，${USE_GT ? '真值深度' : '融合深度'}，${NF > 0 ? NF : fuse.frames.length} 帧）：`);
console.log('  方案           位置中位   位置末帧   旋转中位   旋转末帧   几何ICP 成功/失败  光度ICP  回环成功/尝试   耗时');
for (const m of ONLY) {
  const r = R[m], p = stat(r.errPos), q = stat(r.errRot);
  console.log(`  ${NAME[m].padEnd(12)} ${f1(p.med * 100).padStart(7)}cm ${f1(p.last * 100).padStart(9)}cm  `
    + `${f1(q.med).padStart(7)}° ${f1(q.last).padStart(8)}°   ${String(r.nTrack).padStart(5)}/${String(r.nFail).padEnd(5)}  `
    + `${String(r.nPhoto).padStart(5)}     ${r.nLoopOk}/${r.nLoopTry}        ${SEC[m].toFixed(1)}s`);
}

if (!NO_COVER) {
  console.log('\n建图（真值深度当分母）：');
  console.log('  方案           顶点      5cm      10cm');
  for (const m of ONLY) {
    const c = coverageOf(R[m].mesh);
    console.log(`  ${NAME[m].padEnd(12)} ${String(c.v).padStart(6)}   ${(c.c5 * 100).toFixed(1)}%   ${(c.c10 * 100).toFixed(1)}%`);
  }
}

if (ONLY.includes('open') && ONLY.includes('icp')) {
  const a = R.open, b = R.icp;
  const pa = stat(a.errPos), pb = stat(b.errPos), qa = stat(a.errRot), qb = stat(b.errRot);
  console.log('\n单帧 ICP 相对开环：');
  console.log(`  位置中位 ${f1(pa.med * 100)} → ${f1(pb.med * 100)} cm（${pb.med <= pa.med ? '改善' : '变差'} ${(Math.abs(pb.med - pa.med) * 100).toFixed(2)} cm）`);
  console.log(`  位置末帧 ${f1(pa.last * 100)} → ${f1(pb.last * 100)} cm（${pb.last <= pa.last ? '改善' : '变差'} ${(Math.abs(pb.last - pa.last) * 100).toFixed(2)} cm）`);
  console.log(`  旋转中位 ${f1(qa.med)} → ${f1(qb.med)} °（${qb.med <= qa.med ? '改善' : '变差'} ${Math.abs(qb.med - qa.med).toFixed(2)}°）`);
  console.log(`  旋转末帧 ${f1(qa.last)} → ${f1(qb.last)} °（${qb.last <= qa.last ? '改善' : '变差'} ${Math.abs(qb.last - qa.last).toFixed(2)}°）`);
}

console.log(`\n总耗时 ${((Date.now() - T_ALL) / 1000).toFixed(1)} s`);
