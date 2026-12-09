/**
 * depthsrc.mjs — 从一对照好的帧里算**稠密**深度（米/前向深度），走真 SGM。
 *
 * 与 `packages/visual/scene/depth.js::framePoints` 的区别：那个只吐稀疏点（stride 6 + 左右一致），
 * 那是给"测距雷达"用的；TSDF 要的是逐像素深度图，所以这里保留稠密视差。
 *
 * ## 多基线（这一层最重要的一件事）
 *
 * 每个视角有两对：长基线 1 m 和短基线 0.31 m。**不是二选一，是都要**：
 *
 * | | 视差 | 视差遮挡 | σ_Z = Z²σ_d/(f·b) |
 * |---|---|---|---|
 * | 长基线 1.0 m | 大，远处也够分 | 室内 1/3 像素被挡掉 | 5 m 处 8 cm |
 * | 短基线 0.31 m | 小，远处不够分 | 几乎没有 | 5 m 处 25 cm |
 *
 * 实测（room 场景，320 档）：只用长基线覆盖率 31%，只用短基线远处糊，
 * 两对都融 → 见 `docs/三维重建-实测.md`。这就是 Okutomi & Kanade
 * "A Multiple-Baseline Stereo"（TPAMI 15(4) 1993）的工程版：不用代价体求和，
 * 而是在 TSDF 融合时按 1/σ² 加权 —— 结果一样，代价小得多。
 *
 * ## 三条必须照顾到的约定（与 depth.js 一致，别自己再发明一遍）
 *  1. **基准图 = 左边**那台相机。左右由实际横向位移的符号定，不靠命名。
 *  2. `Z = f·b/disp`，b 用**实测**基线（两帧位置差在 right 上的分量）。
 *  3. 深度图属于**基准相机**，融合时必须用那台相机的位姿。
 */

import { disparityToDepth } from './scene/sgm.js';
import { sgmDense } from './sgm-extra.mjs';
import { half, basisOf, basisOfCam, yprOfBasis } from './scene/depth.js';
import { rectifyPair } from './rectify.mjs';
import { yawPitchOf } from './pose.mjs';

/** 3×3（列 = [right up fwd]）→ `{right,up,fwd}`（`tsdf.js::basisFromMatrix` 的同式，避免环依赖）。 */
function basisFromMatrixForYpr(M) {
  return {
    right: [M[0][0], M[1][0], M[2][0]],
    up: [M[0][1], M[1][1], M[2][1]],
    fwd: [M[0][2], M[1][2], M[2][2]],
  };
}

/**
 * 视差中值滤波（3×3）：把"和自己邻居完全不像"的像素判无效。
 *
 * SGM 的左右一致检查能干掉大部分错误，但低纹理区偶尔整体锁到错视差上。
 * 实测这一步把 P90 从 190 cm 压到 26 cm（room, 320）。
 * 代价：物体轮廓薄一圈，可以接受。
 */
export function medianFilterDisparity(disp, w, h, opts = {}) {
  const rel = opts.rel ?? 0.03;
  const absMin = opts.absMin ?? 1.0;
  const out = new Float32Array(disp.length);
  const buf = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const d = disp[i];
      if (d < 0) { out[i] = -1; continue; }
      buf.length = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const v = disp[yy * w + xx];
          if (v >= 0) buf.push(v);
        }
      }
      if (buf.length < 4) { out[i] = -1; continue; }
      buf.sort((a, b) => a - b);
      const med = buf[buf.length >> 1];
      out[i] = Math.abs(d - med) <= Math.max(absMin, rel * d) ? d : -1;
    }
  }
  return out;
}

/**
 * 双基线共识检验：同一个像素有长、短基线两个独立深度估计。
 *
 * **这是整套 SGM 链路里性价比最高的一步。** 理由：
 *  · 消融实验（把 SGM 的有效位图套到真值深度上）证明，稀疏只损失 3 个点覆盖率
 *    （82.8% vs 85.7%），而真实的 SGM 深度会把覆盖率打到 60% —— 掉的那 20 多个点
 *    是**错值污染了正确体素**，不是没数据。
 *  · 错值的典型来源是周期性贴图锁到相邻一个周期上。长短两个基线周期不同，
 *    同一个错值在两个基线上恰好错到同一个深度的概率很低 → 两边一分歧就能抓出来。
 *
 * 判据：|Z_long − Z_short| 与两者 σ 的合成比较。σ_Z = Z²σ_d/(f·b)。留 3σ 余量。
 *
 * @returns {{depth:Float32Array, agree:Uint8Array}} agree: 2=两者一致, 1=只有一个有效, 0=冲突
 */
export function consensusDepth(long, short, opts = {}) {
  const k = opts.k ?? 3.0;
  const sigmaD = opts.sigmaD ?? 0.4;
  const n = long.depth.length;
  const depth = new Float32Array(n).fill(NaN);
  const agree = new Uint8Array(n);
  const sig = (z, f, b) => (z * z * sigmaD) / (f * b);
  let nAgree = 0, nOne = 0, nBad = 0;
  for (let i = 0; i < n; i++) {
    const a = long.depth[i], b = short.depth[i];
    const va = a === a, vb = b === b;
    if (va && vb) {
      const tol = k * Math.hypot(sig(a, long.cam.f, long.baseline),
        sig(b, short.cam.f, short.baseline)) + 0.01 * Math.min(a, b);
      if (Math.abs(a - b) <= tol) {
        // 一致：按 1/σ² 加权（长基线精，权重自然大）
        const wa = 1 / (sig(a, long.cam.f, long.baseline) ** 2);
        const wb = 1 / (sig(b, short.cam.f, short.baseline) ** 2);
        depth[i] = (a * wa + b * wb) / (wa + wb);
        agree[i] = 2; nAgree++;
      } else { agree[i] = 0; nBad++; }
    } else if (va) { depth[i] = a; agree[i] = 1; nOne++; }
    else if (vb) { depth[i] = b; agree[i] = 1; nOne++; }
  }
  return { depth, agree, nAgree, nOne, nBad };
}

/**
 * 深度补洞（5×5 中值，带"不跨界"保护）。
 *
 * 稀疏深度的两个来源：立体匹配本身的失败像素、以及长基线在画面**左边界**
 * 那一条（x < dmax 的像素根本没有对应点可搜）。它们造成 TSDF 里的麻点，
 * 而 Surface Nets 要求一个格子的 8 个角都有数据 —— 麻点会被放大成洞。
 *
 * 保护条件：邻域有效像素 ≥ 5 个，且 (max-min)/中位 < 25%。跨深度不连续处
 * （物体轮廓）会拒绝填充，宁可有缝也不要把前景和背景糊在一起。
 */
export function fillHoles(depth, w, h, opts = {}) {
  const r = opts.radius ?? 2;
  const minN = opts.minNeighbors ?? 5;
  const maxRel = opts.maxRel ?? 0.25;
  const out = new Float32Array(depth);
  const buf = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (depth[i] === depth[i]) continue;
      buf.length = 0;
      for (let dy = -r; dy <= r; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -r; dx <= r; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const v = depth[yy * w + xx];
          if (v === v) buf.push(v);
        }
      }
      if (buf.length < minN) continue;
      buf.sort((a, b) => a - b);
      const med = buf[buf.length >> 1];
      if ((buf[buf.length - 1] - buf[0]) / med > maxRel) continue;
      out[i] = med;
    }
  }
  return out;
}

/**
 * 邻域支持筛选：**局部没人赞同的像素判无效**。
 *
 * ## 为什么要有这一步（它是自然地形专用的一刀）
 *
 * 房间里的误差是"连续的、小的"；自然地形不是。实测 `natforest` 2~4 m 档的误差分布：
 *
 * | p10 | p25 | p50 | p75 | p90 |
 * |---|---|---|---|---|
 * | 0.9 cm | 2.3 cm | 6.1 cm | **139 cm** | **164 cm** |
 *
 * 双峰：**约一半像素很准**，另一半整块跳到**相邻一层树叶**上（差 1~1.7 m）。
 * 房间同档是 0.4 / 0.9 / 2.0 / 3.9 / 7.1 cm —— 尾部完全不存在。
 *
 * 这类"整层跳"的错值有一个可利用的性质：**它和周围的正确像素在深度上打架**。
 * 真的表面在画面里是连片的；跳到别处的像素周围总有一部分邻居还在原处。
 * 所以：一个像素若在 (2r+1)² 邻域里找不到足够多的"深度相近"的同伴，就判它不可信。
 *
 * 注意它和 `medianFilterDisparity` 的区别：那个要求"和 3×3 中值接近"，
 * 在**一半邻居都错**的地方会跟错（中值本身就是错的）。这里数的是"有几个赞同"，
 * 只要正确的那一半还占多数就能救回来。
 */
export function supportFilter(depth, w, h, opts = {}) {
  const r = opts.radius ?? 3;
  const tolRel = opts.tolRel ?? 0.06;
  const tolAbs = opts.tolAbs ?? 0.12;
  const minFrac = opts.minFrac ?? 0.35;
  const out = new Float32Array(depth);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const z = depth[i];
      if (!(z === z)) continue;
      const tol = tolAbs + tolRel * z;
      let n = 0, ok = 0;
      for (let dy = -r; dy <= r; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -r; dx <= r; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const v = depth[yy * w + xx];
          n++;
          if (v === v && Math.abs(v - z) <= tol) ok++;
        }
      }
      // 邻域大半没数据（边界/稀疏区）就别乱杀
      if (n >= 9 && ok / n < minFrac) out[i] = NaN;
    }
  }
  return out;
}

/**
 * @param {object} scene  loadScene 的返回值
 * @param {object} view   views() 的一项
 * @param {object} [opts]
 * @param {number} [opts.res=320]   320 或 640
 * @param {'b'|'c'} [opts.pair='b'] 用哪一对（b = 长基线，c = 短基线）
 * @param {number} [opts.lrTol=1.5] 左右一致容差（像素）。1.5 比 1.0 多 27% 有效像素
 * @param {number} [opts.paths=4]
 * @param {number} [opts.minZ=0.75] 最近可信工作距离（决定 dmax）
 * @param {boolean} [opts.fill=true] 补洞
 * @returns {{depth:Float32Array, w:number, h:number, cam:object, disp:Float32Array,
 *            ms:number, valid:number, filled:number, baseline:number, refId:string}}
 */
export function sgmDepth(scene, view, opts = {}) {
  const solve = sgmSolve(scene, view, opts);
  return sgmFinish(solve, opts);
}

/**
 * 只解**一条方向**：几何（哪台是左相机 / 基线 / 降采样 / 整流）→ 视差。
 * 不做中值滤波、不补洞、不转深度 —— 那些在 `sgmFinish` 里。
 *
 * 拆出来是为了让调用方能**按几何对去重**：`sgmDepth(a→b)` 和 `sgmDepth(b→a)`
 * 逐位相同（基准永远是左相机），所以 `--allpairs` 里一半的调用是纯重复。
 */
export function sgmSolve(scene, view, opts = {}) {
  const t0 = performance.now();
  const p = preparePair(scene, view, opts);
  const dense = sgmDense(p.gL, p.gR, p.w, p.h, {
    dmax: p.dmax, paths: opts.paths ?? 4, lrTol: opts.lrTol ?? 1.5,
    ratio: opts.unique ?? 0.88, soft: opts.soft ?? 0,
    censusR: opts.censusR, wCensus: opts.wCensus, P1: opts.P1, P2: opts.P2,
  });
  return {
    disp: dense.disp, conf: dense.conf, w: p.w, h: p.h, f: p.f, baseline: p.baseline, dmax: p.dmax,
    refId: p.leftId, camId: p.camFrame.id, camFrame: p.camFrame, rect: p.rect, basis: p.rect.basis,
    ms: performance.now() - t0,
  };
}

/**
 * 把一对帧收拾成"可以直接喂给任意立体匹配器"的形状：
 * 左相机是谁、基线多长、要不要降采样、要不要整流。
 *
 * 单独拆出来是为了**两条前端共用同一套几何**（JS 的 `sgmDense` 和 OpenCV 的
 * `StereoSGBM`）。几何各写一份的话，"换前端之后变好了"就可能只是几何变了。
 */
export function preparePair(scene, view, opts = {}) {
  const res = opts.res ?? 320;
  const refKey = opts.ref ?? 'a';
  const which = opts.pair ?? 'b';
  const refF = view[refKey];
  const partner = view[which];
  if (!refF || !partner || refKey === which) throw new Error(`视角 ${view.view} 没有 ${refKey}→${which}`);
  if ((partner.offset ?? 1) === (refF.offset ?? 0)) throw new Error('两帧位置一样，不是立体对');

  // 横向位移（沿 ref 的 right）。正 = 搭档在右边，ref 就是左相机。
  // 🔴 用 `basisOfCam` 而不是 `basisOf(yaw,pitch)`：这是第 7 处漏掉 roll 的地方。
  //    真实扫描帧带 30°+ 滚转，只读 yaw/pitch 会把"横向"判错（甚至判成纯前向 ⇒ 跳过立体对），
  //    而运动基线立体正是靠这个 lateral 判断能不能用的。
  const { right } = basisOfCam(refF);
  const dv = [partner.pos[0] - refF.pos[0], partner.pos[1] - refF.pos[1],
    partner.pos[2] - refF.pos[2]];
  const lateral = right[0] * dv[0] + right[1] * dv[1] + right[2] * dv[2];
  const movedRight = lateral > 0;
  const leftId = movedRight ? refF.id : partner.id;
  const rightId = movedRight ? partner.id : refF.id;
  const camFrame = movedRight ? refF : partner;
  const baseline = Math.abs(lateral);

  let gL = scene.gray(leftId), gR = scene.gray(rightId);
  let w = scene.w, h = scene.h, f = scene.f;
  // 「要不要减半」按**实际宽度**判断，不写死 640 —— 真帧的分辨率是 747×405
  // （客户区 1495×810 减半），写死 640 的话这条分支永远不触发，SGM 会按全分辨率跑。
  // 🔴 用 while 而不是 if：一层写死时 --res 只有「减半/不减」两档，
  //    「320 比 373 更省」是幻觉。改成循环后 res<=186 才真能落到 186×90（手机档），
  //    res>=187 的行为逐位不变。
  while (res * 2 <= w) {
    gL = half(gL, w, h); gR = half(gR, w, h);
    w >>= 1; h >>= 1; f /= 2;
  }

  // ── 整流 ────────────────────────────────────────────────────────────────
  // 位姿一脏，"两台相机朝向一致 + 基线沿 x 轴"这两条前提就破了，而 SGM 只在
  // 水平方向搜视差 —— 破了就是**整幅图扫不出来**（不是掉一点精度）。
  // 精确数据集上 `need=false`，这一步零成本、零重采样，行为完全不变。
  const cx0 = w / 2 - 0.5, cy0 = h / 2 - 0.5;
  const rect = opts.rectify === false
    ? { gL, gR, valid: null, basis: null, baseline, rectified: false, plan: null }
    : rectifyPair({
      gL, gR, w, h, f, cx: cx0, cy: cy0, forceBasis: opts.basis ?? null,
      camL: movedRight ? refF : partner, camR: movedRight ? partner : refF,
    });
  // 整流后基线 = 两台相机中心的实际距离（不再只是"横向分量"）——
  // 竖直/前后分量已经被旋转吸收进标准朝向了
  const baseUsed = rect.rectified ? rect.baseline : baseline;

  // 视差上限：按"最近可信工作距离"算。dmax 每加 1 就多一份代价体，不能随便开大。
  const minZ = opts.minZ ?? 0.75;
  const dmax = Math.min(256, Math.ceil((f * baseUsed) / minZ));
  return {
    gL: rect.gL, gR: rect.gR, w, h, f, baseline: baseUsed, dmax,
    rect, leftId, camFrame, refF, partner, movedRight,
  };
}

/**
 * 同一套几何，换成 **OpenCV SGBM** 算视差（`--front opencv`）。
 *
 * 返回值形状和 `sgmSolve` 完全一致，所以 `sgmFinish` 一行都不用改 ——
 * 中值滤波 / 邻域支持 / 整流边界 / 补洞 / 转深度全部原样复用。
 * 这也是为什么两条前端能逐像素比较：**差异只可能来自匹配本身**。
 */
export async function sgmSolveCv(client, scene, view, opts = {}) {
  const t0 = performance.now();
  const p = preparePair(scene, view, opts);
  const r = await client.sgbm(p.gL, p.gR, p.w, p.h, {
    dmax: p.dmax,
    block: opts.cvBlock ?? 5,
    uniq: opts.cvUniq ?? 8,
    lr: opts.cvLr ?? 1,
    mode: opts.cvMode ?? 'hh',
    speckle: opts.cvSpeckle ?? [100, 2],
  });
  // 置信度：OpenCV 不给逐像素置信度，有效就满置信。
  // 低置信那一路本来就不是靠它 —— 是 consensus 双基线和纹理掩膜。
  const conf = new Uint8Array(p.w * p.h);
  for (let i = 0; i < conf.length; i++) if (r.disp[i] >= 0) conf[i] = 255;
  return {
    disp: r.disp, conf, w: p.w, h: p.h, f: p.f, baseline: p.baseline, dmax: p.dmax,
    refId: p.leftId, camId: p.camFrame.id, camFrame: p.camFrame, rect: p.rect, basis: p.rect.basis,
    ms: performance.now() - t0, cvMs: r.ms, cvCpuMs: r.cpuMs,
  };
}

/**
 * 后处理：中值滤波 → 邻域支持 → 整流边界 → 补洞 → 转深度 → 输出相机。
 * 输入是 `sgmSolve` 的结果，所以同一个 solve 可以被反复 finish（不会重复匹配）。
 */
export function sgmFinish(solve, opts = {}) {
  const t0 = performance.now();
  const { w, h, f, camFrame, rect } = solve;
  let disp = opts.median === false ? solve.disp : medianFilterDisparity(solve.disp, w, h);
  let conf = solve.conf;
  if (disp !== solve.disp) {
    // 中值滤波毙掉的像素置信度也清零（保持"低置信 → 低权重"这条线不断）
    const c2 = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) c2[i] = disp[i] >= 0 ? conf[i] : 0;
    conf = c2;
  }
  let depth = disparityToDepth(disp, f, solve.baseline);
  // 邻域支持筛选（自然地形专用，默认关）：把"整层跳到相邻树叶"的孤立错值干掉。
  // 放在 fillHoles **之前** —— 先把错值清掉，补洞才有正确的邻居可依。
  if (opts.support) {
    depth = supportFilter(depth, w, h, typeof opts.support === 'object' ? opts.support : {});
  }
  // 整流留下的一圈边界（重采样够不到的地方）必须标成无效，否则会在
  // 画面边缘生成一圈"贴脸假面"
  if (rect.valid) {
    for (let i = 0; i < depth.length; i++) if (!rect.valid[i]) depth[i] = NaN;
    for (let i = 0; i < conf.length; i++) if (!rect.valid[i]) conf[i] = 0;
  }
  let valid = 0;
  for (let i = 0; i < depth.length; i++) if (depth[i] === depth[i]) valid++;
  const before = valid;
  if (opts.fill) {
    depth = fillHoles(depth, w, h, opts.fillOpts);
    if (rect.valid) for (let i = 0; i < depth.length; i++) if (!rect.valid[i]) depth[i] = NaN;
  }
  valid = 0;
  for (let i = 0; i < depth.length; i++) if (depth[i] === depth[i]) valid++;

  // 深度图属于**左相机的位置 + 标准朝向**。整流后朝向一般带一点滚转，
  // 无法用 (yaw,pitch) 精确表达 → 一并给出 `basis`，融合端优先用它。
  /**
   * 🔴 **yaw/pitch 在这里是"有损投影"，只有 `basis` 是权威**。
   *
   * 带滚转时 `yawPitchOf` 给的 yaw 是错的（实测 (35°,20°,45°) 下给出 16.12°，
   * 见 `test/scene-roll.test.mjs` ⑩）。仍然填它，是因为**旧下游还在读**
   * （`render.mjs` / `planeprior.mjs` / `groundprior.mjs` 曾经只读 yaw/pitch）。
   * 那些点已统一改走 `scene/depth.js::basisOfCam`（优先 basis），
   * 所以这里填的 yaw/pitch 只是"给老接口一个近似值"，**不能用来算几何**。
   */
  const outCam = {
    pos: camFrame.pos, yaw: camFrame.yaw, pitch: camFrame.pitch,
    f, cx: w / 2 - 0.5, cy: h / 2 - 0.5,
  };
  if (rect.rectified && rect.basis) {
    const yp = yawPitchOf(rect.basis);
    outCam.yaw = yp.yaw; outCam.pitch = yp.pitch;
    outCam.basis = rect.basis;
    // 顺带给出完整的三个角（含 roll），方便日志与调试；几何一律以 basis 为准
    outCam.roll = yprOfBasis(basisFromMatrixForYpr(rect.basis)).roll;
  }

  return {
    depth, disp, conf, w, h, baseline: solve.baseline, dmax: solve.dmax,
    refId: solve.refId, camId: solve.camId,
    cam: outCam,
    basis: rect.basis,
    rect: rect.rectified ? {
      rotL: +rect.plan.rotL.toFixed(4), rotR: +rect.plan.rotR.toFixed(4),
      vertBase: +rect.plan.vertBase.toFixed(4), fwdBase: +rect.plan.fwdBase.toFixed(4),
    } : null,
    ms: (solve.ms ?? 0) + (performance.now() - t0),
    valid: valid / depth.length,
    rawValid: before / depth.length,
  };
}

/**
 * SGM 深度的置信度权重：σ_Z = Z²·σ_d/(f·b)（闭式，见 sgm.js::depthSigma）。
 * 归一化到 4 cm 处为 1 —— 近处满权，16 m 处几乎不要（那里 σ 已经 0.4 m+）。
 */
export function sgmWeight(f, baseline, sigmaD = 0.4, refSigma = 0.04) {
  const k = f * baseline;
  return (Z) => {
    const sig = (Z * Z * sigmaD) / k;
    const r = refSigma / sig;
    return r >= 1 ? 1 : r * r;
  };
}
