/**
 * gt.js — 解析式真值：世界就是一串轴对齐盒子，所以"到表面的距离"能算准，
 * 不受体素量化污染（这是第 1 步能做验收的前提：**没有真值不要往下走**）。
 *
 * 三个用途：
 *  1. `distance()` —— 重建精度：每个重建顶点到所有盒子外表面的最小距离。
 *  2. `surfaceSamples()` —— 覆盖率：GT 表面采样，剔除内部面（相邻盒子贴在一起那些）。
 *  3. `inside()` / `raycast()` —— 布景校验（相机别站实体里）与寻路真值。
 */

import fs from 'node:fs';

export class GT {
  constructor(boxes) {
    this.n = boxes.length;
    this.lo = new Float64Array(this.n * 3);
    this.hi = new Float64Array(this.n * 3);
    this.tex = [];
    boxes.forEach((b, i) => {
      const c = b.c;
      for (let k = 0; k < 3; k++) { this.lo[i * 3 + k] = c[k]; this.hi[i * 3 + k] = c[k + 3]; }
      this.tex.push(b.t);
    });
    // 1m 网格索引：内部面剔除只需查"落点所在的那个格子"里的候选盒子
    this.cell = 1.0;
    this.grid = new Map();
    const key = (ix, iy, iz) => ((ix + 512) * 1024 + (iy + 512)) * 1024 + (iz + 512);
    this.gridKey = key;
    for (let i = 0; i < this.n; i++) {
      const o = i * 3;
      const x0 = Math.floor(this.lo[o] / this.cell), x1 = Math.floor(this.hi[o] / this.cell);
      const y0 = Math.floor(this.lo[o + 1] / this.cell), y1 = Math.floor(this.hi[o + 1] / this.cell);
      const z0 = Math.floor(this.lo[o + 2] / this.cell), z1 = Math.floor(this.hi[o + 2] / this.cell);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) {
        const k = key(x, y, z);
        let a = this.grid.get(k);
        if (!a) this.grid.set(k, (a = []));
        a.push(i);
      }
    }
  }

  static fromFile(file) {
    return new GT(JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  bounds() {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < this.n; i++) {
      for (let k = 0; k < 3; k++) {
        if (this.lo[i * 3 + k] < lo[k]) lo[k] = this.lo[i * 3 + k];
        if (this.hi[i * 3 + k] > hi[k]) hi[k] = this.hi[i * 3 + k];
      }
    }
    return { lo, hi };
  }

  /** 严格在某个盒子内部（边界算外）。 */
  inside(x, y, z, eps = 1e-6) {
    const cand = this.grid.get(this.gridKey(
      Math.floor(x / this.cell), Math.floor(y / this.cell), Math.floor(z / this.cell)));
    if (!cand) return false;
    for (const i of cand) {
      const o = i * 3;
      if (x > this.lo[o] + eps && x < this.hi[o] - eps
        && y > this.lo[o + 1] + eps && y < this.hi[o + 1] - eps
        && z > this.lo[o + 2] + eps && z < this.hi[o + 2] - eps) return true;
    }
    return false;
  }

  /**
   * 点到并集表面的距离（米）。`inside` 为真 = 点在实体内部（重建多长出来的肉），
   * 此时返回到最近盒子面的距离（正数），由调用方决定算不算错。
   */
  distance(x, y, z) {
    let best = Infinity, bestIn = false;
    for (let i = 0; i < this.n; i++) {
      const o = i * 3;
      const ax = this.lo[o], ay = this.lo[o + 1], az = this.lo[o + 2];
      const bx = this.hi[o], by = this.hi[o + 1], bz = this.hi[o + 2];
      const dx = x < ax ? ax - x : (x > bx ? x - bx : 0);
      const dy = y < ay ? ay - y : (y > by ? y - by : 0);
      const dz = z < az ? az - z : (z > bz ? z - bz : 0);
      if (dx === 0 && dy === 0 && dz === 0) {
        const d = Math.min(Math.min(x - ax, bx - x), Math.min(y - ay, by - y),
          Math.min(z - az, bz - z));
        if (d < best) { best = d; bestIn = true; }
      } else {
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d < best) { best = d; bestIn = false; }
      }
    }
    return { d: best, inside: bestIn };
  }

  /** 射线最近命中的盒子编号与距离；没命中 → {i:-1, t:Infinity}。 */
  raycast(ox, oy, oz, dx, dy, dz, maxT = 1e9) {
    let bestT = maxT, bestI = -1;
    for (let i = 0; i < this.n; i++) {
      const o = i * 3;
      let tn = -Infinity, tf = Infinity, ok = true;
      for (let k = 0; k < 3; k++) {
        const ori = k === 0 ? ox : k === 1 ? oy : oz;
        const dir = k === 0 ? dx : k === 1 ? dy : dz;
        const l = this.lo[o + k], h = this.hi[o + k];
        if (Math.abs(dir) < 1e-12) {
          if (ori < l || ori > h) { ok = false; break; }
        } else {
          const t0 = (l - ori) / dir, t1 = (h - ori) / dir;
          tn = Math.max(tn, Math.min(t0, t1));
          tf = Math.min(tf, Math.max(t0, t1));
        }
      }
      if (!ok || tf < Math.max(tn, 1e-6)) continue;
      const t = Math.max(tn, 1e-6);
      if (t < bestT) { bestT = t; bestI = i; }
    }
    return { i: bestI, t: bestT };
  }

  /**
   * 在 GT 表面上采样（步长 step 米）。内部面被剔除：
   * 采样点沿法向推 1 mm 若落进别的盒子 → 那是两个盒子贴在一起的面。
   */
  surfaceSamples(step = 0.06) {
    const P = [], N = [];
    for (let i = 0; i < this.n; i++) {
      const o = i * 3;
      for (let axis = 0; axis < 3; axis++) {
        for (const upper of [false, true]) {
          const plane = upper ? this.hi[o + axis] : this.lo[o + axis];
          const f1 = (axis + 1) % 3, f2 = (axis + 2) % 3;
          const a0 = this.lo[o + f1], a1 = this.hi[o + f1];
          const b0 = this.lo[o + f2], b1 = this.hi[o + f2];
          const na = Math.max(1, Math.round((a1 - a0) / step));
          const nb = Math.max(1, Math.round((b1 - b0) / step));
          const sgn = upper ? 1 : -1;
          const p = [0, 0, 0], q = [0, 0, 0];
          for (let u = 0; u < na; u++) {
            const uu = a0 + (a1 - a0) * (u + 0.5) / na;
            for (let v = 0; v < nb; v++) {
              p[axis] = plane;
              p[f1] = uu;
              p[f2] = b0 + (b1 - b0) * (v + 0.5) / nb;
              q[0] = p[0]; q[1] = p[1]; q[2] = p[2];
              q[axis] += sgn * 1e-3;
              if (this._insideOther(q[0], q[1], q[2], i)) continue;
              P.push(p[0], p[1], p[2]);
              const n = [0, 0, 0]; n[axis] = sgn;
              N.push(n[0], n[1], n[2]);
            }
          }
        }
      }
    }
    return { pos: Float32Array.from(P), nrm: Float32Array.from(N), n: P.length / 3 };
  }

  _insideOther(x, y, z, skip) {
    const cand = this.grid.get(this.gridKey(
      Math.floor(x / this.cell), Math.floor(y / this.cell), Math.floor(z / this.cell)));
    if (!cand) return false;
    for (const i of cand) {
      if (i === skip) continue;
      const o = i * 3;
      if (x > this.lo[o] && x < this.hi[o] && y > this.lo[o + 1] && y < this.hi[o + 1]
        && z > this.lo[o + 2] && z < this.hi[o + 2]) return true;
    }
    return false;
  }
}
