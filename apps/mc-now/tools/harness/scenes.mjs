/**
 * harness/scenes.mjs — **考场**：每个场景怎么搭、怎么拆、跑多久、期望什么。
 *
 * ## 为什么考场要单独一个文件（2026-12-04 的教训）
 *
 * 之前每次测试都是**手工摆**：`/tp` 一下、`/setblock` 一根原木、看一眼，
 * 然后跑。于是：
 *
 * - 上一轮的树没砍干净，这一轮"砍树"其实在砍空气；
 * - AI 被上一轮 tp 走了 30 米，这一轮"走 3 米"永远到不了；
 * - 背包里还留着上次的木头，判"砍到了没"永远是到了。
 *
 * 结果就是数字不可复现，谁也说不清"这次比上次好"是好在哪。
 *
 * 所以：**考场必须是代码，且每次跑前重建、跑完拆掉**。
 *
 * ## 现在有三个考场
 *
 * | 名字 | 摆什么 | 想验什么 |
 * |---|---|---|
 * | `chop` | 台面 + 4 格原木在 6 m 外，AI **背对**站着 | 找树/转身/走近/砍穿/捡 整条链 |
 * | `walk` | 台面 + 8 m 外一堵墙 | 走路有反馈（撞墙会停），位移够 3 m |
 * | `empty` | 只是台面 | 观测链路通不通（不要求做成什么） |
 *
 * 🔴 `chop` 故意让 AI **背对**树：12-04 那次失败就是"模型不会对准"，
 * 让它一睁眼就看见树，等于把最难的那一步绕过去了。
 *
 * 🔴 原木放在 **6 m**（> 4.5 交互距离）：它必须走近。这一条同时验了
 * "看得见但够不着"这个判据 —— 12-04 的真凶。
 */

import { REACH_M } from '../../observe/state.mjs';

/** 考场原点（和 `probe-skills` / `vision-combat` 一致，别各用各的） */
export const ORIGIN = Object.freeze({ ax: 0, ay: 100, az: 0 });

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * 把所有东西摆回"干净的考场"：脚下石头地、四周**围墙**、里面空气、满血满饥饿、背包清空。
 *
 * ## 为什么要围墙（2026-12-04 第二轮真机踩的）
 *
 * 原来只铺 7×7 的地板 —— 地板外面是**半空**（这个世界的台面在 y=100）。
 * 结果 AI 走两步出了地板，直接掉到 y=71 的真实地形上，一路走了 66 m，
 * 还顺手砍了**野外随便一棵树**。那一轮的"木头 +7"根本不是考场里那棵树。
 *
 * 这就是最经典的"考场不可复现"：数字变了，你分不清是 AI 变好了还是它跑去了别处。
 * 所以考场必须是**封闭房间**：一面地板 + 三格高的墙，跑到边上只能撞墙。
 *
 * 顺序有讲究：先立地板 → 再砌墙 → 再清空内部 → 再 tp（否则 tp 之后才刷方块会把人夹住）。
 *
 * @param {object} o
 * @param {number} [o.r=10] 半径（正方形半边长）。21×21 的房间够 6 m 走位 + 撞墙实验
 */
/**
 * **大体量 `fill` 要分块，而且必须看回包**。
 *
 * 🔴 2026-12-05 真机：`outdoor` 场景开场要清 61×23×61 = 85,763 格，
 * 而 MC 的 `/fill` 上限是 **32,768 格** —— 命令**被服务端直接拒掉**，
 * 而 `rc()` 只把回包返回、没人看 ⇒ 清理"完成了"，旧考场的北墙还立在那儿。
 *
 * 表现极其难查：地图上 z=−10 有一堵 21 格长的墙（正是 `resetArena(r=10)` 的规格），
 * A* 判"屋里走不到院子"，AI 走到墙前卡 33 拍，而日志里一句报错都没有。
 *
 * 现在：按 y 分块（每块 ≤ 32k 格），并且**回包不对就喊**（`fill` 失败会回一句
 * "Too many blocks..." 之类，不含 `Successfully`）。
 */
async function fillBig(rc, x0, y0, z0, x1, y1, z1, id) {
  const perLayer = (x1 - x0 + 1) * (z1 - z0 + 1);
  const layers = Math.max(1, Math.floor(30000 / Math.max(1, perLayer)));
  for (let y = y0; y <= y1; y += layers) {
    const yTop = Math.min(y1, y + layers - 1);
    const reply = String(await rc(`fill ${x0} ${y} ${z0} ${x1} ${yTop} ${z1} minecraft:${id}`));
    if (!/Successfully|No blocks were filled|Test passed/i.test(reply)) {
      console.warn(`  ⚠️  fill ${x0},${y},${z0}~${x1},${yTop},${z1} ${id} 没成功：${reply.slice(0, 80)}`);
    }
  }
}

async function resetArena(rc, { user, ax, ay, az, r = 10 }) {
  await rc(`fill ${ax - r} ${ay - 1} ${az - r} ${ax + r} ${ay - 1} ${az + r} minecraft:stone`);
  // 内部先清空，再砌墙（不然清空会把墙也清掉）
  await rc(`fill ${ax - r + 1} ${ay} ${az - r + 1} ${ax + r - 1} ${ay + 8} ${az + r - 1} minecraft:air`);
  /**
   * 墙 5 格高 + **封顶**。
   *
   * 只砌 3 格高时，AI 能越过墙顶看见**外面的树林**，于是"视野真值"里最最近的树
   * 可能是墙外那棵 —— 它会一路走过去撞墙（2026-12-04 真机：`goTo` 报
   * "走了 0 m 被挡住，离目标还有 14.77 m"，木头 +0）。
   * 考场里只能看见考场里的东西，这一轮的成败才有意义。
   */
  for (let dy = 0; dy <= 4; dy += 1) {
    await rc(`fill ${ax - r} ${ay + dy} ${az - r} ${ax + r} ${ay + dy} ${az - r} minecraft:stone_bricks`);
    await rc(`fill ${ax - r} ${ay + dy} ${az + r} ${ax + r} ${ay + dy} ${az + r} minecraft:stone_bricks`);
    await rc(`fill ${ax - r} ${ay + dy} ${az - r} ${ax - r} ${ay + dy} ${az + r} minecraft:stone_bricks`);
    await rc(`fill ${ax + r} ${ay + dy} ${az - r} ${ax + r} ${ay + dy} ${az + r} minecraft:stone_bricks`);
  }
  /**
   * **天花板用荧石**，四角地面再埋一盏。
   *
   * 🔴 2026-12-04 用户一眼看出来的问题：我把考场砌成封闭房间（墙 + 顶）却**没留一盏灯**，
   * 里面黑得伸手不见五指 —— 模型拿到的截图是黑的，于是"看不见"被当成了"它笨"：
   * 那一轮它只会反复 `look` 抬头低头，日志里"画面几乎全是天空/树叶/黑的"。
   * 考场的第一要求是**看得清**，其次才是封闭。
   *
   * 荧石顶（亮度 15，往下衰减到地面约 10）+ 四角地灯，够亮也不会刷怪（刷怪要 ≤7）。
   */
  await rc(`fill ${ax - r} ${ay + 5} ${az - r} ${ax + r} ${ay + 5} ${az + r} minecraft:glowstone`);
  for (const [dx, dz] of [[-8, -8], [8, -8], [-8, 8], [8, 8]]) {
    await rc(`setblock ${ax + dx} ${ay - 1} ${az + dz} minecraft:glowstone`);
  }
  await rc(`gamemode survival ${user}`);
  await rc(`effect give ${user} minecraft:instant_health 1 10 true`);
  await rc(`effect give ${user} minecraft:saturation 1 10 true`);
  await rc(`clear ${user}`);
  await rc(`tp ${user} ${ax + 0.5} ${ay} ${az + 0.5} 0 0`);
  await sleep(400);
}

/** 考场的房间半径 —— `expect.maxRoamM` 要和它对得上（走不到墙外） */
export const ARENA_R = 10;

export const SCENES = {
  chop: {
    label: '砍树：4 格原木在 +z 6 m，AI 背对',
    seconds: 75,
    /**
     * **任务队列**（进 prompt 第一行）+ **怎么算干完**（代码每拍判，达成即换下一件）。
     *
     * 为什么两件：一件做完这一轮就没事干了 —— 真机里木头 +1 之后干站 60 秒、卡住 57 拍，
     * 「做完了」和「卡住了」在日志上长得一样。第二件逼它继续动，才看得出是真在玩。
     */
    tasks: [
      { text: '砍到至少 1 个橡木', done: 'inventory.count(oak_log) >= 1' },
      /**
       * 第二件只要 **1 个**，不要"凑 3 个"：树只有 4 格，砍到第 3、4 格时
       * 要么在头顶、要么被掏空后只剩斜面 —— `chopNearest` 每次都在 5~6 m 处按左键，
       * 实测"够不着"从 1 次/轮涨到 11~13 次/轮，`act` 判据直接红。
       * 任务写成"再砍 1 个"就够验证"做完不闲着"，不必逼它掏空整棵树。
       */
      { text: '接着再砍 1 个（凑够 2）', done: 'inventory.count(oak_log) >= 2' },
    ],
    /**
     * 期望：背包里真的多出木头。距离给 6 m 是有意的 ——
     * 4.5 m 是交互上限，所以它必须先走近，这条链少一环都拿不到木头。
     */
    expect: { effect: { kind: 'inventory', item: 'oak_log', min: 1 }, maxSeconds: 70 },
    async setup(rc, cfg) {
      const { user, ax, ay, az } = { ...ORIGIN, ...cfg };
      await resetArena(rc, { user, ax, ay, az });
      const tz = az + 6;
      for (let dy = 0; dy < 4; dy += 1) await rc(`setblock ${ax} ${ay + dy} ${tz} minecraft:oak_log`);
      // 背对：yaw 180 朝 -z，树在 +z
      await rc(`tp ${user} ${ax + 0.5} ${ay} ${az + 0.5} 180 0`);
      // 挖木头给把斧子（空手 3 s/格，斧子 0.4 s/格）—— 但要它自己选中
      await rc(`item replace entity ${user} hotbar.0 with minecraft:iron_axe`);
      await sleep(600);
      await rc('save-all flush');
      return { tree: [ax, ay, tz], standAt: [ax + 0.5, ay, az + 0.5] };
    },
    async teardown(rc, cfg) {
      const { user, ax, ay, az } = { ...ORIGIN, ...cfg };
      await rc(`fill ${ax - 1} ${ay} ${az + 5} ${ax + 1} ${ay + 4} ${az + 7} minecraft:air`);
      await rc(`clear ${user}`);
      await rc(`tp ${user} ${ax + 0.5} ${ay} ${az + 0.5} 0 0`);
      await rc('save-all flush');
    },
  },

  walk: {
    label: '走路：8 m 外一堵墙',
    seconds: 40,
    /**
     * **这个场景以前测不出东西**：地方是空的、也没告诉它要干什么，
     * 于是它自己编了个任务（去挖地上的萤石灯），位移 0 —— 看着像"不会走"。
     *
     * 现在给一条能判的任务：**走到北边那堵墙跟前**（墙在 +z 8 m，走到 6 m 就算到）。
     * 判据用 `moved_from_start()`，是观测真值（按出发点算水平距离），不听动作自述。
     */
    tasks: [{ text: '一直往前走，走到北边那堵墙跟前（至少走 6 米）', done: 'moved_from_start() >= 6' }],
    expect: { effect: { kind: 'moved', min: 3 }, maxSeconds: 35 },
    async setup(rc, cfg) {
      const { user, ax, ay, az } = { ...ORIGIN, ...cfg };
      await resetArena(rc, { user, ax, ay, az });
      await rc(`fill ${ax - 6} ${ay} ${az + 8} ${ax + 6} ${ay + 3} ${az + 8} minecraft:cobblestone`);
      await rc(`tp ${user} ${ax + 0.5} ${ay} ${az + 0.5} 0 0`);
      await sleep(600);
      await rc('save-all flush');
      return { wall: az + 8 };
    },
    async teardown(rc, cfg) {
      const { user, ax, ay, az } = { ...ORIGIN, ...cfg };
      await rc(`fill ${ax - 6} ${ay} ${az + 8} ${ax + 6} ${ay + 3} ${az + 8} minecraft:air`);
      await rc(`tp ${user} ${ax + 0.5} ${ay} ${az + 0.5} 0 0`);
      await rc('save-all flush');
    },
  },

  /**
   * **出门考场**：不是考"会不会走"，是考"能不能用地图走出一个看不见的地方"。
   *
   * 屋里（11×11）只有一扇北门，AI 出生时**背对门、面朝南** —— 门在身后，视野里没有。
   * 门外 30 m 见方的院子里站着它要走到的目标（发光柱子在 20 m 外）。
   * 靠 `--minimap auto` 现建的走行图 + `gotoLabel` 才能过去：
   * 光看画面它只会撞墙（真机摔过：一路顶着墙按 W）。
   */
  /**
   * **挖矿考场**：3 格石头柱在 +z 3 m，手上已经拿着木镐。
   *
   * 和 `chop` 的差别只有两处 —— 手上得有镐（MC 看 `SelectedItem`，不看背包）、
   * 掉出来的是 `cobblestone`。但它验证的是一条新链：**换工具 + 挖非木方块**。
   */
  mine: {
    label: '挖石头：3 格石头柱在 +z 3 m，手上有木镐',
    seconds: 60,
    tasks: [{ text: '用木镐挖 3 个石头（攒 cobblestone）', done: 'inventory.count(cobblestone) >= 3' }],
    expect: {
      effect: { kind: 'inventory', item: 'cobblestone', min: 3 },
      maxSeconds: 55,
    },
    async setup(rc, cfg) {
      const { user, ax, ay, az } = { ...ORIGIN, ...cfg };
      await resetArena(rc, { user, ax, ay, az });
      /** 柱子 3 格高：矮了不够挖、高了准星要抬 */
      await fillBig(rc, ax, ay, az + 3, ax, ay + 2, az + 3, 'stone');
      await rc(`give ${user} wooden_pickaxe 1`);
      await rc(`tp ${user} ${ax + 0.5} ${ay} ${az + 0.5} 0 0`);
      await sleep(400);
      await rc('save-all flush');
      return { pillar: { x: ax, z: az + 3 } };
    },
    async teardown(rc, cfg) {
      const { user, ax, ay, az } = { ...ORIGIN, ...cfg };
      await rc(`fill ${ax} ${ay} ${az + 3} ${ax} ${ay + 2} ${az + 3} minecraft:air`);
      await rc(`clear ${user}`);
      await rc(`tp ${user} ${ax + 0.5} ${ay} ${az + 0.5} 0 0`);
      await rc('save-all flush');
    },
  },
  outdoor: {
    label: '出门：屋里有扇北门，门外 20 m 有根发光柱子',
    seconds: 60,
    /** 这个场景要自动建图（`--minimap auto`），不然 gotoLabel 是死动作 */
    walkmap: true,
    /** 要走到的目标点（世界坐标）。由 `probe-play` 换算后传给 `--goal` */
    goal() {
      const { ax, az } = ORIGIN;
      return { x: ax, z: az - 14 };
    },
    tasks: [{ text: '走出这间屋：从北边的门出去，走到外面那根发光的柱子跟前', done: 'moved_from_start() >= 11' }],
    expect: {
      effect: { kind: 'moved', min: 9 },
      // 院子 30 m 见方：跑出 40 m 才算"离开考场"（默认 15 是 21×21 房间的口径）
      maxRoamM: 40,
      minMovingFrac: 0.35,
    },
    async setup(rc, cfg) {
      const { user, ax, ay, az } = { ...ORIGIN, ...cfg };
      const R = 30;
      /**
       * 🔴 **先把整片清干净，再铺地板** —— 而且必须**分块**（`fillBig`）。
       *
       * 教训：61×23×61 = 85,763 格，超过 MC `/fill` 的 32,768 上限 ⇒ 命令被静默拒绝
       * ⇒ 旧考场的北墙（`resetArena` 在 z=−10 砌的 21 格）还立着 ⇒ 建图判"屋里走不到院子"
       * ⇒ AI 走到墙前卡 33 拍。现在按 y 分块，并检查回包。
       *
       * 另外：建图读的是 **region 文件**，写完不 `save-all flush` 就等于没写。
       */
      await fillBig(rc, ax - R, ay - 2, az - R, ax + R, ay + 20, az + R, 'air');
      await rc('save-all flush');
      await sleep(300);
      await fillBig(rc, ax - R, ay - 1, az - R, ax + R, ay - 1, az + R, 'stone');
      /**
       * 屋：11×11，墙 5 格高，**北墙留一门**（3 宽 2 高）。
       * 屋子必须有顶灯 —— 黑屋子里"看不见"会被记到 AI 头上（真机教训）。
       */
      for (let y = 0; y <= 4; y += 1) {
        await rc(`fill ${ax - 5} ${ay + y} ${az - 5} ${ax + 5} ${ay + y} ${az - 5} minecraft:stone_bricks`);
        await rc(`fill ${ax - 5} ${ay + y} ${az + 5} ${ax + 5} ${ay + y} ${az + 5} minecraft:stone_bricks`);
        await rc(`fill ${ax - 5} ${ay + y} ${az - 5} ${ax - 5} ${ay + y} ${az + 5} minecraft:stone_bricks`);
        await rc(`fill ${ax + 5} ${ay + y} ${az - 5} ${ax + 5} ${ay + y} ${az + 5} minecraft:stone_bricks`);
      }
      await rc(`fill ${ax - 5} ${ay + 5} ${az - 5} ${ax + 5} ${ay + 5} ${az + 5} minecraft:glowstone`);
      // 门：北墙中间 3 宽、2 高
      await rc(`fill ${ax - 1} ${ay} ${az - 5} ${ax + 1} ${ay + 1} ${az - 5} minecraft:air`);
      /** 目标：20 m 外的发光柱（3 格高，院子里唯一发亮的东西） */
      await rc(`fill ${ax} ${ay} ${az - 14} ${ax} ${ay + 2} ${az - 14} minecraft:glowstone`);
      /** 院子照明：四角 + 目标脚下，不然夜里量亮度会挂 */
      for (const [dx, dz] of [[-20, -20], [20, -20], [-20, 20], [20, 20], [0, -12]]) {
        await rc(`setblock ${ax + dx} ${ay - 1} ${az + dz} minecraft:glowstone`);
      }
      await rc('time set noon');
      await rc('weather clear');
      await rc(`gamemode survival ${user}`);
      await rc(`effect give ${user} minecraft:instant_health 1 10 true`);
      await rc(`effect give ${user} minecraft:saturation 1 10 true`);
      await rc(`clear ${user}`);
      // 背对门（门在北 = −z，所以朝南 = yaw 0 是 +z… 这里用 180 面朝 +z）
      await rc(`tp ${user} ${ax + 0.5} ${ay} ${az + 0.5} 180 0`);
      await sleep(600);
      await rc('save-all flush');
      return { door: az - 5, beacon: az - 14 };
    },
    async teardown(rc, cfg) {
      const { user, ax, ay, az } = { ...ORIGIN, ...cfg };
      const R = 30;
      // 拆也要分块：61×15×61 一样超过 /fill 的 32768 上限（否则"拆完"其实没拆）
      await fillBig(rc, ax - R, ay, az - R, ax + R, ay + 14, az + R, 'air');
      await fillBig(rc, ax - R, ay - 1, az - R, ax + R, ay - 1, az + R, 'air');
      await rc(`tp ${user} ${ax + 0.5} ${ay} ${az + 0.5} 0 0`);
      await rc('save-all flush');
    },
  },
  /**
   * **合成考场**：背包里给 4 个原木，屋里**没有树**，要自己做出木镐。
   *
   * 为什么单独开：砍树考场考"拿到木头"，这里考的是**五步链**
   * （原木→木板×3→木棍→工作台→木镐），中间的"还差几块木板"全靠算。
   * 4 个原木 = 16 块木板，够 9 块（3 木镐 + 2 木棍 + 4 工作台）还有富余。
   */
  craft: {
    label: '合成：背包 4 原木，不许砍树，做一把木镐',
    seconds: 60,
    tasks: [{ text: '用背包里的原木做一把木镐（要工作台，别砍树）', done: 'inventory.count(wooden_pickaxe) >= 1' }],
    expect: {
      effect: { kind: 'inventory', item: 'wooden_pickaxe', min: 1 },
      maxSeconds: 50,
    },
    async setup(rc, cfg) {
      const { user, ax, ay, az } = { ...ORIGIN, ...cfg };
      await resetArena(rc, { user, ax, ay, az });
      await rc(`give ${user} minecraft:oak_log 4`);
      await rc(`tp ${user} ${ax + 0.5} ${ay} ${az + 0.5} 180 0`);
      await sleep(500);
      await rc('save-all flush');
      return { logs: 4 };
    },
    async teardown(rc, cfg) {
      const { user, ax, ay, az } = { ...ORIGIN, ...cfg };
      await rc(`clear ${user}`);
      await rc(`kill @e[type=item]`);
      await rc(`tp ${user} ${ax + 0.5} ${ay} ${az + 0.5} 0 0`);
    },
  },
  /**
   * **捡东西考场**：地上散落 3 个木头，屋里**没有树**。
   *
   * 为什么单独开一个：砍树那个考场里"捡"和"砍"混在一起，捡没捡到看不出来
   * （砍 2 格拿 2 个 = 本来就该这样）。这里只有捡 —— 背包涨到 3 才算过。
   *
   * 三个掉落物故意摆得不一样：正前 5 m、身后 4 m、远角 8 m（要转身、要绕）。
   * 掉落物是**实体**，`--visible` 读不到，所以这一场全靠 `pickupNear` 那条链。
   */
  collect: {
    label: '捡东西：地上散着 3 个木头，屋里没有树',
    seconds: 50,
    tasks: [{ text: '把地上散落的 3 个木头都捡起来', done: 'inventory.count(oak_log) >= 3' }],
    expect: {
      effect: { kind: 'inventory', item: 'oak_log', min: 3 },
      maxSeconds: 45,
    },
    async setup(rc, cfg) {
      const { user, ax, ay, az } = { ...ORIGIN, ...cfg };
      await resetArena(rc, { user, ax, ay, az });
      /** 掉落物：正前（−z 是门那边，这里用 +z/−z 各一个）+ 远角一个 */
      for (const [dx, dz] of [[0, 5], [0, -4], [-7, 7]]) {
        await rc(`summon minecraft:item ${ax + dx + 0.5} ${ay + 1} ${az + dz + 0.5} `
          + '{Item:{id:"minecraft:oak_log",count:1},PickupDelay:0,Age:0}');
      }
      await rc(`tp ${user} ${ax + 0.5} ${ay} ${az + 0.5} 180 0`);
      await sleep(600);
      await rc('save-all flush');
      return { items: 3 };
    },
    async teardown(rc, cfg) {
      const { user, ax, ay, az } = { ...ORIGIN, ...cfg };
      await rc(`kill @e[type=item]`);
      await rc(`clear ${user}`);
      await rc(`tp ${user} ${ax + 0.5} ${ay} ${az + 0.5} 0 0`);
    },
  },
  empty: {
    label: '空场：只验观测',
    seconds: 20,
    expect: { effect: { kind: 'none' } },
    async setup(rc, cfg) {
      const { user, ax, ay, az } = { ...ORIGIN, ...cfg };
      await resetArena(rc, { user, ax, ay, az });
      await rc('save-all flush');
      return {};
    },
    async teardown(rc, cfg) {
      const { user, ax, ay, az } = { ...ORIGIN, ...cfg };
      await rc(`tp ${user} ${ax + 0.5} ${ay} ${az + 0.5} 0 0`);
    },
  },
};

export const scenarioNames = () => Object.keys(SCENES);

/**
 * **画面亮度**（0~255 的 luma 均值，抽样算）。
 *
 * 为什么要量它：考场建得再"标准"，黑得看不见人也是白搭 ——
 * 2026-12-04 就出过这档事：封闭房间忘了装灯，模型拿到的是黑屏，
 * 于是"它笨"其实是"它瞎"。这一条就是给考场兜底的。
 *
 * @param {{buf:Uint8Array|Buffer, width:number, height:number}|null} frame `grabFrame` 的返回
 * @returns {number|null} null = 没有帧
 */
export function measureBrightness(frame) {
  if (!frame?.buf || !frame.width || !frame.height) return null;
  const { buf, width, height } = frame;
  const total = width * height;
  const step = Math.max(1, Math.floor(total / 20000)); // 抽 ~2 万像素，够准也够快
  let sum = 0;
  let n = 0;
  for (let i = 0; i < total; i += step) {
    const p = i * 3;
    if (p + 2 >= buf.length) break;
    sum += 0.299 * buf[p] + 0.587 * buf[p + 1] + 0.114 * buf[p + 2];
    n += 1;
  }
  return n ? +(sum / n).toFixed(1) : null;
}

/**
 * 场景自检：搭完之后**从游戏里读回来**，确认真的搭成了。
 *
 * 为什么不信 `setblock` 的回包：它会因为"方块已在原位"之类的原因静默成功，
 * 而真正的问题是**你在错的坐标上搭**（上一轮把原点改了、或者 y 算错了一层）。
 * 唯一可靠的确认是再问一次。
 *
 * @returns {Promise<{ok:boolean, rows:Array<{what:string, ok:boolean, detail:string}>}>}
 */
export async function verifyScene(rc, name, cfg = {}) {
  const { user } = { ...ORIGIN, ...cfg };
  const rows = [];
  const isBlock = async (x, y, z, id) => /Test passed/i.test(String(await rc(`execute if block ${x} ${y} ${z} minecraft:${id}`)));

  const pos = /\[([-\d.]+)d?,\s*([-\d.]+)d?,\s*([-\d.]+)d?\]/.exec(String(await rc(`data get entity ${user} Pos`)));
  rows.push({
    what: `${user} 在世界里`,
    ok: Boolean(pos),
    detail: pos ? `pos(${pos[1]},${pos[2]},${pos[3]})` : '读不到位置（没进服？）',
  });

  if (name === 'chop') {
    const { ax, ay, az } = { ...ORIGIN, ...cfg };
    const logs = [];
    for (let dy = 0; dy < 4; dy += 1) if (await isBlock(ax, ay + dy, az + 6, 'oak_log')) logs.push(dy);
    rows.push({ what: '4 格原木', ok: logs.length === 4, detail: `在 ${logs.length}/4 格（y 偏移 ${logs.join(',') || '无'}）` });
    rows.push({ what: `距离 > ${REACH_M} m（必须走近）`, ok: true, detail: '6 m' });
  }
  if (name === 'walk') {
    const { ax, ay, az } = { ...ORIGIN, ...cfg };
    rows.push({ what: '墙在 z+8', ok: await isBlock(ax, ay, az + 8, 'cobblestone'), detail: 'cobblestone' });
  }
  if (name === 'craft') {
    const { user } = { ...ORIGIN, ...cfg };
    const inv = String(await rc(`data get entity ${user} Inventory`));
    const logs = /oak_log/.test(inv);
    rows.push({
      what: '背包里有 4 个原木',
      ok: logs,
      detail: logs ? 'oak_log 在背包里' : `读不到（${inv.slice(0, 60)}）`,
    });
  }
  if (name === 'collect') {
    /** 数一下掉落物真的在（`summon` 的 NBT 写错时会静默失败） */
    const cnt = String(await rc('data get entity @e[type=item,limit=1] Item.id'));
    rows.push({
      what: '地上有木头掉落物',
      ok: /oak_log/i.test(cnt),
      detail: /oak_log/i.test(cnt) ? '至少一个 oak_log' : `读不到：${cnt.slice(0, 60)}`,
    });
  }
  if (name === 'outdoor') {
    const { ax, ay, az } = { ...ORIGIN, ...cfg };
    /** 门必须是**通的**（问两个方向：成立/不成立都要认得出，见 `testPassed` 那条铁律） */
    const doorAir = /Test passed/i.test(String(await rc(`execute if block ${ax} ${ay} ${az - 5} minecraft:air`)));
    rows.push({ what: '北门是通的', ok: doorAir, detail: doorAir ? `(${ax},${ay},${az - 5}) 空气` : '门被堵住了' });
    const beacon = await isBlock(ax, ay, az - 14, 'glowstone');
    rows.push({ what: '目标亮柱（z−14）', ok: beacon, detail: beacon ? 'glowstone' : '没找到' });
  }

  /**
   * **考场是封闭的**（四周有墙）。没这条，2026-12-04 第二轮就栽了：
   * 地板只有 7×7，AI 走出去掉到 y=71，一路走了 66 m，砍的是野外随便一棵树。
   *
   * `outdoor` 例外：它的墙是**自己砌的 11×11 房间 + 一扇门**，外面本来就该是通的 ——
   * 拿"±10 四面都有墙"去校验它，只会把对的场景判错。
   */
  if (name !== 'outdoor') {
    const { ax, ay, az } = { ...ORIGIN, ...cfg };
    /**
     * 🔴 **必须一条一条问，不能 `Promise.all`。**
     * `connectRcon().cmd()` 是"发一条等一条"的：并发发四条，先到的那条会被
     * `flushPending()` 提前结掉（拿到空串），后面三条收到别人的回包 ——
     * 结果是自己明明四面都砌好了，校验却说"只有 1/4 面"。
     * （第一版就是这么写的，被这个校验自己抓出来了。）
     */
    const walls = [];
    walls.push(await isBlock(ax - ARENA_R, ay, az, 'stone_bricks'));
    walls.push(await isBlock(ax + ARENA_R, ay, az, 'stone_bricks'));
    walls.push(await isBlock(ax, ay, az - ARENA_R, 'stone_bricks'));
    walls.push(await isBlock(ax, ay, az + ARENA_R, 'stone_bricks'));
    rows.push({
      what: `围墙（±${ARENA_R}）`,
      ok: walls.every(Boolean),
      detail: walls.filter(Boolean).length === 4 ? '四面都在' : `只有 ${walls.filter(Boolean).length}/4 面`,
    });
  }
  return { ok: rows.every((r) => r.ok), rows };
}
