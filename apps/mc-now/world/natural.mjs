/**
 * mc/natural.mjs — 自然地形：从 region 读方块、挑眼位、组双目。
 *
 * ## 纪律（这一条比代码重要）
 *
 * 交接里写死了：**不许自己搭场景**。自己搭 = 自己选材质 = 数字可控 = 没意义。
 * 所以这里一行 `/fill` 都没有，只做三件事：
 *   1. 从 region 文件读**已经存在**的地形（离线，不碰游戏）；
 *   2. 找"站得住"的眼位（脚下实心、头顶两格空）；
 *   3. 组双目（左右各 1 m / 0.31 m）。
 *
 * 🔴 **选点用到了方块表** —— 这等于"用了地图先验"。诚实地说清楚它用在哪儿：
 *   只用于"别把相机放进石头里"和"别对着天空/贴脸"，**不参与位姿、不参与深度**。
 *   真实系统做同样的事靠碰撞检测和激光，不靠读存档。
 *
 * ## 自然地形和自建房间的五处不同（都会让指标变差，全是真实信息）
 *
 * | | 自建房间 | 自然地形 |
 * |---|---|---|
 * | 地面 | 平面（y 恒定） | 斜坡/台阶/坑，每格高度不同 |
 * | 天花板 | 有（封顶，灯在顶上） | 没有 → 天空可见，天空无纹理 |
 * | 材质 | 我挑的"亮 + 细噪点" | 草/泥/石/水/树叶，明暗差异极大 |
 * | 结构 | 墙是准直平面 | 树、灌木、悬垂的树叶 → 大量薄遮挡 |
 * | 透视遮挡 | 少 | 多（树叶半透明、草丛） |
 */

import { autoViews, stereoViews, firstHit, isSolid, EYE_H, lookAt } from './mcroom.mjs';
import { loadArea, makeKeep } from './anvil.mjs';

/**
 * 读一片自然地形，并挑出可用眼位。
 *
 * @param {string} regionDir
 * @param {{ox:number, oz:number, radius:number, water?:boolean, want?:number,
 *          seed?:number, y0?:number, y1?:number}} o
 */
export function naturalScene(regionDir, o) {
  const R = o.radius ?? 24;
  const x0 = Math.floor(o.ox - R), x1 = Math.floor(o.ox + R);
  const z0 = Math.floor(o.oz - R), z1 = Math.floor(o.oz + R);
  // y 范围给足：截断了会让截断面上凭空出现"一层地表"，那层假表面会拉低覆盖率
  const y0 = o.y0 ?? -64, y1 = o.y1 ?? 200;
  const keep = makeKeep({ water: o.water !== false });
  const { blocks, all, stats } = loadArea(regionDir, { x0, z0, x1, z1, y0, y1, keep });
  // 水/岩浆不进碰撞表（相机可以浮在水面上，但**不能站在水里**）
  const solid = new Map();
  for (const [k, name] of blocks) {
    if (name === 'water' || name === 'lava') continue;
    solid.set(k, name);
  }
  return { blocks, solid, all, stats, area: { x0, z0, x1, z1, y0, y1 } };
}

/**
 * 挑眼位 + 组双目。
 *
 * @param {object} sc `naturalScene()` 的返回值
 * @param {{want?:number, seed?:number, side?:number, short?:number,
 *          minHit?:number, maxHit?:number}} o
 */
export function naturalViews(sc, o = {}) {
  // 地表带：先算每列的**最高实心 y**，取这些高度的极值。
  // 不能用全体实心方块的 y 极值 —— 那会包括基岩（-64）和洞穴，`lowest` 模式会一路找到地底。
  const topOf = new Map();
  for (const k of sc.solid.keys()) {
    const [x, y, z] = k.split(',').map(Number);
    const key2 = x * 100000 + z;
    const cur = topOf.get(key2);
    if (cur === undefined || y > cur) topOf.set(key2, y);
  }
  let yMinSolid = Infinity, yMaxSolid = -Infinity;
  for (const y of topOf.values()) {
    if (y + 1 < yMinSolid) yMinSolid = y + 1;
    if (y + 2 > yMaxSolid) yMaxSolid = y + 2;
  }
  const want = o.want ?? 20;
  const dropped = [];
  const eyes = autoViews(sc.solid, {
    want: want * 3,
    seed: o.seed ?? 11,
    // 🔴 眼位的 y 范围必须贴着**真实地表**。
    // 原来写 max(area.y0, 30) ~ min(area.y1, 160)，在山区会把洞穴层（y=31）也当成候选，
    // 实测就有两个视角跑到地下去了。现在取实心方块的 y 极值。
    yFrom: o.yFrom ?? yMinSolid,
    yTo: o.yTo ?? yMaxSolid,
    groundMode: o.groundMode ?? 'highest',
    // 俯仰档：默认 4 档（跟自建房间一致）。要"低头看脚"就传 [-45,-30,-20]，
    // 走行图必须要地面观测，见 docs/自然地形-20261201.md §7.1
    pitches: o.pitches,
    perEyeCap: o.perEyeCap ?? 2,
  });
  const views = stereoViews(sc.solid, {
    want, side: o.side ?? 1.0, short: o.short ?? 0.31,
    minHit: o.minHit ?? 2.0, maxHit: o.maxHit ?? 9.0,
    views: eyes,
  }, dropped);
  return { views: views.slice(0, want), dropped, eyes };
}

/**
 * 眼位是否"站得住"（供水面/树叶检查用，`naturalViews` 内部已经做过一轮）。
 * 留成导出是为了抓帧前的最后一次校验：`/tp` 之前如果人已经不在那儿，早点知道。
 */
export function standable(solid, eye) {
  return isSolid(solid, eye[0], eye[1] - 1.62 - 0.1, eye[2])
    && !isSolid(solid, eye[0], eye[1], eye[2])
    && !isSolid(solid, eye[0], eye[1] + 1.0, eye[2]);
}

/** 视线在多少米处撞到东西（调试/报告用）。 */
export function sightOf(solid, eye, yaw, pitch, d = 16) {
  const { fwd } = lookAt(eye, [eye[0] - Math.sin(yaw * Math.PI / 180), eye[1], eye[2] + Math.cos(yaw * Math.PI / 180)]);
  return firstHit(solid, eye, fwd, d);
}
