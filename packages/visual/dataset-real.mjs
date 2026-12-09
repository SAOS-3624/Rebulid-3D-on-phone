/**
 * dataset-real.mjs — 读**真实扫描**数据集（Replica 等），接口与 `dataset.mjs::loadScene` 对齐。
 *
 * ## 与 `loadScene` 的差别（三条，都要记住）
 *
 * | | `loadScene`（MC 数据集） | `loadRealScene`（真实扫描） |
 * |---|---|---|
 * | 真值 | `world.json` 盒子列表 → `GT` | 从真值深度反投影的点云 → `PointGT` |
 * | 视角配对 | `views()` 给 a/b/c（长基线 1m / 短基线 0.31m） | **没有** —— 真实扫描是连续单目序列 |
 * | 内参 | 全场景一组 `f/cx/cy` | 同（Replica 逐帧内参实际上一样，转换时已验） |
 *
 * 🔴 **`views()` 返回空数组**。这不是"还没实现"：`depthsrc.mjs` 那套 SGM 需要**同一时刻
 * 从两个位置拍的两张图**，真实数据是**不同时刻从一条轨迹上拍的**。硬凑成"相邻帧当双目对"
 * 是可行的（运动基线），但基线随速度变化、方向也不固定，属于另一个模块（P2 的运动基线立体），
 * 不能塞进 `views()` 让它假装是固定基线的双目对。
 *
 * ## `inside` 恒 false
 *
 * 点云不封闭 ⇒ 内外不可判 ⇒ `PointGT.inside()` 恒 false。
 * 连带后果：**"幽灵顶点/多长肉"这类指标在真实数据上量不了**（见 `pointgt.mjs` 文件头）。
 * 精度与覆盖率可以量，别的一律报 `—`，不给假绿灯。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { PointGT, pointsFromFrame } from './pointgt.mjs';
import { basisOfYPR } from './scene/depth.js';

const mm = (buf) => {
  const u = zlib.inflateSync(buf);
  const out = new Float32Array(u.length >> 1);
  for (let i = 0; i < out.length; i++) {
    const v = u.readUInt16LE(i * 2);
    out[i] = v === 0 ? NaN : v / 1000;
  }
  return out;
};

/** 帧 → cam 对象（带 `basis`，因为真实数据几乎总有滚转）。 */
export function camOfFrame(frame, meta) {
  const b = basisOfYPR(frame.yaw, frame.pitch, frame.roll ?? 0);
  return {
    pos: frame.pos,
    yaw: frame.yaw,
    pitch: frame.pitch,
    roll: frame.roll ?? 0,
    basis: [
      [b.right[0], b.up[0], b.fwd[0]],
      [b.right[1], b.up[1], b.fwd[1]],
      [b.right[2], b.up[2], b.fwd[2]],
    ],
    f: meta.f, cx: meta.cx, cy: meta.cy,
  };
}

/**
 * @param {string} dir 场景目录（含 meta.json / depth/*.u16.z / gray/*.u8.z）
 * @param {object} [opts]
 * @param {number} [opts.gtStride]  建真值点云时的像素步长（默认 2；1 = 全分辨率，数据量大 4 倍）
 * @param {boolean} [opts.gtCached] 是否复用 `gt-points.f32` 缓存（默认 true）
 */
export function loadRealScene(dir, opts = {}) {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  const byId = new Map(meta.frames.map((f) => [f.id, f]));

  const depthCache = new Map();
  const grayCache = new Map();
  const rgbCache = new Map();

  const depth = (id) => {
    let d = depthCache.get(id);
    if (!d) {
      d = mm(fs.readFileSync(path.join(dir, 'depth', `${id}.u16.z`)));
      depthCache.set(id, d);
    }
    return d;
  };

  /**
   * 真值点云：把所有帧的真值深度反投影并**合并**。
   *
   * 🔴 为什么要合并全部帧而不是只用一帧：单帧只覆盖当时那一小块视锥，
   * 拿它当"整间房的真值"会让覆盖率虚高到接近 100%（重建只要在那块视锥里就算对）。
   * 合并后才是"整间房被看到过的表面"。
   *
   * 缓存成 `gt-points.f32`（原始二进制，比 JSON 快几百倍）—— 建一次要几秒到几十秒，
   * 每次跑都重建不可接受。
   */
  let _gt = null;
  const gtOf = () => {
    if (_gt) return _gt;
    const cacheFile = path.join(dir, `gt-points-s${opts.gtStride ?? 2}.f32`);
    let pos;
    if (opts.gtCached !== false && fs.existsSync(cacheFile)) {
      pos = new Float32Array(fs.readFileSync(cacheFile).buffer.slice(0));
    } else {
      const chunks = [];
      for (const f of meta.frames) {
        const cam = camOfFrame(f, meta);
        const d = depth(f.id);
        const p = pointsFromFrame(d, meta.w, meta.h, cam, {
          stride: opts.gtStride ?? 2,
          zMax: 60,
        });
        chunks.push(p.pos);
      }
      let total = 0;
      for (const c of chunks) total += c.length;
      pos = new Float32Array(total);
      let off = 0;
      for (const c of chunks) { pos.set(c, off); off += c.length; }
      if (opts.gtCached !== false) {
        try {
          fs.writeFileSync(cacheFile, Buffer.from(pos.buffer, pos.byteOffset, pos.byteLength));
        } catch (e) {
          // 缓存写不了不影响正确性，但必须喊一声（项目铁律：catch 必须报）
          console.warn(`  ⚠ 真值点云缓存写失败（${cacheFile}）：${e.message}`);
        }
      }
    }
    // cell 0.05：室内点云密度下 0.05 格能让单次查询只碰几格；再小会让格子数爆炸
    _gt = new PointGT({ pos, cell: opts.gtCell ?? 0.05 });
    return _gt;
  };

  return {
    dir, meta,
    name: meta.scene,
    w: meta.w, h: meta.h, f: meta.f, cx: meta.cx, cy: meta.cy,
    frames: meta.frames,
    frame: (id) => byId.get(id),
    depth,
    gray(id) {
      let g = grayCache.get(id);
      if (!g) {
        g = new Uint8Array(zlib.inflateSync(fs.readFileSync(path.join(dir, 'gray', `${id}.u8.z`))));
        grayCache.set(id, g);
      }
      return g;
    },
    rgb(id) {
      let c = rgbCache.get(id);
      if (!c) {
        const f = path.join(dir, 'rgb', `${id}.png`);
        c = fs.existsSync(f) ? fs.readFileSync(f) : null;
        rgbCache.set(id, c);
      }
      return c;
    },
    /** 真值点云（懒建 + 磁盘缓存）。 */
    get gt() { return gtOf(); },
    /**
     * 逐帧的"单相机视角"：`b` / `c` 恒为 `null`。
     *
     * ## 为什么不是空数组（第一版写成空数组，结果整条链 0 帧）
     *
     * `steps/front.mjs:81` 是 `views = pipe.views(); nViews = views.length` ——
     * 返回空数组不是"跳过双目"，是**一帧都不给**，融合 0 帧、网格 0 顶点，
     * 而且不报错（只有一句「TSDF 是空的，没法建走行图」）。
     *
     * 正确做法：每帧给一个只有 `a` 的视角。于是
     *   · `--depth gt` 走 `gtObservations()`，逐帧喂真值深度 ⇒ 能融合；
     *   · `--depth sgm` 走 `sgmObservations()`，`v.b` 为 null ⇒ `sLong = null` ⇒ 自然跳过。
     *     **这就是"单目没有立体对"的正确表达**：不是假装有，而是让它算不出来。
     *
     * 🔴 `camA` 必须带 `basis`。不带的话 `camOfFrame` 算出的 roll 在这一步被丢掉，
     * 而 `pose.mjs` 文件头警告过：滚转丢了不会报错，只会让重建歪掉。
     */
    views() {
      return meta.frames.map((f, i) => ({
        view: i,
        a: f,
        b: null,
        c: null,
        camA: camOfFrame(f, meta),
        camB: null,
        camC: null,
      }));
    },
    clearCache() { depthCache.clear(); grayCache.clear(); rgbCache.clear(); },
  };
}
