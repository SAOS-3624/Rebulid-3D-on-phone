/**
 * session.js — 一次"玩"的编排：把 window / hub / pool / queue / 驱动 串成 §3.4 的状态机。
 *
 * `serve.js` 只负责 HTTP 和落盘；**这个文件负责"这一次调用该怎么返回"**。
 * 拆开的理由：状态机要能单测（不起 HTTP、不写文件），而 HTTP 那层只有转发。
 *
 * ## 13 个 reason 是怎么产生的（§4.1，不要自造同义词）
 *
 * | reason | 产生点 |
 * |---|---|
 * | `frame_changed` / `timeout` / `must_act` | `wait` 被 window 的信号放掉 |
 * | `action_done` / `action_failed` | `pool.submit` 的结果 |
 * | `action_mid` | 45 秒中途开箱（早退） |
 * | `user_text` | chat.jsonl / 玩家消息（早退） |
 * | `stopped` / `said` | `stop` / `say` |
 * | `busy` / `bad_action` / `wait_limited` / `owned` / `error` | 入口就被拒 |
 *
 * ## 一条不能破的顺序（§14.3）
 *
 * `say` / `stop` → `pendingActionDone` → `pendingUser` → `wait` → 动作。
 *
 * 顺序错了会出两种事故：**跳过动作结果**（AI 不知道做完没做完就做下一件事）、
 * **吞掉玩家的话**（说了等于没说）。
 */

import { createHub } from '../../../packages/core/hub.js';
import { createWindow } from '../../../packages/core/window.js';
import { createPool } from '../actions/pool.js';
import { createQueue } from '../actions/queue.js';
import { validateDecision } from '../../../packages/core/brain/validate.js';
import { resolveParams } from '../../../packages/core/params.js';

export const SESSION_DEFAULTS = Object.freeze({
  width: 800,
  height: 450,
  fps: 12,
  /** 动作窗口：动作结束 → 图，这一步的上限（验收要求 ≤300ms）。 */
  endActionBudgetMs: 300,
});

/** 没有图时给模型的一句话（它必须知道"这一轮为什么没图"）。 */
const NO_IMAGE_NOTE = '（这一轮没有新画面）';

/**
 * **按设计就没有图的 reason**（§4.1 的表里"有图"那一列是 ❌ 的）。
 *
 * `blind` 只在"本该有图却没有"时才 +1 —— 把 say/stop/busy 算进 blind，
 * 这个指标就永远是脏的，P2 那条"每轮都有图（blind=0）"也就没法看。
 */
const IMAGE_FREE = new Set(['stopped', 'busy', 'owned', 'bad_action', 'wait_limited']);

// ─────────────────────────────── 身体感觉（纯函数，可单测）

/**
 * 常见物品的中文名。
 *
 * 未知的就显示英文 id —— 总比 `minecraft:polished_deepslate_slab` 好读一点。
 * 这张表**不需要全**：它只是让模型少认一次图标，不是物品百科。
 */
const ITEM_CN = {
  wooden_pickaxe: '木镐', stone_pickaxe: '石镐', iron_pickaxe: '铁镐', golden_pickaxe: '金镐',
  diamond_pickaxe: '钻石镐', netherite_pickaxe: '下界合金镐',
  wooden_axe: '木斧', stone_axe: '石斧', iron_axe: '铁斧', diamond_axe: '钻石斧',
  wooden_sword: '木剑', stone_sword: '石剑', iron_sword: '铁剑', diamond_sword: '钻石剑',
  wooden_shovel: '木锹', stone_shovel: '石锹', iron_shovel: '铁锹', diamond_shovel: '钻石锹',
  torch: '火把', dirt: '泥土', grass_block: '草方块', cobblestone: '圆石', stone: '石头',
  oak_log: '橡木原木', oak_planks: '橡木木板', crafting_table: '工作台', stick: '木棍',
  bread: '面包', cooked_beef: '牛排', cooked_porkchop: '熟猪排', apple: '苹果',
  bucket: '桶', water_bucket: '水桶', sand: '沙子', gravel: '砂砾', coal: '煤炭',
  iron_ingot: '铁锭', raw_iron: '粗铁', shield: '盾牌',
  sugar_cane: '甘蔗', wheat: '小麦', egg: '鸡蛋', bone: '骨头',
};
const itemName = (it) => (it ? `${ITEM_CN[it.id] ?? it.id}${it.count > 1 ? ` ×${it.count}` : ''}` : '空手');



/**
 * **身体感觉**：憋气 / 悬空 / 受伤 / 饿 / 手里换了东西 / 着火。
 *
 * ## 给什么、不给什么（这条线要守住）
 *
 * | 给（屏幕上本来就有，或身体真能感觉到） | 不给（画面里没有，也推不出来） |
 * |---|---|
 * | 氧气、血量、饥饿 —— **HUD 上就有**，只是不用眯眼数像素 | 坐标数字 |
 * | 受伤、着火 —— 屏幕会红、会冒火 | 附近有谁、有几只怪 |
 * | 手里拿什么 —— 右下角就有 | 地形、方块、矿 |
 * | 脚踩实/悬空 —— 前庭觉 | 朝向的绝对角度 |
 *
 * 换句话说：**把「读像素」变成「读数字」可以，「给画面外的信息」不行。**
 *
 * ## 为什么是纯函数
 *
 * 它只比较"这一轮"和"上一轮"，本身不存状态（`prev` 由调用方给）——
 * 这样能直接喂两帧数据做断言。**感觉是变化才有的东西**：你不会每秒钟
 * 意识到自己有 20 点血，但血从 20 掉到 16 的那一下你一定会知道。
 *
 * @param {object|null} prev 上一轮的 `/probe` 结果
 * @param {object|null} s    这一轮的
 * @returns {string} 以换行开头的一段（没有变化就返回空串）
 */
export function senseNoteOf(prev, s) {
  if (!s) return '';
  const out = [];
  const n = (v) => (Number.isFinite(v) ? v : null);

  // ── 氧气（唯一会要命的那条，所以分级说） ──
  const air = n(s.air);
  const airPrev = prev ? n(prev.air) : null;
  if (air !== null && air < 300) {
    const pct = Math.round((air / 300) * 100);
    const sec = Math.round(air / 20);          // 满氧 300 tick ≈ 15 秒
    if (air <= 60) {
      out.push(`🫁 **快憋死了**：氧气只剩 ${pct}%（约 ${sec} 秒）—— 立刻 swim 上浮，再不上就淹死`);
    } else if (air <= 150) {
      out.push(`🫁 你在水下憋着气，氧气 ${pct}%（约 ${sec} 秒）—— 先浮上去再干别的`);
    } else if (airPrev === null || airPrev >= 300) {
      out.push(`🫁 你沉进水里了，开始憋气（${pct}%）`);
    }
  } else if (air === 300 && airPrev !== null && airPrev < 300) {
    out.push('🫁 浮出水面了，能喘气了');
  }

  // ── 掉血（痛觉） ──
  const hp = n(s.hp);
  const hpPrev = prev ? n(prev.hp) : null;
  if (hp !== null && hpPrev !== null && hp < hpPrev - 0.4 && hp > 0) {
    const d = (hpPrev - hp).toFixed(0);
    out.push(hp <= 6
      ? `🩸 你挨了一下，掉了 ${d} 点血 —— **只剩 ${hp.toFixed(0)}/20，很危险**，先退开`
      : `🩸 你受伤了，掉了 ${d} 点血（现在 ${hp.toFixed(0)}/20）`);
  }
  if (hp !== null && hp > 0 && hp <= 6 && (!hpPrev || hpPrev > 6)) {
    out.push(`🩸 血只剩 ${hp.toFixed(0)}/20 —— 再挨两下就死了`);
  }

  // ── 着火 ──
  const fire = n(s.fire);
  const firePrev = prev ? n(prev.fire) : null;
  if (fire !== null && fire > 0 && (!firePrev || firePrev <= 0)) {
    out.push('🔥 你身上着火了！赶紧离开火源或跳进水里');
  }

  // ── 饥饿 ──
  const food = n(s.food);
  const foodPrev = prev ? n(prev.food) : null;
  if (food !== null && foodPrev !== null && food <= 6 && foodPrev > 6) {
    out.push(`🍖 你饿了（饥饿值 ${food}/20）—— 饱食度掉光就会开始掉血，该找东西吃了`);
  }

  // ── 悬空 / 下落 ──
  if (s.onGround === false && Number(s.fall) > 1.5 && (!prev || prev.onGround !== false)) {
    out.push(`（脚下悬空了，正在往下掉 ${Number(s.fall).toFixed(1)} 格）`);
  }

  // ── 手里的东西换了 ──
  const it = s.item?.id ?? null;
  const itPrev = prev ? (prev.item?.id ?? null) : undefined;
  if (itPrev !== undefined && it !== itPrev) {
    out.push(`（你手上换成了${itemName(s.item)}）`);
  }

  // ── 脚下 / 前方踩到什么（真人踩上去就知道） ──
  //
  // 2026-11-29 的事故：AI 贴墙看不到周围，按提示"后退"，身后是河 —— **掉进去淹死**。
  // 它在画面里看不到身后，但"脚下是实心还是水"是体感。所以这里补两条**危险**的，
  // 水只在"刚从实地变成水"时提一句（海边很常见，每轮念叨就是噪声）。
  if (s.onLava && (!prev || !prev.onLava)) {
    out.push('🔥 你**脚下是岩浆**！立刻 strafe 或 hop 离开，别站在上面');
  }
  if (s.aheadLava && (!prev || !prev.aheadLava)) {
    out.push('⚠️ 正前方 2 格是**岩浆** —— 往那边走会烧死，换个方向');
  }
  if (s.aheadWater && !s.onWater && (!prev || !prev.aheadWater)) {
    out.push('（正前方 2 格是水 —— 浅水能走，深水会淹；不想下水就换个方向）');
  }

  return out.length ? `\n${out.join('\n')}` : '';
}

export function createSession(opts = {}) {
  const o = { ...SESSION_DEFAULTS, ...opts };
  const params = o.params ?? resolveParams().values;
  const P = params.play;
  const now = typeof o.now === 'function' ? o.now : () => Date.now();

  const { driver, safety, catalog } = o;
  if (!driver) throw new Error('session 需要 driver');
  if (!safety) throw new Error('session 需要 safety');
  if (!catalog) throw new Error('session 需要 catalog');

  /** 几何感知（`scene/scan.js`）。不给 = 没有 `scan` 动作，也不会有【周边】那一行。 */
  const scan = o.scan && typeof o.scan.run === 'function' ? o.scan : null;

  /**
   * ── 本体感觉（proprioception）──────────────────────────────────────────
   *
   * `posProbe: () => Promise<{x,y,z}|null>`，由**旁观者**提供（服务器 RCON 读的）。
   *
   * ## 为什么这不是作弊
   *
   * 纯视觉的约束是「**世界长什么样**只能从像素看」。给的不是那个：
   * 我们只说「你这一步挪了 0.3 格」，不说你在哪、周围有什么、前面是墙还是水。
   * 这是**本体感觉** —— 真人闭着眼也知道自己迈了一步还是撞在门框上。
   * 没有它，AI 的处境是这样的（2026-11-29 实测）：站在一个坑里，
   * 连着 242 秒 walk/hop/strafe，坐标一格没动，而它每一轮都以为"我在走"。
   * 提示词再怎么写都没用 —— 它根本没有"没走动"这个信息。
   *
   * ## 为什么放在 session 而不是 driver
   *
   * driver 只管"按键"，不该知道服务器；而且 driver 的返回结构是协议级的，
   * 往里塞"位移"会污染 `ok/reason/elapsedMs` 那套语义。放在这里只影响**文案**。
   */
  const posProbe = typeof o.posProbe === 'function' ? o.posProbe : null;
  /**
   * 最近一次探到的位姿。**只给雷达用**（八方向查询要知道站在哪、朝哪），
   * 不进提示词、不出这个文件 —— 见 `scene/radar.js` 文件头。
   */
  let lastPose = null;
  async function probePos() {
    if (!posProbe) return null;
    try {
      const p = await posProbe();
      if (!(p && Number.isFinite(p.x) && Number.isFinite(p.z))) return null;
      lastPose = p;
      return p;
    } catch {
      return null;                       // 探不到就当没有，绝不影响动作
    }
  }

  /**
   * 动作**结束后**的那次探测：先让客户端跑完一个 tick。
   *
   * 为什么必须等：`turn` 的驱动只 `sleep(120)`，而朝向是**客户端**改的，
   * 要等它同步到服务端（20 tick/s）RCON 才读得到。完全不等的话，
   * 「转了 90 度」会被读成「0 度」，模型就会再转一次（实测 10 轮 6 次误报）。
   * 70ms ≈ 1.4 个 tick，够同步、又不会被玩家感知成卡顿。
   */
  async function probeAfter() {
    if (!posProbe) return null;
    await new Promise((r) => { setTimeout(r, 70); });
    return probePos();
  }

  /**
   * 会「让身体移动」的动作。只有这几个才检查位移。
   * `scan` 也在里面：它是主动横着挪一格去测深，不报位移的话会被说成"被动挪了"。
   */
  const MOVE_ACTIONS = new Set(['walk', 'strafe', 'hop', 'swim', 'scan']);


  /** 上一轮的身体状态（只用来判断"变了没有"）。 */
  let lastSenses = null;
  /** 上次让地图"走一站"之后又走了多少格（见下面的注释：按累计距离算，不按动作算）。 */
  let walkedSinceTick = 0;

  /**
   * **身体感觉**：憋气 / 悬空 / 受伤 / 饿 / 手里换了东西 / 着火。
   *
   * ## 给什么、不给什么（这条线要守住）
   *
   * | 给（屏幕上本来就有，或身体真能感觉到） | 不给（画面里没有，也推不出来） |
   * |---|---|
   * | 氧气、血量、饥饿 —— **HUD 上就有**，只是不用眯眼数像素 | 坐标数字 |
   * | 受伤、着火 —— 屏幕会红、会冒火 | 附近有谁、有几只怪 |
   * | 手里拿什么 —— 右下角就有 | 地形、方块、矿 |
   * | 脚踩实/悬空 —— 前庭觉 | 朝向的绝对角度 |
   *
   * 换句话说：**把"读像素"变成"读数字"可以，"给画面外的信息"不行。**
   *
   * @param {object|null} s `/probe` 的返回
   * @returns {string} 空串 = 这轮没什么好说的
   */
  /**
   * 身体感觉：把 `/probe` 的结果喂给纯函数 `senseNoteOf`，并记住这一轮的状态。
   * 逻辑本身在模块级（可单测），这里只管"记住上一轮"。
   */
  function senseNote(s) {
    const txt = senseNoteOf(lastSenses, s);
    lastSenses = s ? { ...s } : null;
    return txt;
  }

  /** 把角度归一化到 -180~180（MC 的 yaw 会一直累加，也可能从 -179 跳到 179）。 */
  const wrapDeg = (d) => {
    let x = ((d % 360) + 360) % 360;
    if (x > 180) x -= 360;
    return x;
  };

  /**
   * 把「这一步实际挪了多少」写成一句人话。
   *
   * `turn` / `look` 不移动，但它们**也需要反馈**：模型给了 `deg:90`，
   * 到底转了 90 还是 12 度，它以前一点都不知道（于是同一个朝向能 turn 八次）。
   *
   * @returns {{text:string, meters:number}|null} null = 这次不评论
   */
  function moveNote(p0, p1, actionId) {
    if (!p0 || !p1) return null;
    const h = Math.hypot(p1.x - p0.x, p1.z - p0.z);
    const dy = p1.y - p0.y;
    const meters = Math.round(h * 10) / 10;
    const vert = dy > 0.5 ? `，升高 ${dy.toFixed(1)} 格` : dy < -0.5 ? `，下降 ${Math.abs(dy).toFixed(1)} 格` : '';

    // ── 视角类：报角度，不是距离 ──
    if (actionId === 'turn' || actionId === 'look' || actionId === 'level') {
      const hasRot = Number.isFinite(p0.yaw) && Number.isFinite(p1.yaw);
      const dyaw = hasRot ? Math.round(wrapDeg(p1.yaw - p0.yaw)) : null;
      const dpitch = Number.isFinite(p0.pitch) && Number.isFinite(p1.pitch)
        ? Math.round(p1.pitch - p0.pitch) : null;
      const parts = [];
      if (dyaw !== null && Math.abs(dyaw) >= 5) parts.push(`左右 ${dyaw > 0 ? '+' : ''}${dyaw}°`);
      if (dpitch !== null && Math.abs(dpitch) >= 5) parts.push(`俯仰 ${dpitch > 0 ? '+' : ''}${dpitch}°`);
      if (parts.length) return { text: `（视角转了：${parts.join(' / ')}）`, meters: 0 };
      if (hasRot) {
        return {
          text: `⚠️ 视角**几乎没转**（${dyaw ?? 0}°）—— 这一步白做了，要么度数给大一点，要么换个动作`,
          meters: 0,
        };
      }
      return h >= 1.0 ? { text: `（这一步你被动挪了 ${meters} 格${vert}）`, meters } : null;
    }

    if (!MOVE_ACTIONS.has(actionId)) {
      // attack / use / dig / respawn 这些本来就不该移动；真被推走了（水流、爆炸）就提一句
      return h >= 1.0 || Math.abs(dy) >= 1.0 ? { text: `（这一步你被动挪了 ${meters} 格${vert}）`, meters } : null;
    }
    if (h < 0.15 && Math.abs(dy) < 0.4) {
      return { text: `⚠️ 这一步**几乎没挪动**（${h.toFixed(2)} 格）`, meters };
    }
    return { text: `（实际挪了 ${meters} 格${vert}）`, meters };
  }

  const hub = createHub({
    idleWakeMs: P.idleWakeMs,
    watchdogSec: P.watchdogSec,
    maxConsecutiveWait: P.maxConsecutiveWait,
    maxBlockSec: P.maxBlockSec,
  });

  /**
   * window 的信号**只有两个来源**，都直接进 hub：
   * 待机事件（frame_changed）和 7 秒兜底（timeout）。
   * 动作路的图不走这里（它们由 `endAction` 直接返回给这次调用）。
   */
  const win = createWindow({
    width: o.width,
    height: o.height,
    fps: o.fps,
    maxCells: P.maxCells,
    idleMaxCells: P.idleMaxCells,
    maxBufferFrames: P.maxBufferFrames,
    firstTier: P.firstTier,
    lastTier: P.lastTier,
    idleRingSec: P.idleRingSec,
    idleSnapMs: P.idleSnapMs,
    idleMinFrames: P.idleMinFrames,
    idleWakeMs: P.idleWakeMs,
    idleEventMinGapSec: P.idleEventMinGapSec,
    lagSec: P.lagSec,
    binCost: o.binCost,
    packMode: o.packMode,
    overlay: o.overlay ?? null,
    novelty: o.novelty,
    isBusy: () => pool.busy(),
    onSig: (sig) => {
      stats.signals += 1;
      if (sig.kind === 'frame_changed') {
        hub.emit({ reason: 'frame_changed', sheet: sig.sheet, event: sig.event ?? null });
      } else if (sig.kind === 'timeout') {
        hub.emit({ reason: 'timeout', sheet: sig.sheet });
      }
    },
  });

  const queue = createQueue({
    driver,
    safety,
    params: params.action,
    onResult: (rec) => { if (o.onActionResult) o.onActionResult(rec); },
  });

  const pool = createPool({
    queue,
    driver,
    safety,
    catalog,
    params: params.action,
    sayTimeoutMs: o.sayTimeoutMs,
    scan: o.scan ?? null,
    onStart: ({ id }) => {
      // 首帧必须在驱动收到指令**之前**抓
      win.beginAction(win.last?.t ?? 0);
      stats.actions += 1;
    },
    onEnd: async ({ id, ok, reason }) => {
      /**
       * 先等"动作之后的第一个新帧"（≤ `play.endFrameGraceMs`）。
       * 不等的话短动作（turn 140ms）经常一帧都抓不到，图里只有"做之前" ——
       * 模型看不出做成没有，就会连着做同一个动作（P2 实测 31% 的图是这种）。
       */
      const tBefore = win.last?.t ?? -1;
      await win.waitNextFrame(tBefore, P.endFrameGraceMs ?? 0);
      const t = win.last?.t ?? 0;
      // 这一段就是验收里的"动作结束 → 图 ≤300ms"：出图（装箱 + PNG）的耗时
      const t0 = now();
      const sheet = win.endAction(t, ok ? 'action_done' : 'action_failed');
      stats.endActionMs = now() - t0;
      stats.sheets += sheet ? 1 : 0;
      return sheet;
    },
  });

  const stats = {
    calls: 0,
    actions: 0,
    waits: 0,
    sheets: 0,
    signals: 0,
    blind: 0,
    lastBlind: false,
    lastReason: null,
    lastAt: null,
    lastPlayMs: null,
    endActionMs: null,
  };

  const tOf = () => win.last?.t ?? 0;
  /** say 的动作窗口开着的时候，别的动作一律 busy（窗口只能有一个）。 */
  let windowOpen = false;

  /** 统一的返回形状（§4）。`image` 由 serve 层补成 `imagePath`。 */
  function reply(reason, {
    sheet = null, text = '', action = null, running = null, userText = null,
    waitedMs = 0, extra = null, radar = true,
  } = {}) {
    stats.lastReason = reason;
    stats.lastAt = now();
    const hasImage = !!(sheet && sheet.png);
    const shouldHaveImage = !IMAGE_FREE.has(reason);
    stats.lastBlind = shouldHaveImage && !hasImage;
    if (stats.lastBlind) stats.blind += 1;
    /**
     * 【周边】—— 每轮都带一行"你自己之前看到的"。
     *
     * 地图在 `scene/radar.js` 里，这里只负责把它接进提示词。三个刻意的选择：
     * 1. **只给方向不给坐标**（给了坐标，纯视觉就不是"看"了）；
     * 2. **地图空就一个字都不说**（别拿 8 个问号刷屏）；
     * 3. `scan` 自己的回复不带（它的正文里已经有完整的八方向报告）。
     */
    const radarLine = radar && scan?.radar && lastPose
      ? (() => { try { return scan.radar.line(lastPose); } catch { return ''; } })()
      : '';
    return {
      reason,
      text: text + (hasImage ? '' : (text ? '' : NO_IMAGE_NOTE)) + (radarLine ? `\n${radarLine}` : ''),
      image: null,
      sheet: hasImage ? sheet : null,
      meta: {
        waitedMs,
        dropped: hub.state().dropped,
        action: action ?? null,
        running: running ?? pool.running(),
        userText: userText ?? null,
        radar: radarLine || null,
        sheet: hasImage
          ? { cells: sheet.cells.length, t0: sheet.t0, t1: sheet.t1, picks: sheet.frames }
          : null,
        ...(extra ?? {}),
      },
    };
  }

  // ── wait ────────────────────────────────────────────────

  async function doWait(budgetMs, startedAt) {
    const mode = hub.guardWait();
    if (mode === 'limited') {
      return reply('wait_limited', {
        text: '你已经连着等了很多次。必须做一个动作 —— 任何动作都行，不用完美。',
        waitedMs: now() - startedAt,
      });
    }
    if (mode === 'must_act') {
      return reply('must_act', {
        sheet: win.now(),
        text: '连续等了两次。这张是现在的画面 —— 现在必须选一个动作，不许再 wait。',
        waitedMs: now() - startedAt,
      });
    }

    const cap = Math.min(
      Number.isFinite(budgetMs) ? budgetMs : P.idleWakeMs,
      P.maxBlockSec * 1000,
    );
    stats.waits += 1;
    const { evt } = await hub.waitIdle(cap);
    const waitedMs = now() - startedAt;

    if (evt.reason === 'user_text') {
      return reply('user_text', {
        sheet: win.now(),
        text: `玩家说：「${evt.text ?? ''}」—— 这是现在的画面。`,
        userText: evt.text ?? null,
        waitedMs,
      });
    }
    if (evt.reason === 'stopped') {
      return reply('stopped', { text: '停下了。可以接新动作。', waitedMs });
    }
    if (evt.sheet) {
      const n = evt.sheet.cells?.length ?? 0;
      const head = evt.reason === 'frame_changed'
        ? `画面动了（${n} 格：之前 → 中途 → 现在）。`
        : evt.reason === 'timeout'
          ? `7 秒没动静，这是现在。`
          : `轮到你了。`;
      return reply(evt.reason, {
        sheet: evt.sheet,
        text: `${head}你现在必须调用 play_now：wait 继续等，或选一个动作。`,
        waitedMs,
      });
    }
    // 预算到点但没有任何事件（客户端没帧？）—— 有帧就补一张"现在"
    const sheet = win.hasFrame ? win.idleTimeout(tOf()) : null;
    return reply(evt.reason === 'timeout' ? 'timeout' : evt.reason, {
      sheet,
      text: '这段时间没有新画面。你现在必须调用 play_now：wait 继续等，或选一个动作。',
      waitedMs,
    });
  }

  // ── 动作 ────────────────────────────────────────────────

  /** 校验：动作必须来自 `catalog.visibleActions() ∩ driver.list()`，参数由 validate 夹。 */
  function checkAction(action, args) {
    let supports = null;
    try { supports = typeof driver.list === 'function' ? driver.list() : null; } catch { supports = []; }
    /**
     * `scan` **不在 driver 里**（它由动作池自己执行，驱动那边没有这个动作），
     * 但**这套系统能跑它**。这里校验的是"现在能不能执行"，不是"driver 认不认识" ——
     * 不加这一句的后果：模型选了 scan，校验层回一句 `unsupported`，
     * 而提示词里明明列着它（实测就是这么被挡下来的）。
     */
    if (Array.isArray(supports) && scan) supports = [...supports, 'scan'];
    const v = validateDecision({ action, args }, { catalog, supports: Array.isArray(supports) ? supports : null });
    if (!v.ok) {
      return { ok: false, reason: 'bad_action', detail: `${v.reason}${v.detail ? `：${v.detail}` : ''}` };
    }
    return v;
  }

  async function doAction(action, args, budgetMs, startedAt) {
    const v = checkAction(action, args);
    if (!v.ok) {
      const def = catalog.get?.(action);
      const visible = catalog.ids ? catalog.ids().join('/') : '';
      return reply('bad_action', {
        text: `动作「${action}」不能用（${v.detail}）。只能从这些里选：${visible}。`,
        waitedMs: now() - startedAt,
        extra: { visible, hadDef: !!def },
      });
    }
    if (pool.busy() || windowOpen) {
      pool.markBusyReject();          // 计数记在 pool 上（§14.5 的 status 要这个数）
      stats.lastReason = 'busy';
      return reply('busy', {
        text: '上一个动作还在跑。现在只能说 say 或 stop —— 它的结果会自己推给你。',
        waitedMs: now() - startedAt,
      });
    }

    hub.noteActed();                 // 真做事了 → 连续 wait 计数清零
    const def = catalog.get(v.actionId);
    const budget = Math.min(
      Number.isFinite(budgetMs) ? budgetMs : (Number(def?.timeoutMs) || 20000) + P.budgetActionPadMs,
      P.maxBlockSec * 1000,
    );

    // 45 秒中途开箱：动作还在跑，但先给一张图（早退 action_mid）
    const midMs = Math.max(0, Number(params.action?.midFlushSec ?? 45) * 1000);
    let midTimer = null;
    if (midMs > 0 && budget > midMs) {
      midTimer = setTimeout(() => {
        try {
          const sheet = win.midAction(tOf());
          hub.emit({ reason: 'action_mid', sheet });
        } catch { /* 中途开箱失败不该影响动作 */ }
      }, midMs);
      if (midTimer.unref) midTimer.unref();
    }

    const actionPromise = pool.submit(v.actionId, v.args);
    /**
     * 「本体感觉」：动作**开始前**先记一下自己在哪（只用于算位移）。
     *
     * 必须在 submit 之前探 —— 之后动作已经在跑了，位置可能已经变了一半。
     * 探不到（没有旁观者）就退化成老行为，一个字都不多说。
     */
    const posBefore = await probePos();
    const { evt, earlyExit } = await hub.waitAction({ actionPromise, budgetMs: budget });
    if (midTimer) clearTimeout(midTimer);

    const waitedMs = now() - startedAt;

    if (!earlyExit) {
      const r = evt.action ?? {};
      const ok = r.ok === true;
      const sheet = r.sheet ?? (win.hasFrame ? win.now() : null);
      const why = ok ? '' : `（${r.reason ?? 'failed'}${r.detail ? `：${r.detail}` : ''}）`;
      /**
       * dry-run 要在**返回文案里**说清楚，不能只在日志里。
       * 否则模型和人都以为"它真的动了"，而画面一点没变（因为它压根没按）。
       */
      const sim = r.simulated === true || r.dryRun === true ? '（dry-run，没有真的按键）' : '';
      /**
       * 动作**结束后**的那次探针同时喂两件事：
       * 1. `moveNote` —— 你挪了几格 / 转了几度（本体感觉）
       * 2. `senseNote` —— 憋气、受伤、饿、手里换了什么（身体感觉）
       * 一次往返，别查两遍。
       */
      const after = await probeAfter();
      const mv = moveNote(posBefore, after, v.actionId);
      const moved = mv?.text ?? '';
      const sensed = senseNote(after);
      /**
       * **走远了旧点就该过期** —— 但**按累计距离算，不是每个动作都算一站**。
       *
       * 踩过的坑（2026-11-29 真机）：原来写成"每 2 格 → tick(1)"，于是**每一次 walk
       * 都让整张图掉一档精度**。τ=2 意味着两三次走动就全忘光，而 `scan` 每 5 轮才来一次 ——
       * 结果是"每轮那一行【周边】经常是空的"，模型根本收不到空间感。
       *
       * 现在的口径：**累计走 4 格 = 1 站**，一次动作最多 2 站。
       * 这样"走 8 格才忘干净"，和 16 格的记忆半径才配得上。
       */
      if (scan?.radar && mv && mv.meters > 0) {
        walkedSinceTick += mv.meters;
        const stations = Math.min(2, Math.floor(walkedSinceTick / 4));
        if (stations > 0) {
          walkedSinceTick -= stations * 4;
          try { scan.radar.tick(stations); } catch { /* 遗忘失败不影响动作 */ }
        }
      }
      /**
       * `scan` 的正文是它自己算出来的八方向报告，跟别的动作不是一种东西：
       * 别的动作要提示"ok 不代表做成了，自己看图判断"，scan 不用 —— 它的结论就是数字。
       */
      if (r.scan) {
        return reply(ok ? 'action_done' : 'action_failed', {
          sheet,
          text: (ok
            ? `动作「scan」扫好了：${r.scan.detail}。这是现在的画面。\n${r.scan.text ?? ''}`
            : `动作「scan」没扫成：${r.scan.detail ?? r.reason ?? '失败'}。`) + sensed,
          action: { id: 'scan', ok, reason: r.reason ?? null, elapsedMs: r.elapsedMs ?? null },
          waitedMs,
          radar: false,
          extra: { moved: mv?.meters ?? null, senses: sensed ? sensed.trim() : null },
        });
      }
      return reply(ok ? 'action_done' : 'action_failed', {
        sheet,
        text: `动作「${v.actionId}」${ok ? '结束' : '没做成'}${why}${sim}${moved}。这是做完之后的画面 —— `
          + (moved.includes('没挪')
            ? '挡住你的是**具体的方块**，不是"距离不够"。换个方向或换个高度再来，不要再用同样的动作撞同一面墙。'
            : '⚠️ ok 不代表做成了（开环），必须自己看这张图判断：要做的那个变化发生了吗？没发生就换个做法。')
          + sensed,
        action: { id: v.actionId, ok, reason: r.reason ?? null, elapsedMs: r.elapsedMs ?? null },
        waitedMs,
        /**
         * 两个都进 `tool.jsonl`。
         *
         * 排查时最常问的一句是「到底是它从画面看出来的，还是我们喂给它的」——
         * 有这两个字段就能直接分辨（`senses` 有内容 = 数字通道说了话）。
         */
        extra: { moved: mv?.meters ?? null, senses: sensed ? sensed.trim() : null },
      });
    }

    // 早退：动作还在跑，先说一句，完成时会推一条 action_done
    if (evt.reason === 'user_text') {
      return reply('user_text', {
        sheet: win.now(),
        text: `玩家说：「${evt.text ?? ''}」。动作「${v.actionId}」还在跑 —— 你现在只能说 say 或 stop。`,
        userText: evt.text ?? null,
        running: pool.running(),
        waitedMs,
      });
    }
    if (evt.reason === 'stopped') {
      return reply('stopped', {
        text: '停下了，队列已清空。可以接新动作。',
        running: null,
        waitedMs,
      });
    }
    const sheet = evt.sheet ?? win.midAction(tOf());
    return reply('action_mid', {
      sheet,
      text: `动作「${v.actionId}」已经跑了 ${Math.round((pool.running()?.elapsedMs ?? waitedMs) / 1000)} 秒还没完。`
        + '这是中途的画面 —— 看它有没有卡住。你现在只能说 say 或 stop（做完了会推给你）。',
      running: pool.running(),
      waitedMs,
    });
  }

  // ── 入口 ────────────────────────────────────────────────

  /**
   * @param {{action:string, args?:object, budgetMs?:number}} req
   */
  async function play(req = {}) {
    stats.calls += 1;
    hub.noteToolCall();
    const startedAt = now();
    const action = String(req?.action ?? '').trim();
    const args = (req?.args && typeof req.args === 'object' && !Array.isArray(req.args)) ? req.args : {};
    const budgetMs = Number(req?.budgetMs);

    try {
      // ① stop：清空队列 → 取消待推送 → 放掉正在阻塞的 wait
      if (action === 'stop') {
        const r = await pool.stop();
        hub.cancelPending();
        hub.cancelWait('stopped');
        hub.noteActed();
        return reply('stopped', {
          text: `停下了：队列已清空（取消 ${r.cancelled ?? 0} 个），现在可以接新动作。`,
          action: { id: 'stop', ok: true, reason: null, elapsedMs: r.elapsedMs ?? 0 },
          waitedMs: now() - startedAt,
        });
      }

      /**
       * ② say：**和运动一个层级**（2026-11-29 用户拍板改的）。
       *
       * 原来按方案 §3.5 是"永远不出图"。结果：说完这一轮没有图 → 下一轮模型看到的
       * 还是上一张旧图 → 做同一个判断 → 说同一句话 → **每 4 秒刷一条**，
       * 85 秒刷了 20 条"你好！看到你了"。
       *
       * 光加限流是治标。根子是"它说完看不见自己说了"。所以现在 say 也开一次动作窗口：
       * 抓"说之前" → 发话 → 等下一个新帧（游戏里会多一行聊天）→ 出图。
       * 模型下一轮看到的是**说完之后的画面**（含它自己那句话），自然就不会重复了。
       *
       * 仍然**不消费 pendingActionDone**（留给下一次），但要消费 pendingUser。
       * 如果此刻正在跑动作（窗口已被占），就退化成只给一张"现在"（`now()`），
       * 不能去动别人已经开着的窗口。
       */
      if (action === 'say') {
        const free = !pool.busy() && !windowOpen;
        let sheet = null;
        let saidRes = null;
        if (free) {
          windowOpen = true;
          const tBefore = win.last?.t ?? -1;
          try {
            win.beginAction(win.last?.t ?? 0);
            saidRes = await pool.say(args.text);
            await win.waitNextFrame(tBefore, P.endFrameGraceMs ?? 0);
            sheet = win.endAction(win.last?.t ?? 0, 'said');
          } catch { sheet = null; } finally { windowOpen = false; }
          if (sheet) stats.sheets += 1;
        } else {
          saidRes = await pool.say(args.text);
          sheet = win.hasFrame ? win.now() : null;
        }
        const r = saidRes ?? { ok: false, reason: 'error', elapsedMs: 0 };
        hub.noteActed();
        const user = hub.takeUser();
        return reply(r.ok ? 'said' : 'error', {
          sheet,
          text: r.ok
            ? `说了：「${String(args.text ?? '').slice(0, 60)}」。这是说完之后的画面 —— `
              + '如果玩家接话，他会出现在聊天框里。'
            : `说不出来（${r.detail ?? r.reason}）`,
          action: { id: 'say', ok: r.ok, reason: r.reason ?? null, elapsedMs: r.elapsedMs ?? 0 },
          userText: user?.text ?? null,
          waitedMs: now() - startedAt,
        });
      }

      // ③ 有动作结果待取：先返回它 —— 一个动作必须对应一张图，不许跳过
      const done = hub.takeActionDone();
      if (done) {
        const r = done.action ?? {};
        return reply(done.reason, {
          sheet: done.sheet ?? null,
          text: `（你刚才早退的那个动作）「${r.id ?? '?'}」${done.reason === 'action_done' ? '结束了' : '没做成'}。`
            + '这是做完之后的画面，先判断做成了没有。',
          action: { id: r.id ?? null, ok: done.reason === 'action_done', reason: r.reason ?? null, elapsedMs: r.elapsedMs ?? null },
          waitedMs: now() - startedAt,
        });
      }

      // ④ 有玩家的话：**不执行**请求的动作，先回它（say/stop 除外，上面已经处理过）
      const user = hub.takeUser();
      if (user) {
        return reply('user_text', {
          sheet: win.now(),
          text: `玩家说：「${user.text ?? ''}」—— 这是现在的画面。（你刚才请求的「${action}」没有执行。）`,
          userText: user.text ?? null,
          waitedMs: now() - startedAt,
        });
      }

      // ⑤ wait：只是阻塞，永远不发给 driver
      if (action === 'wait') return await doWait(budgetMs, startedAt);

      // ⑥ 动作
      if (!action) {
        return reply('bad_action', { text: '没有 action。要么 wait，要么选一个动作。', waitedMs: now() - startedAt });
      }
      return await doAction(action, args, budgetMs, startedAt);
    } catch (e) {
      return reply('error', {
        text: `内部错误：${e?.message ?? String(e)}`,
        waitedMs: now() - startedAt,
      });
    }
  }

  function status() {
    const w = win.stats();
    return {
      frames: w.frames,
      idleFrames: w.idleFrames,
      actionFrames: w.actionFrames,
      sheets: w.sheets,
      calls: stats.calls,
      actions: stats.actions,
      waits: stats.waits,
      signals: stats.signals,
      blind: stats.blind,
      lastBlind: stats.lastBlind,
      lastReason: stats.lastReason,
      lastAt: stats.lastAt,
      endActionMs: stats.endActionMs,
      dropped: hub.state().dropped,
      pool: { busy: pool.busy(), running: pool.running(), ...pool.stats() },
      hub: hub.state(),
      window: w,
      queue: queue.stats(),
    };
  }

  return {
    hub,
    win,
    pool,
    queue,
    driver,
    /** 采集源往里喂帧：`{t, wall, buf}`（buf 会被拷一份）。 */
    feed: (f) => win.push(f),
    play,
    status,
    get busy() { return pool.busy(); },
    async dispose() {
      try { await pool.stop(); } catch { /* ignore */ }
      try { driver.dispose?.(); } catch { /* ignore */ }
    },
  };
}
