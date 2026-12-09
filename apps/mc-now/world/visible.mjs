/**
 * mc/visible.mjs — **视野内的方块真值**：视锥剔除 + 射线遮挡。
 *
 * ## 为什么是"读存档"而不是"读画面"
 *
 * 画面这条路走不通（2026-12-04 实测：颜色启发式找树，方位 1~3° 还行，距离差 17~24%，
 * 还会漏检和重复；见 `docs/实验-远处找树-20261204.md`）。
 * 而"视野里有什么"在游戏里是**可以精确算出来**的 —— 读 region 文件 + 视锥 + 遮挡。
 *
 * ## 🔴 这条纪律比代码重要：**不许透视**
 *
 * 读存档很容易变成"上帝视角"（知道墙后面有什么、知道整张地图的矿在哪），
 * 那就等于作弊，而且**迁移到现实时什么都学不到**。
 *
 * 所以这里只回答一个问题：**站在这个位置、朝这个方向，眼睛能看见哪些方块？**
 * 两条硬约束，缺一条就退化成透视：
 *
 * 1. **视锥**：水平/垂直都在 FOV 之内（按 MC 的 yaw/pitch 口径算夹角）
 * 2. **遮挡**：从眼睛到这个方块中心的射线上，**第一个撞到的必须就是它自己**
 *
 * 墙后面的、地底下的、视野外的，一律不出现 —— 这跟现实里深度相机 + 语义分割
 * 能给出的信息是**同一等级**的，不多一个字节。
 *
 * ## 它和"纯视觉"的关系
 *
 * 这条线**不是**要替代像素那条线（打怪仍然纯视觉），而是给"语义识别"换一个诚实的来源：
 * 「正前方 8.3 m 有一棵橡树」这句话里的**方位和距离**，视觉要么算不准、要么要训模型；
 * 而它本来就在游戏数据里，且**只取视野内**的那部分，不算作弊。
 */

/** MC 口径：yaw 0 = +z，yaw 90 = −x；pitch 正 = 低头。 */
export function dirOf(yawDeg, pitchDeg) {
  const y = (yawDeg * Math.PI) / 180;
  const p = (pitchDeg * Math.PI) / 180;
  return [-Math.sin(y) * Math.cos(p), -Math.sin(p), Math.cos(y) * Math.cos(p)];
}

/** 夹角：世界方向 → (相对 yaw, 相对 pitch)，单位度。和 `mcroom.mjs::lookAt` 同一套公式。 */
function anglesTo(d) {
  const L = Math.hypot(d[0], d[1], d[2]) || 1;
  return {
    yaw: (Math.atan2(-d[0], d[2]) * 180) / Math.PI,
    pitch: (-Math.asin(Math.max(-1, Math.min(1, d[1] / L))) * 180) / Math.PI,
    dist: L,
  };
}

const norm180 = (a) => ((a + 540) % 360) - 180;

/**
 * @param {object} o
 * @param {Map<string,string>} o.blocks  表面方块（`anvil.mjs::loadArea` 的 `blocks`）
 * @param {number[]} o.eye              眼睛位置（米，世界坐标）
 * @param {number} o.yaw                度
 * @param {number} o.pitch              度（正 = 低头）
 * @param {number} [o.fovH=105]         水平视场（720p/垂直 70 时约 110）
 * @param {number} [o.fovV=72]
 * @param {number} [o.maxDist=32]
 * @param {number} [o.step=0.3]         遮挡步进（必须 < 1，否则会跨格漏检）
 * @returns {Array<{x:number,y:number,z:number,block:string,dist:number,yaw:number,pitch:number}>}
 */
export function visibleBlocks(o) {
  const {
    blocks, eye, yaw, pitch,
    fovH = 105, fovV = 72, maxDist = 32, step = 0.3,
  } = o;
  const halfH = fovH / 2;
  const halfV = fovV / 2;
  const out = [];

  for (const [key, name] of blocks) {
    const [xs, ys, zs] = key.split(',');
    const cx = Number(xs) + 0.5;
    const cy = Number(ys) + 0.5;
    const cz = Number(zs) + 0.5;
    const d = [cx - eye[0], cy - eye[1], cz - eye[2]];
    const a = anglesTo(d);
    if (a.dist > maxDist) continue;
    if (Math.abs(norm180(a.yaw - yaw)) > halfH) continue;
    if (Math.abs(a.pitch - pitch) > halfV) continue;

    /**
     * 遮挡：沿视线走，**第一个撞到的必须是自己**。
     * 起点从 0.4 开始（眼睛不会贴着自己的方块），终点在目标中心前 0.5 停下
     * （否则会撞到目标自己的那一格）。属于半格误差，写在这里免得以后当成 bug 查。
     */
    const inv = 1 / (a.dist || 1);
    let blocked = false;
    for (let t = 0.4; t < a.dist - 0.5; t += step) {
      const px = eye[0] + d[0] * inv * t;
      const py = eye[1] + d[1] * inv * t;
      const pz = eye[2] + d[2] * inv * t;
      const k = `${Math.floor(px)},${Math.floor(py)},${Math.floor(pz)}`;
      if (k === key) continue;
      if (blocks.has(k)) { blocked = true; break; }
    }
    if (blocked) continue;

    out.push({
      x: Number(xs), y: Number(ys), z: Number(zs), block: name,
      dist: +a.dist.toFixed(1),
      yaw: +norm180(a.yaw - yaw).toFixed(1),
      pitch: +(a.pitch - pitch).toFixed(1),
    });
  }
  return out;
}

/**
 * 把可见方块**按连通的同类块聚成"东西"**。
 *
 * 一棵树有 30~50 格原木和树叶，逐格报给模型没有意义（"前方有 12 格 oak_log" 不如
 * "前方有一棵橡树"）。这里按 6-邻接聚类，并允许**树干带树叶**合成一个物体
 * （`oak_log` 和 `oak_leaves` 归到一起 —— 现实里树也是"一个东西"）。
 *
 * @param {Array<object>} vis  `visibleBlocks` 的输出
 * @param {(name:string)=>string} [groupOf] 方块名 → 物种类别；默认按"去掉材质前缀"
 * @param {number} [minCount=1]
 */
export function clusterVisible(vis, groupOf = defaultGroup, minCount = 1, all = null) {
  /**
   * 🔴 **连通要在"完整方块表"上做，不能只在"可见的那几格"上做**。
   * 一棵树从某个角度看，树干和树冠之间可能隔着被挡住的格子 ——
   * 只用可见集合做 BFS，同一棵树会被切成 3 段（实测：15 格 / 3 格 / 12 格各报一次）。
   * `all` 给了就用它，BFS 能穿过"看不见但确实存在"的格子。
   */
  const byKey = new Map(vis.map((v) => [`${v.x},${v.y},${v.z}`, v]));
  const neighborsOf = (cur, g) => {
    const res = [];
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const k = `${cur.x + dx},${cur.y + dy},${cur.z + dz}`;
      if (all) {
        const name = all.get(k);
        if (!name || groupOf(name) !== g) continue;
        const [xs, ys, zs] = k.split(',').map(Number);
        res.push({ x: xs, y: ys, z: zs, block: name, dist: Infinity, yaw: 0, pitch: 0 });
      } else {
        const nb = byKey.get(k);
        if (!nb || groupOf(nb.block) !== g) continue;
        res.push(nb);
      }
    }
    return res;
  };
  const seen = new Set();
  const clusters = [];

  for (const v of vis) {
    const k0 = `${v.x},${v.y},${v.z}`;
    if (seen.has(k0)) continue;
    const g = groupOf(v.block);
    const q = [v];
    seen.add(k0);
    const members = [];
    const visibleMembers = [];
    while (q.length) {
      const cur = q.pop();
      members.push(cur);
      const real = byKey.get(`${cur.x},${cur.y},${cur.z}`);
      if (real) visibleMembers.push(real);
      for (const nb of neighborsOf(cur, g)) {
        const k = `${nb.x},${nb.y},${nb.z}`;
        if (seen.has(k)) continue;
        seen.add(k);
        q.push(nb);
      }
    }
    /** 整块都看不见的（只在 all 里）不算"视野里的东西" */
    if (!visibleMembers.length) continue;
    if (members.length < minCount) continue;
    const near = visibleMembers.reduce((a, b) => (b.dist < a.dist ? b : a), visibleMembers[0]);
    /**
     * **竖直范围**（2026-12-05 用户指出的问题："扫描不看上下，砍树不知道头顶还有没有"）。
     *
     * `members` 是"连通块"，BFS 是穿过 `all`（完整方块表）做的 ⇒ 它**包含看得见的那格
     * 后面/上面那些"存在但被挡住的格子"**。所以这里算出来的 yMin/yMax 就是
     * **整棵树（或整块墙）的真实高度**，不需要额外读盘、也不需要抬头再看一眼。
     *
     * 🔴 用循环不用 `Math.min(...ys)`：地形簇一次上千格，展开成参数会爆栈。
     */
    let yMin = Infinity;
    let yMax = -Infinity;
    for (const m of members) {
      if (m.y < yMin) yMin = m.y;
      if (m.y > yMax) yMax = m.y;
    }
    clusters.push({
      group: g,
      count: members.length,
      /** 最近的那一格 —— 距离/方位都用它，因为"走过去"关心的是最近点 */
      /**
       * 最近的**本体**格（原木/石头…）—— 走过去、对准都用它。
       *
       * 🔴 不能直接用"最近的那一格"：真机 2026-12-05，树冠外围的**树叶**离人更近，
       * `nearest` 一路指向叶子 ⇒ AI 撸了 3 格树叶，动作报"砍下 1 格"，
       * 但**原木一格没动、背包 +0、地上也没有掉落物**（树叶几乎不掉东西）。
       * 树叶/藤蔓这类装饰只配当"遮挡"，不配当目标。
       */
      nearest: (() => {
        const DECOR = /(_leaves|_wood|vine|roots|_wart_block)$/;
        const body = members.filter((m) => !DECOR.test(m.block));
        const pick = (body.length ? body : members).slice().sort((a, b) => a.dist - b.dist)[0];
        return { x: pick.x, y: pick.y, z: pick.z, dist: pick.dist, yaw: pick.yaw, pitch: pick.pitch };
      })(),
      /** 真的最近那一格（可能是树叶）—— 只作参考，别拿它当目标 */
      nearestAny: { x: near.x, y: near.y, z: near.z, dist: near.dist, yaw: near.yaw, pitch: near.pitch },
      blocks: [...new Set(members.map((m) => m.block))].sort(),
      /** 竖直范围：`yMin`~`yMax`，`h` 是高度（格）。树 = 从树根到树顶 */
      yMin,
      yMax,
      h: yMax - yMin + 1,
      centroid: [
        +(members.reduce((s, m) => s + m.x, 0) / members.length + 0.5).toFixed(1),
        +(members.reduce((s, m) => s + m.y, 0) / members.length + 0.5).toFixed(1),
        +(members.reduce((s, m) => s + m.z, 0) / members.length + 0.5).toFixed(1),
      ],
    });
  }
  return clusters.sort((a, b) => a.nearest.dist - b.nearest.dist);
}

/** 方块名 → 物种（`oak_log` / `oak_leaves` / `birch_log` 都归到 `oak` / `birch`）。 */
export function defaultGroup(name) {
  const n = String(name).replace(/^minecraft:/, '');
  const tree = /^(oak|birch|spruce|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|bamboo)_(log|leaves|sapling)$/.exec(n);
  if (tree) return `${tree[1]}_tree`;
  const ore = /^(.+)_ore$/.exec(n);
  if (ore) return `${ore[1]}_ore`;
  if (/_ore$|^ancient_debris$/.test(n)) return 'ore';
  return n;
}

/**
 * **地形**不算"东西"。
 *
 * "正前方 3.7 m：stone" 是脚下那块地，对决策没有价值；而且它会挤掉真正该看的物体
 * （`describeVisible` 只列前几条）。这里给一份"背景材质"名单，默认不报。
 */
const TERRAIN = new Set([
  'stone', 'cobblestone', 'deepslate', 'dirt', 'grass_block', 'podzol', 'mycelium',
  'sand', 'red_sand', 'gravel', 'clay', 'bedrock', 'andesite', 'diorite', 'granite',
  'tuff', 'calcite', 'snow_block', 'ice', 'packed_ice', 'blue_ice', 'netherrack',
  'soul_sand', 'soul_soil', 'basalt', 'blackstone', 'end_stone', 'obsidian',
  'stone_bricks', 'deepslate_bricks', 'mossy_cobblestone', 'mossy_stone_bricks',
]);

const DIR_WORD = (yaw) => {
  const a = Math.abs(yaw);
  if (a < 8) return '正前方';
  if (a < 30) return yaw > 0 ? '右前方' : '左前方';
  if (a < 70) return yaw > 0 ? '右侧' : '左侧';
  return yaw > 0 ? '右后方' : '左后方';
};

/**
 * 一行给模型看的话。**只描述视野里真的有的东西**，没有的不许脑补。
 *
 * @param {Array<object>} clusters
 * @param {{maxItems?:number, maxDist?:number}} [o]
 */
export function describeVisible(clusters, o = {}) {
  const maxItems = o.maxItems ?? 6;
  const maxDist = o.maxDist ?? 32;
  /** 太碎的簇不报（1~3 格通常是树冠缝隙/柱子边角，对决策没价值，还会挤掉真目标） */
  const minCount = o.minCount ?? 5;
  const list = clusters
    .filter((c) => c.nearest.dist <= maxDist)
    .filter((c) => c.count >= minCount)
    .filter((c) => o.includeTerrain || !TERRAIN.has(c.group))
    .slice(0, maxItems);
  if (!list.length) return '视野里没有值得注意的东西（只有地形/空气）';
  return list.map((c) => {
    const d = c.nearest;
    const name = c.group.replace(/_/g, ' ');
    const sz = c.count > 1 ? `（${c.count} 格）` : '';
    /**
     * **竖直范围也说一句**。树/墙这类东西"往上还有几格"决定要不要继续挖 ——
     * 而用户看到的真问题是：只报"南 3m 橡木×4"，它不知道上面还有 3 格没砍。
     */
    const tall = c.h > 2 ? `，高 ${c.h} 格（y${c.yMin}~${c.yMax}）` : '';
    return `${DIR_WORD(d.yaw)} ${d.dist} m：${name}${sz}${tall}`;
  }).join('；');
}
