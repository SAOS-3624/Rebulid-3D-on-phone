/**
 * clients.js — 「AI 那个真客户端」的档案：它在哪、叫什么、装哪些 mod、遥控口在哪。
 *
 * ## 为什么单独一份
 *
 * 启动器、抓帧（`shot.js`）、驱动（`drivers/mcctp`）三处都要这些路径。
 * 以前它们各自写死一份 `D:\Minecraft\.cam`，改一次要改三处 —— 必然漏一处。
 *
 * ## 为什么 AI 自己一个游戏目录
 *
 * 它和用户的客户端是**两个进程、两套设置、两个账号**：
 * - 用户调灵敏度/视距/材质，不能影响 AI 的眼睛；
 * - AI 要 `pauseOnLostFocus:false`（失去焦点继续渲染）、要静音、要文字字幕（当耳朵）、
 *   要 `maxFps` 限速 —— 全是用户不想被改的项。
 *
 * ## 三个账号的历史
 *
 * `cam`（旧）只渲染、没有手，是过渡形态；`ai`（现役）既是眼睛也是手。
 * 旧档案留着，是为了 `.cam` 目录里已有的 pid / 日志还能被读到，不是让你继续用它。
 */

/** 整合包（Fabulously Optimized / 1.21.11 Fabric）的位置。换机器用 --mc-dir 覆盖。 */
export const MC_DIR = process.env.DSH_MC_DIR || 'D:\\Minecraft\\.minecraft';
export const MC_VERSION = process.env.DSH_MC_VERSION || 'Fabulously Optimized';

/**
 * AI 客户端的设置。**故意的少写** —— MC 会把缺的补成默认值。
 *
 * 和 `cam` 的差别只有三行，但每一行都有原因：
 * | 项 | 值 | 为什么 |
 * |---|---|---|
 * | `chatVisibility` | 0 | AI 要**看得见聊天**：玩家说的话、服务器提示都在里面 |
 * | `showSubtitles` | true | 字幕就是它的**耳朵**：附近怪叫、有人挖方块、门开了都会变成屏幕上的字 |
 * | `maxFps` | 30 | 5 帧能"看"，但打怪/躲苦力怕要"看清"；30 帧在 720p 上几乎不占 GPU |
 * | `bobView` | false | 走路镜头晃动 = 每步 ±1° 的假旋转，正好落在测深的致命区 |
 * | `fovEffectScale` | 0.0 | 冲刺时动态改焦距 = 内参不再是常数，视差测深的前提没了 |
 *
 * ⚠️ **`fov` 不要写成 `70`**。1.21.11 的 options.txt 里这一项是**相对默认值的偏移**：
 * `fov:0.0` 就是默认的 70°（拿用户自己那个从没动过的档案核对过）。
 * 写 `70` 反而会被当成"最大值"之类的东西 —— 内参会错一整档，深度全错。
 */
export const AI_OPTIONS = Object.freeze([
  'maxFps:30',
  'pauseOnLostFocus:false',   // 被挡住 / 失焦也继续渲染，否则抓回来是冻结的
  'soundCategory_master:0.0', // 不出声（字幕代替耳朵）
  'showSubtitles:true',       // 字幕 = 耳朵
  'renderDistance:6',         // 比 cam 远 2 个区块：要看得见玩家和怪
  'graphicsMode:1',           // fancy：树/草/水看得出形状，认路更准
  'ao:true',
  'entityShadows:true',       // 影子能帮助判断"它站的地方是不是悬空"
  'particles:1',
  'guiScale:2',               // 3 在 720p 上 HUD 太大，挡住半个屏幕
  'enableVsync:false',        // vsync 开着会忽略 maxFps
  'fov:0.0',                  // = 70°（见上面的注），别改成 70
  /**
   * 亮度拉满（"Bright"）。**这一条是测深需要的，不是好看**：
   * 夜里 MC 把颜色乘上光照系数再量化成 8 位，暗部只剩二三十个灰阶，
   * 5×5 邻域里大量相等 —— census 比较的是"序"，序在量化时就丢了，**软件救不回来**
   * （单调拉伸是保序的，拉完还是那些序）。实测午夜正前方 4.5 格的墙读成 2.7（误差 −1.8），
   * 而正午是 4.5 全对。→ 现实世界同理：暗光下只能靠曝光/大光圈，不能靠后处理。
   */
  'gamma:1.0',
  'fovEffectScale:0.0',       // 冲刺不改焦距
  'bobView:false',            // 关走路镜头晃动
  'chatVisibility:0',         // 看得见聊天
  'tutorialStep:none',
  'autoJump:false',
  /**
   * HUD **不藏**（F1 会把聊天一起藏掉，而聊天是它唯一的"听"）。
   *
   * 准星/血条/快捷栏是**零视差**的静态像素：两帧里都一模一样，视差恒为 0，
   * 而 `disparity > 0.5` 这一步已经把 d=0 全部判为无效 —— 它们进不了地图。
   * 只有聊天文字会变（新的一行出现），影响范围就是左上角那一小块。
   */
  'hideGui:false',
]);

/** 只渲染的旧档案（没有手）。留着读旧目录，不作为主线。 */
const CAM_OPTIONS = Object.freeze([
  'maxFps:5', 'pauseOnLostFocus:false', 'soundCategory_master:0.0', 'renderDistance:4',
  'graphicsMode:0', 'ao:false', 'entityShadows:false', 'particles:2', 'guiScale:3',
  'enableVsync:false', 'fov:0.0', 'chatVisibility:2', 'tutorialStep:none',
]);

/**
 * **旁观者**（`eye`）：一个真人玩家坐在 AI 旁边看着它。
 *
 * 它和 `ai` 的区别全是"为了看清别人"而不是"为了自己玩"：
 *
 * | 项 | 值 | 为什么 |
 * |---|---|---|
 * | `maxFps` | 10 | 它是摄像机，不是玩家。10 帧够看清动作，GPU 占用只有 ai 的三分之一 |
 * | `renderDistance` | 8 | 要看得见 AI **周围**（它在走向什么、旁边有什么怪），比它自己看得远 |
 * | `chatVisibility` | 0 | 要看得见聊天 —— "AI 到底说没说那句话"只能靠这个确认 |
 * | `bobView` | false | 走路镜头晃动会让抓到的帧糊，判读变难 |
 * | `hideGui` | false | 留着 HUD：旁观模式下准星指着谁、坐标在左上角（F3）都要能看见 |
 *
 * ⚠️ **不装 mcctp**（它不需要手）**也不装 mcstp**（它不需要读状态 ——
 * 坐标我们走 RCON 从服务器侧读，见 `apps/mc-now/rcon.js`）。
 */
const EYE_OPTIONS = Object.freeze([
  'maxFps:10',
  'pauseOnLostFocus:false',
  'soundCategory_master:0.0',
  'showSubtitles:false',
  'renderDistance:8',
  'graphicsMode:1',
  'ao:true',
  'entityShadows:true',
  'particles:1',
  'guiScale:2',
  'enableVsync:false',
  'fov:0.0',
  'chatVisibility:0',
  'tutorialStep:none',
  'autoJump:false',
  'hideGui:false',
  'bobView:false',
]);

/**
 * 档案表。
 *
 * `mods` 是**允许出现在 mods 目录里的 jar 前缀**（白名单）：
 * 只有匹配的会被拷进去，不匹配的会被清掉 —— 半新半旧的 mod 组合是最难查的崩溃来源。
 */
export const PROFILES = Object.freeze({
  ai: {
    id: 'ai',
    label: 'AI 玩家（眼睛 + 手）',
    dir: process.env.DSH_AI_DIR || 'D:\\Minecraft\\.ai',
    user: 'ai',
    width: 1280,
    height: 720,
    xmx: '2G',
    fps: 30,
    /** MCCTP 的 WebSocket 端口（只绑 127.0.0.1）。 */
    port: 8765,
    pidFile: 'ai.pid',
    options: AI_OPTIONS,
    /**
     * ⚠️ **只有三个**：fabric-api + sodium + mcctp。
     *
     * **不许加 MCSTP**（那个 mod 会每秒 20 次把位置/血/附近实体推进来）。
     * 这个 AI 是**纯视觉**的：它唯一的信息来源是屏幕像素。
     * MCCTP 1.1.0 起状态广播是 provider 模式 —— 没有 provider 就一条状态都没有，
     * 所以"它读不到数字"是结构决定的，不是靠自觉。
     */
    mods: ['fabric-api', 'sodium', 'mcctp'],
  },
  cam: {
    id: 'cam',
    label: '只渲染（旧）',
    dir: process.env.DSH_CAM_DIR || 'D:\\Minecraft\\.cam',
    user: 'cam',
    width: 1280,
    height: 720,
    xmx: '1024M',
    fps: 5,
    port: null,
    pidFile: 'cam.pid',
    options: CAM_OPTIONS,
    mods: null, // 旧档案用 junction 指整个整合包，不管理
  },
  /**
   * 旁观者。**第三个客户端**，只为了让 agent 能"从外面看见"AI。
   *
   * 它进服务器之后走 `/gamemode spectator` + 跟拍 tp（`apps/mc-now/eye.mjs` 用 RCON 驱动），
   * 所以它不需要 op 之外的任何东西 —— 也**不需要**任何读世界的 mod。
   */
  eye: {
    id: 'eye',
    label: '旁观者（第三人称摄像机）',
    dir: process.env.DSH_EYE_DIR || 'D:\\Minecraft\\.eye',
    user: 'eye',
    width: 1280,
    height: 720,
    xmx: '1024M',
    fps: 10,
    port: null,
    pidFile: 'eye.pid',
    options: EYE_OPTIONS,
    mods: ['fabric-api', 'sodium'],
  },
});

export function profile(id = 'ai') {
  const p = PROFILES[id];
  if (!p) throw new Error(`没有这个客户端档案：${id}（有 ${Object.keys(PROFILES).join(' / ')}）`);
  return p;
}

/**
 * 要把哪几个 jar 放进 AI 的 mods 目录。
 *
 * `mcctp` / `mcstp` 是**下载来的**（见 `apps/mc-now/tools/launch-ai.mjs` 里的 MOD_SOURCES），
 * `fabric-api` / `sodium` 是从整合包**拷来的** —— 版本必须跟整合包里的 MC 版本对上，
 * 自己另下一份最容易出现"API 版本不匹配"。
 *
 * 🔴 `mcctp` 现在是 **`from: 'vendor'`**（2026-12-04 起）：上游 1.2.0 的 `attack` 只有短按，
 * 挖方块在客户端侧根本做不到（MC 一松手就清零进度）。补丁把 `attack` 扩成
 * `{state:'start'|'stop'}`，源码 + 构建脚本在 `tools/mcctp-patch/`，产物在 `vendor/`。
 * **不要再改回 download** —— 那会把补丁冲掉，表现是"砍树又不行了"，而代码一行没变。
 */
export const MOD_SOURCES = Object.freeze([
  {
    prefix: 'fabric-api',
    from: 'modpack',
    why: 'MCCTP 依赖它（rendering / networking 那几条 API）',
  },
  {
    prefix: 'sodium',
    from: 'modpack',
    why: '720p 30 帧的渲染器。没有它，一个 MC 实例会把 GPU 吃满',
  },
  {
    prefix: 'mcctp',
    from: 'vendor',
    file: 'vendor/mcctp-1.2.0-dsh.jar',
    version: '1.2.0-dsh',
    upstream: {
      url: 'https://cdn.modrinth.com/data/nlI3m6Gt/versions/OnlPSxkU/mcctp-1.2.0.jar',
      sha256: '302f882ec427cc822d721e641b01ee06bbddf8247bba998a243bb8af4c3989f2',
    },
    why: '给这个客户端装"手"：本地 WebSocket 收动作，走 MinecraftClient.execute()'
      + '（单独装它的时候不推任何状态，正好就是我们要的纯视觉）。'
      + ' 补丁版多了 `attack {state}`：按住左键不放，挖掘进度才累得上（否则永远挖不穿）。',
  },
]);
