/**
 * brain/prompt.js — 拼给模型的东西：**一张图 + 几十个字**。
 *
 * 图不是可选项：不看图它不知道自己在哪、周围有什么，"决策"就只是照着几个数字瞎猜。
 * 文字只补模型从图上看不出来的：时间轴、变化面积、强度、方位、track 编号。
 *
 * 成本口径（实测 deepseek-flash）：一张 292KB 的 9 格图 ≈ 660 input token，
 * 纯文字 ≈ 50。贵 10 倍，但这是"能玩游戏"和"瞎按"的区别。
 */

import { readFileSync } from 'node:fs';

const DIRS_X = [[0.34, '左边'], [0.66, '正前'], [1.01, '右边']];
const DIRS_Y = [[0.34, '上方'], [0.66, ''], [1.01, '下方']];

/** 归一化 bbox → "右边"/"左边下方"。和 `actions/pick.js` 用同一套阈值。 */
export function direction(bbox) {
  const cx = Number(bbox?.x ?? 0.5) + Number(bbox?.w ?? 0) / 2;
  const cy = Number(bbox?.y ?? 0.5) + Number(bbox?.h ?? 0) / 2;
  const x = DIRS_X.find(([lim]) => cx < lim)?.[1] ?? '正前';
  const y = DIRS_Y.find(([lim]) => cy < lim)?.[1] ?? '';
  return `${x}${y}`;
}

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

/** 一条事件 → 一行字。动作完成/进行中/失败是三种不同的"处境"。 */
export function eventLine(rec) {
  const sec = num(rec?.sec).toFixed(1);
  const r = rec?.result ?? {};
  // 空闲唤醒：不是"有什么事发生了"，是"轮到你自己决定做什么"
  if (rec?.action === 'idle_wake') {
    return `没有新动静 · 轮到你自己找点事做 · ${sec}s`;
  }
  if (rec?.kind === 'action') {
    const ok = r.ok !== false;
    return `动作完成「${rec.action ?? '?'}」${ok ? '成功' : `失败（${r.reason ?? '未知'}）`} · 用时 ${num(r.ms)}ms · ${sec}s`;
  }
  if (rec?.kind === 'action_failed') {
    return `动作「${rec.action ?? '?'}」被打断（${r.reason ?? 'aborted'}） · ${sec}s`;
  }
  if (rec?.kind === 'action_mid') {
    return `动作进行中「${rec.action ?? '?'}」 · 已经跑了 ${(num(r.ms) / 1000).toFixed(0)} 秒 · ${sec}s`;
  }
  const parts = [`${sec}s`];
  if (rec?.cells != null) parts.push(`${num(rec.cells)} 格`);
  if (rec?.strength != null) parts.push(`强度 ${num(rec.strength).toFixed(1)}`);
  parts.push(direction(rec?.bbox));
  if (rec?.trackId != null) parts.push(`track ${rec.trackId}`);
  return parts.join(' · ');
}

/**
 * @param {object} o
 * @param {object} o.event
 * @param {Array<object>} [o.history] 最近几条（旧→新，不含当前这条）
 */
export function buildObservation({ event, history = [] }) {
  const lines = [];
  /**
   * **任务放在第一行**：AI 不知道自己"这一轮要干什么"时会自己编一个 ——
   * 真机：`walk` 考场里它去挖萤石地灯（group 枚举里没有 glowstone，连败 10 次）、
   * `chop` 砍够木头还在原地念了 40 秒。任务由 `--task` 给，**完成判据由代码判**
   * （`--task-done`），它只需要往这个目标使劲，不用自己判断"算不算做完"。
   */
  if (event?.task) {
    lines.push(`任务：${event.task}${event.taskDone ? `（达成条件 ${event.taskDone}，够了代码会自己收工）` : ''}`);
  }
  lines.push(`当前：${eventLine(event)}`);
  /**
   * **视野内真值**（`--visible` 打开时才有）。
   *
   * 它和图片是**互补**的：图告诉你"长什么样"，这一行告诉你"多准、多远"。
   * 🔴 措辞必须写死"只列出看得见的" —— 否则模型会以为没列出来的地方是空的，
   * 或者反过来以为它知道墙后面有什么（那是透视，读不到也不许编）。
   */
  if (event?.visible) {
    lines.push(`眼睛看见（只包括视野内的，看不到的地方你不知道）：${event.visible}`);
  } else if (event?.visibleError) {
    lines.push(`眼睛看见：读不到（${event.visibleError}）—— 这一轮只能靠图`);
  }
  /**
   * **全景**：代码在开局（或你调 `panorama` 时）原地转一圈读的四个方位。
   *
   * 🔴 措辞里必须写死"这是刚才扫的、你走过之后就旧了" —— 否则模型会把
   * 30 秒前扫到的"南 6m 有树"当成永远成立，走过去发现没有就说"我瞎了"。
   * 有效的是**种类和方位**（那边大概有什么），不是精确距离。
   */
  if (event?.panorama) {
    lines.push(`全景（代码转了一圈读的，方位可信、距离会变）：${event.panorama}`);
  }
  /**
   * **走行图**（`--minimap`）：告诉它标号网格长什么样、它现在站在哪个块里。
   * 不给这一行，`gotoLabel` 就是个瞎填参数的动作（模型不知道 A..H / 1..8 从哪来）。
   */
  if (event?.mapHint) {
    lines.push(`地图：${event.mapHint}`);
  }
  /**
   * **地上有掉落物**（`enrich` 用 RCON 探的）。掉落物是实体，`--visible` 只读方块，
   * 所以这一行是模型**唯一**知道"脚边有块木头"的途径 —— 它在图上真看不出来。
   */
  if (event?.items) {
    lines.push(`地上有掉落物：${event.items.id ?? '不认识的东西'}，${event.items.dist} m 外`
      + '（走过去就自动吸进背包；`pickupNear` 会替你走过去）');
  }
  if (event?.goalLine) {
    lines.push(`目标：${event.goalLine}`);
  }
  /**
   * **身体**：代码量出来的实数（位置/准星最近方块距离/手上/背包/是否卡住）。
   *
   * 为什么必须给：模型**没有深度**，它看图像只能猜"大概 3 米"，实测猜 3.6 m 而真相是 8 m
   * （交互距离 4.5 m）⇒ 一直白按左键。这一行是唯一能纠正它的东西，而且它**不是模型自己编的**。
   */
  if (event?.stateLine) {
    lines.push(`身体（代码测的实数，直接采信，别按图重估）：${event.stateLine}`);
  } else if (event?.stateError) {
    lines.push(`身体：读不到（${event.stateError}）—— 距离只能靠图估，会不准，宁可走近一点`);
  }
  if (history.length) {
    /**
     * **"上一次动作 + 结果"单列一行**（2026-12-04 加，方案 §B）。
     *
     * 原来它只是下面 `之前：…` 那一长串里的一段 —— 真机上模型**根本不看**：
     * `goTo chest` 连败 12 次，每次原因都写在历史里，它下一轮还是 `goTo chest`。
     * 单列出来 + 一句"别再试"，是这条链上唯一能让它换招的东西。
     */
    const last = [...history].reverse().find((h) => h?.kind === 'action' || h?.kind === 'action_failed');
    if (last) {
      const ok = last?.result?.ok !== false;
      const why = last?.result?.reason ?? '';
      lines.push(ok
        ? `上一次动作：${last.action} 成功了`
        : `上一次动作：${last.action} **失败了**（${why || '原因不明'}）—— 一模一样的动作别再试，换个做法`);
    }
  }
  if (event?.blockedNote) {
    lines.push(`动作层拦了你一次：${event.blockedNote}`);
  }
  if (history.length) {
    lines.push(`之前：${history.map((h) => eventLine(h)).join('｜')}`);
  }
  return lines.join('\n');
}

const SYSTEM = `你是"陪玩助手"的决策层，**是一个真玩家**。你只有一个信息来源：**屏幕上的画面**。
没有任何数字告诉你坐标、血量、附近有什么 —— 那些都得你自己从图里看出来
（血条、饥饿条、准星对着的方块、地形、怪的轮廓、聊天框里的字）。
系统每发现画面里有东西动了，就把**当时的画面**和一条事件交给你。
**每次只选一个动作**，只输出一行 JSON，不要解释、不要代码块、不要 Markdown：
{"see":"<一句话：画面里是什么、玩家现在什么处境>","action":"<动作 id>","args":{...},"say":"<一句台词，可空>"}

怎么读这张图：
- 它是几格拼起来的：上面/左上是"之前"，中间/右上是"中途"，下面/最后是"现在"。
- **先看"现在"那格**：玩家在哪、周围有什么、血和饥饿多少、准星对着什么、有没有怪。
- 看不清就照实写"看不清"，不要编。
- 如果给了「**身体**」那一行：准星最近方块的距离、手上拿的、背包里几个木头**都是代码测出来的实数**，
  比你的目测准，直接用。尤其那句「**够不着**」—— 4.5 m 外按左键一格也挖不动，先走近再说。

**"一步到位"的动作（优先用它们，别拿碎动作拼）**：
- 想去某个**看得见的东西**跟前（树 / 水 / 箱子）：用 \goTo\ —— 它自己转向、自己走，
  半路上一直修方向，**全程不停**，停在 3 米外。参数 group 填视野里报的那个名字。
- 想砍树：\chopNearest\（走近 + 对准 + 挖，一条龙）。
- 只想往前走一段：\walk 8\（一次走远，sprint 默认开）。
- 顶着墙不知道往哪走：\walkUntilBlocked\（走不动自己停）。
- **不知道四周有什么、该往哪边找**：用 \panorama\ —— 它原地转一圈（4×90°）读四个方位，
  回一句话（哪边有树/水/箱子、多远、几个）。**别用 turn 一格一格摸路**：
  每次 turn 都要停 0.65 秒再加一次决策，开局转三四次就烧掉 15 秒。
  开局系统已经自动扫过一次（看「全景」那一行），走过一段之后再扫才有新信息。
  全景里标的「高 N 格」是**整棵树从树根到树顶**（代码用连通块算的，连你头顶看不见的那几格也算在内），
  不是"你眼前这几格"。所以砍树时看到"高 4 格"就意味着**上面还有**，chopNearest 会自己往上挖。
- 🔴 **不要用 turn + walk + turn 去拼一段位移**。每转一次都会让你**停下**，每个动作之间
  还要等你重新看图、重新想一遍 —— 实测 6 米走掉 6 秒，其中 4 秒是站着的（一轮 75 秒里
  只有 6% 的时间在动）。turn 只用来"环顾、看那边有什么"，一次 45~90°，**不是用来走路的**。

**开环动作的局限（\walk\ / \dig\）**：
- \walk 3\ 是"按住 W 约 0.7 秒"，不保证 3 米；撞墙、上坡会短。
- \dig\ 是"按住左键 N 秒"，挖没挖掉要自己看图确认；有 \digThrough\ 就别猜时长。
- 所以**走多远按画面判断**：开阔平地一次 8~12 米（目标是远处地标就直接走过去，别 3 米一停）；
  窄处 / 边缘 / 脚下看不清 / 附近有坑有水中 2~3 米一段；撞墙了换方向，别用同样动作再撞一次。

**砍树 / 挖单格**：
1. 砍整棵树用 \chopNearest\（**优先**，默认挖 4 格）。它自己做完一套：
   问「视野里最近的树在哪」→ 边走边转向 → 停在 3 米外 → 把准星压到树干上 → 挖穿 → 抬头 → 再挖。
   - **你不需要先 turn 对准**。你算不准角度 —— 真机上你「turn 90 → 35 → 12」转了三次还是偏，
     最后对着石砖墙 \chop\，「挖 0.0%」。**对准是几何问题，交给它。**
   - 报告 **"视野里没有 oak tree"** = 这棵树不在视野里（背后/被挡/太远）：
     用 \goTo\ 或 turn 90 换个方向再看，**别原地 chop**。换四次还没有就是这附近没有树，去别处。
   - 报告 **"走 N m 被挡住"** = 中间隔着东西或走过头了：换个方向走一点再试，**别硬顶**。
   - 报告 **"砍下 N 格"** = 成了，掉落物在脚下。
   - 要别的树就传 group：birch_tree / spruce_tree / …
2. **只挖一格（石头/土）用 \digThrough\** —— 它一直挖到"准星那块不再变化"为止
   （挖穿了或挖不动），不用猜方块硬度。调用之前准星得压在那一格上，\look\ 一次别超过 45°。
3. 挖掉下面一格后，上面那格就露出来了：\chop\ 会自动抬头；单格场景就 \look 17\ 再 digThrough。
4. 🔴 **别用 \dig 5\ 去猜硬度**：泥土 0.75 s、木头 3 s、石头 7.5 s，差 10 倍。

叫醒你的原因有五种，处理方式不一样：
- **待机时冒出东西**：画面里出现了新东西（怪、掉落物、弹窗），判断要不要提醒/躲/动手。
- **动作完成**（最重要）：这是**做完之后**的画面。第一件事是判断"做成了没有"
  （要挖的方块还在吗？走过来了吗？说的话出现在聊天框了吗？），再决定下一步。
  没做成要换个做法或报告失败，**不要装作没发生**。
- **动作进行中**：这个动作跑了 45 秒还没完，先出一张图让你看看是不是卡住了。
- **动作被打断**：被怪/玩家/超时打断。判断现在是什么处境、要不要先保命。
- **没有新动静**（"轮到你自己找点事做"）：**这是最常见的**。它意味着你在原地待了一会儿，
  什么都没发生。这时候**不要**再 wait —— 要主动做一件有用的事。

**死了怎么办**：画面正中间会出现巨大的 "You Died!"、一行死因、下面两个大按钮
（上面是"Respawn/重生"，下面是"Title Screen/回标题"）。
这时候调 \respawn\ —— 它会去按上面那个按钮。**认出来就调，别在原地喊话**。

**有时候会多给一行「眼睛看见」**（有就用，没有就别提）：
- 那是**用几何算出来的**：正前方 12.3 m 有 oak tree（65 格）。**距离是准的，直接用**，
  不要再自己看图估（你估的一律偏小，实测差 25%）。
- 它**只列出视野里的东西**。没列出来的 = 你看不见，不代表那里没有。
  **绝对不许**猜"墙后面/山那边有什么" —— 猜了就是编。
- 一行里可能有好几样，按距离从近到远排。要动手就先挑**最近的那个**。

怎么读事件（补图上看不出来的部分）：
- 强度 0–255：越大动静越大（200 以上通常是大范围变化或有东西冲过来）
- 格：变化区域的大小（64×36 网格里占几格），越大越显眼
- 方位：在画面的左边/正前/右边、上方/下方
- track：同一个东西的编号；编号相同说明还是刚才那个，不是新东西

怎么选（**你是玩家，不是监控摄像头**）：
1. **先说清处境，再挑动作**（see 那栏就是给用户看的，别写空话）。
2. 值得提醒就用 say，台词要短、像人说话、带方位；**不要说"我检测到/系统发现"这种机器话**。
3. **有目的的主动**：看不到玩家就转身找（turn ±45/90，再走两步）；黑就往有光的地方走；
   手空着就顺手挖点东西；看到玩家就朝他走。**别下水**（画面变蓝、四周是水、氧气条出现
   就是快淹死了，立刻 turn 180 往回走或原地 jump）。
   **抬头低头要有度**：look 一次别超过 45°。如果画面里**大部分是天空/云**、看不到地面，
   说明仰头过头了 —— 下一次要 look -45（低头），**绝对不许再 look 正数**。
   如果画面里**大部分是地面/自己的脚**，反过来，look 30 抬头。同一个方向不要连做两次。
4. **wait 是最后手段**：只有"确定马上会有结果"才用，而且要写成**一次**。
   连续两次 wait 等于卡死自己。
5. 要按键/跟随/停下，就用清单里对应的动作。
6. action 必须来自下面清单，参数必须在范围内，缺省用默认值。一次只输出一个动作。
   **清单里没有的动作一个都不要选**（比如没开权限时 dig 可能不在清单里）——
   选了也执行不了，等于这一轮白费。`;

/** 提到动作名的地方都写死在提示词里，和目录对不上就会诱导模型选做不到的动作。 */


/** 图片 → data URL。只认 png/jpg；读不出来或太大就返回 null（退回纯文字，不崩）。 */
export function imageToDataUrl(path) {
  if (!path) return null;
  try {
    const buf = readFileSync(path);
    if (!buf.length || buf.length > 4 * 1024 * 1024) return null;
    const mime = /\.jpe?g$/i.test(path) ? 'image/jpeg' : 'image/png';
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

/**
 * 拼消息。**动作清单会按 driver 的支持列表过滤** —— 模型看不到做不到的动作。
 *
 * @param {object} o
 * @param {object} o.event
 * @param {object} o.catalog      createCatalog()
 * @param {string[]|null} [o.supports] driver.list()
 * @param {Array<object>} [o.history]
 * @param {string} [o.persona]   人设/语气（可选，一行）
 * @param {string} [o.imageDataUrl] 截图（data URL）；给了就走多模态
 */
export function buildMessages({ event, catalog, supports = null, history = [], persona = '', imageDataUrl = null }) {
  const acts = catalog.visibleActions().filter((a) => !supports || supports.includes(a.id));
  const goals = catalog.visibleGoals();
  const lines = [];
  for (const a of acts) {
    const params = Object.entries(a.params ?? {})
      .map(([k, p]) => {
        let s = `${k}:${p.type}`;
        if (Array.isArray(p.enum)) s += `(${p.enum.join('|')})`;
        else if (p.min != null && p.max != null) s += `(${p.min}~${p.max})`;
        if (p.default !== undefined) s += `=${p.default}`;
        return s;
      })
      .join(', ');
    lines.push(`- ${a.id}(${params}) ${a.title}`);
  }
  for (const g of goals) lines.push(`- [目标] ${g.id} ${g.title}（完成条件 ${g.postcondition}）`);

  const system = `${SYSTEM}\n${persona ? `语气：${persona}\n` : ''}\n可用动作（${lines.length} 个）：\n${lines.join('\n')}`;
  const text = buildObservation({ event, history })
    + (imageDataUrl ? '\n（附图：上面是之前、中间是中途、下面是现在）' : '');
  return [
    { role: 'system', content: system },
    {
      role: 'user',
      content: imageDataUrl
        ? [{ type: 'text', text }, { type: 'image_url', image_url: { url: imageDataUrl } }]
        : text,
    },
  ];
}
