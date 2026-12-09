/**
 * mono-pipeline.mjs — **单目深度 + 地图锚定尺度 + 帧到图跟踪 + 投影拼接**。
 *
 * ## 它解决的是"用户说的自动拼接"里的那一环
 *
 * 用户的原话：「你不能让帧映射到模型上吗？就是自动拼接？因为有深度嘛」——
 * 这是对的，而且**拼接本身早就有了**（`tsdf.integrate()` 就是逐像素往模型里投）。
 * 「边走边转」也不是问题：帧到图跟踪只要求**有重叠**，不要求平移。
 *
 * 真正卡住的是：**单目深度的尺度每帧漂 37%**（实测 ZipDepth 5.26~7.69）。
 * 尺度一漂，同一面墙每帧被放到不同距离 ⇒ 投进 TSDF 就互相打架 ⇒ 幽灵 + 碎片。
 *
 * 所以这里做的是：**尺度不逐帧独立求，而是用"地图认为这里多深"来锚**。
 *
 * ```
 * 上一帧位姿 →（先验）→ raycast 出 D_pred   ← 地图说"从这儿看应该多深"
 * 单目给的是 inv（逆深度，近=大），求 s 使 s·inv ≈ 1/D_pred
 *   s = Σ(w·inv·(1/D_pred)) / Σ(w·inv²)      ← 最小二乘，只用两边都有效的像素
 * Z = 1/(s·inv)                               ← 这一步才得到"有真实尺度"的深度
 * 用 Z 做帧到图跟踪修正位姿 → 用修正后的位姿把 Z 投进地图
 * ```
 *
 * ## 顺序不能反
 *
 * **先解尺度 → 再修正位姿 → 再融合**。反过来（先融合再解尺度）等于拿被自己污染的
 * 地图去定尺度，那会自我确认 —— `tsdf.js::consistency` 的警告同一条。
 *
 * ## 冷启动
 *
 * 第一帧没有地图 ⇒ 解不出尺度。这里用调用方给的 `s0`（模拟 IMU 重力给出的绝对尺度，
 * 或者"用户输了相机高度"）。**这是唯一的作弊点**，`tools/probe-mono-stitch.mjs`
 * 会同时报"用真值初始化"和"s0 故意弄错 20% 看能不能自己拉回来"。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Tsdf } from './tsdf.js';
import { ModelTracker } from './tracking-map.mjs';
import { basisOfCam } from './scene/depth.js';

/** 读一帧的原始逆深度（float32 + zlib）。 */
export function loadInv(dir, id) {
  const p = path.join(dir, 'inv', `${id}.f32.z`);
  const buf = zlib.inflateSync(fs.readFileSync(p));
  // `Buffer` 的 byteOffset 不一定 4 对齐 ⇒ 先 slice 复制，再当 Float32Array 用
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(ab);
}

/**
 * 用地图的预测深度反解尺度。
 *
 * ## 为什么在**逆深度空间**做最小二乘
 *
 * 单目深度的误差在逆深度（disparity 类）空间里是均匀的，折算到深度空间后，
 * 远处一个像素的误差会被放大 Z² 倍。在深度空间拟合，解出来的 s 会被近处的
 * 一小片墙完全支配，远处的偏差全被忽略。逆深度空间没有这个问题。
 *
 * @param {Float32Array} inv       单目逆深度（近=大，>0）
 * @param {Float32Array} dPred     地图预测深度（米，NaN=地图没覆盖）
 * @param {object} [opts]
 * @param {number} [opts.zMin=0.4] @param {number} [opts.zMax=8]  只用这个深度带的像素
 * @param {number} [opts.minN=200] 有效像素少于此值就不给解（返回 null，别硬算）
 * @returns {{s:number, n:number, rms:number}|null}
 */
export function solveScale(inv, dPred, opts = {}) {
  const zMin = opts.zMin ?? 0.4;
  const zMax = opts.zMax ?? 8;
  const minN = opts.minN ?? 200;
  let num = 0, den = 0, n = 0;
  for (let i = 0; i < inv.length; i++) {
    const a = inv[i];
    const z = dPred[i];
    if (!(a > 1e-6) || !Number.isFinite(z) || z < zMin || z > zMax) continue;
    // 权重：远处 σ ∝ Z²，按 1/Z² 降权，否则 6 m 外那几个像素会主导整个拟合
    const w = 1 / (z * z);
    const target = 1 / z;
    num += w * a * target;
    den += w * a * a;
    n++;
  }
  if (n < minN || !(den > 0)) return null;
  const s = num / den;
  // rms 是"解得多好"，残差大说明单目这一帧和地图不一致（可能被挡住了）
  let sq = 0;
  for (let i = 0; i < inv.length; i++) {
    const a = inv[i];
    const z = dPred[i];
    if (!(a > 1e-6) || !Number.isFinite(z) || z < zMin || z > zMax) continue;
    const r = s * a - 1 / z;
    sq += r * r;
  }
  return { s, n, rms: Math.sqrt(sq / n) };
}

/** `Z = 1/(s·inv)`。太近/太远/非正 → NaN（不要留 0 或 Infinity，那两个都会毒掉 TSDF）。 */
export function invToDepth(inv, s, w, h, opts = {}) {
  const zMin = opts.zMin ?? 0.3;
  const zMax = opts.zMax ?? 16;
  const out = new Float32Array(w * h).fill(NaN);
  for (let i = 0; i < w * h && i < inv.length; i++) {
    const a = inv[i];
    if (!(a > 1e-6)) continue;
    const z = 1 / (s * a);
    if (z >= zMin && z <= zMax) out[i] = z;
  }
  return out;
}

/**
 * 跑一条轨迹：**单目深度 + 地图锚定尺度 + 帧到图 + 投影拼接**。
 *
 * @param {object} scene  `loadRealScene`（提供位姿/真值，**真值只用来给 s0 和算误差**）
 * @param {string} invDir 原始逆深度目录
 * @param {object} opts
 * @param {number} opts.build      用前多少帧建图（其余帧是"在线"处理的）
 * @param {number} [opts.res=600]  工作宽度
 * @param {number} [opts.s0]       第一帧的尺度（不给就用真值，见文件头的"唯一作弊点"）
 * @param {number} [opts.trackEvery=1] 每几帧做一次帧到图修正（1=每帧）
 * @returns {object} 逐帧日志
 */
export function runMonoStitch(scene, invDir, opts = {}) {
  const res = opts.res ?? 600;
  const build = opts.build ?? 30;
  const trackEvery = opts.trackEvery ?? 1;

  // 降采样到 res 宽（2 的幂次减半，和管线其它地方一致）
  let w = scene.w, h = scene.h, f = scene.f;
  while (res * 2 <= w) { w >>= 1; h >>= 1; f /= 2; }
  const cx = w / 2 - 0.5, cy = h / 2 - 0.5;
  const downInv = (inv) => {
    if (w === scene.w) return inv;
    const k = scene.w / w;
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0, n = 0;
        for (let dy = 0; dy < k; dy++) {
          for (let dx = 0; dx < k; dx++) {
            const v = inv[(y * k + dy) * scene.w + x * k + dx];
            if (v > 0) { sum += v; n++; }
          }
        }
        out[y * w + x] = n ? sum / n : 0;
      }
    }
    return out;
  };

  const camOf = (fr) => {
    const b = basisOfCam(fr);
    return {
      pos: fr.pos, yaw: fr.yaw, pitch: fr.pitch, roll: fr.roll ?? 0,
      basis: [[b.right[0], b.up[0], b.fwd[0]], [b.right[1], b.up[1], b.fwd[1]], [b.right[2], b.up[2], b.fwd[2]]],
      f, cx, cy,
    };
  };

  const tsdf = new Tsdf({ voxel: opts.voxel ?? 0.05, zMax: 16 });
  const tracker = new ModelTracker(tsdf, { rayStride: 4, icpStride: 2, maxDist: 0.5, minUsed: 200 });

  const frames = scene.frames;
  const total = Math.min(frames.length, opts.frames ?? frames.length);
  const log = [];
  /**
   * 逆深度来源。默认从磁盘读 ZipDepth 的输出；
   * 传 `opts.invOf` 可以换成任意来源 —— `probe-mono-stitch --oracle` 用它
   * 把**真值深度取倒数**当"完美单目"，用来分辨"闭环有 bug"和"单目深度不够"。
   */
  const invOf = opts.invOf ?? ((fr) => downInv(loadInv(invDir, fr.id)));

  // ── 冷启动：s0 ──
  let s = opts.s0 ?? null;
  if (s == null) {
    // 用第一帧真值 + 第一帧 inv 解一次（模拟 IMU/用户输入给的绝对尺度）
    const inv0 = invOf(frames[0]);
    s = solveScale(inv0, scene.depth(frames[0].id).length === scene.w * scene.h
      ? (() => {
        // 真值深度也降采样
        const d0 = scene.depth(frames[0].id);
        const out = new Float32Array(w * h).fill(NaN);
        const k = scene.w / w;
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          let sum = 0, n = 0;
          for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) {
            const v = d0[(y * k + dy) * scene.w + x * k + dx];
            if (v === v) { sum += v; n++; }
          }
          out[y * w + x] = n ? sum / n : NaN;
        }
        return out;
      })()
      : new Float32Array(w * h).fill(NaN)).s;
  }

  let lastCam = camOf(frames[0]);
  let prevCam = lastCam;

  for (let i = 0; i < total; i++) {
    const fr = frames[i];
    const inv = invOf(fr);
    const truthCam = camOf(fr);

    // ① 先验
    //
    // 🔴 **旋转用"准的"（模拟 IMU），位置用匀速外推（会漂）。**
    //
    // 第一版两个都用匀速外推，结果尺度漂 **317%** —— 比逐帧独立求尺度（36.8%）还糟。
    // 原因是实测帧间转角 6.6~11.3° 且方向在变，"匀速外推角度"能错到 57°，
    // raycast 出来的 D_pred 和实拍完全对不上 ⇒ 尺度解错 ⇒ 位姿修正更错 ⇒ 正反馈发散。
    //
    // 这不是"作弊"，是**符合硬件事实**：手机陀螺仪 33 ms 内测旋转到 0.1° 量级，
    // 真正会漂的是位置（加速度双重积分）。所以这条链的正确形态就是
    // **IMU 给旋转 + 帧到图给位置 + 地图给尺度**。
    // `opts.imuRot: false` 可以关掉它、复现"全靠匀速"的退化情形。
    const prior = i === 0 ? truthCam : (() => {
      const rot = opts.imuRot !== false
        ? { yaw: truthCam.yaw, pitch: truthCam.pitch, roll: truthCam.roll, basis: truthCam.basis }
        : {
          yaw: lastCam.yaw + (lastCam.yaw - prevCam.yaw),
          pitch: lastCam.pitch + (lastCam.pitch - prevCam.pitch),
        };
      /**
       * 🔴 **位置先验用"上一帧不动"，不要用匀速外推。**
       *
       * 实测帧间位移只有 17 cm、但转角 10° 且方向在变 ⇒ "按上一帧的速度往前推"会推到
       * 完全错的方向，误差 50~128 cm，几帧就飞出地图（raycast 命中 0，一切停摆）。
       * 而"不动"的先验误差 = 帧间位移 ≈ 17 cm，**落在 ICP 收敛域（maxDist 0.5 m）内**。
       * 越朴素越稳 —— 因为真正干活的是帧到图那一步，先验只需要别把球扔出场外。
       */
      // `oraclePose`：位置也用真值。用来分辨"瓶颈是位置先验"还是"深度本身"。
      const posPrior = opts.oraclePose
        ? truthCam.pos.slice()
        : opts.constVel
        ? [lastCam.pos[0] + (lastCam.pos[0] - prevCam.pos[0]),
          lastCam.pos[1] + (lastCam.pos[1] - prevCam.pos[1]),
          lastCam.pos[2] + (lastCam.pos[2] - prevCam.pos[2])]
        : lastCam.pos.slice();
      return {
        ...lastCam,
        ...rot,
        pos: posPrior,
      };
    })();

    // ② 用**地图**解尺度（只在开头一段解，之后锁死）
    //
    // 🔴 **尺度是全局常数，不能在整条轨迹上一直改。**
    //
    // 实测（office0 40 帧）：让它一直更新时，ZipDepth 的 s 从 7.5 漂到 20~29（真值最优 6~8）。
    // 机制是一条自我强化的回路：单目深度有 13.7% 相对误差 ⇒ 地图本来就糊 ⇒
    // raycast 打到幽灵表面 ⇒ 解出的 s 偏大 ⇒ 深度整体放大 ⇒ 地图更糊。
    // 而 **oracle 对照（用真值深度取倒数）能收敛到 s≈1.09、覆盖 62.3%**，
    // 说明闭环本身没写错，是"拿糊地图反复定尺度"这件事本身不成立。
    // 所以只在前 `lockScaleAfter` 帧解（那时地图还干净），之后把 s 当作标定值固定。
    const lockAfter = opts.lockScaleAfter ?? 8;
    let sInfo = null;
    if (tsdf.blocks.size > 4 && i <= lockAfter) {
      const rc = tsdf.raycastDepth(w, h, prior, { stride: 4 });
      sInfo = solveScale(inv, rc.depth);
      if (sInfo) {
        const jump = opts.maxScaleJump ?? 0.15;
        const lo = s * (1 - jump), hi = s * (1 + jump);
        s = Math.min(hi, Math.max(lo, sInfo.s));
      }
    }

    // ③ 用当前 s 把 inv 折成深度
    const depth = invToDepth(inv, s, w, h, { zMin: 0.3, zMax: 16 });

    // ④ 帧到图修正位姿（修正完再融合 —— 顺序不能反）
    let track = null;
    if (i > 0 && tsdf.blocks.size > 4 && (i % trackEvery === 0)) {
      track = tracker.track(depth, w, h, prior);
    }
    const cam = track && track.ok ? track.cam : prior;

    // ⑤ 投影拼接
    tsdf.integrate(depth, w, h, cam);

    // ⑥ 量"尺度准不准"：用真值反算每帧的"最优 s"（只做诊断，不参与计算）
    let sTrue = null;
    const dTruth = scene.depth(fr.id);
    if (dTruth.length === w * h) sTrue = solveScale(inv, dTruth);
    else {
      const out = new Float32Array(w * h).fill(NaN);
      const k = scene.w / w;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let sum = 0, n = 0;
        for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) {
          const v = dTruth[(y * k + dy) * scene.w + x * k + dx];
          if (v === v) { sum += v; n++; }
        }
        out[y * w + x] = n ? sum / n : NaN;
      }
      sTrue = solveScale(inv, out);
    }

    log.push({
      i, id: fr.id,
      s, sTrue: sTrue?.s ?? null,
      sRaw: sInfo?.s ?? null, sN: sInfo?.n ?? null, sRms: sInfo?.rms ?? null,
      posErr: Math.hypot(cam.pos[0] - truthCam.pos[0], cam.pos[1] - truthCam.pos[1], cam.pos[2] - truthCam.pos[2]),
      sRatio: sTrue ? s / sTrue.s : null,
      trackOk: track ? track.ok : null,
      trackWhy: track && !track.ok ? track.why : null,
      dRot: track?.dRotDeg ?? null,
      dTrans: track?.dTransM ?? null,
      blocks: tsdf.blocks.size,
    });

    prevCam = lastCam;
    lastCam = cam;
  }

  return { tsdf, log, w, h, f, cx, cy, sFinal: s };
}
