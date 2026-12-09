/**
 * render.mjs — 把重建结果画成图（自己写的光栅器，零依赖）。
 *
 * 为什么不用 three.js / node-canvas：项目规矩是零运行时依赖，而且我们只要
 * "把几何看对"——一个带 z-buffer 的四边形光栅器 100 行就够，还能顺手把
 * 法向、误差、切片一起画出来。
 *
 * 着色是**陶土（clay）渲染**：单色 albedo + 一盏主光 + 天空环境光。
 * 刻意不上贴图 —— 判断几何对不对时，贴图只会骗眼睛。
 */

import { basisOfCam } from './scene/depth.js';

const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v | 0);

/**
 * @param {{pos:Float32Array, nrm:Float32Array, quads:Uint32Array}} mesh
 * @param {{pos:number[], yaw:number, pitch:number, f:number, cx:number, cy:number}} cam
 * @param {object} [opts]
 * @param {number} [opts.near=0.15]
 * @param {[number,number,number]} [opts.light=[-0.4,0.8,-0.45]] 主光方向（世界系，指向光）
 * @param {boolean} [opts.sky=true]
 * @param {Uint8Array} [opts.vertexColor] 每顶点 RGB（覆盖陶土色）
 */
export function renderMesh(mesh, cam, w, h, opts = {}) {
  const near = opts.near ?? 0.15;
  const light = opts.light ?? [-0.40, 0.82, -0.41];
  const sky = opts.sky !== false;
  const { fwd, right, up } = basisOfCam(cam);
  const C = cam.pos;
  const f = cam.f, cx = cam.cx, cy = cam.cy;
  const { pos, nrm, quads } = mesh;
  const nv = pos.length / 3;

  const sx = new Float32Array(nv), sy = new Float32Array(nv), iz = new Float32Array(nv);
  const okv = new Uint8Array(nv);
  for (let i = 0; i < nv; i++) {
    const dx = pos[i * 3] - C[0], dy = pos[i * 3 + 1] - C[1], dz = pos[i * 3 + 2] - C[2];
    const z = dx * fwd[0] + dy * fwd[1] + dz * fwd[2];
    if (z < near) continue;
    const x = dx * right[0] + dy * right[1] + dz * right[2];
    const y = dx * up[0] + dy * up[1] + dz * up[2];
    sx[i] = f * x / z + cx;
    sy[i] = cy - f * y / z;
    iz[i] = 1 / z;
    okv[i] = 1;
  }

  const rgb = new Uint8Array(w * h * 3);
  if (sky) {                                            // 淡淡的天光渐变
    for (let y = 0; y < h; y++) {
      const t = y / h;
      const r = 210 - 40 * t, g = 224 - 36 * t, b = 240 - 20 * t;
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 3;
        rgb[o] = r; rgb[o + 1] = g; rgb[o + 2] = b;
      }
    }
  }
  const zbuf = new Float32Array(w * h).fill(Infinity);

  const ln = Math.hypot(light[0], light[1], light[2]) || 1;
  const L = [light[0] / ln, light[1] / ln, light[2] / ln];
  const vcol = opts.vertexColor;

  for (let q = 0; q < quads.length; q += 4) {
    const i0 = quads[q], i1 = quads[q + 1], i2 = quads[q + 2], i3 = quads[q + 3];
    if (!okv[i0] || !okv[i1] || !okv[i2] || !okv[i3]) continue;
    tri(i0, i1, i2); tri(i0, i2, i3);
  }

  function tri(a, b, c) {
    const ax = sx[a], ay = sy[a], bx = sx[b], by = sy[b], cx2 = sx[c], cy2 = sy[c];
    let minx = Math.floor(Math.min(ax, bx, cx2)), maxx = Math.ceil(Math.max(ax, bx, cx2));
    let miny = Math.floor(Math.min(ay, by, cy2)), maxy = Math.ceil(Math.max(ay, by, cy2));
    if (minx < 0) minx = 0; if (miny < 0) miny = 0;
    if (maxx > w - 1) maxx = w - 1; if (maxy > h - 1) maxy = h - 1;
    if (minx > maxx || miny > maxy) return;
    const d = (by - cy2) * (ax - cx2) + (cx2 - bx) * (ay - cy2);
    if (Math.abs(d) < 1e-9) return;
    const inv = 1 / d;
    for (let y = miny; y <= maxy; y++) {
      const py = y + 0.5;
      for (let x = minx; x <= maxx; x++) {
        const px = x + 0.5;
        const l0 = ((by - cy2) * (px - cx2) + (cx2 - bx) * (py - cy2)) * inv;
        const l1 = ((cy2 - ay) * (px - cx2) + (ax - cx2) * (py - cy2)) * inv;
        const l2 = 1 - l0 - l1;
        if (l0 < -1e-4 || l1 < -1e-4 || l2 < -1e-4) continue;
        const z = l0 * iz[a] + l1 * iz[b] + l2 * iz[c];
        const p = y * w + x;
        if (z >= zbuf[p]) continue;
        zbuf[p] = z;
        // 法向插值 + 拉姆伯特
        let nx = l0 * nrm[a * 3] + l1 * nrm[b * 3] + l2 * nrm[c * 3];
        let ny = l0 * nrm[a * 3 + 1] + l1 * nrm[b * 3 + 1] + l2 * nrm[c * 3 + 1];
        let nz = l0 * nrm[a * 3 + 2] + l1 * nrm[b * 3 + 2] + l2 * nrm[c * 3 + 2];
        const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;
        const lam = Math.abs(nx * L[0] + ny * L[1] + nz * L[2]);
        const shade = 0.34 + 0.72 * lam;
        const o = p * 3;
        if (vcol) {
          rgb[o] = clamp255(vcol[a * 3] * shade);
          rgb[o + 1] = clamp255(vcol[a * 3 + 1] * shade);
          rgb[o + 2] = clamp255(vcol[a * 3 + 2] * shade);
        } else {
          rgb[o] = clamp255(198 * shade);
          rgb[o + 1] = clamp255(190 * shade);
          rgb[o + 2] = clamp255(178 * shade);
        }
      }
    }
  }
  return rgb;
}

/** 深度图 → 灰阶 PNG 数据（近亮远暗，天空全白）。 */
export function depthPreview(depth, w, h, maxM = 20) {
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const z = depth[i];
    const v = z === z ? clamp255(255 * (1 - Math.min(z / maxM, 1)) * 0.95 + 8) : 255;
    rgb[i * 3] = v; rgb[i * 3 + 1] = v; rgb[i * 3 + 2] = v;
  }
  return rgb;
}

/** 顶点按"到真值表面的误差"上色（绿=准，红=歪）。 */
export function errorColors(errs, tol = 0.05) {
  const n = errs.length;
  const c = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    const t = Math.min(errs[i] / (tol * 4), 1);
    c[i * 3] = clamp255(40 + 215 * t);
    c[i * 3 + 1] = clamp255(220 - 180 * t);
    c[i * 3 + 2] = clamp255(70 + 30 * (1 - t));
  }
  return c;
}

/**
 * 点云渲染（带 z-buffer，1~3 像素的方点）。用来把"GT 表面哪些点没被重建出来"
 * 画出来 —— 覆盖率掉了多少、掉在哪儿，一张图就够，不用猜。
 *
 * @param {Float32Array} pos 3n
 * @param {Uint8Array} col 3n
 */
export function renderPoints(pos, col, cam, w, h, opts = {}) {
  const size = opts.size ?? 2;
  const near = opts.near ?? 0.15;
  const { fwd, right, up } = basisOfCam(cam);
  const C = cam.pos, f = cam.f, cx = cam.cx, cy = cam.cy;
  const rgb = new Uint8Array(w * h * 3);
  rgb.fill(0);
  for (let i = 0; i < w * h; i++) { rgb[i * 3] = 16; rgb[i * 3 + 1] = 18; rgb[i * 3 + 2] = 24; }
  const zb = new Float32Array(w * h).fill(Infinity);
  const n = pos.length / 3;
  for (let i = 0; i < n; i++) {
    const dx = pos[i * 3] - C[0], dy = pos[i * 3 + 1] - C[1], dz = pos[i * 3 + 2] - C[2];
    const z = dx * fwd[0] + dy * fwd[1] + dz * fwd[2];
    if (z < near) continue;
    const x = dx * right[0] + dy * right[1] + dz * right[2];
    const y = dx * up[0] + dy * up[1] + dz * up[2];
    const sx = Math.round(f * x / z + cx), sy = Math.round(cy - f * y / z);
    for (let dyy = -size; dyy <= size; dyy++) {
      for (let dxx = -size; dxx <= size; dxx++) {
        const px = sx + dxx, py = sy + dyy;
        if (px < 0 || py < 0 || px >= w || py >= h) continue;
        const p = py * w + px;
        if (z >= zb[p]) continue;
        zb[p] = z;
        rgb[p * 3] = col[i * 3]; rgb[p * 3 + 1] = col[i * 3 + 1]; rgb[p * 3 + 2] = col[i * 3 + 2];
      }
    }
  }
  return rgb;
}

/** 把一个薄的 RGBA/灰度栅格放大到看得清（最近邻）。 */
export function upscale(rgb, w, h, s) {
  if (s <= 1) return { rgb, w, h };
  const W = w * s, H = h * s;
  const o = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    const sy = (y / s) | 0;
    for (let x = 0; x < W; x++) {
      const a = (sy * w + ((x / s) | 0)) * 3, b = (y * W + x) * 3;
      o[b] = rgb[a]; o[b + 1] = rgb[a + 1]; o[b + 2] = rgb[a + 2];
    }
  }
  return { rgb: o, w: W, h: H };
}

/** 两张同尺寸图横着拼（左边 = a）。 */
export function hstack(a, b, w, h, gap = 6) {
  const W = w * 2 + gap;
  const o = new Uint8Array(W * h * 3);
  o.fill(30);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 3;
      let d = (y * W + x) * 3;
      o[d] = a[s]; o[d + 1] = a[s + 1]; o[d + 2] = a[s + 2];
      d = (y * W + x + w + gap) * 3;
      o[d] = b[s]; o[d + 1] = b[s + 1]; o[d + 2] = b[s + 2];
    }
  }
  return { rgb: o, w: W, h };
}
