#!/usr/bin/env node
/**
 * make-viewer.mjs — 把「真值世界 + 相机位姿 + 重建结果」打包成一个单文件 HTML。
 *
 *   node tools/make-viewer.mjs --scene room
 *   node tools/make-viewer.mjs --scene street --res 640
 *
 * 为什么要单文件：浏览器打开本地 HTML 时 `fetch` 会被 file:// 的跨域策略挡掉，
 * 所以数据必须**内联**进去。顶点量化到 cm（Int16）、法向量化到 Int8、索引按顶点数
 * 选 Uint16/Uint32，最后 base64 —— 21k 顶点的场景聊约 500 KB，能接受。
 *
 * 输出：space3d/out/viewer-<scene>.html
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadScene, halfDepth } from '../dataset.mjs';
import { Tsdf, edgeMask } from '../tsdf.js';
import { surfaceNets, meshArea } from '../surface.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA = path.join(ROOT, 'data');
const OUT = path.join(ROOT, 'out');
const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? d : process.argv[i + 1];
};

const sceneName = arg('scene', 'room');
const res = Number(arg('res', 320));
const stride = Number(arg('stride', 1));
const scene = loadScene(path.join(DATA, sceneName));
const views = scene.views();
const stagesAt = (arg('stages', '') || `1,5,${views.length}`).split(',').map(Number);

/** 顶点 → Int16 厘米 + 法向 Int8；quads → 三角形索引。 */
function pack(mesh) {
  const nv = mesh.nv;
  const pos = new Int16Array(nv * 3);
  const nrm = new Int8Array(nv * 3);
  let maxAbs = 0;
  for (let i = 0; i < nv * 3; i++) {
    const cm = Math.round(mesh.pos[i] * 100);
    pos[i] = cm;
    const a = Math.abs(cm);
    if (a > maxAbs) maxAbs = a;
    nrm[i] = Math.max(-127, Math.min(127, Math.round(mesh.nrm[i] * 127)));
  }
  if (maxAbs > 32000) throw new Error(`坐标超出 Int16 厘米范围：${maxAbs / 100} m`);

  const nq = mesh.nq;
  const idx16 = nv < 65536;
  const tri = idx16 ? new Uint16Array(nq * 6) : new Uint32Array(nq * 6);
  for (let q = 0; q < nq; q++) {
    const a = mesh.quads[q * 4], b = mesh.quads[q * 4 + 1];
    const c = mesh.quads[q * 4 + 2], d = mesh.quads[q * 4 + 3];
    tri[q * 6] = a; tri[q * 6 + 1] = b; tri[q * 6 + 2] = c;
    tri[q * 6 + 3] = a; tri[q * 6 + 4] = c; tri[q * 6 + 5] = d;
  }
  const buf = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');
  return { nv, ntri: nq * 2, pos: buf(pos), nrm: buf(nrm), idx: buf(tri), idx16, area: meshArea(mesh) };
}

// ── 融合并按阶段出网格
const tsdf = new Tsdf({ trunc: 0.2, voxel: 0.1, carve: true, log: () => {} });
const stages = [];
for (let i = 0; i < views.length; i++) {
  const v = views[i];
  let depth, w, h, cam;
  const d0 = scene.depth(v.a.id);
  if (res === 640) { depth = d0; w = scene.w; h = scene.h; cam = v.camA; }
  else {
    const hd = halfDepth(d0, scene.w, scene.h);
    depth = hd.depth; w = hd.w; h = hd.h;
    cam = { ...v.camA, f: scene.f / 2, cx: w / 2 - 0.5, cy: h / 2 - 0.5 };
  }
  tsdf.integrate(depth, w, h, cam, { stride, mask: edgeMask(depth, w, h) });
  if (stagesAt.includes(i + 1)) {
    tsdf.prune(40);
    const m = surfaceNets(tsdf);
    const p = pack(m);
    p.views = i + 1;
    stages.push(p);
    console.log(`  ${String(i + 1).padStart(2)} 帧 → ${p.nv} 顶点 / ${p.ntri} 三角 / ${p.area.toFixed(1)} m²`);
  }
}

// ── 真值世界（AABB 线框）+ 相机
const boxes = scene.gt.lo.length ? JSON.parse(
  fs.readFileSync(path.join(DATA, sceneName, 'world.json'), 'utf8')) : [];
let boxArr = boxes.map((b) => b.c.map((v) => Math.round(v * 1000) / 1000));
// changing 场景的两个方块是**随时间变化**的，静态线框只会误导（最后只剩 B）。
// 只画不变的那部分走廊，动态方块在页面里用文字说明。
if (sceneName === "changing") {
  const drop = [[0.2, 0, 3.0, 1.2, 1.0, 4.0], [2.0, 0, 8.0, 3.0, 1.0, 9.0]];
  const same = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-6);
  boxArr = boxArr.filter((b) => !drop.some((d) => same(b, d)));
}


const b = scene.gt.bounds();
const center = [(b.lo[0] + b.hi[0]) / 2, (b.lo[1] + b.hi[1]) / 2, (b.lo[2] + b.hi[2]) / 2];
const radius = Math.hypot(b.hi[0] - b.lo[0], b.hi[1] - b.lo[1], b.hi[2] - b.lo[2]) / 2;

// 精度数字：优先读 step1 的 stats.json
let acc = { med: '—', p90: '—', cov: '—' };
const sj = path.join(OUT, `${sceneName}-gt-${res}-${stride}`, 'stats.json');
if (fs.existsSync(sj)) {
  const s = JSON.parse(fs.readFileSync(sj, 'utf8'));
  acc = {
    med: `${(s.accuracy.med * 100).toFixed(1)} cm`,
    p90: `${(s.accuracy.p90 * 100).toFixed(1)} cm`,
    cov: `${(s.coverage.ratio * 100).toFixed(1)}%`,
  };
}

const payload = {
  scene: sceneName,
  w: scene.w, h: scene.h, f: scene.f,
  voxel: tsdf.voxel,
  lo: b.lo, hi: b.hi, center, radius,
  // 默认剖切高度（占场景总高的比例）。房间类 0.75 切掉天花板留住墙沿；
  // 街道类楼高 6 m，剖 0.45 刚好露出街面和走在里面的相机。
  cutDefault: Number(arg('cut', sceneName === 'street' ? 0.45 : 0.75)),
  boxes: boxArr,
  frames: views.map((v) => ({
    id: v.a.id, pos: v.a.pos, yaw: v.a.yaw, pitch: v.a.pitch,
  })),
  stages, acc,
};

const tpl = fs.readFileSync(path.join(HERE, 'viewer-template.html'), 'utf8');
const html = tpl.replace('/*__DATA__*/', JSON.stringify(payload));
const file = path.join(OUT, `viewer-${sceneName}.html`);
fs.writeFileSync(file, html);
console.log(`\n${file}  ${(html.length / 1024 / 1024).toFixed(2)} MB  `
  + `（${stages.length} 个阶段 / ${views.length} 个相机 / ${boxArr.length} 个真值盒子）`);
