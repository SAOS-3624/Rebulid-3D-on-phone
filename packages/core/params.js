/**
 * params.js — **唯一一份可调参数表。** 名字里带单位，值只写数字。
 *
 * ## 两条规矩（破了就会回到"改一个参数全线崩"）
 *
 * 1. **名字里必须有单位**：`lagSec` / `confirmMs` / `coverageSec`。
 *    叫 `lagFrames` 的参数在 12fps 和 30fps 下表达的是两件事，等于埋雷。
 *    唯一的例外是**真正的个数**（`maxFrames`、`capacity`、`minCells`），那才用裸名。
 * 2. **校验在入口做一次**：`resolveParams()` 越界的值会夹回去并记 warning，
 *    不让一个手滑的 0 变成"永远不触发"这种沉默故障。
 *
 * ## 怎么加一个新参数
 *
 * 在 `PARAMS` 里加一行（unit / def / min / max / doc / group），然后
 * `resolveParams()` 自动认、CLI 的 `--set` 自动认、`--print-params` 自动列出来、文档自动生成。
 * **不要再在模块里写魔法数字。**
 */

const P = (group, unit, def, min, max, doc) => ({ group, unit, def, min, max, doc });

/** 单位：`fps` / `s` / `ms` / `pct`（0–1） / `count` / `px` / `ratio` / `raw`。 */
export const PARAMS = Object.freeze({
  // ── 采集与整体 ────────────────────────────────────────────────
  'capture.fps': P('capture', 'fps', 12, 1, 60, '采集帧率。改它会重算所有按帧计的派生量，不用重启。'),

  // ── 像素门（novelty）──────────────────────────────────────────
  'gate.lagSec': P('gate', 's', 2, 0.2, 10, '和多少秒前的帧比。"这一帧新不新"的时间尺度。'),
  'gate.tau': P('gate', 'raw', 18, 1, 80, '逐格差分阈值（HSV 平均绝对差 0–255）。调高=更钝。'),
  'gate.globalMotionPct': P('gate', 'pct', 0.55, 0.2, 0.95, '变化格占比超过它=镜头在动，不出事件。'),
  'gate.minCells': P('gate', 'count', 3, 1, 50, '块的最小格数（64×36 网格里的一格）。'),
  'gate.maxCells': P('gate', 'count', 90, 5, 500, '块的最大格数。太大就是场景切换。'),
  'gate.confirmMs': P('gate', 'ms', 250, 0, 2000, '同一位置连续出现多久才算"出现"。'),
  'gate.trackTtlSec': P('gate', 's', 30, 1, 120,
    '记忆长度：一个东西多久没再出现就算"走了"。'
    + '它替代了原来的"同位置 4 秒冷却"—— 冷却压得住"同一个位置"，压不住"同一个东西在走"'
    + '（实测：一头牛走过 40 秒，旧口径报 6 次）。'),
  'gate.trackRearmSec': P('gate', 's', 8, 0, 120,
    '报过的 track 至少隔这么久才允许再报（重新武装）。太快=追着一个东西反复叫，太慢=吞掉后来的真事件。'),
  'gate.trackRearmK': P('gate', 'ratio', 1.6, 1, 6,
    '重新武装的响度条件：这次强度要超过该 track 平时电平的多少倍。只按时间放开会漏掉"同一位置来了新东西"。'),
  'gate.trackMergeCells': P('gate', 'count', 16, 0, 40,
    '合并半径（格）：两条轨迹挨得比这更近就并成一条。0=关。必须明显大于关联半径'
    + '—— 关联负责"分清"，合并负责"归堆"；一个事件第一帧会同时冒出好几块，没有旧轨迹可并。'),
  'gate.trackGateCells': P('gate', 'count', 6, 2, 20,
    '跟踪关联半径（格）：下一帧离预测位置超过这么远，就当另一个东西。跑得快的块半径会自动放大。'),
  'gate.maxBlobs': P('gate', 'count', 6, 1, 32, '一帧最多同时跟几个候选块。'),
  'gate.maxBoxWidthPct': P('gate', 'pct', 0.6, 0.1, 1, '块的外接框超过画面这个宽度就丢掉。'),
  'gate.lightNormPct': P('gate', 'pct', 1, 0, 1,
    '整帧亮度归一化的强度。1=把全局明暗漂移扣掉（日落不再连报），0=不处理。'
    + '只扣"整帧均值"，局部对比度原样保留，所以真有东西出现照样看得见。'),
  'gate.noiseZ': P('gate', 'raw', 3, 0, 20,
    '每格自适应噪声地板的倍数：阈值 = tau + noiseZ × 该格自己的噪声水平。0=关掉自适应。'),
  'gate.noiseAlpha': P('gate', 'ratio', 0.02, 0.001, 1,
    '噪声地板的学习率。越小越"记仇"，但适应新场景也越慢。'),
  'gate.hueSatPow': P('gate', 'raw', 2, 0, 2,
    '色相项的饱和度权重指数：0=三通道等权（老口径），1=×S，2=×S²。'
    + '低饱和处色相是噪声（实测灰墙上明度动 1.5、色相翻 200），乘 S² 后自动消失。'),

  'gate.darkFadeV': P('gate', 'raw', 24, 0, 128,
    '明度衰减：低于这个 V（0–255）的格子，差分按 max(V)/它 的比例缩小。0=关。'
    + '为什么需要：V≈2 的近黑像素上 S 可以是 255（S 在 V 很小时不稳定），'
    + 'dS 一项就能超过 tau —— 实测 field 的 27 次报警里有 9 次是夜空顶部的纯黑像素。'),

  // ── 速率预算（每场景自适应门限）──────────────────────────────
  'gate.rateBudgetPerHour': P('gate', 'count', 0, 0, 240,
    '每小时最多吵几次。0=关（用固定的 tau 判决）。>0 时按**本场景最近几分钟的分数分布**'
    + '自动定门限，把报警率钉在这个预算上 —— 换场景/换游戏不用再手调 tau。'),
  'gate.rateWindowSec': P('gate', 's', 600, 60, 3600,
    '速率预算统计窗口。太短会追着一次爆发跑，太长换场景后适应慢。'),
  'gate.rateWarmupSec': P('gate', 's', 180, 0, 1800,
    '开机/换场景后热身多久才启用速率预算。热身期用固定 tau，别拿空直方图定门限。'),
  'gate.rateMinCandFrac': P('gate', 'ratio', 0.01, 0.001, 0.5,
    '「有候选的帧」占比下限，防止除零。安静场景里候选极稀疏时，用它兜住概率换算。'),

  // ── 唤醒/取帧 ────────────────────────────────────────────────
  'wake.cutAbs': P('wake', 'raw', 12, 0, 200, '进候选池的变化分门槛。调低=留更多帧=更贵。'),
  'wake.coverageSec': P('wake', 's', 2, 0, 30, '每隔多久强制收一帧（保证过程有覆盖）。0=关。'),
  'wake.snapSec': P('wake', 's', 0.25, 0.05, 2, '最近快照的间隔，用来当"末帧"。'),
  'wake.lookbackSec': P('wake', 's', 0.6, 0.2, 5, '待机出图时往回看多久。'),
  'wake.maxCandidates': P('wake', 'count', 27, 3, 200, '候选帧池上限。超了淘汰低分的。'),
  'wake.maxFrames': P('wake', 'count', 16, 2, 16, '一张图最多几帧。实际帧数按密度自适应，这只是上限。'),
  'wake.longEdgePx': P('wake', 'px', 1066, 320, 2048, '出图长边像素。'),

  // ── 动作窗口 ─────────────────────────────────────────────────
  'action.midFlushSec': P('action', 's', 45, 0, 600, '动作超过这么久就中途先出一张。0=不中途开箱。'),  'action.minSec': P('action', 's', 3, 0, 60, '短于这个时长的动作不单独出图（还要配合 minFrames）。'),
  'action.minFrames': P('action', 'count', 3, 0, 30, '帧数小于它也不单独出图。和 minSec 是"与"关系。'),

  // ── 动作执行（P0：catalog / queue / safety）──────────────────
  'action.retryMax': P('action', 'count', 2, 0, 5,
    '一个动作失败（不是超时）最多再试几次。超时不重试 —— 超时说明这条路走不通，直接走降级。'),
  'action.retryBackoffMs': P('action', 'ms', 150, 0, 5000,
    '重试间隔（第 n 次退避 n 倍）。0=立刻重试。'),
  'action.cancelGraceMs': P('action', 'ms', 500, 50, 5000,
    'cancel/超时后等 driver 真正停下的宽限期。超过它还没停 = driver 不听话，队列关闭（不许在动的 driver 上接着发动作）。'),
  'action.injectMinGapMs': P('action', 'ms', 100, 0, 5000,
    '两次真实注入之间的最小间隔。100ms = 每秒最多 10 次（文档 §5 的速率闸）。dry-run 不受限。'),
  'action.injectMaxPerSec': P('action', 'count', 10, 1, 60,
    '每秒真实注入次数上限。和 injectMinGapMs 是两道独立的闸，谁先撞上按谁等。'),
  'action.queueMaxDepth': P('action', 'count', 16, 1, 256,
    '队列最多积压多少个（含正在跑的那个）。满了直接拒绝，不静默丢也不无限涨。'),
  'action.pickBigStrength': P('action', 'raw', 200, 0, 2000,
    '事件强度超过它就算"动静大"，P0 的确定性选择器改发 stop（先停手再看）。'),
  'action.pickDedupeSec': P('action', 's', 8, 0, 120,
    '同一个 trackId 这么多秒内只处理一次。0=不去重（同一头牛走过会连报）。'),

  // ── 真实注入（P1 keyboard driver）────────────────────────────
  'action.focusPollMs': P('action', 'ms', 50, 20, 500,
    '注入期间多久查一次前台窗口。切走就立刻松键+取消。50ms 够用；再小只是白烧 CPU。'),
  'action.injectGapMs': P('action', 'ms', 8, 0, 100,
    '一次按键/点击里 down→up 之间、以及连击之间的间隔。游戏要 8~16ms，记事本 0 也行。'),
  'action.typeChunkChars': P('action', 'count', 16, 1, 200,
    '打字切块大小：一次 SendInput 灌几个字。块越小 cancel 越灵敏，越大越快。'),
  'action.typeChunkGapMs': P('action', 'ms', 8, 0, 100,
    '打字块之间的间隔。0=一口气打完（游戏里可能掉字）。'),
  'action.typeCharSpinMs': P('action', 'ms', 8, 0, 30,
    '每个字之间强制等多久。0=全速（实测 Win11 记事本会吞掉大半），4ms 仍会丢/乱序，8ms 才 100%；'
    + '200 字也就多等 1.6 秒。'),

  // ── 大脑（P3：模型只负责"选哪个动作"）────────────────────────
  'action.brainMaxInFlight': P('action', 'count', 1, 1, 4,
    '同时允许几个模型调用在飞。1 = 上一个没回来之前不接新事件（宁可少动一次，也别让延迟堆成雪崩）。'),
  'action.brainTimeoutMs': P('action', 'ms', 4000, 500, 30000,
    '模型多久没回就算失败，直接走确定性兜底（pick）。陪玩场景超过 4 秒再动已经没意义了。'),
  'action.brainHistory': P('action', 'count', 3, 0, 20,
    '给模型看最近几条事件。太多会稀释当前这条；3 条足够表达"同一件事又来了"。'),
  'action.brainChainMaxPerMin': P('action', 'count', 12, 0, 120,
    '一分钟最多让模型决策几次。AI 做完动作 → 出图 → 又进 AI，是能自己喂自己的；'
    + '12 次/分钟 = 平均 5 秒一轮，够用也踩不住油门。0 = 不限（只在测循环时用）。'),

  // ── 惊讶度（AR(1) 基线）──────────────────────────────────────
  'surprise.warmupSec': P('surprise', 's', 3.3, 0, 60, '热身多久才开始出结论。'),
  'surprise.windowSec': P('surprise', 's', 20, 2, 300, '算 median/MAD 的窗口长度。'),
  'surprise.alpha': P('surprise', 'ratio', 0.05, 0.001, 1, '均值/方差更新率。越小越"记仇"。'),
  'surprise.eta': P('surprise', 'ratio', 0.01, 0.0001, 1, 'AR(1) 系数 ρ 的学习率。'),
  'surprise.minErr': P('surprise', 'raw', 0.05, 0, 10, '绝对下限：白化误差低于它就当没变化。'),
  'surprise.freezeZ': P('surprise', 'raw', 4, 1, 100, '超过它就算"惊讶"，学习率降到 15%（习惯化）。'),

  // ── 排版 ─────────────────────────────────────────────────────
  'sheet.cellAspect': P('sheet', 'ratio', 1.6, 0.5, 3, '单格宽高比（16:9 的源用 1.6）。'),  'sheet.maxPerRow': P('sheet', 'count', 4, 1, 8, '中间帧一行最多几个。'),
  'sheet.gutterPct': P('sheet', 'pct', 0.006, 0, 0.05, '格子间距（占画布宽度的比例）。'),
  'sheet.minCellWidthPct': P('sheet', 'pct', 0.17, 0, 0.5, '中间帧宽度下限，防止被挤成竖条。'),

  // ── 回合（play-now 重构 v3 的阻塞接口，方案 §9）────────────────
  'play.idleWakeMs': P('play', 'ms', 7000, 500, 60000,
    '待机兜底唤醒：没动静这么久就出一张"现在"，也是待机阻塞宽度。'),
  'play.budgetActionPadMs': P('play', 'ms', 2000, 0, 30000,
    '动作阻塞 = 动作超时 + 这个（留出出图/网络的时间）。'),
  'play.maxBlockSec': P('play', 's', 45, 1, 300,
    '单次工具调用阻塞硬上限。超过它就是 bug（宿主可能掐工具）。'),
  'play.maxCells': P('play', 'count', 16, 1, 16, '动作图最多几格。'),
  'play.idleMaxCells': P('play', 'count', 6, 1, 16, '待机图最多几格（省 token）。'),
  'play.firstTier': P('play', 'count', 2, 1, 8, '动作首帧固定档位（1 最大）。'),
  'play.lastTier': P('play', 'count', 2, 1, 8, '末帧固定档位（两条路都强制）。'),
  'play.maxBufferFrames': P('play', 'count', 64, 8, 512,
    'manual 模式下 pipeline 的帧缓冲上限（超了丢最低分）。'),
  'play.idleMinFrames': P('play', 'count', 2, 1, 8,
    '待机**事件**图最少帧数；7 秒兜底图例外（允许 1 帧）。'),
  'play.idleRingSec': P('play', 's', 5, 1, 30, '待机环形缓冲时长。'),
  'play.idleSnapMs': P('play', 'ms', 250, 50, 2000, '环形缓冲采样间隔。'),
  'play.idleEventMinGapSec': P('play', 's', 5, 0, 60,
    '待机出图最小间隔（对齐 §11.8 的每分钟 6~12 次决策，也是 P0 验收"30 秒 ≤6 张"）。'),
  'play.lagSec': P('play', 's', 2, 0.2, 10, '待机"变化前"那张往前看多久。'),
  'play.watchdogSec': P('play', 's', 15, 3, 300, '多久没调工具就推醒（插件模式用）。'),
  'play.chatPollMs': P('play', 'ms', 500, 100, 5000, 'chat.jsonl 轮询间隔。'),
  'play.maxConsecutiveWait': P('play', 'count', 2, 1, 10,
    '连续 wait 上限：到第 N+1 次返回 must_act，再下一次 wait_limited。'),
  'play.cutAbs': P('play', 'raw', 12, 0, 200, '操作时的切点门槛（see-now 默认）。'),
  'play.endFrameGraceMs': P('play', 'ms', 150, 0, 2000,
    '动作结束后等"动作之后的第一个新帧"最多这么久，再出图。'
    + '0 = 不等。'
    + '为什么要等：turn 只有 140ms，而抓帧 9.5fps(105ms) —— 不等的话 31% 的图只有"做之前"那一张，'
    + '模型看不出自己有没有做成，就会连着 turn 五次。'),
});

const GROUP = (k) => k.split('.')[0];
const TAIL = (k) => k.slice(k.indexOf('.') + 1);

function clampTo(spec, v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return spec.def;
  return Math.max(spec.min, Math.min(spec.max, n));
}

/**
 * 把 overrides（扁平 key → 值）解析成按组嵌套、已校验的参数对象。
 *
 * @param {Record<string, number>} [overrides]
 * @returns {{values:object, warnings:string[]}}
 */
export function resolveParams(overrides = {}) {
  const warnings = [];
  const flat = {};
  for (const [k, spec] of Object.entries(PARAMS)) flat[k] = spec.def;

  for (const [k, v] of Object.entries(overrides ?? {})) {
    if (!(k in PARAMS)) {
      // 不抛：旧配置里可能有已删掉的键，抛了等于让整个插件起不来
      warnings.push(`未知参数 ${k}（已忽略）`);
      continue;
    }
    const spec = PARAMS[k];
    const n = Number(v);
    if (!Number.isFinite(n)) {
      warnings.push(`${k} 不是数字（收到 ${JSON.stringify(v)}），用默认 ${spec.def}`);
      continue;
    }
    const c = clampTo(spec, n);
    if (c !== n) warnings.push(`${k}=${n} 越界 [${spec.min}, ${spec.max}]，已夹到 ${c}`);
    flat[k] = c;
  }

  const values = {};
  for (const [k, v] of Object.entries(flat)) {
    const g = GROUP(k);
    values[g] ??= {};
    values[g][TAIL(k)] = v;
  }
  return { values, warnings, flat };
}

/** 单个参数校验，给 UI / CLI 用。 */
export function validateParam(key, value) {
  const spec = PARAMS[key];
  if (!spec) return { ok: false, reason: 'unknown', spec: null };
  const n = Number(value);
  if (!Number.isFinite(n)) return { ok: false, reason: 'not-a-number', spec };
  const v = clampTo(spec, n);
  return { ok: v === n, value: v, spec, reason: v === n ? null : 'clamped' };
}

/** 给 `--print-params` / 文档用的一行行说明。 */
export function describeParams() {
  return Object.entries(PARAMS).map(([key, s]) => ({
    key,
    unit: s.unit,
    def: s.def,
    min: s.min,
    max: s.max,
    doc: s.doc,
  }));
}

/**
 * 解析 `--set gate.tau=20 --set action.midFlushSec=30` 这种写法。
 * 也接受 `--set a=1,b=2`。
 */
export function parseAssignments(list = []) {
  const out = {};
  for (const raw of list) {
    for (const piece of String(raw).split(',')) {
      const s = piece.trim();
      if (!s) continue;
      const i = s.indexOf('=');
      if (i < 0) throw new Error(`--set 要 key=value，收到 ${JSON.stringify(s)}`);
      const k = s.slice(0, i).trim();
      const v = Number(s.slice(i + 1));
      if (!Number.isFinite(v)) throw new Error(`--set ${k} 的值不是数字`);
      out[k] = v;
    }
  }
  return out;
}

/** 两组参数之间的差异，给"这次改了什么"用。 */
export function diffParams(a, b) {
  const out = {};
  for (const k of Object.keys(PARAMS)) {
    const av = a?.flat?.[k];
    const bv = b?.flat?.[k];
    if (av !== bv) out[k] = { from: av, to: bv };
  }
  return out;
}
