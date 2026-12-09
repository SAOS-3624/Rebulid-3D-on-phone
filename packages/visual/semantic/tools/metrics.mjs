#!/usr/bin/env node
/**
 * metrics.mjs — **语义层指标**（认怪、帧差、测距）。
 *
 * 交接 §4.1 第 3 条：语义要**单独一张表，不许和几何混**。
 * 理由很实在：几何是"每帧做一次稠密深度"（几百毫秒），语义是"每帧过一次网络"（一两百毫秒），
 * 两者差一个数量级，混在一张表里求平均只会得到一个骗人的中间值。
 *
 * ## 用法
 *
 * ```bash
 * node packages/visual/semantic/tools/metrics.mjs            # markdown
 * node packages/visual/semantic/tools/metrics.mjs --json
 * node packages/visual/semantic/tools/metrics.mjs --no-yolo  # 只量纯 JS（没有 python 环境时）
 * ```
 *
 * ## 口径
 *
 * - **`ms`**：worker 自己报的推理耗时（不含 IPC、不含写 PPM）。这是"网络本身多快"。
 * - **`端到端`**：Node 侧从 `detect()` 调用到拿到框的墙钟。这是"接进闭环要花多久"。
 * - **帧差**：纯 JS，`diffChanged()` 在给定分辨率上的耗时。
 *
 * 🔴 帧是**合成的**（渐变 + 几个方块）。推理成本由 `imgsz` 决定、和内容无关，
 * 所以计时可信；但**框的数量**不代表真实场景的检出率 —— 检出率看
 * `test/detect-live-golden.test.mjs` 和 `apps/mc-now/tools/vision-combat.mjs` 的 9/12，不看这张表。
 */
import os from 'node:os';
import process from 'node:process';

import { diffChanged, asFrame } from '../detect.mjs';

const argv = process.argv.slice(2);
const noYolo = argv.includes('--no-yolo');
const MODEL = 'space3d/runs/mobs/mobs-v2b/weights/best.onnx';

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
const stat = (a) => {
  const s = a.slice().sort((x, y) => x - y);
  return {
    n: s.length,
    p50: +pct(s, 0.5).toFixed(2),
    p95: +pct(s, 0.95).toFixed(2),
    p99: +pct(s, 0.99).toFixed(2),
    mean: +(s.reduce((x, y) => x + y, 0) / s.length).toFixed(2),
  };
};

/**
 * 优先用**真实帧**（`space3d/data/mcroom5/rgb/` 里那张 747×360 的 MC 客户区截图）；
 * 没有数据集才退回合成帧。
 *
 * 为什么较真：合成帧上量出来的数会被质疑"你在空白图上跑当然快"。
 * 实测两者**一样快**（网络成本由 imgsz 决定，与内容无关），但用真实帧省掉一次争论。
 */
async function realOrSynth(w, h) {
  try {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { decodePNG } = await import('../../pngread.mjs');
    const dir = 'space3d/data/mcroom5/rgb';
    const name = fs.readdirSync(dir).filter((n) => n.endsWith('.png')).sort()[0];
    if (!name) throw new Error('空目录');
    const img = decodePNG(fs.readFileSync(path.join(dir, name)));
    const data = new Uint8Array(img.w * img.h * 3);
    for (let i = 0; i < img.w * img.h; i++) {
      const s = i * img.channels;
      data[i * 3] = img.data[s];
      data[i * 3 + 1] = img.data[s + (img.channels > 1 ? 1 : 0)];
      data[i * 3 + 2] = img.data[s + (img.channels > 2 ? 2 : 0)];
    }
    return { w: img.w, h: img.h, data, src: `真实帧 ${name}（${img.w}×${img.h}）` };
  } catch {
    return { ...synthFrame(w, h), src: `合成帧（${w}×${h}），没找到数据集` };
  }
}
function synthFrame(w, h) {
  const data = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      data[i] = (x * 255 / w) | 0;
      data[i + 1] = (y * 255 / h) | 0;
      data[i + 2] = 120;
    }
  }
  for (const [bx, by, bw, bh, c] of [[w * 0.4, h * 0.3, w * 0.15, h * 0.5, 200], [w * 0.7, h * 0.45, w * 0.1, h * 0.35, 60]]) {
    for (let y = by | 0; y < Math.min(h, (by + bh) | 0); y++) {
      for (let x = bx | 0; x < Math.min(w, (bx + bw) | 0); x++) {
        const i = (y * w + x) * 3;
        data[i] = c; data[i + 1] = c; data[i + 2] = c;
      }
    }
  }
  return { w, h, data };
}

const out = { at: new Date().toISOString(), machine: {
  cpu: (os.cpus()[0]?.model ?? '?').replace(/\s+/g, ' ').trim(),
  cores: os.cpus().length,
  os: `${os.platform()} ${os.release()}`,
  node: process.version,
}, cases: [] };

// ---------------------------------------------------------------- 纯 JS：帧差
for (const [w, h] of [[320, 180], [747, 405]]) {
  const a = synthFrame(w, h);
  const b = synthFrame(w, h);
  // 让 b 和 a 真有点差异，否则差分可能走快速路径
  for (let i = 0; i < b.data.length; i += 97) b.data[i] = (b.data[i] + 60) & 255;
  const fa = asFrame(a), fb = asFrame(b);
  const times = [];
  for (let k = 0; k < 60; k++) {
    const t0 = performance.now();
    diffChanged(fa, fb, {});
    times.push(performance.now() - t0);
  }
  out.cases.push({
    id: `diff-${w}x${h}`,
    what: '帧差 `diffChanged()`（纯 JS）',
    ...stat(times),
  });
}

// ---------------------------------------------------------------- YOLO
/**
 * 🔴 模型是**固定输入**导出的：`mobs-v2b` 的 ONNX 写死 640×640。
 * 喂 320 进去 onnxruntime 直接报 `Got: 320 Expected: 640`，worker 退出。
 * 所以"降 imgsz 换速度"这条路**在这份模型上不存在** —— 想降只能重导出或换小模型。
 * 这里把两档都试，试不通就如实记一笔，不当失败藏起来。
 */
if (!noYolo) {
  const { createMobDetector } = await import('../detect-mob.mjs');
  const frame = await realOrSynth(747, 405);
  out.frameSrc = frame.src;
  const tried = [];
  let okInfo = null;

  for (const imgsz of [640, 320]) {
    let det = null;
    try {
      det = await createMobDetector({ model: MODEL, imgsz });
      // 预热两帧（首帧要建 session、分配 buffer，算进去会污染 p50）
      await det.detect(frame);
      await det.detect(frame);

      const inner = [];
      const wall = [];
      let lastErr = null;
      for (let k = 0; k < 12; k++) {
        const t0 = performance.now();
        const r = await det.detect(frame);
        wall.push(performance.now() - t0);
        if (r.ok) inner.push(r.ms);
        else { lastErr = r.error; break; }
      }
      if (inner.length) {
        out.cases.push({
          id: `yolo-imgsz${imgsz}`, what: `认怪 YOLO（CPU，imgsz ${imgsz}）· worker 自报`, ...stat(inner),
        });
        out.cases.push({
          id: `yolo-imgsz${imgsz}-e2e`, what: '同上 · 端到端（含写 PPM + IPC）', ...stat(wall),
        });
        okInfo = { ok: true, model: MODEL, imgsz };
      } else {
        tried.push({ imgsz, ok: false, error: lastErr });
      }
    } catch (e) {
      tried.push({ imgsz, ok: false, error: e?.message ?? String(e) });
    } finally {
      try { det?.close(); } catch { /* 已经死了 */ }
    }
  }
  if (okInfo) {
    out.yolo = { ...okInfo, tried };
  } else {
    const fixed = tried.find((t) => /Expected: 640/.test(t.error ?? ''));
    out.yolo = {
      ok: false,
      tried,
      error: fixed
        ? '该模型是**固定 640 输入**：降 imgsz 不被支持（onnxruntime 报 Expected: 640）'
        : (tried[0]?.error ?? '未知'),
    };
  }
}

if (argv.includes('--json')) {
  console.log(JSON.stringify(out, null, 1));
  process.exit(0);
}

const L = [];
L.push('<!-- 由 `node packages/visual/semantic/tools/metrics.mjs` 生成，别手改 -->');
L.push('');
L.push(`测量于 ${out.at} · ${out.machine.cpu} / ${out.machine.os} / node ${out.machine.node}`);
if (out.frameSrc) L.push(`\n推理用的帧：**${out.frameSrc}**`);
L.push('');
L.push('| 用例 | 是什么 | p50 | p95 | p99 | mean | n |');
L.push('|---|---|---|---|---|---|---|');
for (const c of out.cases) L.push(`| \`${c.id}\` | ${c.what} | ${c.p50} | ${c.p95} | ${c.p99} | ${c.mean} | ${c.n} |`);
L.push('');
if (out.yolo && out.yolo.ok === false) {
  L.push(`⚠ YOLO 量不到：${out.yolo.error}`);
  L.push('');
  L.push('（这**不是**"很快"—— 是没量到。表里不许把没量到的写成 0。）');
  L.push('');
}
L.push('单位：毫秒。**计时可信，检出率不可信** —— 这一帧里没有怪，所以只说明"网络跑一帧要多久"，');
L.push('不说明"能认出几只"。检出率看 `apps/mc-now/tools/vision-combat.mjs` 的 9/12，不看这张表。');
console.log(L.join('\n'));
