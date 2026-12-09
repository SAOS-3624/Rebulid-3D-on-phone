#!/usr/bin/env node
/**
 * make-ground-labels.mjs — 从**真值深度 + 相机位姿**自动生成"地面"语义标签。
 *
 * ## 为什么可以自动生成（这一步不是标注，是仿真器给的监督）
 *
 * 交接 §7 第 3 条要的是"知道哪些像素是地面"。在真实世界里这要人标；在 MC 里
 * 真值深度是解析式算出来的，所以"这个像素点所在的表面法向朝上、且在人脚下"
 * 这三行判断就是**免费且精确**的标签。
 *
 * 🔴 说清楚边界：**训练时**用真值深度造标签是允许的（离线监督）；
 *    **推理时**只给 RGB —— 这正是"几何做不了、必须靠语义"的那个缺口。
 *    如果推理时还能读真值深度，这个任务就不存在了。
 *
 * ## 三态（不是二值）
 *
 * | 值 | 含义 | 训练里怎么用 |
 * |---|---|---|
 * | 1 | 地面 | 正样本 |
 * | 0 | 已知**不是**地面（法向不朝上 / 在头顶上 / 是墙/树/叶子） | 负样本 |
 * | 255 | 不知道（真值深度在这一格是天空/没有数） | **不计损失** |
 *
 * 二值化会把"没数"当成"不是地面"，模型会学成"天空不是地面"这种废话，
 * 而在真正的难点（远处草地 vs 土路）上什么都没学到。
 *
 * ## 用法
 *
 * ```bash
 * "$N" packages/visual/tools/make-ground-labels.mjs --scenes natopen,natforest,nathill,mcroom5,mcstairs,mcyard
 * ```
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { loadScene } from '../dataset.mjs';
import { basisOfCam } from '../scene/depth.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

const SCENES = String(arg('scenes', 'natopen')).split(',').filter(Boolean);
/** 法向和"上"的夹角余弦下限：cos25° ≈ 0.906。MC 里台阶/斜坡 1 格/1 格是 45°，不算地面 */
const UP_COS = Number(arg('up', 0.906));
/** 点必须在相机脚下多少米以上才算地面（排除天花板） */
const BELOW = Number(arg('below', 0.35));
/** 写多少帧（默认全部） */
const MAXF = Number(arg('frames', 0));

/**
 * 某像素处的表面法向（**相机坐标**，已归一化）。邻居有任何一个没数 → `null`。
 * 用相邻像素的三维差做叉乘（和 `vo.mjs::cloudFromDepth` 同一个算法）。
 */
function normalAt(d, w, h, u, v, f, cx, cy) {
  if (u < 1 || v < 1 || u >= w - 1 || v >= h - 1) return null;
  const i = v * w + u;
  const z = d[i];
  const zl = d[i - 1], zr = d[i + 1], zu = d[i - w], zd = d[i + w];
  if (!(zl === zl && zr === zr && zu === zu && zd === zd)) return null;
  const P = (uu, vv) => {
    const zz = d[vv * w + uu];
    return [((uu - cx) / f) * zz, ((cy - vv) / f) * zz, zz];
  };
  const a = P(u + 1, v), b = P(u - 1, v), c = P(u, v + 1), e = P(u, v - 1);
  const du = [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const dv = [c[0] - e[0], c[1] - e[1], c[2] - e[2]];
  let n = [du[1] * dv[2] - du[2] * dv[1], du[2] * dv[0] - du[0] * dv[2], du[0] * dv[1] - du[1] * dv[0]];
  const L = Math.hypot(n[0], n[1], n[2]);
  if (!(L > 1e-9)) return null;
  n = [n[0] / L, n[1] / L, n[2] / L];
  // 朝向相机（点积 > 0 = 背对相机 → 翻过来）
  const p = [((u - cx) / f) * z, ((cy - v) / f) * z, z];
  if (n[0] * p[0] + n[1] * p[1] + n[2] * p[2] > 0) n = [-n[0], -n[1], -n[2]];
  return n;
}

for (const name of SCENES) {
  const dir = path.join(ROOT, 'data', name);
  if (!fs.existsSync(path.join(dir, 'meta.json'))) { console.log(`跳过 ${name}（没数据集）`); continue; }
  const scene = loadScene(dir);
  const outDir = path.join(dir, 'ground');
  fs.mkdirSync(outDir, { recursive: true });
  const { w, h, f, cx, cy } = scene;
  const frames = MAXF ? scene.frames.slice(0, MAXF) : scene.frames;
  let stat = { ground: 0, not: 0, unknown: 0 };
  const t0 = Date.now();   // 🔴 不用 performance.now()：这个进程里它报过 125 s（真实 0.6 s）

  for (const fr of frames) {
    const d = scene.depth(fr.id);
    const { right, up, fwd } = basisOfCam(fr);
    const camY = fr.pos[1];
    const lab = new Uint8Array(w * h);
    // 3D 点与法向都先在相机系算，再转到世界（法向只用"上"分量，所以只要 up 轴）
    for (let v = 0; v < h; v++) {
      for (let u = 0; u < w; u++) {
        const i = v * w + u;
        const z = d[i];
        if (!(z === z) || z <= 0.05) { lab[i] = 255; stat.unknown++; continue; }
        const xc = ((u - cx) / f) * z;
        const yc = ((cy - v) / f) * z;
        // 世界 y
        const yw = right[1] * xc + up[1] * yc + fwd[1] * z + camY;
        // 法向：相邻像素的三维差（只在地面判断里用，边缘处不可靠 → 交给"未知"）
        const n = normalAt(d, w, h, u, v, f, cx, cy);
        if (!n) { lab[i] = 255; stat.unknown++; continue; }
        // 法向的上分量（相机系 y 轴 = up）
        const upComp = n[0] * up[0] + n[1] * up[1] + n[2] * up[2];
        if (upComp > UP_COS && yw < camY - BELOW) { lab[i] = 1; stat.ground++; }
        else { lab[i] = 0; stat.not++; }
      }
    }
    fs.writeFileSync(path.join(outDir, `${fr.id}.u8.z`), zlib.deflateSync(lab, { level: 6 }));
  }
  const tot = stat.ground + stat.not + stat.unknown;
  console.log(`${name}: ${frames.length} 帧  ${((Date.now() - t0) / 1000).toFixed(1)} s  `
    + `地面 ${(100 * stat.ground / tot).toFixed(1)}%  非地面 ${(100 * stat.not / tot).toFixed(1)}%  未知 ${(100 * stat.unknown / tot).toFixed(1)}%`);
}
