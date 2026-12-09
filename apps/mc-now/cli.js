/**
 * cli.js — 命令行参数与帮助文本。
 *
 * 从 `apps/mc-now/main.mjs` 里搬出来的：那个文件原来一边解析参数、一边跑抓帧循环，
 * 577 行里光参数表就一百多行，改一个开关要翻半天。这里只做**纯解析**，
 * 不读文件、不碰进程，所以能直接单测（`test/cli.test.mjs`）。
 *
 * 约定：
 * - 每个开关只在一处出现（解析 + 帮助 + 文档三边对齐）；
 * - 数值型一律 `Number()`，解析失败就是 NaN，交给下游 `resolveParams` 兜底；
 * - 不认识的开关**直接抛**，不做"猜你想说什么"。
 */

/** 所有开关的默认值。改这里就是改默认行为，别在下游再写一遍 `?? 默认值`。 */
export const DEFAULT_ARGS = Object.freeze({
  kind: null,
  camDir: null,
  capture: null,
  /**
   * 小地图存档（`walkmap.json`）。给了它，`goto-label` 这个动作才在目录里可用。
   *
   * **`--minimap auto`** = 现建一张：读服务端 region 里"我周围 `--map-radius` 米"，
   * 1~2 秒出图。没有它，`gotoLabel` 就是一个永远藏在目录外、谁也调不到的动作
   * （实测：`gotoLabel HIDDEN requires=["world","input"]`，而 mcctp 只有 `input`）。
   * 存档仍可以用 `minimap-live.mjs --save-map` 或视觉管线的 `--map-dump` 生成。
   */
  minimap: null,
  /** `--minimap auto` 时的半径（米） */
  mapRadius: 40,
  /**
   * **地图跟着人刷的阈值**（米）：挪了这么多就重读一次内容。
   * 不刷会怎样：真机上走出 9 m 之后，从新位置再规划直接报 `unreachable`。
   */
  mapRefreshM: 8,
  /**
   * **走到的目标点**（`--goal x,z`，世界坐标）。给了它，"去哪"这件事由代码算：
   * 算出方位、距离、目标落在哪个标号块，写进提示词；策略层可以直接 `gotoLabel`。
   *
   * 为什么必须有：模型**不知道目标在哪个标号块**。真机（出门考场）：任务说"走到外面
   * 那根亮柱子"，柱子在 20 m 外、被墙挡着 ⇒ 全景和视野都看不到 ⇒ 它只能原地转圈撞墙。
   * 而"目标在哪、走哪个块"是纯几何，一行代码的事。
   */
  goal: null,
  every: 20,
  out: 'out',
  width: 800,
  height: 450,
  limit: 0,
  engine: 'auto',
  quiet: false,
  watch: false,
  heartbeat: 60,
  realtime: false,
  beepMode: null,
  beepTest: false,
  restart: true,
  restartMax: 500,
  keepFrames: 500,
  sets: [],
  paramsFile: null,
  printParams: false,
  actions: false,
  /** 决策前补一行「视野内真值」（读 region，只给视野内的） */
  visible: false,
  visibleRegion: 'D:////Minecraft////server////world////region',
  rconPort: 25575,
  rconPass: '',
  /** 观测对象是谁（AI 玩家的 MC 用户名）。名字不对 ⇒ 全程 `no_player` */
  user: 'ai',
  /**
   * 每隔多少毫秒采一拍「它现在在哪 / 对准什么 / 背包」（写 `state.jsonl`）。
   * 0 = 关。见 `apps/mc-now/observe/state.mjs`。
   */
  stateEvery: 1000,
  live: false,
  driver: null,
  /** 空闲多久强制叫醒 AI 一次（秒）。0 = 关。见 `--idle-wake`。 */
  idleWake: 8,
  /**
   * **这一轮要干什么**（一句话，进 prompt 第一行）+ **怎么算干完**（后置条件表达式）。
   *
   * 没有这两样的时候 AI 不知道自己有任务：`walk` 考场 0 位移（它自己编了个"挖萤石灯"的任务，
   * 而 group 枚举里没有 glowstone ⇒ 连败 10 次）；`chop` 砍够木头也不收工，原地 turn/say
   * 把剩下 40 秒耗完（≈5 次白问模型）。后置条件由**代码**每拍判，成立就收工。
   * 见 `docs/方案-自动化接管与省token-20261204.md` §A。
   */
  /**
   * **任务队列**：`--task "…" --task-done "…"` 可以给多组，按出现顺序配对。
   *
   * 一组任务的问题：做完之后这一轮就没事干了（真机：木头 +1 之后干站 60 秒，
   * 卡住 57 拍）。多组就是"接着干下一件"——`chop` 考场因此能一路砍到 3 个木头。
   * 全部做完才收工。见 `docs/方案-自动化接管与省token-20261204.md` §A。
   */
  tasks: [],
  /** 允许"代码先试一把"（策略层，见 `actions/policy.mjs`）。`--no-auto` 关掉。 */
  auto: true,
  windowTitle: null,
  allow: null,
  mcHost: null,
  mcPort: 25565,
  mcUser: 'dsh',
  aiPort: null,
  aiDir: null,
  brain: 'off',
  brainModel: null,
  brainEndpoint: null,
  brainPersona: null,
  help: false,
});

/**
 * @param {string[]} argv `process.argv.slice(2)`
 * @returns {object} 开关对象（形状见 `DEFAULT_ARGS`，外加 `file` / `fps`）
 */
export function parseArgs(argv) {
  const a = { ...DEFAULT_ARGS, sets: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--file') { a.kind = 'file'; a.file = next(); }
    else if (k === '--screen') a.kind = 'screen';
    else if (k === '--stdin') a.kind = 'stdin';
    else if (k === '--cam') a.kind = 'cam';
    // `--ai` = 一条就够：帧从 AI 客户端来，动作也走它自己的手（mcctp）。
    // 这两个以前是两件事（cam 给眼睛、mineflayer 给手），现在同一个客户端全包。
    else if (k === '--ai') { a.kind = 'cam'; a.driver = 'mcctp'; }
    else if (k === '--ai-port') a.aiPort = Number(next()) || null;
    else if (k === '--ai-dir') a.aiDir = next();
    else if (k === '--cam-dir') a.camDir = next();
    else if (k === '--minimap') a.minimap = next();
    else if (k === '--map-radius') a.mapRadius = Number(next());
    else if (k === '--map-refresh') a.mapRefreshM = Number(next());
    else if (k === '--goal') {
      const [gx, gz] = String(next()).split(',').map(Number);
      if (Number.isFinite(gx) && Number.isFinite(gz)) a.goal = { x: gx, z: gz };
    }
    else if (k === '--capture') a.capture = next();
    else if (k === '--watch') a.watch = true;
    else if (k === '--actions') a.actions = true;
    else if (k === '--visible') a.visible = true;
    else if (k === '--visible-region') a.visibleRegion = next();
    else if (k === '--rcon-port') a.rconPort = Number(next());
    else if (k === '--rcon-pass') a.rconPass = next();
    else if (k === '--user') a.user = next();
    else if (k === '--state-every') a.stateEvery = Number(next());
    else if (k === '--live') a.live = true;
    else if (k === '--driver') a.driver = next();
    else if (k === '--idle-wake') a.idleWake = Number(next());
    else if (k === '--task') {
      /** 多组按顺序配对：第 i 个 `--task` 配第 i 个 `--task-done` */
      const cur = a.tasks[a.tasks.length - 1];
      if (cur && cur.text == null) cur.text = next();
      else a.tasks.push({ text: next(), done: null });
    } else if (k === '--task-done') {
      const cur = a.tasks[a.tasks.length - 1];
      if (cur && cur.done == null) cur.done = next();
      else a.tasks.push({ text: null, done: next() });
    }
    else if (k === '--no-auto') a.auto = false;
    else if (k === '--window-title') a.windowTitle = next();
    else if (k === '--allow') a.allow = next();
    else if (k === '--mc') {
      const [h, p] = String(next()).split(':');
      a.mcHost = h;
      a.mcPort = Number(p) || 25565;
    } else if (k === '--mc-user') a.mcUser = next();
    else if (k === '--brain') a.brain = next();
    else if (k === '--brain-model') a.brainModel = next();
    else if (k === '--brain-endpoint') a.brainEndpoint = next();
    else if (k === '--brain-persona') a.brainPersona = next();
    else if (k === '--heartbeat') a.heartbeat = Number(next());
    else if (k === '--no-beep') a.beepMode = 'off';
    else if (k === '--beep') a.beepMode = next();
    else if (k === '--beep-test') a.beepTest = true;
    else if (k === '--no-restart') a.restart = false;
    else if (k === '--keep-frames') a.keepFrames = Number(next());
    else if (k === '--every') a.every = Number(next());
    else if (k === '--out') a.out = next();
    // 常用旋钮给短写法，其余一律 --set
    else if (k === '--fps') a.sets.push(`capture.fps=${Number(next())}`);
    else if (k === '--size') {
      const [w, h] = String(next()).split('x').map(Number);
      a.width = w;
      a.height = h;
    } else if (k === '--long-edge') a.sets.push(`wake.longEdgePx=${Number(next())}`);
    else if (k === '--max-frames') a.sets.push(`wake.maxFrames=${Number(next())}`);
    else if (k === '--set') a.sets.push(...next().split(','));
    else if (k === '--params') a.paramsFile = next();
    else if (k === '--print-params') a.printParams = true;
    else if (k === '--limit') a.limit = Number(next());
    else if (k === '--realtime') a.realtime = true;
    else if (k === '--engine') a.engine = next();
    else if (k === '--quiet') a.quiet = true;
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new Error(`不认识的参数：${k}`);
  }
  return a;
}

export const HELP = `用法：
  node apps/mc-now/main.mjs --file <视频> [--every 20] [--out out/]
  node apps/mc-now/main.mjs --screen [--engine gdigrab] [--every 30] [--limit 120]
  node apps/mc-now/main.mjs --stdin [--size 800x450]
  node apps/mc-now/main.mjs --ai --watch --brain auto --actions --live --allow injectInput
                                                ← **主线**：AI 自己看自己玩（眼睛+手同一个客户端）
  node apps/mc-now/main.mjs --cam [--capture window|native] [--fps 5]   ← 只取帧，不给手

--ai 是「眼睛和手在同一个客户端」那一套：帧从 AI 客户端自己的画面来，动作走 MCCTP。
      --ai-port <n>        MCCTP 端口（默认读 .ai/config/mcctp.json，再不行 8765）
      --ai-dir <目录>      AI 客户端的游戏目录（默认 D:/Minecraft/.ai，或 DSH_AI_DIR）
--cam 直接从渲染客户端的画面要帧（apps/mc-now/tools/launch-ai.mjs 起的那个），不抓桌面、不跑 ffmpeg。
      --cam-dir <目录>              客户端游戏目录（默认同上，或 DSH_CAM_DIR）
      --capture window|native       连续跑用 window（34ms/帧，帧率稳）；要最干净的帧用 native（245ms）

--watch 是纯待机模式：不切动作窗口、不按秒出图，只跑"新东西"那道门，
确认出现才出一张小图（之前/中途/现在）。挂机时用这个。
可选：--fps 12 --size 800x450 --long-edge 1066 --max-frames 9 --quiet
      --heartbeat 60                待机模式每多少秒打一行"还活着"（0=关）
      --no-beep / --beep bell|off   关掉提示音 / 只发终端响铃字符
      --beep-test                   只测一下提示音能不能响（不启动监视器）
      --no-restart                  抓屏进程断了不自动重连（默认会重连）
      --realtime                    按原始帧率读输入（-re）。用视频当源测"实时背压"必须加
      --keep-frames 500             只留最近多少张图（0=不清理）。570KB/张，500 张约 285MB
      --set key=value[,key=value]   任意参数（见 --print-params）
      --params params.json          从文件读参数（扁平 key → 值）
      --print-params                列出所有可调参数和取值范围

动作层（默认 dry-run，不会动你的键鼠）：
      --actions                     --watch 下把每条唤醒接进动作层：选 → 队列 → actions.jsonl
      --live                        真的执行。必须同时给 --driver / --allow，keyboard 还要 --window-title
      --driver mcctp|mineflayer|keyboard
                                    mcctp = AI 客户端自己的手（推荐）；mineflayer = 协议 bot（没有画面）
      --window-title 记事本|Notepad  keyboard 的窗口白名单（正则，不给就拒绝注入）
      --allow injectInput,destroyBlocks
                                    显式打开的能力（默认全关；destroyBlocks 还要单独开）
      --mc host:port                 mineflayer 连哪个服（离线/LAN，别连公共服）
      --mc-user dsh                  mineflayer 用的用户名
      --brain auto|llm|scripted|off  off=不接模型（默认）；auto=有 key 就用 llm，没有就 scripted
      --brain-model deepseek-flash   （实测比 v4-pro 快；别开思考，见 docs/P1-P4-ACTIONS.md §3）
      --brain-endpoint <url>         默认 https://api.deepseek.com/v1（或 DSH_BRAIN_ENDPOINT）
      --brain-persona "话少一点"      一句话人设，进 system prompt
      --idle-wake 8                 空闲多少秒强制叫醒 AI 一次（0=关）。
                                    没有它，AI 选一次 wait 就会永久睡死（wait 不出图 → 没人叫醒它）
      --task "砍 2 个橡木"           这一轮的任务（进 prompt 第一行）。
                                    不给就没有任务，它会自己编一个（真机：去挖萤石地灯）
      --task-done "inventory.count(oak_log) >= 2"
                                    怎么算干完（后置条件 DSL，见 actions/goal.js）。
                                    每拍观测后由代码判，成立就收工 —— 不再问模型
                                    两两个一组可以重复给：做完第一件接着干下一件
                                    （--task A --task-done a --task B --task-done b）
      --no-auto                     关掉"代码先试一把"（策略层只在空闲时接管 4 条窄规则）

观测（不经过模型，直接从游戏里读；写进 --out 目录的 state.jsonl）：
      --state-every 1000            每隔多少毫秒采一拍（0=关）。
                                    记 pos/朝向/准星最近方块距离/背包/卡住，和 events/actions 用 seq 串起来
      --user ai                     看的是谁（MC 用户名）。名字不对 ⇒ 日志里全是 no_player
      --visible                     决策前补一行「视野内真值」（读 region，含墙后判定）
      --visible-region <目录>       服务端 world/region
      --rcon-port 25575 / --rcon-pass <密码>
                                    观测和视野都走 RCON；密码不对就是读不到（不是"没东西"）

走路 / 寻路（小地图）：
      --minimap auto                现建一张走行图（读 region 里我周围 --map-radius 米，1~2 秒）
      --minimap <walkmap.json>      用现成存档（由 minimap-live 或视觉管线导出）
      --map-radius 40               自动建图的半径（米）
      --map-refresh 8               人挪了多少米就重读一次地图内容（网格不变，标号不乱）
      --goal x,z                    要走到的目标点（世界坐标）。给了它，"去哪"由代码算：
                                    算出方位/距离/目标落在哪个标号块，策略层直接 gotoLabel
                                    有地图之后 gotoLabel 才可用：给个标号（D7）就自己走过去

⚠️ 默认是 dry-run：不显式给 --live + --allow + --window-title 三样，一个键都不会按。`;

/**
 * 不带值的开关。剩下的都要带一个值 —— 这份清单一公开，`test/cli.test.mjs`
 * 就能钉住"帮助里写的每个开关，解析器都认识"这条不变式（防止文档和代码走散）。
 */
export const BOOLEAN_FLAGS = Object.freeze(new Set([
  '--screen', '--stdin', '--cam', '--ai', '--watch', '--actions', '--live', '--quiet',
  '--print-params', '--beep-test', '--no-restart', '--no-beep', '--realtime', '--visible',
  '--no-auto',
  '--help', '-h',
]));
