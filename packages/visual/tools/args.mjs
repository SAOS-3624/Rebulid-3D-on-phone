/**
 * tools/args.mjs — **所有 CLI 开关都住在这里**，包括为什么存在、什么值是对的。
 *
 * 为什么要单独一个文件：`step1.mjs` 原来有 34 个开关散在一个 500 行的 `run()` 里，
 * 其中 9 个文档从没提过（`minz mumax oblique oblique-min trunc xcheck-refs
 * xcheck-slope xcheck-tol`），改一个参数要翻三处。现在只有这一个表格。
 *
 * ## 两个解析器的坑（踩过，别再犯）
 *
 * 🔴 `arg('x', false) === true` 永远是 false —— `arg` 对 `--fill 1` 返回的是**字符串
 * `"1"`**。2026-12-01 之前 `--fill 1 / --consensus 1 / --allpairs 1` 这些
 * **文档里写的命令一直是空操作**，日志和 stats 里都看不出来。所以布尔一律走 `bool()`。
 */

import fs from 'node:fs';
import { parsePoseSpec } from '../pose.mjs';

/**
 * @param {string[]} argv 默认 `process.argv`；回归工具会传一个空 argv 来取默认值。
 */
const ARGV = (argv) => argv ?? process.argv;

/** 取 `--name value`；没给 value（或下一个是开关）→ `true`；没这个开关 → `def`。 */
export function arg(name, def, argv) {
  const a = ARGV(argv);
  const i = a.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = a[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}

/** 布尔开关：`1 / true / yes / on` 都算开，`0 / false / no / off` 都算关（见文件头）。 */
export function bool(name, def = false, argv) {
  const a = ARGV(argv);
  const i = a.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = a[i + 1];
  if (v === undefined || v.startsWith('--')) return true;
  return !['0', 'false', 'no', 'off'].includes(String(v).toLowerCase());
}

/** 数字开关；"没写" 用 null 表示（区别于 0）。 */
const num = (name, def, argv) => {
  const v = arg(name, null, argv);
  return v === null ? def : Number(v);
};

/**
 * 默认值（等于一个没有任何开关的 argv）。
 * 回归工具 `tools/regress.mjs` 靠它构造固定配置，不用去拼 process.argv。
 */
export function defaultOpts() {
  return parseOpts(['node', 'step1.mjs']);
}

/** 全部选项。`step1 --all` 会在这些默认值上跑所有场景。 */
export function parseOpts(argv) {
  const A = (n, d) => arg(n, d, argv);
  const B = (n, d) => bool(n, d, argv);
  const N = (n, d) => num(n, d, argv);
  return {
    depth: A('depth', 'gt'),
    res: N('res', 640),
    stride: N('stride', 1),
    /**
     * 块池上限（块数）。每块 12 KB（16³ 体素 × (int16 + uint8)）⇒ 4000 块 ≈ 49 MB。
     * 🔴 撞到上限会按"最久没见"擦掉旧块（日志里 `超上限淘汰最久未见的块`）——
     * 那是**静默掉覆盖率**，只在大场景（自然地形 + 747 档）才发生，
     * 见 docs/重建地基-20261202.md §7。
     */
    maxBlocks: N('maxblocks', 4000),
    /**
     * 每条观测的基础权重（1 = 老行为）。
     *
     * 🔴 为什么需要它：`sgmWeight()` 早就按 σ_z ∝ Z² 算好了"远处不可信"的权重，
     * 但 integrate 里是 `Math.max(1, round(wInc0 * weightOf(Z)))` —— wInc0=1 时
     * 任何 <1 的权重都被 `max(1)` 夹回 1，**等于一直是个空操作**。
     * 把 wInc0 抬到 8/16，权重才有表达空间（近处 16，16 m 处 1）。
     */
    winc: N('winc', 1),
    /**
     * 工作距离上限（米）。默认 16（老行为）。
     * 按三态验收的分档表：SGM 在 12 m 以外的"说占 P"只有 56~63%，
     * 也就是那一段有近一半是幽灵。砍到 10~12 m 是"少收一点真、也少收一堆假"。
     */
    zmax: N('zmax', 16),
    /**
     * 最近可信距离：决定**视差搜索上限** dmax = f·b/minz（夹 256）。
     * 代价体大小 ∝ dmax ⇒ 这一项直接决定前端的 CPU。默认 0.75 = 老行为。
     * 手机上"能走"只需要 1.2~2 m 内没有障碍，minz 提到 1.5 能把搜索范围砍一半。
     */
    minz: N('minz', 0.75),
    /**
     * 截断随深度增长：mu(Z) = trunc · (Z/2)^mugrow，夹在 [trunc, mumax]。0 = 关。
     * ⚠️ **已证伪**（覆盖 +10 点但幽灵 +59%），留着是为了别人不用再试。
     */
    mugrow: N('mugrow', 0),
    mumax: N('mumax', 0.8),
    /** 三态占据栅格（自由/占用/未知）。默认开 —— 它只吃深度图，几乎不花时间 */
    occ: B('occ', true),
    /**
     * 验收（精度/覆盖/三态精度 + 所有 PNG）。**默认开**；跑消融表时关掉
     * 就是最省的一刀（natopen 373 上约 4 s / 次）。
     */
    eval: B('eval', true),
    views: A('views', null) === null ? undefined : Number(A('views')),
    /** 双基线共识检验（长短基线两个独立估计互相印证）。**性价比最高的一步** */
    consensus: B('consensus', false),
    uniform: B('uniform', false),
    /**
     * 额外的 4 个几何对（c→a / b→a / c→b / b→c）。
     * ⚠️ 2026-12-02：按帧 id 去重后，这 4 项里有 2 项与长短基线**是同一对几何**，
     * 真正新增的只有 `c–b`。去重逻辑在 `steps/front.mjs`，不用在这里管。
     */
    allpairs: B('allpairs', false),
    fill: B('fill', false),
    /** 两趟融合：先用"双基线一致"的像素建草图，再用草图筛全量（需要 `--consensus 1`） */
    twopass: B('twopass', false),
    /** 邻域支持筛选：干掉"整层跳到相邻树叶"的孤立错值（自然地形用） */
    support: B('support', false),
    /** 走行图只保留"从相机站过的位置走得到"的区域（森林里必须开，否则树冠会被当成地面） */
    walkSeed: B('walk-seed', false),
    /** 走行图栅格边长（米）。默认 0.10；自然地形建议 0.25~0.30，见 docs */
    walkCell: N('walk-cell', 0.10),
    /**
     * 把走行图落盘成 `out/<scene-tag>/walkmap.json`（`minimap.mjs` 的输入）。
     *
     * 为什么要落盘：小地图渲染要反复调（配色/标号/图例），每次重跑融合是 10~60 s 的浪费。
     * 地图是**产物**，和 orbit.png / plan.png 一个性质。
     */
    mapDump: B('map-dump', false),
    /** A* 终点取"离起点最近的视角"（自然地形采样点很散，首尾常常跨不过去） */
    goalNearest: B('goal-nearest', false),
    /** census 窗口**边长**（不是半径！见 sgm-extra.mjs::sgmRaw 的表） */
    censusR: A('censusR', null) === null ? undefined : Number(A('censusR')),
    /** census 代价权重（默认 0.5） */
    wCensus: A('wCensus', null) === null ? undefined : Number(A('wCensus')),
    supportRadius: N('support-radius', 3),
    supportMinFrac: N('support-minfrac', 0.35),
    spin: A('spin', null) === null ? 0 : (Number(A('spin', 48)) || 48),
    prune: N('prune', 40),
    /** 动态物体掩膜：`none` / `oracle`（上界）/ `yolo`（端到端） */
    mask: A('mask', 'none'),
    carve: A('carve', '1') !== '0',
    soft: A('soft', '0') !== '0',
    /**
     * 截断距离 μ（米）。默认 0.30（注意 `tsdf.js` 的 `TSDF_DEFAULTS` 是 0.20，
     * 评测链一直用 0.30 —— 两处不一样是历史原因，别在这里"统一"）。
     */
    trunc: N('trunc', 0.30),
    /** 掠射角救星：把深度差折算成**垂直距离**再比 μ（详见 tsdf.js::integrate） */
    oblique: A('oblique', true) !== false && A('oblique', '1') !== '0',
    /** 垂直距离折算最多放宽多少倍（越小越保守） */
    obliqueMin: N('oblique-min', 0.50),
    /** null = 听数据集自己的 `meta.texmin`（真 MC 数据集写 1.5；合成集没有 → 0） */
    texmin: A('texmin', null) === null ? null : Number(A('texmin', '0')),
    /** 按每帧的有效像素率给整帧权重（1 = 开）；参考值 = 25% 有效像素 */
    viewweight: A('viewweight', '1') !== '0',
    /** 有效像素率低于它就直接不用这帧（0 = 不丢） */
    minvalid: N('minvalid', 0),
    /** 采样步长（米）；默认听 `meta.gtStep`，再退到 0.08 */
    sampleStep: A('sample-step', null) === null ? undefined : Number(A('sample-step')),
    /** 位姿脏化：`--pose yawBias=1,posStepPct=5`（见 mc/pose.mjs）。默认 none */
    pose: parsePoseSpec(A('pose', 'none')),
    /**
     * 位姿从哪来：`none`（用数据集真值）/ `vo`（用 `vo.mjs` 跑出来的**真漂移**位姿）。
     *
     * 为什么要它：所有 `--pose` 消融表用的都是**合成噪声**（yawPerM/scalePct），
     * 而真实漂移是"每步错一点点、方向一致"的累积误差，两者未必等效。
     * `vo` 需要一条**连续轨迹**数据集（`meta.traj`），散点场景没有意义。
     */
    poseFrom: A('pose-from', 'none'),
    /**
     * 立体对整流（`--rectify 1` 打开）。
     *
     * 🔴 **默认关**，这不是保守，是量出来的（见 `docs/位姿脏化-20261201.md`）：
     * 整流要用**相对位姿**。位姿一脏，相对位姿就脏，于是代码会按一个**不存在的旋转**
     * 把本来对齐的图拧歪 —— 实测 `jitterDeg=0.5` 时覆盖率从 76.7% 掉到 14.7%，
     * 比不整流差得多。只有当"相对位姿可信、但两台相机确实没摆正"时才该开。
     */
    rectify: A('rectify', '0') !== '0',
    /**
     * **前端实现**：`js`（`sgm-extra.mjs`，纯 JS）或 `opencv`（OpenCV `StereoSGBM` 侧车）。
     *
     * JS 那版到 **45 ms/帧（640×360 / 128 视差）就是天花板** —— 那是标量循环的极限，
     * 不是算法的极限。`opencv` 走 C++/SIMD，几何（左右相机判定 / 基线 / 降采样 /
     * 整流）和 JS 版**共用 `depthsrc.preparePair`**，所以两条前端的差异只可能来自匹配本身。
     */
    front: A('front', 'js'),
    /** OpenCV SGBM 的块大小（奇数，默认 5） */
    cvBlock: N('cv-block', 5),
    /** OpenCV 的 uniquenessRatio（百分数，默认 8） */
    cvUniq: N('cv-uniq', 8),
    /** OpenCV 的 disp12MaxDiff（左右一致容差，默认 1） */
    cvLr: N('cv-lr', 1),
    /** `hh` = 8 路径（默认）/ `sgbm` = 5 路径 */
    cvMode: A('cv-mode', 'hh'),
    /** 侧车线程数（默认 4；ORT 那次的教训是别让它吃满 24 核） */
    cvThreads: N('cv-threads', 4),
    /** 侧车用哪个 python（默认 `DSH_PY` 或 D:/asr-local/.venv） */
    python: A('python', null),
    /**
     * **真实扫描数据集模式**（Replica 等）：读 `data-real/` 而不是 `data/`。
     *
     * 🔴 两条硬限制，不是没做完：
     *   ① **没有双目配对** ⇒ `views()` 返回空 ⇒ **`--depth sgm` 跑不了**，
     *      只能用 `--depth gt` 验证融合/网格/精度。运动基线立体是独立的一步。
     *   ② **真值是点云不是盒子** ⇒ `inside` 恒 false ⇒ **幽灵顶点/多长肉量不了**，
     *      `stats.json` 里那几个字段会是 null / 缺失，别当 0 用。
     *
     * 数据怎么来：`D:/Datasets/replica-subset/fetch-replica.sh` 下载 →
     * `tools/replica_to_dsh.py` 转换 → `space3d/data-real/<scene>/`。
     */
    real: bool('real', false),
    /**
     * `--real` 时从哪个目录读场景。默认 `space3d/data-real/`。
     *
     * 用来跑**派生数据集**（比如单目深度生成的 `data-mono/`）而不覆盖源数据 ——
     * 这个参数是必须的：没有它就只能靠改名/软链去切换，容易把真值数据弄坏。
     */
    realDir: A('real-dir', null),
  };
}

/** 要跑哪些场景：`--all` = `data/` 下所有带 meta.json 的目录。 */
export function sceneList(dataDir, argv) {
  const all = bool('all', false, argv);
  if (!all) return [arg('scene', 'room', argv)];
  return fs.readdirSync(dataDir).filter((d) => fs.existsSync(`${dataDir}/${d}/meta.json`));
}
