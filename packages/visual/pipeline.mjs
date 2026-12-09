/**
 * pipeline.mjs — 第 1 步的**编排**：`run(sceneName, opts) → stats`。
 *
 * 这个文件应该读起来像目录：抓帧之后是融合，融合之后才是验收和出图。
 * **不许在这里写算法** —— 算法在 `steps/` 和各库文件里，`tools/step1.mjs` 只解析 CLI。
 *
 * ```
 * dataset.loadScene          读数据集（真值 / 灰度 / 位姿）
 *   ↓ steps/front.mjs        深度来源（gt / sgm），去重、共识检验、掩膜
 *   ↓ steps/fuse.mjs         TSDF + 三态栅格（唯一的 integrate 入口）
 *   ↓ steps/map.mjs          surfaceNets → 网格；走行图 → A*
 *   ↓ steps/eval.mjs         精度 / 覆盖 / 三态精度（--eval 0 跳过）
 *   ↓ steps/shots.mjs        orbit / frame / err / miss / plan / spin
 * ```
 *
 * ## 验收口径
 *
 * **融合用脏位姿（`pipe`），评测用干净 scene**。`visibleSamples` 问的是
 * "真实上哪些表面被看到过" —— 那是数据集的属性，用脏位姿去算等于让评测
 * 跟着一起犯错。
 *
 * ## 性能口径
 *
 * 只认 `process.cpuUsage`（user+system）。墙钟会被后台别的程序带偏
 * （实测同一配置跑过 44 s 和 74 s），不能用来下结论。
 * `stats.timing` 把 CPU 拆成 `sgm / fuse / mesh / occ / eval / spin` 五段，
 * 加起来应该接近 `cpu` —— 对不上就说明有一段没被记到。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadScene } from './dataset.mjs';
import { loadRealScene } from './dataset-real.mjs';
import { Tsdf } from './tsdf.js';
import { OccGrid } from './occupancy.js';
import { pct } from './measure.mjs';
import { parsePoseSpec, wrapScenePoses, wrapSceneFromPoseMap, driftStats, isClean } from './pose.mjs';
import { runVO, yawPitchOfR } from './vo.mjs';
import { makeFront } from './steps/front.mjs';
import { makeFuser } from './steps/fuse.mjs';
import { surface } from './steps/mesh.mjs';
import { dumpWalkmap } from './walkmap-io.mjs';
import { evaluate } from './steps/eval.mjs';
import { shoot } from './steps/shots.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/**
 * 🔴 `ROOT` 指的是**数据仓**（`<repo>/space3d`），不是本文件所在目录。
 *
 * 数据集 909 MB、产物、模型全在那儿，gitignore 里、搬家时没动（见
 * `docs/结构-三项目目录-20261204.md` §3.4）。这里保持 `ROOT` 这个名字不变，
 * 是为了让所有 `path.join(ROOT, 'data', ...)` 的调用方一行都不用改。
 */
export const ROOT = path.resolve(HERE, '..', '..', 'space3d');
export const DATA = path.join(ROOT, 'data');
/** 真实扫描数据集（Replica 等）。与 `DATA` 分开：两者结构不同（真值是点云、没有双目配对）。 */
export const DATA_REAL = path.join(ROOT, 'data-real');
export const OUT = path.join(ROOT, 'out');

/** 输出目录名：`<scene>-<src>-<res>-<stride>[-mask-…][-soft][-c][-dirty][-norc]` */
export function tagOf(opts, dirty) {
  return [opts.depth, opts.res, opts.stride,
    opts.mask !== 'none' ? `mask-${opts.mask}` : '', opts.soft ? 'soft' : '',
    opts.consensus ? 'c' : '', dirty ? 'dirty' : '',
    opts.rectify === false ? 'norc' : ''].filter(Boolean).join('-');
}

/**
 * 跑一个场景。
 * @param {string} sceneName `data/<name>/`
 * @param {object} opts      `tools/args.mjs::parseOpts()` 的结果
 * @param {object} [hooks]  跨层注入：`{ walkPlan }`（走行图住在规划包里，视觉包不 import 它）
 * @returns {Promise<object>} stats（同时写到 `out/<tag>/stats.json`）
 */
export async function run(sceneName, opts, hooks = {}) {
  const w0 = performance.now();
  /**
   * `--real`：真实扫描数据集。两条路只有 loader 不同，下游（前端/融合/网格/验收）
   * 拿到的是**同一种形状的对象**，所以这里就一个三目，不另开一份 `run()`。
   * 差别与限制见 `args.mjs` 的 `real` 注释。
   */
  const real = opts.real === true;
  // `--real-dir` 可以指到任意派生数据集（单目深度生成的、标定后的…），不必是 data-real
  const realBase = opts.realDir ? path.resolve(opts.realDir) : DATA_REAL;
  const dir = real ? (opts.realDir ? realBase : path.join(realBase, sceneName)) : path.join(DATA, sceneName);
  const scene = real ? loadRealScene(dir) : loadScene(dir);

  // 🔴 位姿脏化：**只在管线里脏，评测一律用干净 scene**（见文件头）。
  const poseOpt = opts.pose ?? parsePoseSpec('none');
  const dirty = !isClean(poseOpt);
  let pipe = dirty ? wrapScenePoses(scene, poseOpt) : scene;
  let poseInfo = dirty ? driftStats(scene.frames, new Map(pipe.frames.map((f) => [f.id, f]))) : null;

  /**
   * `--pose-from vo`：用**真 VO 位姿**替换位姿（不是合成噪声）。
   *
   * 代价是前端要跑两遍（第一遍只是为了拿深度喂 VO）。值得，因为这是唯一能回答
   * "`--pose` 那几张表的结论在真漂移下还成不成立"的办法。
   * 帧内 a/b/c 的相对偏移**保持真值** —— 基线是我们唯一不想弄脏的东西。
   */
  if ((opts.poseFrom ?? 'none') === 'vo') {
    if (!scene.meta.traj) throw new Error('--pose-from vo 需要连续轨迹数据集（meta.traj）');
    const f0 = makeFront(scene, scene, opts);
    const byView = new Map();
    for await (const o of f0.observations()) {
      const fr = scene.frame(o.refId);
      if (fr && !byView.has(fr.view)) byView.set(fr.view, o);
    }
    f0.close();
    const views = scene.views();
    const list = [], used = [];
    for (const v of views) { const o = byView.get(v.view); if (o) { list.push(o); used.push(v); } }
    const vo = runVO(list.map((o) => ({ depth: o.depth, w: o.w, h: o.h, cam: o.cam, mask: o.mask })), { stride: opts.stride });
    const map = new Map();
    for (let k = 0; k < used.length && k < vo.poses.length; k++) {
      const v = used[k], P = vo.poses[k];
      const yp = yawPitchOfR(P.R);
      for (const [f, base] of [[v.a, v.camA], [v.b, v.camA], [v.c, v.camA]]) {
        if (!f) continue;
        const dx = f.pos[0] - base.pos[0], dy = f.pos[1] - base.pos[1], dz = f.pos[2] - base.pos[2];
        map.set(f.id, { pos: [P.t[0] + dx, P.t[1] + dy, P.t[2] + dz], yaw: yp.yaw, pitch: yp.pitch });
      }
    }
    pipe = wrapSceneFromPoseMap(scene, map);
    // 🔴 字段要**平铺**（`maxYawDeg` 等），不能嵌一层 `drift` —— 打印和 golden 都比这一层
    poseInfo = {
      ...driftStats(scene.frames, new Map(pipe.frames.map((f) => [f.id, f]))),
      source: 'vo', voSteps: vo.poses.length - 1, voFallback: vo.fail.length,
    };
    console.log(`  位姿来自 VO：${vo.poses.length} 个位姿（回退 ${vo.fail.length}）`);
  }

  const tag = tagOf(opts, dirty || (opts.poseFrom === 'vo'));
  const out = path.join(OUT, `${sceneName}-${tag}`);
  fs.mkdirSync(out, { recursive: true });

  const cpu0 = process.cpuUsage();
  const tsdf = new Tsdf({
    trunc: opts.trunc ?? 0.30, carve: opts.carve,
    maxBlocks: opts.maxBlocks, zMax: opts.zmax,
    log: (m) => console.log(`  · ${m}`),
  });
  /** 三态占据栅格：和 TSDF 平行、只吃深度图。见 docs/重建地基-20261202.md §2.1 */
  const occ = opts.occ ? new OccGrid({ cell: 0.25, trunc: opts.trunc ?? 0.30, maxRange: opts.zmax }) : null;
  const fuser = makeFuser({ tsdf, occ, opts });

  // ── 1. 深度来源 → 融合
  const front = makeFront(scene, pipe, opts);
  let seedInfo = null;
  /**
   * 🔴 前端用 **CPU 时间**计，不用墙钟。
   * 墙钟会被后台别的程序带偏（同一配置实测跑过 44 s 和 74 s），而这个数要进
   * `timing` 里和融合/表面/占位/验收相加 —— 口径不一致就永远加不回 `cpu`。
   *
   * 这里量的是"把观测喂完"的整段：解压、降采样、SGM、共识、掩膜、后处理全在内。
   */
  const cpuFront0 = process.cpuUsage();
  try {
    if (opts.twopass) {
      // 两趟需要"先看全量"，只好全收（747 档约 200 MB）
      const items = [];
      for await (const fd of front.observations()) { items.push(fd); fuser.occItems.push(fd); }
      const seed = fuser.seedPass(items);
      fuser.fullPass(items, seed.tsdf);
      seed.info.framesAll = items.length;
      seedInfo = seed.info;
    } else {
      // 默认：算一帧融一帧，内存不涨
      for await (const fd of front.observations()) {
        fuser.feed(fd);
        fuser.occItems.push(fd);
      }
    }
  } finally {
    front.close();
  }
  { const c = process.cpuUsage(cpuFront0); var frontSec = (c.user + c.system) / 1e6; }
  frontSec -= fuser.times.reduce((a, b) => a + b, 0) / 1000;   // 融合是在这段里同步发生的，扣掉

  // ── 2. 三态占位：所有帧统一喂一遍（和 TSDF 用同一批深度/遮罩，不额外算 SGM）
  const occInfo = fuser.occPass();

  // ── 3. 几何出口
  const m = surface(tsdf, opts);
  const tn = m.tn;
  const meshMs = tn.ms;

  let wm = null, aw = null, plan = null;
  try {
    /**
     * 🔴 走行图是**注入**的（`hooks.walkPlan`），不是 import 的。
     *
     * 分层：视觉包不许认识规划包。但"建完图顺便看一眼能不能走"是很自然的活儿，
     * 所以由调用方（`tools/step1.mjs` / `tools/minimap.mjs`）把 `walkPlan` 传进来。
     * 不传就跳过着一步（`stats.walkmap = null`），视觉重建的结论完全不受影响。
     */
    const walkPlanFn = hooks?.walkPlan;
    if (!walkPlanFn) throw new Error('没注入 walkPlan：调用方要传 run(scene, opts, { walkPlan })');
    plan = walkPlanFn(tsdf, front.views, front.nViews, opts);
    wm = plan.wm; aw = plan.aw;
  } catch (e) {
    console.log(`  ! 走行图失败：${e.message}`);
    plan = null;
  }
  // 走行图落盘（`--map-dump`）：小地图渲染器的输入，一份地图反复画，不重跑融合
  if (wm && opts.mapDump) {
    try {
      fs.writeFileSync(path.join(out, 'walkmap.json'), JSON.stringify(dumpWalkmap(wm, { scene: sceneName, src: opts.depth })));
      console.log(`  走行图落盘 walkmap.json（${wm.nx}×${wm.nz} 格 / ${wm.cell} m）`);
    } catch (e) {
      console.log(`  ! 走行图落盘失败：${e.message}`);
    }
  }

  // ── 4. 验收（`--eval 0` 整层跳过：363 万采样点 + O(帧×点) 可见性，产品里不需要）
  const doEval = opts.eval !== false;
  let ev = null;
  const cpuEval = process.cpuUsage();
  if (doEval) {
    ev = evaluate({
      scene, views: front.views, tn, tsdf, occ, occItems: fuser.occItems, dirty, opts,
    });
    ev.tsdf = tsdf;
  }
  const evalSec = (() => { const c = process.cpuUsage(cpuEval); return (c.user + c.system) / 1e6; })();

  // ── 5. 出图（验收的一部分，`--eval 0` 一起跳过）
  const cpuShots = process.cpuUsage();
  if (doEval) shoot({ out, scene, tn, evalRes: ev, plan, midCam: front.acc.midCam, opts });
  const shotsSec = (() => { const c = process.cpuUsage(cpuShots); return (c.user + c.system) / 1e6; })();

  // ── 6. 汇总
  const cpuU = process.cpuUsage(cpu0);
  const cpuSec = (cpuU.user + cpuU.system) / 1e6;
  const times = fuser.times.slice().sort((a, b) => a - b);
  const n = times.length;
  const st = tsdf.statsOut();
  const acc = front.acc;
  const stats = {
    scene: sceneName, source: opts.depth, res: opts.res, stride: opts.stride, views: front.nViews,
    // 🔴 只在"不是 clean"时才加 `source`：干净跑法多一个字段会让 golden 报 diff
    pose: (opts.poseFrom === 'vo' || dirty)
      ? { spec: opts.pose, drift: poseInfo, rectify: opts.rectify, source: opts.poseFrom === 'vo' ? 'vo' : 'synthetic' }
      : { spec: opts.pose, drift: poseInfo, rectify: opts.rectify },
    twopass: seedInfo ?? null,
    frames: {
      count: n,
      med: n ? times[n >> 1] : 0,
      p90: n ? pct(times, 0.9) : 0,
      /** p95：`.md` 指标表要的就是"单帧 p50/p95"，只有 p90 会漏掉那 5% 的卡顿 */
      p95: n ? pct(times, 0.95) : 0,
      max: n ? times[n - 1] : 0,
    },
    /** 每视角前端耗时（ms，**CPU** 口径）。见上面 cpuFront0 的注释 */
    sgmMsPerFrame: opts.depth === 'sgm' ? +(frontSec * 1000 / Math.max(1, front.nViews)).toFixed(1) : null,
    /** 去重省下来的 SGM 次数（`--allpairs` 里一半是重复几何，见 steps/front.mjs） */
    sgmDeduped: acc.deduped,
    consensus: acc.consensus,
    mask: {
      src: opts.mask, frames: acc.mask.frames,
      msPerFrame: acc.mask.frames ? +(acc.mask.ms / acc.mask.frames).toFixed(1) : null,
    },
    tsdf: st,
    mesh: { nv: tn.nv, nq: tn.nq, area: +m.area.toFixed(2), ms: meshMs },
    /**
     * 耗时拆分（秒）。**只认 CPU 时间**，墙钟会被后台别的程序带偏。
     * 手机预算就看 `sgm`：它占九成以上 ⇒ 想提速只有"降分辨率 / 换前端"。
     */
    timing: {
      sgm: +Math.max(0, frontSec).toFixed(2),
      fuse: +(fuser.times.reduce((a, b) => a + b, 0) / 1000).toFixed(2),
      mesh: +(meshMs / 1000).toFixed(2),
      occ: +(occInfo ? occInfo.msTotal / 1000 : 0).toFixed(2),
      eval: +(evalSec + shotsSec).toFixed(2),
      cpu: +cpuSec.toFixed(1),
      /** 墙钟只用来判断"机器是不是被别的程序占了"（同一配置实测跑过 44 s 和 74 s） */
      wall: +((performance.now() - w0) / 1000).toFixed(1),
    },
    accuracy: ev ? {
      med: +ev.acc.med.toFixed(4), p90: +ev.acc.p90.toFixed(4), p99: +ev.acc.p99.toFixed(4),
      mean: +ev.acc.mean.toFixed(4),
      bad5: ev.acc.bad5, bad10: ev.acc.bad10, ghost: ev.acc.ghost, insideSolid: ev.acc.inside,
      n: ev.acc.n,
      /** 对齐到真值坐标系之后的精度（只有脏位姿才有） */
      aligned: ev.accAligned ? {
        med: +ev.accAligned.med.toFixed(4), p90: +ev.accAligned.p90.toFixed(4),
        mean: +ev.accAligned.mean.toFixed(4), bad5: ev.accAligned.bad5, ghost: ev.accAligned.ghost,
      } : null,
    } : null,
    align: ev ? ev.alignInfo : null,
    coverage: ev ? {
      gtSamples: ev.samples.n, visible: ev.visInfo.nVis,
      covered: ev.cov.covered, ratio: +ev.cov.ratio.toFixed(3),
      by: { up: ev.cov.by.up, down: ev.cov.by.down, side: ev.cov.by.side },
    } : null,
    occupancy: ev?.occScore ? { ...ev.occScore, grid: occInfo } : (occInfo ? { grid: occInfo } : null),
    walkmap: wm ? { ...wm.stats, comp: wm.comp, astar: aw } : null,
    files: fs.readdirSync(out),
  };
  fs.writeFileSync(path.join(out, 'stats.json'), JSON.stringify(stats, null, 1));
  return stats;
}
