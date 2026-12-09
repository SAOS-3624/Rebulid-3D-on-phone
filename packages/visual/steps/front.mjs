/**
 * steps/front.mjs — **深度来源**：把一场景变成一串"观测"（observation）。
 *
 * 这是唯一知道"深度图从哪来"的地方。两种来源：
 *   · `gt`  —— 数据集自带的真值深度（测上限、做消融用，不是产品路径）
 *   · `sgm` —— 真的立体匹配（产品路径）
 *
 * ## 统一的观测形状（下游只认这个）
 *
 * ```js
 * { depth, w, h, cam, mask, conf, wScale, baseline, valid, agreeMap, refId }
 * ```
 *
 * `steps/fuse.mjs` 拿到它就能融，不需要知道它来自真值还是 SGM。
 *
 * ## 去重（2026-12-02，这是 SGM 前端唯一的 2× 空间）
 *
 * `sgmDepth(a→b)` 与 `sgmDepth(b→a)` **逐位相同**（实测 0/67140 像素差异）——
 * 因为 `depthsrc` 里"哪台是左相机"由实际横向位移的符号定，正反两个调用最后
 * 落到同一台相机、同一条基线、同一张代价体上。所以 `--allpairs` 原来的 6 次调用
 * 里只有 3 对几何关系是新的，另外 3 次是纯重复计算（每次 ~0.9 s @373）。
 *
 * 这里按**帧 id 的无序对**做缓存，顺带把"同一对喂两遍"也去掉：
 * 同一台相机、同一张深度图喂两遍不加任何信息，只会让这台相机的权重 ×2。
 *
 * ## 流式
 *
 * `observations()` 是 async generator：算一帧、交一帧。调用方边收边融（内存不涨），
 * 也可以全收下来（两趟模式需要先看全量）。
 */

import { halfDepth } from '../dataset.mjs';
import { edgeMask } from '../tsdf.js';
import { sgmSolve, sgmSolveCv, sgmFinish, consensusDepth } from '../depthsrc.mjs';
import { CvSgbm } from '../cvsgbm.mjs';
import { Masker, oracleMask, halfMask, orMask } from '../dynamic.mjs';

/**
 * 纹理掩膜：局部标准差过低的像素**不参与融合**。
 *
 * 为什么需要：天空、大片单色地面、磨光石这类"没有纹理"的区域，SGM 不会说
 * "我不知道"，它会给出一个**很有自信的错值**。实测户外院子：多给十几个视角之后
 * 幽灵顶点 10k+、P90 从 40 cm 飙到 279 cm —— 而图像上看，重建本身是对的。
 *
 * 阈值取**局部标准差**（(2r+1)² 窗口）。天空 ≈ 0；MC 的 16×16 方块贴图通常 > 3。
 *
 * @returns {Uint8Array} 1 = 屏蔽
 */
export function textureMask(gray, w, h, thr, r = 2) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let n = 0, s = 0, s2 = 0;
      for (let j = -r; j <= r; j++) {
        const yy = y + j;
        if (yy < 0 || yy >= h) continue;
        for (let i = -r; i <= r; i++) {
          const xx = x + i;
          if (xx < 0 || xx >= w) continue;
          const v = gray[yy * w + xx];
          n++; s += v; s2 += v * v;
        }
      }
      const mean = s / n;
      const std = Math.sqrt(Math.max(0, s2 / n - mean * mean));
      out[y * w + x] = std < thr ? 1 : 0;
    }
  }
  return out;
}

/**
 * @param {object} scene   `loadScene` 的结果（评测要干净位姿，所以是它）
 * @param {object} pipe    **管线**要用的 scene（位姿脏化后就是它；不脏时 === scene）
 * @param {object} opts    CLI 选项
 */
export function makeFront(scene, pipe, opts) {
  const dir = scene.dir;
  const src = opts.depth;
  const maskSrc = opts.mask ?? 'none';
  const views = pipe.views();
  const nViews = Math.min(opts.views ?? views.length, views.length);
  /** 中间那个视角的相机：`frame.png` 要用它对照，前端顺手记下来省一次 SGM */
  const midIdx = Math.floor(nViews / 2);

  // 动态掩膜来源。三种要分开量：
  //   none   = 对照组（证明不遮会留幽灵）
  //   oracle = 上界（证明"遮了就行"）
  //   yolo   = 端到端（证明真检测器够用）
  const masker = maskSrc === 'yolo' ? new Masker().start() : null;
  /**
   * 前端实现：`js`（进程内）或 `opencv`（侧车）。
   * 侧车是懒启动的：只有真的要算 SGM 时才 spawn，纯 `gt` 跑不会平白起一个 python。
   */
  const useCv = (opts.front ?? 'js') === 'opencv' && src === 'sgm';
  const cv = useCv ? new CvSgbm({ threads: opts.cvThreads, python: opts.python ?? undefined }) : null;
  const maskCache = new Map();
  /** 累计量：前端耗时 / 共识检验计数 / 掩膜统计（由 pipeline 原样写进 stats） */
  const acc = {
    sgmMs: 0,
    consensus: { agree: 0, one: 0, bad: 0 },
    mask: { frames: 0, pixels: 0, ms: 0 },
    /** 去重省下来的 SGM 次数（只用于汇报，不影响结果） */
    deduped: 0,
    /** OpenCV 侧车自己报的匹配耗时（不含 IPC / 后处理），用来区分"快是快在匹配还是少算了" */
    cvMs: 0, cvCalls: 0,
    /** 中间视角的相机（`frame.png` 用） */
    midCam: null,
  };
  const noteCam = (k, cam) => { if (k === midIdx && cam && !acc.midCam) acc.midCam = cam; };

  async function dynMaskFor(fid, w, h) {
    if (maskSrc === 'none') return null;
    const key = `${fid}@${w}x${h}`;
    const c = maskCache.get(key);
    if (c !== undefined) return c;
    let m = null;
    if (maskSrc === 'oracle') {
      m = oracleMask(dir, fid, scene.w, scene.h);
    } else {
      const r = await masker.mask(`${dir}/rgb/${fid}.png`, { dilate: 3 });
      m = r.mask;
      acc.mask.ms += r.ms;
    }
    if (m && (w !== scene.w || h !== scene.h)) m = halfMask(m, scene.w, scene.h);
    if (m) acc.mask.frames++;
    maskCache.set(key, m);
    return m;
  }

  const texThr = opts.texmin ?? (scene.meta?.texmin ?? 0);
  const supportOpt = opts.support ? { radius: opts.supportRadius, minFrac: opts.supportMinFrac } : undefined;

  /** 共用的 SGM 选项（各 pair 只在 ref/pair/basis 上不同）。 */
  const sgmOpts = {
    minZ: opts.minz, res: opts.res, soft: opts.soft ? 1 : 0, rectify: opts.rectify,
    support: supportOpt, censusR: opts.censusR, wCensus: opts.wCensus,
  };
  const fillOpt = opts.fill ? { fill: true, fillOpts: { radius: 2, minNeighbors: 10, maxRel: 0.12 } } : {};

  /** 纹理掩膜缓存（每个 refId 一张），降采样时**取最大值**（保守） */
  const texCache = new Map();
  function texMaskOf(refId, w, h) {
    let tm = texCache.get(refId);
    if (tm) return tm;
    const full = textureMask(scene.gray(refId), scene.w, scene.h, texThr);
    if (scene.w === w) tm = full;
    else {
      const sx = scene.w / w, sy = scene.h / h;
      tm = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let v = 0;
        for (let j = 0; j < sy; j++) for (let i = 0; i < sx; i++) {
          const yy = (y * sy + j) | 0, xx = (x * sx + i) | 0;
          if (full[yy * scene.w + xx]) v = 1;
        }
        tm[y * w + x] = v;
      }
    }
    texCache.set(refId, tm);
    return tm;
  }

  /** 一个视角内：帧 id 无序对 → 已完成的解（`sgmSolve` + `sgmFinish` 都缓存） */
  function makePairSolver(view) {
    const solved = new Map();
    const finished = new Map();
    const keyOf = (a, b) => {
      const x = view[a].id, y = view[b].id;
      return x < y ? `${x}~${y}` : `${y}~${x}`;
    };
    /**
     * 解一条方向（同一对几何只算一次，第二次直接命中缓存）。
     *
     * 🔴 **是 async 的**，但 JS 前端走的是同步调用 —— `await` 一个非 Promise 只是
     * 一次微任务，成本按"几何对"算（每个视角 2~3 次），不是按像素算，可以忽略。
     * 这样两条前端只有一行差别，不用维护两套流程。
     */
    const solve = async (refKey, pairKey, extra) => {
      const key = keyOf(refKey, pairKey);
      let s = solved.get(key);
      if (s) { acc.deduped++; return s; }
      s = cv
        ? await sgmSolveCv(cv, pipe, view, { ...sgmOpts, ...fillOpt, ref: refKey, pair: pairKey, ...extra })
        : sgmSolve(pipe, view, { ...sgmOpts, ...fillOpt, ref: refKey, pair: pairKey, ...extra });
      // 🔴 后处理也要按**几何对**缓存。用 `[s.refId, s.camId]` 当 key 是错的：
      //    两个都等于"左相机"，a-b 和 a-c 会撞在同一个 key 上（实测覆盖率因此掉 3.6 点）。
      s.pairKey = key;
      solved.set(key, s);
      return s;
    };
    const finish = (s) => {
      const key = s.pairKey;
      let r = finished.get(key);
      if (!r) {
        r = sgmFinish(s, { ...opts, support: supportOpt, ...fillOpt });
        finished.set(key, r);
        acc.sgmMs += r.ms;          // 含 solve + 后处理，才是真实前端成本
        if (s.cvMs !== undefined) { acc.cvMs += s.cvMs; acc.cvCalls++; }
      }
      return r;
    };
    return { solve, finish };
  }

  /**
   * 把一份 SGM 结果变成观测。整帧质量权重（`viewweight`）和纹理掩膜在这里加，
   * 因为它们是"这一帧本身可不可信"，属于前端。
   */
  function obsOf(fd, extra = {}) {
    const vf = fd.valid ?? 1;
    const wScale = opts.viewweight ? Math.max(0.25, Math.min(1.5, vf / 0.25)) : 1;
    const mask = edgeMask(fd.depth, fd.w, fd.h);
    if (texThr > 0 && fd.refId) {
      const tm = texMaskOf(fd.refId, fd.w, fd.h);
      for (let i = 0; i < mask.length; i++) if (tm[i]) mask[i] = 1;
    }
    // 冲突像素已经在 consensusDepth 里填成 NaN；这里把"只有一个基线有效"
    // 的像素也降权（它们没经过交叉检验，最可能是错值）
    if (fd.agree) for (let i = 0; i < mask.length; i++) if (!fd.agree[i]) mask[i] = 1;
    return {
      depth: fd.depth, w: fd.w, h: fd.h, cam: fd.cam, mask,
      conf: fd.conf, wScale, baseline: fd.baseline, valid: vf,
      agreeMap: fd.agree ?? null, refId: fd.refId,
      ...extra,
    };
  }

  function* gtObservations() {
    for (let k = 0; k < nViews; k++) {
      const v = views[k];
      const d0 = scene.depth(v.a.id);
      let depth, w, h, cam;
      if (opts.res === 320) {
        const hd = halfDepth(d0, scene.w, scene.h);
        depth = hd.depth; w = hd.w; h = hd.h;
        cam = { ...v.camA, f: scene.f / 2, cx: hd.w / 2 - 0.5, cy: hd.h / 2 - 0.5 };
      } else {
        depth = d0; w = scene.w; h = scene.h; cam = v.camA;
      }
      noteCam(k, cam);
      yield { depth, w, h, cam, baseline: 0, agreeMap: null, refId: v.a.id, wScale: 1 };
    }
  }

  async function* sgmObservations() {
    for (let k = 0; k < nViews; k++) {
      const v = views[k];
      const ps = makePairSolver(v);

      // ── 长短两基线。整流朝向**一个视角只算一次**：长短两条基线必须落在同一个
      //    像素栅格上，不然 `consensusDepth` 的逐像素比较是拿两套坐标在比。
      const sLong = v.b ? await ps.solve('a', 'b') : null;
      const viewBasis = sLong?.basis ?? null;
      const sShort = v.c ? await ps.solve('a', 'c', { basis: viewBasis }) : null;
      const rLong = sLong ? ps.finish(sLong) : null;
      const rShort = sShort ? ps.finish(sShort) : null;

      if (rLong && rShort && opts.consensus) {
        // 双基线共识检验：两个独立估计一致才信，冲突直接丢。
        // 消融证明这一步比"多给像素"值钱得多（见 depthsrc.mjs::consensusDepth）。
        //
        // 注意：共识图是**筛过**的一张，和下面 `--allpairs` 再喂的原始 a-b / a-c
        // 信息不同 —— 两张都喂是现有配置的一部分（README 的"前沿配置"数字就是这么来的）。
        const cc = consensusDepth(rLong, rShort);
        acc.consensus.agree += cc.nAgree;
        acc.consensus.one += cc.nOne;
        acc.consensus.bad += cc.nBad;
        const oc = obsOf({
          depth: cc.depth, cam: rLong.cam, w: rLong.w, h: rLong.h,
          baseline: rLong.baseline, agree: cc.agree, refId: rLong.refId, valid: rLong.valid,
        });
        noteCam(k, oc.cam);
        yield oc;
      } else {
        for (const r of [rLong, rShort]) {
          if (!r) continue;
          const o = obsOf(r);
          noteCam(k, o.cam);
          yield o;
        }
      }

      /**
       * 其余几何对（`--allpairs`）。
       *
       * 🔴 **只去重"解"，不去重"喂"**：`c→a` 与 `a→c` 是**同一次匹配**（基准永远取
       * 左边那台相机，实测逐位相同），所以 `ps.solve/finish` 会命中缓存，一次都不用重算；
       * 但 feed 照旧发两份 —— 重复的那一份只让这台相机的权重 ×2，融合只花 0.3 s。
       * 去掉它虽然也不会更慢多少，却会改变权重平衡（实测幽灵 +4.9%），
       * 而文档里所有 SGM 表格都是在这个权重下量的。**速度从"少算"来，不从"少喂"来。**
       */
      for (const [ref, pair] of (opts.allpairs ? [['c', 'a'], ['b', 'a'], ['c', 'b'], ['b', 'c']] : [])) {
        if (!v[ref] || !v[pair]) continue;
        const s = await ps.solve(ref, pair);
        const o = obsOf(ps.finish(s));
        noteCam(k, o.cam);
        yield o;
      }
    }
  }

  async function* observations() {
    if (src === 'gt') {
      for (const o of gtObservations()) {
        const dm = await dynMaskFor(o.refId, o.w, o.h);
        o.mask = orMask(edgeMask(o.depth, o.w, o.h), dm);
        yield o;
      }
      return;
    }
    // SGM：先算完一个视角的全部 feed，再逐个 yield（掩膜是同步的）
    for await (const o of sgmObservations()) {
      const dm = await dynMaskFor(o.refId, o.w, o.h);
      if (dm) o.mask = orMask(o.mask, dm);
      yield o;
    }
  }

  return {
    views, nViews, acc,
    observations,
    close() { masker?.close(); cv?.close(); },
  };
}
