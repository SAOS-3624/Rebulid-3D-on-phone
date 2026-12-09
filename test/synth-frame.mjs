/**
 * test/synth-frame.mjs — **合成相机**：给"拆文件不许改行为"这件事当尺子。
 *
 * 拆 `detect-live.mjs` 之前先把它在一组合成画面上跑出来的数字存下来
 * （`test/golden/detect-live.json`），拆完再跑一遍，逐位比对。
 * 没有这把尺子，"纯搬家"就只能靠眼睛看 diff。
 *
 * ## 模型（简单到能闭式算出来）
 *
 * 画面 = 一张世界纹理（Z=bgZ 的平面）+ 若干"精灵"（矩形，各自有深度）。
 * 相机沿 +x 横移 `camX` 米时，屏幕上的一切按 `Δu = −fx·camX / Z` 平移 ——
 * 这就是视差，也是 `mc/stereo.mjs` 想反解的那个量。
 *
 * 纹理用整数格点的哈希，**不是随机数**：同一个世界坐标永远同一个颜色，
 * 所以 SAD 匹配有唯一解，golden 才稳定。
 *
 * ## 五个场景各自卡住一条判据
 *
 * | 场景 | 卡什么 |
 * |---|---|
 * | `near` | 正常目标：有团块、有视差、能出距离 |
 * | `onface` | 贴脸：`onFace` ⇒ 方位夹到 ±25°、距离记 1.2 m、不测距 |
 * | `band` | 横条不是人（长宽比/填充率拒掉） |
 * | `empty` | 干净画面 ⇒ "没看见"（不是"看不清"） |
 * | `cammove` | 整幅在动 ⇒ `noData`（不能记成 miss） |
 */

import { fxFromFov } from '../packages/visual/semantic/detect.mjs';

export const W = 480;
export const H = 270;
export const FOV = 70;
export const FX = fxFromFov(H, FOV);

/** 世界纹理：整数格点的哈希，返回 0~255 */
function tex(wx, wy) {
  const ix = Math.floor(wx);
  const iy = Math.floor(wy);
  let h = (ix * 374761393 + iy * 668265263) | 0;
  h = (h ^ (h >>> 13)) * 1274126177 | 0;
  return ((h ^ (h >>> 16)) >>> 0) & 255;
}

/**
 * @typedef {object} Sprite
 * @property {number} x0 @property {number} y0 @property {number} x1 @property {number} y1  camX=0、第 0 帧时的屏幕矩形
 * @property {number} z  深度（米）
 * @property {number} [movePx] 每抓一帧往右挪几像素（**目标自己要动**，差分才有信号）
 * @property {number} [pulse] 整块亮度按帧号奇偶跳变（模拟"贴脸时半个身子都在动"）
 */

/** @type {Record<string, {bgZ:number, sprites:Sprite[], jitter?:number}>} */
export const SCENES = {
  near: {
    bgZ: 8,
    sprites: [{ x0: 250, y0: 40, x1: 300, y1: 130, z: 3, movePx: 5 }],
  },
  onface: {
    bgZ: 8,
    sprites: [{ x0: 120, y0: 70, x1: 264, y1: 167, z: 1.2, movePx: 2, pulse: 0.45 }],
  },
  band: {
    bgZ: 8,
    sprites: [{ x0: 140, y0: 150, x1: 340, y1: 168, z: 6, movePx: 6 }],
  },
  empty: { bgZ: 8, sprites: [] },
  /** `jitter`：每次抓帧相机再"滑"这么多米 ⇒ 整幅画面都在平移 */
  cammove: {
    bgZ: 8,
    sprites: [{ x0: 250, y0: 40, x1: 300, y1: 130, z: 3, movePx: 5 }],
    jitter: 0.2,
  },
};

/** 纹理的格子边长（米）。要**比一个像素覆盖的世界宽度小**，否则平移几像素也配不出差别 */
const CELL_M = 0.25;

/** 渲染一帧：世界纹理 + 精灵，相机在 `camX`，精灵自己再挪 `grab` 帧的量。 */
export function render(scene, camX, grab = 0) {
  const data = new Uint8Array(W * H * 3);
  const { bgZ } = scene;
  for (let y = 0; y < H; y += 1) {
    const wy = (-(y - H / 2) * bgZ) / FX;
    for (let x = 0; x < W; x += 1) {
      const wx = ((x - W / 2) * bgZ) / FX + camX;
      const v = tex(wx / CELL_M, wy / CELL_M);
      const i = (y * W + x) * 3;
      // 天空带压暗一点（不影响判据，只是让画面别太平）
      const k = y < H * 0.12 ? 0.5 : 1;
      data[i] = v * k;
      data[i + 1] = (v * 0.9 + 10) * k;
      data[i + 2] = (v * 0.8 + 20) * k;
    }
  }
  for (const s of scene.sprites) {
    const shift = (FX * camX) / s.z + (s.movePx ?? 0) * grab;
    const x0 = Math.max(0, Math.round(s.x0 - shift));
    const x1 = Math.min(W - 1, Math.round(s.x1 - shift));
    const y0 = Math.max(0, Math.round(s.y0));
    const y1 = Math.min(H - 1, Math.round(s.y1));
    const glow = 1 + (s.pulse ?? 0) * (grab % 2);
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const i = (y * W + x) * 3;
        // 精灵自己的纹理：比背景密，且偏暖（红 > 蓝），好让"受伤红闪"那类判据将来能用
        const v = tex((x - x0) * 0.5 + 900, (y - y0) * 0.5 + 700);
        data[i] = Math.min(255, (120 + (v >> 2)) * glow);
        data[i + 1] = Math.min(255, (90 + (v >> 3)) * glow);
        data[i + 2] = Math.min(255, (80 + (v >> 4)) * glow);
      }
    }
  }
  return { w: W, h: H, data, channels: 3 };
}

/** 小数位收敛到 6 位（不同机器/不同路径的浮点末位噪声不该让 golden 变红） */
function round(v, digits = 6) {
  // Float32Array 也要变成**普通数组**：JSON 里 TypedArray 会写成 {"0":…} 对象，比对时对不上
  if (ArrayBuffer.isView(v)) return Array.from(v, (x) => round(x, digits));
  if (Array.isArray(v)) return v.map((x) => round(x, digits));
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v)) out[k] = round(v[k], digits);
    return out;
  }
  if (typeof v === 'number') return Number.isFinite(v) ? +v.toFixed(digits) : String(v);
  return v;
}

/** `detect()` 的返回 + `vision.last` 的可比字段（**故意不含帧/掩膜**：那是几 MB 的 Buffer） */
export function snapDetect(res, last) {
  const blob = last?.blob
    ? {
      x0: last.blob.x0, y0: last.blob.y0, x1: last.blob.x1, y1: last.blob.y1,
      cx: last.blob.cx, cy: last.blob.cy,
      wPx: last.blob.wPx, hPx: last.blob.hPx, n: last.blob.n,
    }
    : null;
  const scan = last?.scan
    ? {
      nPts: last.scan.nPts,
      obstaclePts: last.scan.obstaclePts,
      groundPts: last.scan.groundPts,
      pitPts: last.scan.pitPts,
      near: last.scan.near,
      topH: last.scan.topH,
      pitAt: last.scan.pitAt,
    }
    : null;
  return round({
    res: res
      ? {
        offDeg: res.offDeg,
        rangeM: res.rangeM,
        disparity: res.disparity,
        matchRate: res.matchRate,
        big: res.big,
        centroid: res.centroid,
        wPx: res.wPx,
        hPx: res.hPx,
        blobBox: res.blobBox,
        n: res.n,
        W: res.W,
        H: res.H,
        hasScan: !!res.scan,
      }
      : null,
    last: {
      hasBlob: !!last?.blob,
      blob,
      nChanged: last?.nChanged ?? null,
      disparity: last?.disparity ?? null,
      matchRate: last?.matchRate ?? null,
      big: last?.big ?? null,
      W: last?.W ?? null,
      H: last?.H ?? null,
      hasGray: !!last?.gray,
      grayLen: last?.gray?.length ?? 0,
      hasFrame: !!last?.frame,
      noData: last?.noData ?? null,
      reason: last?.reason ?? null,
      scan,
    },
  });
}

/** `scanOnly()` 的可比字段（同样不含点云/掩膜） */
export function snapScanOnly(s, cam) {
  return round({
    nPts: s?.nPts ?? null,
    obstaclePts: s?.obstaclePts ?? null,
    groundPts: s?.groundPts ?? null,
    pitPts: s?.pitPts ?? null,
    flatPts: s?.flatPts ?? null,
    downPts: s?.downPts ?? null,
    merged: s?.merged ?? null,
    near: s?.near ?? null,
    topH: s?.topH ?? null,
    pitAt: s?.pitAt ?? null,
    grabs: cam?.state?.grabs ?? null,
    strafes: cam?.state?.strafes ?? null,
    looks: cam?.state?.looks ?? null,
  });
}

/**
 * 一台"合成相机"：实现 `detect-live` 要的那几个依赖。
 *
 * `strafe(m)` 改的是**相机的世界位置**，所以 f2/f3 之间天然差一个基线 ——
 * 这正是双目测距要的东西（而 f1/f2 之间相机不动，差分才成立）。
 *
 * @param {keyof typeof SCENES} kind
 * @param {object} [o]
 * @param {number} [o.jitterPerGrab] 覆盖场景里的 jitter
 */
export function createSynthCam(kind, o = {}) {
  const scene = SCENES[kind];
  if (!scene) throw new Error(`没有这个场景：${kind}`);
  const jitter = o.jitterPerGrab ?? scene.jitter ?? 0;
  const st = { camX: 0, grabs: 0, strafes: [], looks: [], level: 0 };
  return {
    scene,
    state: st,
    async grab() {
      st.grabs += 1;
      return render(scene, st.camX + jitter * st.grabs, st.grabs);
    },
    async strafe(m) {
      st.strafes.push(m);
      st.camX += Number(m) || 0;
      return { ok: true };
    },
    async look(deg) { st.looks.push(deg); return { ok: true }; },
    async level() { st.level += 1; return { ok: true }; },
  };
}
