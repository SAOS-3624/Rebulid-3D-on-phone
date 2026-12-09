/**
 * observe/state.mjs — **它现在到底在干什么**：一次快照，全从游戏里直接读，不经过模型。
 *
 * ## 为什么这一层必须存在（2026-12-04 的教训，写在交接里）
 *
 * 调砍树那几轮，判断依据是模型自己说的话：
 *
 * ```
 * 👁 正前方一棵橡树，距离约3.6米      ← 模型说的，它会看错、会编
 * 🧠 llm → chop
 * · 挖 0.0% · 挖 0.0% · 挖 0.0%      ← 只说"没变化"，不说为什么
 * ```
 *
 * 真相是它站在 **8 米外**对着树干按左键（MC 的交互距离只有 4.5 m），一格也挖不动。
 * 三行日志里没有一行能回答「对准了什么、多远、够不够得着」。
 *
 * 所以这里把"能问游戏的问题"一次问完，**全部是只读命令**：
 *
 * | 字段 | 来源 | 为什么要 |
 * |---|---|---|
 * | `pos` / `yaw` / `pitch` | `data get entity <u> Pos / Rotation` | 谁、在哪、朝哪 |
 * | `hp` / `food` | `Health` / `foodLevel` | 是不是被打/饿死 |
 * | `hand` | `SelectedItem` | 空手挖木头慢 4 倍 |
 * | `aim` / `aimKind` / `aimReachable` | `positioned ^ ^ ^d` + `if block` | **最关键**：>4.5 就是"看得见挖不着" |
 * | `inv` | `clear <u> <item> 0`（0 = 只数不删） | "砍到了没"最硬的证据 |
 * | `moved` / `turned` / `stuck` | 和上一拍比 | 连续几拍 Δ≈0 ⇒ 撞墙/卡死/发呆 |
 *
 * ## 三条纪律
 *
 * 1. **只读**：一条 `/tp` `/setblock` `/clear`（真的清）都不发。`clear ... 0` 是计数，不改背包。
 * 2. **采不到 ≠ 一切正常**：实体不在世界里时返回 `{ok:false, reason:'no_player'}`，
 *    **不返回一个 pos:null 的空壳** —— 否则下游会把它当成"站着没动"（卡住检测立刻误报）。
 * 3. **不猜**：`aim` 只报"最近的非空气方块在第几档"+ 它大概是什么类（air/log/solid），
 *    具体方块名要另开一眼（`--raw`）。宁可少说，不能说错。
 *
 * ```
 * node apps/mc-now/tools/ai-state.mjs                     # 一次快照
 * node apps/mc-now/tools/ai-state.mjs --watch 700         # 时间线
 * node apps/mc-now/tools/ai-state.mjs --json              # 机器可读
 * ```
 */

import { connectRcon, parsePos, parseRotation, parseHealth, parseItem, parseScalar } from '../rcon.js';

/**
 * 判断这一格的 `if block` 是否成立。
 *
 * ## 真机实测（2026-12-04，1.21.11，刚重新验过）
 *
 * ```
 * execute if block 0 100 0 minecraft:oak_log      → "Test passed"
 * execute if block 0 100 0 minecraft:air          → "Test failed"      ← 不是空串
 * execute if block 0 100 0 #minecraft:logs        → "Test passed"      ← 标签也能用
 * execute if block 0 100 0 minecraft:oak_log run say hi → ""           ← 带 run 一律空
 * ```
 *
 * 交接里写过"条件不成立回空串"，那是**只在带 `run` 的形式下成立**的说法，
 * 换个写法就不对了。所以这里只认**唯一的肯定回答 `Test passed`**：
 * 不管对面回的是 `Test failed`、空串、还是没见过的错误文本，只要不是 `Test passed`
 * 就一律当"不成立"。这样判据不会因为服务端换个版本/换个写法而悄悄翻转。
 *
 * @param {string} reply RCON 回包
 * @returns {boolean} 这一格的判断是不是成立
 */
export function testPassed(reply) {
  return /Test passed/i.test(String(reply ?? ''));
}

/** 准星扫描的档位（米）。必须在 4.5 两侧各有一档 —— 那是能不能交互的分界。 */
export const AIM_STEPS = Object.freeze([1, 2, 3, 4, 5, 6, 8, 12, 16]);

/** MC 的方块交互距离（生存模式，从眼睛算）。超过它，怎么按都没用。 */
export const REACH_M = 4.5;

/**
 * 沿准星往前，**最近的实体方块在多远**，以及它大概是哪一类。
 *
 * 手法：`execute as <u> at @s anchored eyes positioned ^ ^ ^d`，把**执行位置**沿准星
 * 推到 d 格，再问那一格是什么。不能用 `tp`（会把玩家挪走），也不能用世界坐标猜。
 *
 * ## 🔴 为什么同一格要问两遍（2026-12-04 真机查出来的）
 *
 * ```
 * execute if block <pos> air        → 是空气 → "Test passed"
 *                                   → 不是空气 → **空串（什么都没有）**
 * ```
 *
 * 而**失败为什么没有回包**：`execute as <玩家>` 时，失败消息是发给**那个玩家**的
 * （进聊天栏），RCON 的 console 里拿不到。所以"有方块"和"命令超时"在回包上**长得一模一样**。
 *
 * 这不是理论：2026-12-04 16:15 那轮，71 拍采样里 56 拍被判成 `aimKind:"unknown"`，
 * 而它其实**一直顶着树干**（把"有方块"读成了"读不到"，模型看到"准星:空"就继续低头）。
 *
 * 修法：反向再问一次 —— `unless block <pos> air` 成立时（有方块）会回 `Test passed`。
 * 两个方向**必有一个**通过：
 * - 只有 "air 通过" → 空气
 * - 只有 "unless 通过" → 有方块
 * - 两个都不过 → 真的没答上来（超时/断线）
 *
 * @returns {Promise<{dist:number|null, kind:'air'|'log'|'solid'|'unknown', reachable:boolean,
 *   unknown?:boolean, scanned:number}>}
 *   `dist` 是最近的非空气方块距离；全是空气就是 `null`（准星对着天空/远处）。
 */
export async function crosshairScan(rc, user, o = {}) {
  const steps = o.steps ?? AIM_STEPS;
  const at = `execute as ${user} at @s anchored eyes positioned ^ ^ ^`;
  for (const d of steps) {
    const isAir = testPassed(await rc(`${at}${d} if block ~ ~ ~ minecraft:air`));
    if (isAir) continue;                       // 这一格是空气，继续往远处看
    const isSolid = testPassed(await rc(`${at}${d} unless block ~ ~ ~ minecraft:air`));
    if (!isSolid) return { dist: null, kind: 'unknown', reachable: false, unknown: true, scanned: d };
    const kind = await blockKind(rc, `${at}${d}`);
    return { dist: d, kind, reachable: d <= REACH_M, scanned: d };
  }
  return { dist: null, kind: 'air', reachable: false, scanned: steps[steps.length - 1] };
}

/**
 * 这一格大概是什么。只分三类，**不猜具体方块名**：
 * 分类够用来做归因（对着空气 = 没对准；对着 solid = 对着墙/树干）。
 *
 * @returns {Promise<'air'|'log'|'solid'>}
 */
async function blockKind(rc, atPrefix) {
  if (testPassed(await rc(`${atPrefix} if block ~ ~ ~ #minecraft:logs`))) return 'log';
  if (testPassed(await rc(`${atPrefix} if block ~ ~ ~ air`))) return 'air';
  return 'solid';
}

/**
 * 背包里某个物品有几个。
 *
 * `clear <user> <item> 0` 的 `0` = **一件都不删，只数**。四种回包都要认：
 * ```
 * Found 3 matching item(s) on player ai
 * Removed 3 items from player ai          （会删的那个才会这样回）
 * No items were found on player ai
 * <空串>                                   （玩家不在世界里 —— 这时不能当 0）
 * ```
 *
 * @returns {Promise<number|null>} null = 读不到（玩家不在），不是 0
 */
export async function countItem(rc, user, item) {
  const r = String(await rc(`clear ${user} minecraft:${item} 0`)).trim();
  if (!r) return null;
  const found = /Found\s+(\d+)\s+matching/i.exec(r);
  if (found) return Number(found[1]);
  const removed = /Removed\s+(\d+)\s+item/i.exec(r);
  if (removed) return Number(removed[1]);
  if (/No items? (was|were) found/i.test(r)) return 0;
  return null;
}

/** 在线玩家名单（`list` 的输出里抠名字）—— 用来确认"我要测的那个实体真的在"。 */
export async function onlinePlayers(rc) {
  const r = String(await rc('list')).trim();
  const m = /:\s*(.*)$/.exec(r);
  const names = m && m[1] ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
  return { names, raw: r };
}

/**
 * 采一次快照。
 *
 * @param {object} deps
 * @param {(cmd:string)=>Promise<string>} deps.rc
 * @param {string} [deps.user]
 * @param {string[]} [deps.items] 要数哪几样东西（默认只数木头 —— "砍到了没"）
 * @param {object} [deps.prev]    上一次快照（算位移/转向/卡住）
 * @returns {Promise<object>} 见文件头表格；`ok:false` 时只有 `{ok,reason,detail,t}`
 */
export async function snapshot({ rc, user = 'ai', items = ['oak_log'], prev = null } = {}) {
  const t = Date.now();

  const pos = parsePos(await rc(`data get entity ${user} Pos`));
  if (!pos) {
    /**
     * 🔴 实体不在世界里（没进服 / 名字不对 / 刚被踢）时**只回这一件事**。
     * 以前这里返回 `{pos:null,...}`，下游拿它和上一拍比 ⇒ `moved=0` ⇒ 立刻判"卡住"，
     * 于是"人根本没在游戏里"被记成"它撞墙了"。
     */
    return { ok: false, t, reason: 'no_player', detail: `读不到实体 ${user} 的位置（它进世界了吗？名字对吗？）` };
  }

  const rot = parseRotation(await rc(`data get entity ${user} Rotation`));
  const hp = parseHealth(await rc(`data get entity ${user} Health`));
  const food = parseScalar(await rc(`data get entity ${user} foodLevel`));
  const hand = parseItem(await rc(`data get entity ${user} SelectedItem`));
  const aim = await crosshairScan(rc, user);

  const inv = {};
  for (const it of items) inv[it] = await countItem(rc, user, it);

  const s = {
    ok: true,
    t,
    user,
    pos: [+pos.x.toFixed(2), +pos.y.toFixed(2), +pos.z.toFixed(2)],
    yaw: rot ? +rot.yaw.toFixed(1) : null,
    pitch: rot ? +rot.pitch.toFixed(1) : null,
    hp: hp == null ? null : +hp.toFixed(1),
    food,
    hand: hand ? hand.id : null,
    /** 准星最近的非空气方块距离（米）。null = 一路空气（对着天空/远处），或者没答上来 */
    aim: aim.dist,
    aimKind: aim.kind,
    /** true = 扫描时 RCON 没答上来，这个 `aim` 不可信（判据要把它排除，不能当成"对着空气"） */
    aimUnknown: aim.unknown === true,
    /** 能不能碰到：`aim != null && aim <= 4.5`。"看得见挖不着"就靠这一位 */
    aimReachable: aim.dist != null && aim.dist <= REACH_M,
    inv,
  };

  if (prev?.ok && prev.pos) {
    s.moved = +Math.hypot(s.pos[0] - prev.pos[0], s.pos[2] - prev.pos[2]).toFixed(2);
    s.turned = prev.yaw == null || s.yaw == null
      ? null
      : +Math.abs(((s.yaw - prev.yaw + 540) % 360) - 180).toFixed(1);
    /**
     * 连续几拍"没动也没转"。
     * 阈值 0.05 m / 1°：MC 里站着不动时浮点抖动远小于这个数，走一步至少 0.2 m。
     */
    s.stuck = (s.moved < 0.05 && (s.turned ?? 0) < 1) ? (prev.stuck ?? 0) + 1 : 0;
  }
  return s;
}

/**
 * 一次快照 → 一行给人看的话。
 * @param {object} s
 * @param {object|null} [prev] 有 prev 时会多打"这一拍动了多少"
 */
export function fmt(s, prev = null) {
  if (!s || s.ok === false) return `⚠️ ${s?.reason ?? '读不到'}（${s?.detail ?? ''}）`;
  const bits = [`pos(${s.pos.join(',')})`];
  if (s.yaw != null) bits.push(`yaw ${s.yaw.toFixed(0)}° pitch ${s.pitch.toFixed(0)}°`);
  if (s.hp != null) bits.push(`hp ${s.hp}`);
  if (s.food != null) bits.push(`food ${s.food}`);
  bits.push(`手:${s.hand ?? '空'}`);
  /**
   * 🔴 `unknown` 不能印成"空"。
   *
   * 2026-12-04：`aimKind:"unknown"` 被印成「准星:空」，模型于是以为前面什么都没有，
   * 一直低头找 —— 而它其实正对着树干。**"读不到"和"没有东西"是两件事**，
   * 对模型来说前者应该让它"再看一眼"，后者才是"往前看"。
   */
  if (s.aimUnknown) bits.push('准星:读不到');
  else if (s.aim == null) bits.push('准星:空');
  else bits.push(`准星:${s.aim}m${s.aimKind ? `/${s.aimKind}` : ''}${s.aimReachable ? '' : '（够不着）'}`);
  const wood = s.inv?.oak_log;
  if (wood != null) bits.push(`木头 ${wood}`);
  if (prev?.ok) {
    bits.push(`Δ${s.moved ?? 0}m/${s.turned ?? 0}°`);
    if (s.stuck >= 2) bits.push(`⚠️ 卡住 ${s.stuck} 拍`);
  }
  return bits.join('  ');
}

/**
 * 建一个绑好连接的探针（长跑用这个，别每次自己 connect）。
 *
 * @param {object} [o]
 * @param {string} [o.user='ai']
 * @param {string} [o.host='127.0.0.1']
 * @param {number} [o.port=25575]
 * @param {string} [o.password]
 * @param {string[]} [o.items]
 */
export function createStateProbe(o = {}) {
  const { user = 'ai', host = '127.0.0.1', port = 25575, password = '', items = ['oak_log'] } = o;
  let rcon = null;
  let prev = null;
  const stats = { samples: 0, failed: 0 };

  async function rc(cmd) {
    if (!rcon) rcon = await connectRcon({ host, port, password });
    return (await rcon.cmd(cmd)).trim();
  }

  return {
    user,
    /** 采一拍（内部记住上一拍，`moved/turned/stuck` 才连得上） */
    async sample() {
      try {
        const s = await snapshot({ rc, user, items, prev });
        if (s.ok) prev = s;
        stats.samples += 1;
        if (!s.ok) stats.failed += 1;
        return s;
      } catch (e) {
        stats.failed += 1;
        rcon = null; // 连接可能断了，下次重连
        return { ok: false, t: Date.now(), reason: 'rcon_failed', detail: e?.message ?? String(e) };
      }
    },
    /** 只读地露一眼上一拍（决策前要"顺手带上状态"时用它，不必再采一次） */
    last() { return prev; },
    /**
     * **只读一次位置**（一条命令，约 30~60 ms）。
     *
     * 闭环移动（`walkToward`）要 5 Hz 的位置反馈，不能每次都用 `sample()`
     * （那是 12 条命令 + 准星扫描，一次 200ms 起）。这条只问 `Pos`。
     *
     * @returns {Promise<{x:number,y:number,z:number}|null>}
     */
    async pos() {
      try {
        const p = parsePos(await rc(`data get entity ${user} Pos`));
        return p ? { x: p.x, y: p.y, z: p.z } : null;
      } catch {
        return null;
      }
    },
    /**
     * **只读一次朝向**（一条命令）。闭环移动每拍要对准，必须用**真值**修-book。
     *
     * 🔴 2026-12-04 真机栽的：驱动自己记账的 yaw（"我发的所有 turn 加起来"）
     * 和真实朝向差 **180°** —— 因为考场 `tp ... 180 0` 是**别的进程**干的，
     * 驱动不知道。于是"朝树走"实际是**倒着走**，一路顶到后墙。
     *
     * @returns {Promise<{yaw:number,pitch:number}|null>}
     */
    async rot() {
      try {
        return parseRotation(await rc(`data get entity ${user} Rotation`));
      } catch {
        return null;
      }
    },
    /**
     * **背包的槽位明细**（哪个槽放了几个什么）。合成必须知道"原木在第几槽"。
     *
     * 来源是 `data get entity <user> Inventory`：一条命令，返回一串
     * `{Slot:9b, id:"minecraft:oak_log", count:3b}`。**这是读状态**，
     * 但 mc-now 是考场/展示（不是 play-now 那个"只准交画面"的通用适配器），
     * 合成这种事没有真值根本做不了。
     *
     * @returns {Promise<Array<{slot:number,id:string,count:number}>|null>} 读不到给 null
     */
    async invSlots() {
      try {
        const raw = await rc(`data get entity ${user} Inventory`);
        if (/No entity|has no|did not match/i.test(raw)) return null;
        const out = [];
        /** 每条 `{Slot:9b, id:"minecraft:oak_log", count:3b}` —— 顺序无关，宁可宽松匹配 */
        for (const m of raw.matchAll(/\{[^{}]*\}/g)) {
          const seg = m[0];
          const slot = Number(/-?\d+/.exec(/\bSlot:\s*(-?\d+)/.exec(seg)?.[1] ?? '')?.[0] ?? NaN);
          const id = /id:\s*"([a-z0-9_:]+)"/i.exec(seg)?.[1] ?? null;
          const count = Number(/(?:count|Count):\s*(\d+)/.exec(seg)?.[1] ?? '0');
          if (!Number.isFinite(slot) || !id) continue;
          out.push({ slot, id: id.replace(/^minecraft:/, ''), count });
        }
        return out.sort((a, b) => a.slot - b.slot);
      } catch {
        return null;
      }
    },

    /**
     * **附近有没有敌对生物**（僵尸/骷髅/苦力怕…），以及最近的在哪。
     *
     * 为什么要逐个类型问：选择器没法"只选敌对生物"（没有 hostile 标签），
     * 而 `type=!item,type=!player` 会把猪牛羊也算进来 —— 那 AI 会对着猪砍。
     * 6 种常见怪、每种最多 2 条命令（有没有 + 在哪），一轮 300~500 ms。
     *
     * @param {number} [radius=12]
     * @returns {Promise<{threats:Array<{type:string,x:number,y:number,z:number,dist:number}>, nearest:object|null, hp:number}|null>}
     */
    async threats(radius = 12) {
      const R = Math.max(2, Math.round(radius));
      const HOSTILE = ['zombie', 'skeleton', 'creeper', 'spider', 'enderman', 'witch'];
      const out = [];
      try {
        for (const t of HOSTILE) {
          const sel = `@e[type=minecraft:${t},distance=..${R},sort=nearest,limit=1]`;
          const has = await rc(`execute as ${user} at @s if entity ${sel}`);
          if (!/Test passed/i.test(has)) continue;
          const p = parsePos(await rc(`execute as ${user} at @s run data get entity ${sel} Pos`));
          if (!p) continue;
          const me = parsePos(await rc(`data get entity ${user} Pos`));
          const dist = me ? Math.hypot(p.x - me.x, p.y - me.y, p.z - me.z) : NaN;
          out.push({ type: t, x: p.x, y: p.y, z: p.z, dist: +Number(dist).toFixed(2) });
        }
        out.sort((a, b) => a.dist - b.dist);
        /** 血量顺手带上（判断打不打得过要靠它） */
        const hpReply = await rc(`data get entity ${user} Health`);
        const hp = Number(/([\d.]+)f?/.exec(hpReply)?.[1] ?? '0');
        return { threats: out, nearest: out[0] ?? null, hp };
      } catch {
        return null;
      }
    },

    stats() { return { ...stats }; },
    /**
     * **最近的掉落物在哪**（`@e[type=item]`，两条命令约 60~120 ms）。
     *
     * 为什么要它：拾取以前是"砍完朝当前朝向走 2.5 米碰运气"——
     * 树根还立着时一脚就顶住（走了 0 m），掉落物滚到侧面就永远捡不到
     * （真机 2026-12-05：砍下 3 格、背包 +0）。
     * 掉落物是**实体**，画面判不出来、方块表里也没有，只能问服务端。
     *
     * @param {number} [radius=10] 找多远以内
     * @returns {Promise<{x:number,y:number,z:number,id:string|null}|null>} 没有就 null
     */
    async nearestItem(radius = 10) {
      const at = `execute as ${user} at @s run`;
      const spec = `@e[type=item,distance=..${Math.max(1, Math.round(radius))},sort=nearest,limit=1]`;
      try {
        const posReply = await rc(`${at} data get entity ${spec} Pos`);
        const p = parsePos(posReply);
        /** 没有掉落物时服务端回 "No entity was found"，解析不出坐标 ⇒ null（不是"空手回来"） */
        if (!p) return null;
        let id = null;
        try {
          const idReply = await rc(`${at} data get entity ${spec} Item.id`);
          id = /"([a-z0-9_:]+)"/i.exec(idReply)?.[1]?.replace(/^minecraft:/, '') ?? null;
        } catch { /* 名字读不到不影响"它在哪" */ }
        return { x: p.x, y: p.y, z: p.z, id };
      } catch {
        return null;
      }
    },
    /**
     * **一条裸 RCON 命令**（`cmd()` 内部已串行，调用方随便并发）。
     *
     * 用来问"准星那格现在还是不是方块"这种**只有服务端知道**的事 ——
     * 见 `skills.digThrough` 的 `truthStop`：挖掉一格之后，后面如果是**同材质的方块**
     * （树干连着树干），画面差分几乎不变，光看画面会一路挖穿到后面的墙。
     */
    cmd: (c) => rc(c),
    close() { try { rcon?.close(); } catch { /* 已经断了 */ } rcon = null; },
  };
}
