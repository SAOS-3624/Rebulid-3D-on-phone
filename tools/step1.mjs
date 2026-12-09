#!/usr/bin/env node
/**
 * step1.mjs — 第 1 步（三维重建）的 CLI。**只解析参数、逐场景调 pipeline、打汇总。**
 *
 *   node tools/step1.mjs --scene room                   # 真值深度，640 档
 *   node tools/step1.mjs --scene room --views 1         # M2：只融一帧
 *   node tools/step1.mjs --scene room --depth sgm       # M5：走真 SGM
 *   node tools/step1.mjs --scene natopen --depth sgm --res 373 \
 *        --consensus 1 --allpairs 1 --fill 1                    # 当前最好的一档
 *   node tools/step1.mjs --all                           # data/ 下所有场景
 *   node tools/step1.mjs --scene natopen --eval 0        # 只要产品路径，跑表用
 *
 * 产出（`space3d/out/<scene>-<src>-<res>-<stride…>/`）：`orbit.png` / `frame.png` /
 * `err.png` / `miss.png` / `plan.png` / `stats.json`。
 *
 * 全部开关在 `tools/args.mjs`（含每个值为什么是那个数）。编排在 `pipeline.mjs`。
 */

import { DATA, DATA_REAL, run } from '../packages/visual/pipeline.mjs';
/**
 * 走行图住在**规划包**里（视觉包不认识"走"）。这里是装配层，把两边接起来 ——
 * 管线拿到 `walkPlan` 才会顺手算"这块能不能走过去"（不注入就跳过）。
 */
import { walkPlan } from '../packages/plan/steps/walkplan.mjs';
import { parseOpts, sceneList } from '../packages/visual/tools/args.mjs';

const opts = parseOpts();
const scenes = sceneList(opts.real ? DATA_REAL : DATA);

for (const s of scenes) {
  console.log(`\n=== ${s} (${opts.depth}, ${opts.res}px, stride ${opts.stride}) ===`);
  const t0 = performance.now();
  const st = await run(s, opts, { walkPlan });
  const wallS = (performance.now() - t0) / 1000;

  console.log(`  融合 ${st.frames.count} 帧  中位 ${st.frames.med.toFixed(1)} ms  P90 ${st.frames.p90.toFixed(1)} ms`);
  if (st.pose?.drift) {
    const d = st.pose.drift;
    // `--pose-from vo` 时 drift 是"真 VO 位姿 vs 真值"的统计，和合成噪声同一套字段
    const f1 = (v) => (Number.isFinite(v) ? v.toFixed(2) : '-');
    console.log(`  位姿噪声 最大 yaw ${f1(d.maxYawDeg)}° / 平移 ${f1(d.maxPosM)} m`
      + `（均值 ${f1(d.meanYawDeg)}° / ${f1(d.meanPosM)} m）· 来源 ${st.pose.source ?? 'synthetic'} · 整流 ${st.pose.rectify ? '开' : '关'}`);
  }
  console.log(`  网格 ${st.mesh.nv} 顶点 / ${st.mesh.nq} 面 / ${st.mesh.area} m²`);
  if (st.accuracy) {
    console.log(`  精度 中位 ${(st.accuracy.med * 100).toFixed(1)} cm  P90 ${(st.accuracy.p90 * 100).toFixed(1)} cm`
      + `  >5cm ${st.accuracy.bad5}/${st.mesh.nv}  幽灵(>10cm且离地) ${st.accuracy.ghost}`);
    if (st.accuracy.aligned) {
      const al = st.accuracy.aligned, ai = st.align;
      console.log(`  对齐后 中位 ${(al.med * 100).toFixed(1)} cm  P90 ${(al.p90 * 100).toFixed(1)} cm`
        + `  （重定位解掉 yaw ${ai.yawDeg}° / 尺度 ${ai.scale}，轨迹残差 ${ai.trajRms} m）`);
    }
    console.log(`  覆盖 GT可见 ${st.coverage.visible}/${st.coverage.gtSamples} 点，重建出 ${st.coverage.covered}`
      + ` → ${(st.coverage.ratio * 100).toFixed(1)}%`);
    const b = st.coverage.by;
    const f = (g) => (g[1] ? `${((100 * g[0]) / g[1]).toFixed(0)}%(${g[0]}/${g[1]})` : '-');
    console.log(`    地面 ${f(b.up)}  天花板 ${f(b.down)}  竖直面 ${f(b.side)}`);
  }
  // 🔴 自由空间说得对不对 —— 覆盖率回答不了这件事，它只回答"表面建出来没有"。
  //    "说空但其实有东西"（P 低）才是撞车的那个数，所以贴脸档单列。
  if (st.occupancy?.grid) {
    const o = st.occupancy, g = o.grid;
    const pc = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '-');
    const k = (v) => (v >= 1e4 ? `${(v / 1e4).toFixed(1)}万` : String(v));
    console.log(`  三态占位 ${(g.cell * 100).toFixed(0)} cm 格 / ${g.mib} MiB / ${g.msPerFrame} ms/帧`);
    if (o.freePrecision !== undefined) {
      console.log(`    说空 P ${pc(o.freePrecision)}（${k(o.nFree)} 格）`
        + `   说占 P ${pc(o.occPrecision)}（${k(o.nOcc)} 格）`
        + `   贴脸带已判 ${pc(o.nearResolved)} / 还没判 ${pc(o.nearUnknown)}（${k(o.nNear)} 格）`);
    }
    if (o.bands) {
      const seg = (key) => o.bands.filter((x) => x[key] > 0)
        .map((x) => `${x.hi}m ${pc(x[`${key}P`])}`).join('  ');
      console.log(`    分距离 说占 P：${seg('occ') || '-'}   说空 P：${seg('free') || '-'}`);
    }
  }
  if (st.walkmap) {
    const a = st.walkmap.astar, c = st.walkmap.comp;
    console.log(`  走行图 ${st.walkmap.walkable}/${st.walkmap.cells} 格空地，`
      + `${c.n} 个连通块，起点那块 ${c.startCells} 格（最大 ${c.bigCells}）`);
    console.log(a
      ? `    A* 路长 ${a.length} m（直线 ${a.straight} m），终点吸附偏差 ${a.goalMiss} m`
      : '    A* 无路（终点所在的空地不属于起点那块）');
  }

  // ── 耗时：只认 CPU 时间。墙钟只用来判断"机器是不是被别的程序占了"。
  const t = st.timing;
  const rss = process.resourceUsage().maxRSS / 1024;
  console.log(`  CPU ${t.cpu} s（墙钟 ${wallS.toFixed(1)} s）｜ 前端 ${t.sgm} s / 融合 ${t.fuse} s / 表面 ${t.mesh} s`
    + ` / 占位 ${t.occ} s / 验收 ${t.eval} s`);
  console.log(`  内存 ${st.tsdf.mib} MiB / ${st.tsdf.blocks} 块   峰值 RSS ${rss.toFixed(0)} MiB`);
  // 🔴 撞上限是**静默掉覆盖率**：日志里那几行"超上限淘汰"埋在几百行里根本看不见。
  if (st.tsdf.evictedLRU > 0) {
    console.log(`  ⚠️ 撞块池上限：擦了 ${st.tsdf.evictedLRU} 块（--maxblocks ${opts.maxBlocks}）`
      + ' —— 这次的覆盖率偏低，别拿去和别的跑比');
  }
  if (st.mask.src !== 'none') {
    console.log(`  遮罩 ${st.mask.src}：${st.mask.frames} 帧`
      + (st.mask.msPerFrame ? `，单帧 ${st.mask.msPerFrame} ms` : ''));
  }

}
console.log('');
