/**
 * dataset.mjs — 读 `space3d/data/<scene>/` 里的真值数据集。
 *
 * 一步到位的东西：meta（内参/位姿/配对）、world.json（解析式真值）、
 * depth/*.u16.z（uint16 毫米）、gray/*.u8.z（SGM 要的灰度）。
 * 彩色 PNG 只在做图时用 Python 读 —— 融合链路里不需要彩色。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { GT } from './gt.js';
import { BlockGT } from './blockgt.mjs';

const mm = (buf) => {
  const u = zlib.inflateSync(buf);
  const out = new Float32Array(u.length >> 1);
  for (let i = 0; i < out.length; i++) {
    const v = u.readUInt16LE(i * 2);
    out[i] = v === 0 ? NaN : v / 1000;
  }
  return out;
};

export function loadScene(dir) {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  const gtFile = path.join(dir, 'world.json');
  // 自然地形有上万个表面方块，`GT.distance()` 的线性扫描跑不动 →
  // `gtKind: "blocks"` 用格点版（接口一样，语义一样，见 mc/blockgt.mjs）
  const boxes = JSON.parse(fs.readFileSync(gtFile, 'utf8'));
  const gt = meta.gtKind === 'blocks' ? BlockGT.fromBoxes(boxes) : new GT(boxes);
  const byId = new Map(meta.frames.map((f) => [f.id, f]));

  const depthCache = new Map();
  const grayCache = new Map();

  return {
    dir, meta, gt,
    name: meta.scene,
    w: meta.w, h: meta.h, f: meta.f, cx: meta.cx, cy: meta.cy,
    frames: meta.frames,
    frame: (id) => byId.get(id),
    /** 逐像素前向深度（米），天空 = NaN */
    depth(id) {
      let d = depthCache.get(id);
      if (!d) {
        d = mm(fs.readFileSync(path.join(dir, 'depth', `${id}.u16.z`)));
        depthCache.set(id, d);
      }
      return d;
    },
    gray(id) {
      let g = grayCache.get(id);
      if (!g) {
        g = new Uint8Array(zlib.inflateSync(fs.readFileSync(path.join(dir, 'gray', `${id}.u8.z`))));
        grayCache.set(id, g);
      }
      return g;
    },
    /**
     * 20 个视角 → {view, a, b, c, camA, camB, camC}。
     * a = 基准；b = 长基线（1 m，远处准）；c = 短基线（0.31 m，近处密）。
     * 哪个是"左相机"由实际位置算（`depthsrc` 里按横向分量的符号判），不靠约定。
     */
    views() {
      const out = [];
      const n = meta.views;
      // 🔴 补零宽度按**总视角数**算，不能写死 2：轨迹数据集有 101 个视角，
      //    写死 2 会去找 `100a`（实际是 `100a` 三位），整条链静默少一帧。
      const padN = Math.max(2, String(Math.max(0, n - 1)).length);
      const pad = (i) => String(i).padStart(padN, '0');
      for (let i = 0; i < n; i++) {
        const a = byId.get(`${pad(i)}a`);
        if (!a) continue;
        const b = byId.get(`${pad(i)}b`);
        const c = byId.get(`${pad(i)}c`);
        const cam = (f) => (f ? {
          pos: f.pos, yaw: f.yaw, pitch: f.pitch, f: meta.f, cx: meta.cx, cy: meta.cy,
        } : null);
        out.push({ view: i, a, b, c, camA: cam(a), camB: cam(b), camC: cam(c) });
      }
      return out;
    },
    clearCache() { depthCache.clear(); grayCache.clear(); },
  };
}

/** 2×2 盒式降采样（640×360 → 320×180）。深度用有效像素均值，全无效 → NaN。 */
export function halfDepth(d, w, h) {
  const w2 = w >> 1, h2 = h >> 1;
  const out = new Float32Array(w2 * h2);
  for (let y = 0; y < h2; y++) {
    for (let x = 0; x < w2; x++) {
      const i = (2 * y) * w + 2 * x;
      let s = 0, n = 0;
      for (const k of [i, i + 1, i + w, i + w + 1]) {
        const v = d[k];
        if (v === v) { s += v; n++; }
      }
      out[y * w2 + x] = n ? s / n : NaN;
    }
  }
  return { depth: out, w: w2, h: h2 };
}
