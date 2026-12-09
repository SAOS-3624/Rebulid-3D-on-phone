#!/usr/bin/env node
/**
 * apps/mc-now/main.mjs — **MCNow 的唯一入口**：跑一遍"看 → 想 → 动"的循环。
 *
 * 它以前叫 `apps/mc-now/main.mjs`，而 `apps/mc-now/main.mjs` 只是个 `spawn` 它的转发壳 ——
 * 两个文件、一层没有意义的间接。2026-12-04 把壳删掉，真正的入口就在这里。
 *
 * ## 这个文件只做"接线"，不做实现
 *
 * | 事 | 在哪 |
 * |---|---|
 * | 帧从哪来（ffmpeg / 客户端） | `packages/core/app/sources.js` |
 * | 出图 → 落盘 → 写事件 → 交给动作层 | `packages/core/app/sheets.js` |
 * | 打分 / 找新东西 / 选帧 / 排版 | `packages/core/pipeline.js` 那一套 |
 * | 选哪个动作 + 参数 | `packages/core/brain/`（模型）或 `packages/core/pick.js`（规则） |
 * | 真的怎么动 | `./drivers/`（mcctp / mineflayer / dryrun） |
 *
 * 以前这些全塞在 `main()` 里（612 行），改一个字段要在脑子里维护三份状态。
 * 现在 `main()` 只剩"按顺序把东西造出来，然后跑循环"。
 *
 * ## 三种输入
 *
 *   --file <路径>   本地视频，按 `--every` 秒模拟"一个动作结束"
 *   --screen        桌面实时抓屏（Windows: ddagrab，可回落 gdigrab）
 *   --stdin         从管道吃 rawvideo（rgb24）
 *   --ai            **AI 自己的那个客户端的画面**（主线；配 `--driver mcctp` 就是它自己玩）
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { createPlayPipeline } from '../../packages/core/pipeline.js';
import { createNotifier } from './notify.js';
import { createEventLog } from './events-log.js';
import { createActionRunner } from './actions/runner.js';
import { autoPolicy } from './actions/policy.mjs';
import { evaluatePostcondition } from './actions/goal.js';
import { createSkills, withSkills, describeSkillResult } from './actions/skills.js';
import { loadWalkmap, makeView } from '../../packages/plan/minimap.mjs';
import { createCatalog } from './actions/catalog.js';
import { createSafety } from './actions/safety.js';
import { resolveDriver } from './drivers/index.js';
import { HELP, parseArgs } from './cli.js';
import { createBrain } from '../../packages/core/brain/index.js';
import { createChatClient } from '../../packages/core/brain/client.js';
import { closeCapture, grabFrame, reparkClient } from '../../packages/core/shot.js';
import { coverIntoAt } from '../../packages/core/rules/scale.js';
import { describeParams, parseAssignments, resolveParams } from '../../packages/core/params.js';
import { createClientSource, createFfmpegSource, ffmpegArgs } from '../../packages/core/app/sources.js';
import { createSheetWriter } from '../../packages/core/app/sheets.js';
import { createVisibleProbe } from './perceive/visible-probe.mjs';
import { createStateProbe, fmt as fmtState } from './observe/state.mjs';
import { createStateLog } from './observe/logs.mjs';

const pct = (arr, p) => {
  if (!arr.length) return 0;
  const s = arr.slice().sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))];
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const a = parseArgs(process.argv.slice(2));

  /**
   * 真实执行要三样东西同时齐：`--live` + `--driver` + `--allow`（keyboard 还要白名单）。
   * 少一样就退出，不做"猜你想要"的默认 —— 这一层动的是真角色。
   */
  const allowCaps = {};
  for (const k of String(a.allow ?? '').split(',').map((s) => s.trim()).filter(Boolean)) allowCaps[k] = true;
  if (a.live) {
    const missing = [];
    if (!a.allow) missing.push('--allow injectInput（能力开关默认全关）');
    if (!a.driver || a.driver === 'dryrun') missing.push('--driver mcctp|mineflayer（不给就跑 dry-run 就好，别加 --live）');
    if (a.driver === 'keyboard' && !a.windowTitle) missing.push('--window-title <标题正则>（keyboard 必须有窗口白名单）');
    if (a.driver === 'mineflayer' && !a.mcHost) missing.push('--mc <host:port>');
    // mcctp 什么都不用给：它连的是本机客户端里的 8765，客户端得先进世界
    if (missing.length) {
      console.error('--live 少了这些：');
      for (const m of missing) console.error(`  · ${m}`);
      console.error('（P0/P1 的铁律：真实注入要显式、要具体，不许一把开关全开）');
      process.exit(1);
    }
  }

  if (a.printParams) {
    const rows = describeParams();
    const pad = (v, n) => String(v).padEnd(n);
    console.log(pad('参数', 28) + pad('单位', 7) + pad('默认', 8) + pad('范围', 16) + '说明');
    console.log('-'.repeat(96));
    for (const r of rows) {
      console.log(pad(r.key, 28) + pad(r.unit, 7) + pad(r.def, 8)
        + pad(`${r.min}~ ${r.max}`, 16) + r.doc);
    }
    return;
  }

  if (a.beepTest) {
    const n = createNotifier({ mode: a.beepMode ?? undefined });
    const r = n.selftest();
    console.log(`提示音自检：${r.ok ? '命令执行成功' : '命令失败'}`);
    console.log(`  子进程退出码 ${r.rows[0].exit}，耗时 ${r.ms}ms`);
    if (r.out) console.log(`  输出：${r.out}`);
    if (r.err) console.log(`  错误：${r.err}`);
    console.log(`  声卡设备状态：${r.devices?.length ? r.devices.join(', ') : '（没查到）'}`);
    console.log('');
    console.log('能听到两声（先高后更高）就说明通了。听不到依次查：');
    console.log('  1) 右下角喇叭：音量、播放设备对不对');
    console.log('  2) 笔记本的 Fn 静音键 / 键盘静音灯');
    console.log('  3) 蓝牙耳机没连上但仍是默认播放设备');
    return;
  }

  if (a.help || !a.kind) {
    console.log(HELP);
    process.exit(a.help ? 0 : 1);
  }

  // 参数：文件打底 + --set 覆盖。先解析一遍拿到 fps，因为 ffmpeg 也要用它。
  let fileParams = {};
  if (a.paramsFile) {
    const raw = JSON.parse(readFileSync(resolve(a.paramsFile), 'utf8'));
    // 允许直接写 {"gate.tau": 20} 或者 {"gate": {"tau": 20}}
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [k2, v2] of Object.entries(v)) fileParams[`${k}.${k2}`] = v2;
      } else fileParams[k] = v;
    }
  }
  const overrides = { ...fileParams, ...parseAssignments(a.sets) };
  const resolved = resolveParams(overrides);
  for (const w of resolved.warnings) console.warn(`⚠️  ${w}`);
  a.fps = resolved.values.capture.fps;

  const outDir = resolve(a.out);
  mkdirSync(outDir, { recursive: true });

  /**
   * `--ai` / `--cam`：不上 ffmpeg，直接从**客户端自己的 framebuffer** 拉帧。
   *
   * 尺寸必须跟着真实帧走：pipeline 用它解释 buf，对不上就是一张花屏。
   * 但要封顶 1280：用户把窗口最大化之后一帧是 2560×1494（11MB），
   * 门只扫 64×36 的格子，多出来的像素纯属白算。
   */
  if (a.kind === 'cam') {
    const first = await grabFrame({ camDir: a.camDir || undefined, backend: a.capture || 'window' });
    if (!first) {
      console.error('抓不到 AI 客户端的画面。先跑：');
      console.error('  node apps/mc-now/tools/launch-ai.mjs --mc auto      # 起 AI 玩家（眼睛+手）');
      console.error('  node apps/mc-now/main.mjs --ai --watch      # 再跑这个');
      process.exit(2);
    }
    const CAP = 1280;
    a.width = Math.min(CAP, first.width);
    a.height = Math.max(1, Math.round((first.height * a.width) / first.width));
  }

  const pipeline = createPlayPipeline({ width: a.width, height: a.height, params: overrides });

  const eventLog = createEventLog({
    dir: outDir,
    source: a.kind === 'file' ? a.file : a.kind,
    size: [a.width, a.height],
  });
  const prunedAtStart = eventLog.prune(a.keepFrames);
  if (prunedAtStart && !a.quiet) console.log(`  🧹 清理旧图 ${prunedAtStart} 张`);

  const notifier = createNotifier({ mode: a.beepMode ?? undefined });

  // ---------------------------------------------------------------- 动作层

  let runner = null;
  /** 视野内真值的探针（`--visible` 才建）。收尾要 close，别留 RCON 连接。 */
  let visibleProbe = null;
  /**
   * **观测探针**（`--state-every > 0` 才建）：定时从游戏里读"它在哪/对准什么/背包/卡住"，
   * 写进 `state.jsonl`。它和模型完全无关 —— 这一层就是为了"别拿模型的话当观测"。
   */
  let stateProbe = null;
  /**
   * **任务队列**（`--task` / `--task-done` 成对给，按顺序执行）。
   *
   * 一组任务的问题是真机量到的：木头 +1 之后这一轮就没事干了 —— 干站 60 秒、卡住 57 拍，
   * 判据和人都看不出来"它做完了"和"它卡住了"的区别。多组就是"接着干下一件"。
   *
   * 🔴 声明在 `main()` 顶层，**不能放进 `if (a.actions) { … }` 里**：
   * `currentTask()` 会被决策线程和 `checkTaskDone()`（观测定时器）同时调用，
   * 后者在外层作用域 —— 放块里就是 `ReferenceError`，而它恰好发生在采样回调里，
   * 表现是"观测 0 拍、一句报错都没有"（2026-12-05 查了半天）。
   */
  let tasks = [];
  let taskIdx = 0;
  /** 地图提示（标号网格 + 我在哪个块）。有 `--minimap` 且建成了才有 */
  let mapHint = null;
  /** 目标点（`--goal x,z`）落在哪个标号块 */
  let goalLabel = null;
  function currentTask() {
    const t = tasks[taskIdx];
    if (!t) return null;
    const text = tasks.length > 1 ? `${t.text ?? '任务'}（第 ${taskIdx + 1}/${tasks.length} 件）` : t.text;
    return { text, done: t.done, index: taskIdx + 1, total: tasks.length };
  }
  let stateLog = null;
  let brain = null;
  /** 宏窗口是否开着（同一时刻只允许一个窗口）。 */
  let macroOpen = false;
  /** 正在跑的宏（中途出图时要知道是哪个、跑了多久）。 */
  let currentAction = null;
  let macroStartAt = 0;

  if (a.actions && a.watch) {
    const rawDriver = resolveDriver({
      name: a.live ? a.driver : (a.driver ?? 'dryrun'),
      live: a.live === true,
      windowTitle: a.windowTitle ?? undefined,
      params: resolved.values.action,
      host: a.mcHost ?? undefined,
      port: a.mcPort,
      username: a.mcUser,
      // mcctp 用的是**另一个端口**（客户端里的 WebSocket），别和 MC 服务器端口混：
      // 混了的表现是"连不上"，但错误信息会指向服务器，查半天。
      wsPort: a.aiPort ?? undefined,
      dir: a.aiDir ?? a.camDir ?? undefined,
    });
    /**
     * **闭环动作**（`skills.js`）：`walkUntilBlocked` / `digThrough`。
     *
     * 它们要"一边动一边看画面"，而 `mcctp` 驱动只写不读 ⇒ 只能在这一层用
     * `grabFrame` 补上眼睛。套法是 `withSkills(driver, …)`：认识的 id 自己跑，
     * 其余原样透传，队列/目录/安全闸一行都不用改。
     */
    /**
     * 小地图存档的懒加载：**第一次真要用的时候才读盘**。
     * 读失败不抛（一局里别的功能还得能用），把错误留在返回值里让 `gotoLabel` 自己报。
     *
     * `--minimap auto` = **现建一张**：读服务端 region 里"我周围 R 米"，1~2 秒出图。
     * 为什么要它：`--minimap <file>` 得先有存档，而存档以前只能从视觉重建或 mineflayer 出；
     * 有了 auto，"点选寻路"才第一次能在**主循环**里用上（`gotoLabel` 从此不再是死动作）。
     */
    const makeMapLoader = (spec) => {
      let cache = null;
      let builtAt = null;
      /** 第一次的网格（重刷沿用 ⇒ 标号稳定） */
      let extent = null;
      /**
       * **地图要跟着人刷**（2026-12-05）。
       *
       * 真机：开场建的图，走出 9 m 之后从新位置再规划就报 `unreachable` ——
       * 建图只在开跑时做一次，人一动，脚下的格就未必还在图的可走分量里。
       * 这里每挪 **8 m** 重读一次内容（1.5 s），**网格沿用第一次的**（`extent`）：
       * 标号是相对图原点算的，原点一动 `E3` 指的地方就变了，而模型手里是个字符串标号。
       */
      return async (o = {}) => {
        /**
         * `{refresh:true}` = **强制重读一次**（`gotoLabel` 规划失败时会用它再试一把）。
         * 没有它，站在原地图的边缘也只能等"挪够 8 m"才刷 —— 而那一步常常正是卡住的那一步。
         */
        if (o?.refresh === true) cache = null;
        /** 存档一路：读一次就够（文件不会自己变），别每次都解析一遍 JSON */
        if (cache?.wm && String(spec) !== 'auto') return cache;
        const moved = async () => {
          if (!builtAt || typeof stateProbe?.pos !== 'function') return Infinity;
          const p = await stateProbe.pos();
          return p ? Math.hypot(p.x - builtAt.x, p.z - builtAt.z) : Infinity;
        };
        if (cache?.wm && extent) {
          const d = await moved();
          if (d < a.mapRefreshM) return cache;
        }
        if (cache?.error) return cache;
        try {
          if (String(spec) === 'auto') {
            const { buildWalkmapFromRegion } = await import('./world/walkmap-region.mjs');
            const p = typeof stateProbe?.pos === 'function' ? await stateProbe.pos() : null;
            if (!p) {
              cache = { error: 'auto 建图要位置（开 --state-every 才有观测探针）' };
              return cache;
            }
            const r = buildWalkmapFromRegion({
              regionDir: a.visibleRegion,
              around: p,
              radius: a.mapRadius,
              // 重刷时沿用第一次的网格 ⇒ 标号稳定
              extent,
            });
            cache = {
              wm: r.wm, view: makeView(r.wm, { targetPx: 560 }), file: `region(±${a.mapRadius}m)`,
              stats: r.stats, ms: r.ms, extent: r.extent,
            };
            extent = r.extent;
            builtAt = { x: p.x, z: p.z };
            if (!a.quiet) {
              console.log(`  🗺 ${r.wm.nx}×${r.wm.nz} 格（${r.ms} ms）`
                + `· 可走 ${r.stats.walkable} / 站不下 ${r.stats.solid} / 没观测 ${r.stats.noData}`);
            }
            return cache;
          }
          const wm = loadWalkmap(JSON.parse(readFileSync(resolve(spec), 'utf8')));
          cache = { wm, view: makeView(wm, { targetPx: 560 }), file: spec };
        } catch (e) {
          cache = { error: `${spec}: ${e.message}` };
        }
        return cache;
      };
    };
    const mapLoader = a.minimap ? makeMapLoader(a.minimap) : null;

    const skills = createSkills({
      grab: async () => (await grabFrame({ backend: 'window' }))
        ?? (await grabFrame({ backend: 'native' })),
      run: (act, args, ctx) => rawDriver.run(act, args, ctx),
      /**
       * `chopNearest` 要用它——**惰性引用**：skills 建在这里，probe 建在下面，
       * 闭包在调用时才求值，所以顺序无所谓。
       */
      queryVisible: () => (visibleProbe ? visibleProbe.query() : { ok: false, reason: 'no_visible' }),
      /**
       * **位置反馈**：`walkToward` 靠它 5 Hz 修正"还剩多远"。
       *
       * 惰性引用（stateProbe 建在下面），没有观测定时器时返回 null ——
       * 那时 `walkToward` 会退回"按时间估算距离"，能用，但停不准。
       */
      getPos: () => (stateProbe ? stateProbe.pos() : Promise.resolve(null)),
      /**
       * **真值朝向**：驱动账本只记"自己发过的 turn"，别人 `tp` 出来的朝向它不知道。
       * `walkToward`/`aimAt` 动手前用它校准一次，免得"朝树走"变成倒着走。
       */
      getPose: () => (stateProbe ? stateProbe.rot() : Promise.resolve(null)),
      /**
       * **一条裸 RCON**（`--state-every > 0` 才有）：`digThrough` 的"真值停机"靠它。
       *
       * 为什么非得这样：树干是**连着的同材质方块**，挖掉一格后后面那格顶上来，
       * 画面差分只有 5~15%（判据是 55% 才算破）⇒ 老逻辑以为"还在挖"，一路把后面的墙/第二格也挖了。
       * 服务端问一句"准星那格还是不是方块"，比任何画面差都快、都准。
       */
      rconCmd: (cmd) => (stateProbe ? stateProbe.cmd(cmd) : Promise.resolve('')),
      /**
       * **掉落物在哪 / 背包里几个**（拾取用）。
       * 都是"只有服务端知道"的事：掉落物是实体，方块表里没有、画面上又小又暗；
       * 背包数则是不容动作自述的真值（`chop` 报"砍下 3 格"而背包 +0 的那次就是靠它才查出来）。
       * 惰性引用：`stateProbe` 建得比 `skills` 晚。
       */
      nearestItem: (radius = 10) => (stateProbe?.nearestItem
        ? stateProbe.nearestItem(radius)
        : Promise.resolve(null)),
      invCount: (item) => Number(stateProbe?.last()?.inv?.[item] ?? 0),
      /** 背包槽位明细（合成按槽号点，必须有它） */
      invSlots: () => (stateProbe?.invSlots ? stateProbe.invSlots() : Promise.resolve(null)),
      /** 附近有没有怪（打还是跑） */
      threats: (r = 12) => (stateProbe?.threats ? stateProbe.threats(r) : Promise.resolve(null)),
      user: a.user ?? 'ai',
      /**
       * **小地图存档**（`gotoLabel` 的输入）：`--minimap <walkmap.json>`。
       * 地图在一次会话里不会变（要变就是重建，重开一局），所以读一次缓存住。
       * 没给就是 `null`：`gotoLabel` 会老实回 `no_map`，不许现场猜一张图出来。
       */
      getMap: mapLoader,
      log: (m) => { if (!a.quiet) process.stdout.write(`${m}\n`); },
    });
    const driver = withSkills(rawDriver, skills);
    /**
     * 🔴 **`--allow destroyBlocks` 必须同时传到目录**，否则 `risk:'destroy'` 的动作
     * （`digThrough` / `chop`）对模型**永远不可见**：
     * 模型在提示词里读到 `chop`、照着想、然后被 `validate` 判 `not_visible`，
     * 表现是"它一直想砍树却一直在说话"（2026-12-04 真机就是这个）。
     *
     * 目录管"要不要给模型看"，safety 管"真的按下去的时候拦不拦" —— 两道闸，
     * 两边都得开。这里只做**映射**，不做授权：没给 `destroyBlocks` 时 `destroy` 仍然隐藏。
     */
    const allowRisks = ['read', 'move', 'build'];
    if (allowCaps.destroyBlocks === true) allowRisks.push('destroy');
    const actionCatalog = createCatalog({ capabilities: driver.capabilities, allowRisks });
    const safety = createSafety({ live: a.live === true, capabilities: allowCaps, params: resolved.values.action });

    // 真 driver 要显式连一次：连不上就当场报错退出，而不是等第一条事件才发现
    if (a.live && typeof rawDriver.init === 'function') {
      try {
        await driver.init({});
      } catch (e) {
        console.error(`driver ${driver.id} 连不上：${e?.message ?? e}`);
        process.exit(1);
      }
    }

    // 大脑：off = 走 P0 的同步选择器；auto = 有 key 用模型，没有就退回确定性规则
    let brainNote = null;
    if (a.brain !== 'off') {
      const made = createBrain({
        kind: a.brain,
        catalog: actionCatalog,
        params: resolved.values.action,
        persona: a.brainPersona ?? '',
        client: createChatClient({ endpoint: a.brainEndpoint ?? undefined, model: a.brainModel ?? undefined }),
      });
      brain = made.brain;
      brainNote = made.why;
    }

    /**
     * **视野内真值**（`--visible`）。每轮决策前读一次 region，只保留视锥内 + 没被挡住的方块，
     * 结果作为一行字并进 `rec.visible`（`prompt.js` 会渲染成"眼睛看见：…"）。
     *
     * 🔴 它**不是透视**：`apps/mc-now/world/visible.mjs` 里两条硬约束（视锥 + 射线遮挡），
     * `test/visible.test.mjs` 拿"墙后面看不见"钉死了。
     */
    visibleProbe = a.visible ? createVisibleProbe({
      regionDir: a.visibleRegion,
      user: a.user ?? 'ai',
      port: a.rconPort,
      password: a.rconPass ?? '',
      maxDist: Number(resolved.values.action.visibleMaxDist) || 32,
      log: (m) => { if (!a.quiet) console.log(m); },
    }) : null;
    if (visibleProbe) {
      console.log(`  👁 视野内真值：开（region ${a.visibleRegion}，跑之前记得服务端是开着的）`);
    }

    /**
     * **观测**：定时采一拍"它在哪、准星多远、背包里有什么、是不是卡住了"。
     *
     * 为什么要独立一条 RCON 连接、独立一个定时器，而不是挂在决策上：
     * 决策是事件驱动的（8~20 秒一次），而"卡住"是**连续几拍没动**才成立 ——
     * 挂上去就永远判不出来。1 Hz 的采样才看得见"撞墙了还在按 W"。
     *
     * 🔴 读不到只报一次，不刷屏；连续 5 次读不到就关掉（服务端挂了时别把日志淹了）。
     */
    if (a.watch && a.stateEvery > 0) {
      /**
       * **观测哪些物品**：默认只有 `oak_log`（历史默认），但那害过人 ——
       * 挖矿考场里 `cobblestone` 根本不在统计里，于是判据报"读不到背包"、
       * `pickupNear` 每次都判"没捡到"（`invCount('cobblestone')` 恒 0）。
       *
       * 现在：默认带上一组常用物品，**并且从 `--task-done` 里把物品名抠出来加进去**
       * （`inventory.count(cobblestone) >= 3` ⇒ 一定要统计 cobblestone）。
       * 每条 `clear <u> <item> 0` 是一次 RCON，多 7 个大约多 60~80 ms，能接受。
       */
      const taskItems = (a.tasks ?? [])
        .map((t) => /inventory\.count\(\s*([a-z0-9_]+)\s*\)/i.exec(String(t.done ?? ''))?.[1])
        .filter(Boolean);
      const items = [...new Set([
        'oak_log', 'cobblestone', 'oak_planks', 'stick', 'crafting_table',
        'wooden_pickaxe', 'stone_pickaxe', ...taskItems,
      ])];
      stateProbe = createStateProbe({
        user: a.user ?? 'ai',
        port: a.rconPort,
        password: a.rconPass ?? '',
        items,
      });
      stateLog = createStateLog({ dir: outDir });
      if (!a.quiet) {
        console.log(`  👁 观测：每 ${a.stateEvery} ms 一拍（${a.user ?? 'ai'}）→ ${stateLog.file}`);
      }
    }

    /**
     * **地图先建好，并告诉模型"标号长什么样、我现在在哪个块"**。
     *
     * 光有 `gotoLabel` 这个动作不够：模型不知道标号是从哪来的（列 A..H、行 1..8），
     * 也不知道自己站在哪个块里 —— 那它只会瞎填一个 `D7` 然后被 `unreachable`。
     * 这一行是它唯一能"指过去"的依据。
     */
    if (mapLoader) {
      try {
        const mi = await mapLoader();
        if (mi?.wm && mi?.view) {
          const { wm, view } = mi;
          const p = typeof stateProbe?.pos === 'function' ? await stateProbe.pos() : null;
          let at = '?';
          if (p) {
            const [px, py] = view.toPx(p.x, p.z);
            const [col, row] = view.cellAt(px, py);
            if (col >= 0 && row >= 0 && col < wm.nx && row < wm.nz) at = view.labelOf(col, row);
          }
          mapHint = `走行图覆盖 ${view.cols}×${view.rows} 个标号块（列 A..${String.fromCharCode(64 + view.cols)}、`
            + `行 1..${view.rows}，每块 ${(view.labelStep * wm.cell).toFixed(0)} m），你现在在 **${at}**；`
            + '要去某个方向就走 gotoLabel 填那个块名（例如 D7）';
          if (!a.quiet) console.log(`  🗺 ${mapHint}`);
          /** 目标落在哪个标号块 —— 模型不知道这个，只能代码算 */
          if (a.goal) {
            const [gx, gy] = view.toPx(a.goal.x, a.goal.z);
            const [gcol, grow] = view.cellAt(gx, gy);
            if (gcol >= 0 && grow >= 0 && gcol < wm.nx && grow < wm.nz) goalLabel = view.labelOf(gcol, grow);
          }
        } else if (!a.quiet) {
          console.warn(`  🗺 地图没建起来：${mi?.error ?? '未知'}`);
        }
      } catch (e) {
        if (!a.quiet) console.warn(`  🗺 地图加载失败：${e?.message ?? e}`);
      }
    }

    /**
     * **开局全景**（懒执行：第一次 `enrich` 时扫一次，之后一直复用那一句）。
     *
     * 为什么不是"开跑前 await 一次"：那要把 2~3 秒加在启动路径上，而这台机器上
     * `src.start()` 之后第一帧还要等客户端。放在第一次决策前做，代价一样，
     * 但**第一张图就会带着全景**（模型第一次决策就能用上）。
     *
     * 为什么不给开关：`--visible` 关掉时 `visibleProbe` 是 null，这里自然不扫 ——
     * 一个开关足够，再加 `--no-scan` 只是多一条没人记得住的参数。
     */
    let panoramaDone = false;
    let panoramaLine = null;
    let panoramaMs = 0;

    /**
     * **任务队列**（`--task` / `--task-done` 成对给，按顺序执行）。
     *
     * 一组任务的问题是真机量到的：木头 +1 之后这一轮就没事干了 —— 干站 60 秒、卡住 57 拍，
     * 判据和人都看不出来"它做完了"和"它卡住了"的区别。多组就是"接着干下一件"。
     */
    tasks = (a.tasks ?? []).filter((t) => t && t.done);

    runner = createActionRunner({
      dir: outDir,
      params: resolved.values.action,
      catalog: actionCatalog,
      safety,
      driver,
      brain,
      /**
       * **策略层**（`actions/policy.mjs`）：任务明确、下一步唯一时不用问模型。
       * `--no-auto` 关掉；没有 `--task-done` 时它自己也返回 null（读不出意图就不接管）。
       */
      policy: autoPolicy,
      auto: a.auto !== false,
      getKnownTargets: () => (skills?.knownTargets ? skills.knownTargets() : null),
      /** 策略层判"这几手到底有没有进展"：看背包真值，不听动作自述 */
      getProgress: () => {
        const st = stateProbe?.last();
        return st?.ok ? JSON.stringify(st.inv ?? {}) : null;
      },
      /**
       * 🔴 **形参必须接住 `rec`**（runner 是 `enrich(rec)` 调的）。
       * 之前这里写成 `async () => {`，而 2026-12-09 我在里面加了 `rec?.kind === 'action'`
       * —— `rec` 未声明 ⇒ 每拍 `ReferenceError` ⇒ 被外层 catch 吞掉 ⇒
       * **task / state / 掉落物全都没注入**，策略层拿到 undefined 只能一路返回 null，
       * 而日志里只有一句"模型选了 panorama"。静默失败又一次。
       */
      enrich: (visibleProbe || stateProbe) ? async (rec) => {
        const extra = {};
        /**
         * **身体状态**：把最近一拍观测顺手带上（不再采一次 —— 那要多花 100ms）。
         *
         * 为什么值得告诉模型：它**没有深度**，永远估不准距离（交接里写着"它说 3.6 米、
         * 实际 8 米"）。而"准星最近方块 8 m"是代码量出来的实数，直接摆给它看，
         * 比让它看图猜有用得多。
         */
        if (stateProbe) {
          /**
           * 🔴 **动作刚做完 ⇒ 先重采一拍再决策**（2026-12-09）。
           *
           * 观测是 1 Hz 独立定时器采的，所以"动作完成"那条事件拿去决策时，`inv` 往往还是
           * **动作开始前**的快照。合成链上这直接出事：做完「木板 ×3」背包已经是 12 块，
           * 但策略层看到 0 块 ⇒ 又推一遍「木板 ×3」，白花 7 秒还多耗 3 个原木；
           * 连着把料用光，最后 `craftAtTable` 连报 3 次 `missing_ingredient`。
           *
           * 只对"动作完成"这**一类**事件多花这 100 ms（空闲唤醒仍用缓存）。
           */
          if (rec?.kind === 'action') {
            try { await sampleState('after_action'); } catch { /* 采不到就用旧值 */ }
          }
          const st = stateProbe.last();
          if (st?.ok) {
            extra.stateLine = fmtState(st);
            /** 结构化的一份（策略层要用"背包几个/离目标多远"，不是要一句话） */
            extra.state = st;
            /**
             * **地上有什么掉落物**（2026-12-09）。
             *
             * 为什么必须单独问一次：`--visible` 读的是**方块表**，掉落物是**实体** ——
             * 视野真值里永远没有它。所以"捡东西"这件事以前只能靠 `chop` 内部瞎走 2.5 m，
             * 模型更是完全看不见地上有货（它只能看图，而木头掉在草上根本分辨不出来）。
             * 一次 RCON（~2 ms）换"3.2 m 外有个 oak_log"，值。
             */
            if (typeof stateProbe.nearestItem === 'function') {
              try {
                const it = await stateProbe.nearestItem(10);
                if (it && Number.isFinite(it.x)) {
                  extra.items = {
                    id: it.id ?? null,
                    dist: +Math.hypot(it.x - st.pos[0], it.z - st.pos[2]).toFixed(1),
                  };
                }
              } catch { /* 读不到就当没有，不影响别的 */ }
            }
          } else if (st) extra.stateError = st.reason ?? 'unknown';
        }
        /**
         * **这一轮的任务**（`--task` / `--task-done`）。挂在每一条事件上，
         * 因为它不是"某一帧的信息"，而是整轮不变的前提。
         */
        /** **当前这一件**任务（队列按顺序推进，见 `currentTask()`） */
        const ct = currentTask();
        if (ct?.text) extra.task = ct.text;
        if (ct?.done) extra.taskDone = ct.done;
        /**
         * **"目标在哪"由代码算**（`--goal`）。模型算方位的能力实测很糟
         * （它把"上"当"前"、"屏幕左"当"自己左"），而这是纯几何。
         * 顺带把目标落在哪个标号块也给它 —— `gotoLabel` 需要的就是那个名字。
         */
        if (a.goal && Array.isArray(extra.state?.pos)) {
          const [px, , pz] = extra.state.pos;
          const dx = a.goal.x - px;
          const dz = a.goal.z - pz;
          const dist = Math.hypot(dx, dz);
          /** MC 口径：yaw 0=+z(南)、90=−x(西)、180=−z(北)、270=+x(东) */
          const yawGoal = ((Math.atan2(-dx, dz) * 180) / Math.PI + 360) % 360;
          const dir = ['南', '西南', '西', '西北', '北', '东北', '东', '东南'][Math.round(yawGoal / 45) % 8];
          extra.taskGoal = { x: a.goal.x, z: a.goal.z, label: goalLabel, dist: +dist.toFixed(1) };
          extra.goalLine = dist < 2.5
            ? `目标就在脚下（${dist.toFixed(1)} m）—— 已经到了`
            : `目标在 **${dir}** 方向 **${dist.toFixed(1)} m**（标号 ${goalLabel ?? '?'}）。`
              + `过去就用 gotoLabel：label 填 ${goalLabel ?? '?'}，或者 x/z 填 ${a.goal.x}/${a.goal.z}`;
        }
        /**
         * **开局扫一圈**：模型第一次睁眼就看到"四周大概长什么样"，
         * 不用靠 `turn 90` 一格一格摸（真机实测那样要转 3~4 次、烧掉 10~15 秒）。
         */
        /**
         * **开局扫一圈**：模型第一次睁眼就看到"四周大概长什么样"，
         * 不用靠 `turn 90` 一格一格摸（真机实测那样要转 3~4 次、烧掉 10~15 秒）。
         *
         * 之后**走开了就重扫**（方案 §E）：判据是"离上次扫描点 >8 m"，不是"过了多久" ——
         * 站着不动时 30 秒前的全景仍然准。重扫 2.7 秒、0 token，比让模型拿旧方位撞墙便宜。
         */
        if (visibleProbe && skills && (await skills.panoramaStale())) {
          const force = !panoramaDone;
          panoramaDone = true;
          // 转圈期间要读 4 次 region（同步读盘）⇒ 让观测定时器让开，别采到超时空串
          visibleBusyUntil = Date.now() + 20000;
          const tp = Date.now();
          try {
            const p = await skills.panorama({});
            panoramaMs = Date.now() - tp;
            if (p?.ok) {
              panoramaLine = describeSkillResult('panorama', p);
              if (!a.quiet) {
                console.log(`  🧭 全景${force ? '' : '（走开了，重扫）'}（${(panoramaMs / 1000).toFixed(1)} 秒）：${panoramaLine}`);
              }
            } else if (!a.quiet) {
              console.log(`  🧭 全景没扫成（${p?.reason ?? '?'}）：${p?.detail ?? ''}`);
            }
          } catch (e) {
            if (!a.quiet) console.warn(`  ⚠️  全景扫描失败：${e?.message ?? e}`);
          } finally {
            visibleBusyUntil = 0;
          }
        }
        if (panoramaLine) extra.panorama = panoramaLine;
        if (visibleProbe) {
          /**
           * 🔴 **读 region 期间别采样观测。**
           *
           * `visibleProbe.query()` 里那个 `loadArea` 是**同步**读盘（36 区块 0.8~2 s），
           * 这 2 秒里 node 的事件循环是堵着的 ⇒ 同一时刻在飞的 RCON 命令全部撞上
           * 3 秒超时 ⇒ 回空串 ⇒ `state.jsonl` 里出现成片的 `aimKind:"unknown"`，
           * 而 `chopNearest` 的对准正好要读位置，于是**对准失败、挖了个空**。
           *
           * 所以：读视野的时候把观测定时器让开（少采两拍，比采到假数据强）。
           */
          visibleBusyUntil = Date.now() + 20000;
          try {
            const v = await visibleProbe.query();
            if (!v.ok) extra.visibleError = v.reason ?? 'unknown';
            else {
              extra.visible = v.line;
              extra.visibleCount = v.visible;
              extra.visibleCached = v.cached;
              /**
               * 结构化的一份：**策略层要判"目标在不在 4.5 m 内"**，只有一句话是判不了的。
               * 这里只是把同一个对象的引用挂上去，不多花一次读盘。
               */
              extra.visibleClusters = v.clusters ?? [];
            }
          } finally {
            visibleBusyUntil = 0;
          }
        }
        return extra;
      } : null,
      // 宏开始/结束 → 开/关一个出图窗口。这就是"动作完成 → 出图 → 图给 AI"那一段。
      //
      // **只有接了大脑才接这套**：没有大脑时，动作完成图会回到确定性的选择器，
      // 而选择器只看"画面变了多少"，看到"刚说完一句话"的事件就会再说一句 ——
      // 自己喂自己，40 秒刷 2600 条（踩过）。
      ...(brain ? {
        onActionStart: (actionId) => {
          if (macroOpen) return;
          macroOpen = true;
          currentAction = actionId;
          macroStartAt = Date.now();
          pipeline.begin(`macro-${actionId}`, macroStartAt);
        },
        onActionEnd: (actionId, res, ms) => {
          if (!macroOpen) return;
          macroOpen = false;
          // force：短动作（说一句话 200ms）也要出图 —— 闭环要的是"我做完之后画面什么样"
          const s = pipeline.end(Date.now(), { force: true });
          // 目录里标了 feedback:false 的动作不叫醒 AI（stop = 停手回待机，出图只会让循环空转）
          if (actionCatalog.get(actionId)?.feedback === false) { currentAction = null; return; }
          sheetWriter.write(s, 'macro', null, {
            actionId, ok: res?.ok, reason: res?.ok ? null : res?.reason, ms,
          });
          currentAction = null;
        },
      } : {}),
      onDecision: (d) => {
        if (a.quiet) return;
        // 先把"它看到了什么"打出来 —— 这句话不对，后面的动作就别看了
        if (d.saw) console.log(`  👁 ${d.saw}`);
        if (d.vision === false && d.by !== 'scripted') {
          console.log('  ⚠️  这一帧没有截图，模型只看到文字（多半是截图被清理了）');
        }
        if (d.queued) {
          console.log(`  🧠 ${d.by ?? '?'}${d.fallbackReason ? `（${d.fallbackReason}）` : ''} → ${d.actionId} ${JSON.stringify(d.args ?? {})} ← seq=${d.seq}`);
        } else {
          console.log(`  🧠 跳过（${d.reason}）`);
        }
      },
    });

    if (!a.quiet) {
      const s0 = runner.stats();
      const on = Object.entries(safety.capabilities()).filter(([, v]) => v).map(([k]) => k);
      const mode = safety.live ? `真实执行 · 能力=${on.join('+') || '无'}` : 'dry-run';
      console.log(`  🎮 动作层：${s0.driver}${driver.degraded ? `（配置要 ${driver.requested}，已降级）` : ''} · ${mode} · 可见动作 ${actionCatalog.visibleActions().length} 个 → ${s0.actionsLog}`);
      if (brain) console.log(`  🧠 大脑：${brain.id}${brainNote ? `（${brainNote}）` : ''} · 看图（每次唤醒附一张截图）`);
      if (a.live && a.windowTitle) console.log(`     窗口白名单：${a.windowTitle}`);
      if (a.live && !on.length) console.log('     ⚠️  能力全关：每个动作都会被拒（日志里是 capability_disabled）');
    }
  } else if (a.actions) {
    console.warn('⚠️  --actions 只在 --watch 下有事件可接（普通模式不产生 events.jsonl），已忽略');
  }

  // ---------------------------------------------------------------- 出图

  // `runner` 比这里晚赋值，所以要用 getRunner 拿 —— 直接传值会永远是 null（老代码靠闭包侥幸躲过）
  const sheetWriter = createSheetWriter({
    outDir,
    eventLog,
    getRunner: () => runner,
    notifier,
    quiet: a.quiet,
    keepFrames: a.keepFrames,
  });

  if (a.watch && !a.quiet) {
    // 先响一声"我起来了"：不用等真事件就能确认声音通不通
    const played = notifier.start();
    console.log(played ? '  🔈 提示音已开（听不到就跑 --beep-test 单独测）' : '  🔈 提示音是关的');
  }

  /**
   * **`--limit` 用墙钟兜一道，不只挂在帧上。**
   *
   * 原来的判断在 `tick()` 里（`if (a.limit && t >= a.limit)`），而 `tick` 只在**有帧**时被调。
   * 2026-12-04 真机：客户端窗口被最小化过、`grabFrame` 全失败 ⇒ 一帧都没有 ⇒ `tick` 不跑
   * ⇒ `stopped` 永远不置位 ⇒ 进程一直挂着，探针只能强杀，报告里留一条"退出码 null"。
   * 所以再加一个不看帧的计时器：到点就停源。
   */
  let limitTimer = null;
  if (a.limit > 0) {
    limitTimer = setTimeout(() => {
      if (stopped) return;
      stopped = true;
      if (!a.quiet) console.warn(`\n  ⏱ 到 ${a.limit} 秒了（墙钟），收工（不等帧了）`);
      try { src?.stop(); } catch { /* 已经停了 */ }
    }, a.limit * 1000 + 300);
  }

  // 待机模式不动作窗口：不 begin、不按秒 end，只跑门
  if (!a.watch) pipeline.begin(`action-${0}`, 0);

  // ---------------------------------------------------------------- 帧 → 管线

  const t0 = Date.now();
  const cost = [];
  let n = 0;
  let actionIdx = 0;
  let stopped = false;
  let sessions = 0;
  let stderr = '';
  const everyFrames = Math.max(1, Math.round(a.every * a.fps));

  /**
   * 采一拍观测，写进 `state.jsonl`。
   *
   * `why` 说明这一拍为什么采：`tick`（定时）/ `end`（收尾）/ `decision`（决策前）。
   * 另外挂两个连接键：`eventSeq`（此刻最近一条事件是第几条）、`action`（正在跑什么）。
   * 有了它们，事后能回答"第 430 条事件那时它离树多远"。
   */
  let stateBusy = false;
  /** 上一次真正写进 `state.jsonl` 的时刻（看门狗用，见 `sampleState`） */
  let lastSampleAt = Date.now();
  let lastStarveWarnAt = 0;
  let stateFails = 0;
  let stateOff = false;
  let stuckWarned = false;
  /**
   * **读 region 的窗口**（同步读盘会把事件循环堵住，这期间采样也是超时空串）。
   *
   * 🔴 用**截止时间**而不是布尔：真机上出现过一次 `visibleBusy` 被留下为 true，
   * 结果 75 秒只采到 2~3 拍观测（判据全红、木头也算成 +0）。布尔一旦漏了 finally 就是永久故障，
   * 时间戳最多让观测让开 8~30 秒，自己会恢复。
   */
  let visibleBusyUntil = 0;

  /**
   * 离出发点走了多远（水平，米）。`moved_from_start()` 这个后置条件谓词靠它 ——
   * "走过去"这类任务（`walk` 考场）没有它就判不了做完没有。
   */
  let firstPos = null;
  let maxMoved = 0;

  /**
   * **任务队列推进**。每拍观测后判一次当前这件，成立就换下一件；全部做完才收工。
   *
   * 为什么值得单独做一件事：真机 `chop` 场景里，木头在第 34 秒就到 2 个了，
   * 但它不知道自己"算做完了"，继续 turn / level / say 把剩下 40 秒耗完 ——
   * **≈5 次模型调用（≈16k 入 token）买了一句"正前有东西"**。
   *
   * 🔴 求值失败（表达式写错 / 读不到背包）当"没配任务"，**绝不当"做完了"**。
   * 判据的 false positive 会让一整轮数字作废，这条不许图省事。
   */
  let tasksAllDone = false;
  function checkTaskDone(s) {
    if (tasksAllDone || stopped) return;
    const ct = currentTask();
    if (!ct) return;
    const r = evaluatePostcondition(ct.done, {
      world: {
        inventory: { count: (item) => Number(s?.inv?.[item] ?? 0) },
        /** `moved_from_start()` 用：离出发点走了多远（水平） */
        movedM: () => maxMoved,
      },
    });
    if (r.ok !== true) {
      if (r.error && !taskDoneWarned) {
        taskDoneWarned = true;
        console.warn(`  ⚠️  --task-done 求值不出来（${r.error}）—— 这一轮不会自动收工`);
      }
      return;
    }
    if (!a.quiet) console.log(`\n  ✅ 任务达成：${ct.text ?? ''}（${r.detail}）`);
    /**
     * 记一条**事件**，让 `events.jsonl` / 判据 / 复盘都看得见"这轮为什么停了/换任务了"，
     * 而不是让日志在某一拍之后突然没有下文。
     */
    try {
      eventLog.append?.({
        v: 1, at: new Date().toISOString(), kind: 'task_done', sec: (Date.now() - t0) / 1000,
        // `append` 只收固定几个字段，明细塞进 result.reason 才留得下来
        action: 'task_done',
        result: { ok: true, reason: `${ct.index}/${ct.total} ${r.detail}`, ms: 0 },
      });
    } catch { /* 事件日志写不进去不影响收工 */ }

    taskIdx += 1;
    if (taskIdx < tasks.length) {
      const next = currentTask();
      if (!a.quiet) console.log(`  ➡️  接着干下一件：${next?.text ?? ''}（${next?.done ?? ''}）`);
      return;
    }
    /**
     * 🔴 **全部做完：只关动作层，不杀进程**。
     *
     * 杀进程省的是墙钟，但代价是这一轮的 `state.jsonl` 只采到几拍 ⇒ `observed` 判据
     * （要求 ≥10 拍）直接判 FAIL —— 真机第一版就是这样：木头 +1、动作 0 失败，
     * 结论却是"FAIL"。关掉 runner 之后一行模型都不会再被问，帧和观测照跑，
     * 判据拿到完整的一轮，"省 token"和"能量得准"就不冲突了。
     */
    tasksAllDone = true;
    if (!a.quiet) console.log('  🏁 全部任务完成 —— 收工，不再问模型');
    try { runner?.halt?.('task_done'); } catch { /* 已经关了 */ }
  }
  let taskDoneWarned = false;

  async function sampleState(why = 'tick') {
    /**
     * **观测不许静默死掉**（2026-12-05）：真机出现过 75 秒只采到 3~4 拍，
     * 而日志里一句抱怨都没有 —— 判据全红、木头被算成 +0，人却以为"AI 不行"。
     * 所以每 5 秒查一次"上次采样多久了"，超了就喊一声并说明是哪道闸挡的。
     */
    if (!stateProbe) return null;
    if (Date.now() - lastSampleAt > 5000 && Date.now() - lastStarveWarnAt > 5000) {
      lastStarveWarnAt = Date.now();
      console.warn(`  ⚠️  观测已经 ${((Date.now() - lastSampleAt) / 1000).toFixed(0)} 秒没采到`
        + `（stateBusy=${stateBusy} 读视野中=${Date.now() < visibleBusyUntil} 已关=${stateOff}）`);
    }
    if (stateBusy || stateOff) return null;
    /** 读 region 的这 1~2 秒里事件循环是堵的，采了也是超时空串（见 enrich 的注释） */
    if (Date.now() < visibleBusyUntil) return null;
    stateBusy = true;
    try {
      /**
       * 🔴 **必须带超时**。`sample()` 是 12 条串行 RCON，只要有一条永远不回，
       * `stateBusy` 就一直挂着 ⇒ 观测定时器每一拍都直接 return ⇒ 整轮 0 拍
       * （2026-12-05 真机：75 秒只采到 2~3 拍，判据全红、木头被算成 +0）。
       * 超时当"读不到"记账（5 次就自动关观测），绝不让它把整轮拖死。
       */
      let to = null;
      const s = await Promise.race([
        stateProbe.sample(),
        new Promise((res) => {
          to = setTimeout(() => res({
            ok: false, reason: 'timeout', detail: '5 秒没答上来（RCON 排队堵了）',
          }), 5000);
          to.unref?.();
        }),
      ]);
      if (to) clearTimeout(to);
      if (!s.ok) {
        stateFails += 1;
        if (stateFails === 1 && !a.quiet) {
          console.warn(`  👁 观测读不到（${s.reason}）：${s.detail ?? ''}`);
        }
        if (stateFails >= 5 && !a.quiet) {
          stateOff = true;
          console.warn('  👁 连续 5 次读不到 —— 观测已关。这轮 state.jsonl 只有开头几拍，判据会判 no_observation');
        }
      } else {
        stateFails = 0;
        if (!stuckWarned && (s.stuck ?? 0) >= 3 && !a.quiet) {
          stuckWarned = true;
          console.warn(`  ⚠️ 连续 ${s.stuck} 拍没动没转 —— 撞墙/卡死/发呆（pos(${s.pos.join(',')})，准星 ${s.aim ?? '空'}m）`);
        }
        /** **任务做完就换下一件 / 收工**（见方案 §A）。判据用背包和位移真值，不问模型 */
        if (Array.isArray(s.pos)) {
          if (!firstPos) firstPos = s.pos;
          const d = Math.hypot(s.pos[0] - firstPos[0], s.pos[2] - firstPos[2]);
          if (d > maxMoved) maxMoved = d;
        }
        checkTaskDone(s);
      }
      stateLog.append(s, { why, eventSeq: eventLog.seq, action: currentAction });
      lastSampleAt = Date.now();
      return s;
    } catch (e) {
      /**
       * 🔴 这里以前是**静默**的：只是 `stateFails += 1` 就返回，
       * 于是"每拍都抛异常"在日志里表现为"0 拍、读不到 0 次" —— 一条线索都没有
       * （2026-12-05 就是靠这个才查了半天）。抛一次就要喊一次（只喊第一句）。
       */
      stateFails += 1;
      if (stateFails === 1 && !a.quiet) {
        console.warn(`  👁 观测抛异常（${e?.message ?? e}）—— 这一拍的 state 没写进去`);
      }
      return null;
    } finally {
      stateBusy = false;
    }
  }

  /**
   * **观测定时器**：独立于帧率（见 `tick()` 里的说明）。
   * 只有 `--state-every > 0` 且 `--watch` 才起。
   */
  /**
   * 开跑前先采**基线一拍**。
   *
   * 为什么值得单独一拍：`inventoryDelta` 是"最后一拍 - 第一拍"。第一拍如果晚了 5 秒
   * （AI 已经砍到第一个木头），这一轮的"木头增量"就永远是 0 —— 判据看着红，
   * 其实它做成了（2026-12-05 真机：三轮都报 +0，日志里却写着"砍下 1 格"×3）。
   */
  if (stateProbe) await sampleState('start');

  const stateTimer = stateProbe
    ? setInterval(() => { void sampleState('tick'); }, Math.max(200, a.stateEvery))
    : null;

  /**
   * 空闲唤醒 —— **这条是防止"AI 把自己睡死"的**
   *
   * 踩过的真事：目录里 `wait` 是 `feedback:false`（等一会儿不值得回灌一张图），
   * 于是模型选了 `wait 2` → 动作结束**不出图** → 没有图就没人调它 →
   * 它再也不动了。日志上表现为"第 2 分钟开始画面不动、事件流也停了"，看着像死机。
   *
   * 所以：只要有大脑在跑，**多久没叫醒它就强制叫一次**。
   * 代价是一次模型调用，收益是"它不会停"。
   */
  function idleWake(t) {
    if (!a.actions || !brain || !(a.idleWake > 0)) return;
    if (macroOpen) return; // 有动作在跑，正在出图
    if (stopped) return;
    const since = Date.now() - Math.max(sheetWriter.lastAt, t0);
    if (since < a.idleWake * 1000) return;

    pipeline.begin('idle-wake', Date.now());
    const s = pipeline.end(Date.now(), { force: true });
    sheetWriter.write(s, 'idle', null, { actionId: 'idle_wake', ok: true, ms: 0 });
  }

  /**
   * 帧的"源时间"。ffmpeg 是恒定帧率，按帧号算就够；
   * 客户端是**真的**在跑，抓一帧 34ms、睡一会儿、再抓 —— 用帧号除 fps 会越走越偏，
   * 所以直接拿墙钟：门（novelty）和出图的时间轴必须跟真实时间对得上。
   */
  function frameTime() {
    if (a.kind === 'cam') {
      const wall = Date.now() - t0;
      return { t: wall / 1000, wall };
    }
    const t = n / a.fps;
    return { t, wall: t * 1000 };
  }

  function tick(buf) {
    const { t, wall } = frameTime();
    const s0 = process.hrtime.bigint();
    const r = pipeline.push({ t, wall, buf });
    const us = Number(process.hrtime.bigint() - s0) / 1000;
    cost.push(us);
    n += 1;
    if (r.sheet) {
      sheetWriter.write(
        r.sheet,
        r.sheet.outcome === 'event' ? 'watch' : 'mid',
        r.events?.[0] ?? null,
        r.sheet.outcome === 'event' ? null : {
          actionId: currentAction,
          ms: macroStartAt ? Date.now() - macroStartAt : null,
        },
      );
    }

    // 待机模式：只跑门，不切动作窗口
    if (a.watch) {
      if (a.heartbeat > 0 && n % Math.round(a.heartbeat * a.fps) === 0) {
        const ns = pipeline.stats().novelty ?? {};
        const u = eventLog.usage();
        console.log(`  · ${(t / 60).toFixed(1)} 分钟 · 已出 ${sheetWriter.seq} 张（${u.mb}MB）`
          + ` · 跟踪中 ${ns.tracks ?? 0} 个 · 运动量 ${((ns.motion ?? 0) * 100).toFixed(1)}%`);
      }
      /**
       * 定时采一拍观测的**定时器在下面单独起**（`setInterval`），不挂在帧上。
       *
       * 为什么不能挂帧：native 抓帧约 700ms 一帧，window 是 34ms —— 采样节奏
       * 会被帧率绑架（实测同一个 `--state-every 1000`，window 73 拍、native 21 拍）。
       * 观测是"每秒钟它长什么样"，和帧到得多快没关系。
       */
      idleWake(t);
      if (a.limit && t >= a.limit) { stopped = true; src?.stop(); }
      return;
    }

    // 没有大脑时按时间切（就是分镜的每 N 秒一张）；
    // 有大脑时由宏的真实开始/结束来切，别再插一刀。
    if (!brain && n % everyFrames === 0) {
      sheetWriter.write(pipeline.end(wall), 'end');
      actionIdx += 1;
      pipeline.begin(`action-${actionIdx}`, wall + 1);
    }

    if (a.limit && t >= a.limit) { stopped = true; src?.stop(); }
  }

  // ---------------------------------------------------------------- 帧源

  let src = null;
  /** 造一个新的帧源（每次重连都换一个：拼帧缓冲和 miss 计数都要从头来）。 */
  function makeSource() {
    if (a.kind === 'cam') {
      return createClientSource({
        width: a.width,
        height: a.height,
        fps: a.fps,
        grab: () => grabFrame({ camDir: a.camDir || undefined, backend: a.capture || 'window' }),
        scaleInto: coverIntoAt,
        // 窗口被最小化过就再也没法渲染（客户区 0×0）。抓不到帧时救一次。
        onStuck: () => {
          const ok = reparkClient({ camDir: a.camDir || undefined });
          console.warn(ok
            ? '  🔧 客户端窗口被最小化过（0×0 不渲染），已经还原并挪回屏幕外'
            : '  🔧 想救窗口但没救成（capture.py park 失败）');
        },
      });
    }
    return createFfmpegSource({
      ffmpegPath: process.env.DSH_FFMPEG_PATH || 'ffmpeg',
      args: ffmpegArgs(a, process.env.DSH_FFMPEG_PATH || 'ffmpeg'),
      width: a.width,
      height: a.height,
      stdinInherit: a.kind === 'stdin',
      onStderr: (d) => { stderr = `${stderr}${d}`.slice(-2000); },
    });
  }

  /**
   * 抓屏进程可能是先挂掉的那个：切独占全屏、驱动重置、用户改了分辨率，ffmpeg 都会直接退出。
   * 挂机场景下"静默停止"比"报错"更糟 —— 你以为它在看，其实早就瞎了。
   * 所以待机模式默认自动重连（`--no-restart` 关掉），并且把重连次数打出来。
   */
  for (;;) {
    sessions += 1;
    src = makeSource();
    const code = await src.start(tick);
    if (stopped) break;
    if (!a.watch || !a.restart) break;
    if (sessions > a.restartMax) {
      console.error(`⚠️ 重连次数超过 ${a.restartMax}，放弃。最后一次 stderr：\n${stderr.trim()}`);
      break;
    }
    console.warn(`⚠️ 帧源退出（code=${code}，第 ${sessions} 次会话），1 秒后重连…`);
    await sleep(1000);
  }

  // 收尾：把最后半个动作收掉（待机模式没有窗口可收）
  if (!a.watch) sheetWriter.write(pipeline.end(frameTime().wall), 'end');

  /**
   * **收工阶段的每一步都要有上限。**
   *
   * 2026-12-04 真机：`--limit` 到了之后，动作层正在跑一个 `look`，`drain` 等它、
   * `dispose` 关 socket、再采最后一拍 —— 其中任何一步卡住，整个进程就挂在那儿，
   * 探针只能强杀，报告里留一条"退出码 null"（而且日志停在最后一条决策上，看不出是谁卡住）。
   *
   * 所以每一步都套一个超时，超时就**明说**是哪一步，然后照样往下走。
   */
  const withTimeout = async (fn, ms, label) => {
    let timer = null;
    const timeout = new Promise((r) => { timer = setTimeout(() => r('__timeout__'), ms); });
    try {
      const r = await Promise.race([Promise.resolve().then(fn), timeout]);
      if (r === '__timeout__') {
        console.warn(`  ⚠️ 收工：${label} 超过 ${ms}ms 还没完，不等了（继续收尾）`);
      }
      return r;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  // 动作层收尾：先给在跑的 3 秒，剩下的取消（取消也会在 actions.jsonl 里留一行）
  if (runner) {
    await withTimeout(() => runner.drain(3000), 4000, '等在跑的动作');
    runner.close('watch_stop');
    // 真 driver 要收干净：mcctp 要松键 + 关 socket，mineflayer 要 bot.quit()
    await withTimeout(async () => { try { await runner.driver?.dispose?.(); } catch { /* 尽力而为 */ } }, 3000, 'dispose 驱动');
  }
  /** 收尾再采一拍：判据要"最后背包里到底有没有木头"，缺了这一拍就少一个证据 */
  if (stateProbe) await withTimeout(() => sampleState('end'), 8000, '最后一次采样');

  const ms = Date.now() - t0;
  const st = pipeline.stats();
  const manifest = {
    source: a.kind === 'file' ? a.file : a.kind,
    // 参数全量落盘：下次复现同样的结果不用猜当时调了什么
    params: pipeline.params,
    size: `${a.width}x${a.height}`,
    fps: a.fps,
    everySec: a.every,
    frames: n,
    seconds: +(frameTime().t).toFixed(1),
    wallMs: ms,
    pipelineUsPerFrame: { p50: +pct(cost, 50).toFixed(1), p95: +pct(cost, 95).toFixed(1), max: +pct(cost, 100).toFixed(1) },
    novelty: st.novelty,
    eventsLog: { file: 'events.jsonl', entries: eventLog.count, keepFrames: a.keepFrames },
    actions: runner ? runner.stats() : null,
    // 观测：这轮到底采到几拍、读不到几次 —— "判据为什么不可信"就靠这两个数
    state: stateLog ? { file: 'state.jsonl', samples: stateLog.seq, probe: stateProbe?.stats() ?? null } : null,
    sheets: sheetWriter.sheets,
  };
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  closeCapture(); // 常驻的 Python 采集进程收掉，别留孤儿
  try { visibleProbe?.close(); } catch { /* 已经断了 */ }
  try { stateProbe?.close(); } catch { /* 已经断了 */ }
  if (stateTimer) clearInterval(stateTimer);

  console.log(`\n${n} 帧 / ${frameTime().t.toFixed(1)} 秒（${a.kind === 'cam' ? 'AI 客户端直采' : a.kind}），出图 ${sheetWriter.sheets.length} 张 → ${outDir}`);
  console.log(`每帧管线开销：p50 ${pct(cost, 50).toFixed(0)}µs · p95 ${pct(cost, 95).toFixed(0)}µs · max ${pct(cost, 100).toFixed(0)}µs`);
  if (st.novelty) {
    console.log(`novelty：运动抑制 ${st.novelty.suppressed} 次，当前运动量 ${(st.novelty.motion * 100).toFixed(1)}%`);
  }
  if (eventLog.count) {
    const u = eventLog.usage();
    console.log(`事件日志：${eventLog.count} 条 → ${eventLog.file}`);
    console.log(`目录里现有图 ${u.files} 张，${u.mb}MB（上限 ${a.keepFrames} 张）`);
  }
  if (stateLog) {
    const st = stateProbe?.stats() ?? {};
    console.log(`观测日志：${stateLog.seq} 拍（读不到 ${st.failed ?? 0} 次）→ ${stateLog.file}`);
    if (!stateLog.seq) console.log('  ⚠️  一拍都没采到 —— 判据会判 no_observation，先跑 node apps/mc-now/tools/ai-state.mjs 确认能读');
  }
  if (runner) {
    const s = runner.stats();
    console.log(`动作日志：处理 ${s.handled} 条事件 → 排队 ${s.queued}（跳过 ${s.skipped}）· ok ${s.ok} / 失败 ${s.failed} / 取消 ${s.cancelled} → ${s.actionsLog}`);
    if (s.skipped) console.log(`  跳过明细：${JSON.stringify(s.skipReasons)}`);
    if (s.blind) console.log(`  ⚠️  有 ${s.blind} 次决策没看到图（截图丢了），这些是瞎猜的`);
    console.log(`  ${s.driver}：真实注入 ${s.injected} 次（live=${s.live}）`);
    if (brain && typeof brain.stats === 'function') {
      const bs = brain.stats();
      const t = bs.tokens ?? {};
      console.log(`  🧠 ${brain.id}：调用 ${bs.calls} 次 · 成功 ${bs.ok} · 失败 ${bs.failed} · 兜底 ${bs.fallback} · p50 ${bs.p50Ms ?? bs.avgMs}ms / p95 ${bs.p95Ms ?? bs.avgMs}ms`);
      if (t.prompt) console.log(`     token：入 ${t.prompt}（缓存命中 ${t.cached}）/ 出 ${t.completion}`);
    }
  }
  if (stderr.trim()) console.log(`\nffmpeg stderr:\n${stderr.trim()}`);

  /**
   * **收工要真的退出。**
   *
   * `--limit` 到了、动作收完了、日志写完了，进程还留着几个句柄（RCON 的长连接、
   * 采集 worker 的子进程、出图的流）就一直挂着不返回。表现是：
   *
   * - 探针那边等到超时，只能强杀，报告里多一条"退出码 null"的噪声；
   * - 手工跑 `--limit 60` 之后得按 Ctrl-C 才回得到命令行。
   *
   * 2026-12-04 真机第一次跑 `probe-play --scenario chop` 就是这么被强杀的（78 s 的活干完
   * 却挂到 100 s）。所以这里显式退出，不留"最后是谁没放手"的悬念。
   */
  process.exit(0);
}

main().catch((e) => {
  console.error(e?.stack || String(e));
  process.exit(1);
});
