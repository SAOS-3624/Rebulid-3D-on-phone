/**
 * mc/arena.mjs — **测试场的搭建与清场**（纯 RCON 命令序列，不读任何状态）。
 *
 * 从 `tools/vision-combat.mjs` 的 §0 搬出来的。这一段原来压在 1699 行的第 130~237 行，
 * 加一个参数都得往下翻 1000 行。
 *
 * ## 🔴 三条踩出来的规矩（搬的时候原样保留）
 *
 * 1. **竞技台必须固定坐标 + 悬空 + 清空上方**。三轮踩过：
 *    ① 就地铺台，上一轮追怪跑进树林 ⇒ 正前方一棵树挡住僵尸；
 *    ② 每次围绕"当前脚下"铺 ⇒ 台子越铺越多、高度不一，人站在半格上（y=96.6）；
 *    ③ 传送之后**新加载的区块里可能还有上一轮的老僵尸**（`kill @e` 只清已加载的）。
 * 2. **先摘 `Invulnerable` 再 kill**：T1 召唤的标本是 `Invulnerable:1b`，`/kill` 对它无效 ——
 *    实测它就是没死，留在场上把 AI 打死了，而日志里看起来一切正常。
 * 3. **障碍物用圆石不用石头**：石头的面太平，双目在纯色平面上配不出视差
 *    （"看不见墙"的避障等于没有）。高度只有 1 格是**故意的**：3 格高会把 8 m 外的僵尸
 *    整个挡住，那就变成"看不见所以打不了"。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * 清场：僵尸（先摘无敌）+ 掉落物。
 * @param {(cmd:string)=>Promise<string>} rc
 */
export async function clearMobs(rc) {
  await rc('execute as @e[type=minecraft:zombie] run data merge entity @s {Invulnerable:0b}');
  await rc('kill @e[type=minecraft:zombie]');
  await rc('kill @e[type=minecraft:item]');
}

/**
 * 搭台子 + 摆障碍 + 布置 AI 的装备/状态。
 *
 * @param {object} o
 * @param {(cmd:string)=>Promise<string>} o.rc
 * @param {string} o.user
 * @param {object} [o.opts]
 * @param {number} [o.opts.x=0] @param {number} [o.opts.z=0] @param {number} [o.opts.y=100]
 * @param {'none'|'pillar'|'wall'|'pit'|'u'} [o.opts.obstacle='none']
 * @param {number} [o.opts.wallHalf=1] @param {number} [o.opts.wallHeight=1]
 * @param {boolean} [o.opts.skip=false]  `--no-setup`：什么都不做
 * @returns {Promise<{x:number,y:number,z:number}>} 台子中心（**整数**格坐标）
 */
export async function buildArena({ rc, user, opts = {} }) {
  const AX = Number(opts.x ?? 0);
  const AZ = Number(opts.z ?? 0);
  const AY = Number(opts.y ?? 100);
  if (opts.skip) return { x: AX, y: AY, z: AZ };

  await rc(`tp ${user} ${AX + 0.5} ${AY + 20} ${AZ + 0.5} 0 0`);
  await sleep(600);
  await rc(`fill ${AX - 12} ${AY - 2} ${AZ - 12} ${AX + 12} ${AY - 1} ${AZ + 12} minecraft:stone`);
  await rc(`fill ${AX - 12} ${AY} ${AZ - 12} ${AX + 12} ${AY + 12} ${AZ + 12} minecraft:air`);

  const OBSTACLE = String(opts.obstacle ?? 'none');
  if (OBSTACLE !== 'none') {
    if (OBSTACLE === 'pit') {
      /**
       * **3×3 的坑，2 格深，坑底补实。**三个都不能省：
       * 1. **沿视线方向也要 3 格**：只挖 1 格的话那个缺口在点云里只有 1 m 宽，
       *    和近处采样空洞（0.6 m）分不开，判据再准也没用。
       * 2. **2 格深**：1 格深掉下去能跳出来，验不出东西。
       * 3. **坑底必须补 stone**：台子是悬空的，挖穿了三层就一路掉到虚空（实测掉到 y=55）。
       */
      const px0 = AX - 1;
      const px1 = AX + 1;
      const pz0 = AZ + 4;
      const pz1 = AZ + 6;
      await rc(`fill ${px0} ${AY - 3} ${pz0} ${px1} ${AY - 1} ${pz1} minecraft:air`);
      await rc(`fill ${px0} ${AY - 3} ${pz0} ${px1} ${AY - 3} ${pz1} minecraft:stone`);
    } else if (OBSTACLE === 'u') {
      /**
       * **U 形通道（T6）**：三面 3 格高的墙围出一条 5 格宽、5 格深的通道，开口朝 AI。
       *
       * 🔴 原设计是"三面墙围住怪、开口朝后"，想让 AI「看得见但走不进去」。**纯视觉下不成立**：
       * 3 格高的实体墙会把怪的视线一起挡死，`detect()` 三轮拿不到运动团块就判 `target-gone`。
       */
      const top = AY + 2;
      await rc(`fill ${AX - 3} ${AY} ${AZ + 4} ${AX + 3} ${top} ${AZ + 8} minecraft:air`);
      await rc(`fill ${AX - 3} ${AY} ${AZ + 4} ${AX - 3} ${top} ${AZ + 8} minecraft:cobblestone`);
      await rc(`fill ${AX + 3} ${AY} ${AZ + 4} ${AX + 3} ${top} ${AZ + 8} minecraft:cobblestone`);
      await rc(`fill ${AX - 3} ${AY} ${AZ + 8} ${AX + 3} ${top} ${AZ + 8} minecraft:cobblestone`);
    } else {
      /**
       * `wall-half N`：坎的横向半宽。默认 1（3 格宽，绕得过去，验 T3 绕障）。
       * 验 T5 时要传 6：13 格宽的长坎绕行要 13 m，跳一步 1.2 m ⇒ **"跳"才是唯一解**。
       */
      const half = OBSTACLE === 'wall' ? Number(opts.wallHalf ?? 1) : 0;
      const hgt = OBSTACLE === 'wall' ? Number(opts.wallHeight ?? 1) : 3;
      await rc(`fill ${AX - half} ${AY} ${AZ + 4} ${AX + half} ${AY + hgt - 1} ${AZ + 4} minecraft:cobblestone`);
    }
  }

  await rc(`tp ${user} ${AX + 0.5} ${AY} ${AZ + 0.5} 0 0`);
  await sleep(700);
  await rc('gamemode survival ai');
  await rc('difficulty normal');
  await rc(`item replace entity ${user} weapon.mainhand with minecraft:iron_sword`);
  await rc(`effect give ${user} minecraft:instant_health 1 10 true`);
  // 传送之后才加载的区块里可能还躺着老怪 —— 这里再清一次
  await clearMobs(rc);
  await sleep(900);
  return { x: AX, y: AY, z: AZ };
}

/**
 * 召唤一只**真的会追人**的僵尸（不是 `NoAI` 标本）。
 *
 * 🔴 **必须戴头盔**：不戴的话它白天会烧起来，满屏的烟 = 整幅画面在变，
 * 视觉直接把"抽烟的怪"判成"相机在动"，然后全程瞎着乱转（实测两轮都栽在这儿）。
 * 副作用是好的：它不烧了，就只能被我们打死 —— 验收才作数。
 *
 * @param {object} o
 * @param {(cmd:string)=>Promise<string>} o.rc
 * @param {string} o.user
 * @param {number} [o.dist=8]
 * @param {string} [o.type='minecraft:zombie']
 * @param {boolean} [o.helmet=true]
 */
export async function spawnMob({
  rc, user, dist = 8, type = 'minecraft:zombie', helmet = true,
}) {
  await rc(`execute at ${user} run summon ${type} ^ ^ ^${dist} {PersistenceRequired:1b}`);
  if (helmet) {
    await rc(`execute as @e[type=${type}] run item replace entity @s armor.head with minecraft:leather_helmet 1`);
  }
  await sleep(300);
}
