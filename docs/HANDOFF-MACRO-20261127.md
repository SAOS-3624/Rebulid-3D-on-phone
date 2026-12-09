# 交接：宏操作接入（2026-11-27 夜）

> 给**下一个会话**。上一份交接是 `HANDOFF-20261127.md`（看"新东西"那道门），
> 这一份讲**下一步：让 AI 真的能动手**。
>
> 前置阅读（只读这三个就够开工）：
> 1. 这份文档
> 2. `docs/ARCH-SIMPLIFY.md` §0.5（现在的架构，一屏）+ §16（`events.jsonl` 闭环）
> 3. `D:/deepseek/3-Life/AI陪玩-MC-调研-20261126.md` §2 §3 §5（路线、延迟、架构）

---

## 0. 一句话

**把"宏动作"做成一层可替换的驱动**：动作目录是数据（JSON），执行器是插件（driver），
换游戏 / 换现实设备只换这两样，**L2 核心一行不改**。

MC 用 `mineflayer`（协议级，能寻路、能看世界），其他游戏用键鼠宏，
现实设备用 HTTP —— 三者共用同一套"动作目录 + 队列 + 安全闸 + 日志"。

---

## 1. 现状（别重复做）

| 已经有的 | 状态 | 数字 |
|---|---|---|
| 待机"有新东西"检测（`src/gate/`） | ✅ 出厂可用 | 14 次/小时，召回 7/7，待机真事件 2/2 |
| 待机监视模式（`--watch`） | ✅ 双击 `待机监视.cmd` | 0.3% 单核，自动重连 |
| 提示音 | ✅ `src/notify.js` | 启动单音、事件两音 |
| **事件日志（`events.jsonl`）** | ✅ **这就是本轮的输入接口** | 每次唤醒一行，含 bbox/强度/trackId |
| 动作分镜取帧（`segment/select/layout/sheet`） | ✅ 已验收，出 9 格图 | 34ms/张 |
| 单测 | ✅ 97 条全绿 | |

**没有的**：任何"能动手"的能力。现在它只会看和叫。

---

## 2. 这一轮的目标与边界

**做**：一条从"看到"到"做到"的最小闭环 ——
`events.jsonl` → LLM 选一个宏动作 → 队列执行 → 结果写 `actions.jsonl`。

**不做**（评审时逐条对账）：
- ❌ 不做 63 个工具 → 15～25 个宏动作（调研 §5.2）
- ❌ 不做代码执行（Voyager 那条路，注入风险，Mindcraft 自己都警告）
- ❌ 不做多 agent（YC 那个 49 agent 开会的事故）
- ❌ 不做"从零自主通关"（$30～60/小时，科研不是产品）
- ❌ **不把 Mineflayer 写进主包**（会打破"零运行时依赖"铁律，见 §6.1）

---

## 3. 架构：四层 + 一个可换的驱动

AIBot（`mc_aiplayer`）有一句话是这个领域的**总纲**，照抄它：

> **The LLM chooses intent. Goals define completion. Deterministic tasks execute.**

翻成我们的层：

```
┌──────────────────────────────────────────────────────────┐
│ L3 大脑（LLM，非思考模式）                                  │
│   输入：压缩观察 ~600 token                                │
│   输出：一个**类型化的 Goal** 或一个**原子 action**          │
│   ⚠️ 不许逐帧发挥、不许直接改世界                            │
└───────────────┬──────────────────────────────────────────┘
                │
┌───────────────▼──────────────────────────────────────────┐
│ L2 战术（**本轮要写的**，`src/actions/`）                    │
│                                                          │
│   goal      类型化目标 + **后置条件**（Task 停了 ≠ 成功）    │
│   task      确定性状态机（分解、超时、重试、降级、可暂停）      │
│   queue     调度：串行、取消、替换、暂停/续                 │
│   safety    能力级开关 + 白名单 + 速率 + 急停 + dry-run      │
│   log       actions.jsonl                                │
└───────────────┬──────────────────────────────────────────┘
                │ 只有 5 个方法的接口
┌───────────────▼──────────────────────────────────────────┐
│ driver（**可换**，`src/drivers/`）                          │
│   dryrun / keyboard / mineflayer / http                  │
└───────────────┬──────────────────────────────────────────┘
                │
┌───────────────▼──────────────────────────────────────────┐
│ L1 反射（driver 内部，10～20Hz，不调模型）                   │
│   血少就跑、卡住就跳、被围攻就撤 —— 反射不等模型             │
└──────────────────────────────────────────────────────────┘
```

**为什么要 Goal 和 Task 两层（这是上一版方案缺的）**：

| 只有 Action 会怎样 | 加了 Goal/Task |
|---|---|
| LLM 说"挖 16 个石头"，我们发一条指令就返回成功 | Goal 定后置条件：背包里石头 ≥16 才算完成 |
| 挖到一半被水冲走，没人知道 | Task 状态机检测到卡住 → 重试 → 降级 → 汇报失败 |
| 模型可以一路下指令把机器人开着乱跑 | 一次调用只能选一个 Goal，执行期模型不参与 |

**AIBot 的规模别抄**：32K 行 Java / 197 个类 / 34 个 Task。
我们 P0 只需要 **1 个 Goal 类型（`acquire`：拿到 N 个 X）+ 1 个 Task 状态机**就够验证骨架。

---

## 3.5 参考实现：AIBot 该抄的五条、不该抄的三条

来源：<https://github.com/zoyluoblue/mc_aiplayer>（MIT，MC 1.21.3，服务端 Fabric 假玩家）

**它的结构**（README 原图）：

```
Brain(LLM tool calls) → Typed Goal + GoalPlanner → GoalExecutor + postcondition
      → 34 Task 状态机 → Actions + A* 寻路 → 世界 → 可见感知 → 回到 Brain
      Safety / pause / authorization / lifecycle  ── 横穿 Goal 和 Task
      Versioned atomic snapshot ── 重启后恢复
```

### 要抄的五条

| # | 抄什么 | 为什么 |
|---|---|---|
| 1 | **Goal 是类型化的**（9 种：取物/镐等级/矿/作物/护甲/工作台/库存/食物/蓝图） | 自由文本目标没法判完成；类型化才能写后置条件 |
| 2 | **完成判定 = 后置条件**，「Task 结束 ≠ 任务成功」 | 这一条最容易被忽略。状态机停在 `DONE` 不代表背包里有 16 个石头 |
| 3 | **LLM 只选，不许 per-tick 发挥、不许直接改世界** | 延迟（LLM 1～3 秒 vs 20tick/s）和可控性都要求这样 |
| 4 | **能力级安全开关，默认 fail closed**（`strict_survival` 默认；每个特权独立可关） | 不是一个总开关。关掉的权限即使 operator 模式也不生效 |
| 5 | **取消 / 替换 / 嵌套暂停-恢复 是一等公民**，配版本化快照 | 长任务必须能被打断、能续；进程重启不能靠旧 owner |

### 不该抄的三条

| # | 不抄 | 原因 |
|---|---|---|
| 1 | **32K 行 / 197 类 / 34 个 Task 的规模** | 它是产品级，我们是 P0。先 1 个 Goal + 1 个 Task |
| 2 | **Java + 锁死 1.21.3 的实现路线** | 我们主栈是 JS。这条路作为"产品化候选"记着，但不当第一实现 |
| 3 | **它那套证据体系（evidence bundle / VERIFIED 基线）** | 太重。抄精神：**脏工作区跑出来的结果不许当结论**（这条我们已经在做：`dirty ≠ verified`） |

### 它的一个关键产品优势：**不需要 bot 账号**

它是**服务端生成的真玩家实体**，不用注册小号、不用微软设备码登录。
这直接消掉调研 §5.5 的第 1 个坑（账号摩擦）。

**对我们的意思**：`driver` 抽象必须留得下这条路 —— 将来有人写个 Java sidecar 用假玩家，
只要实现 §4.1 那 5 个方法，L2 一行不用改。所以**现在别把 mineflayer 写死在架构里**。

| 路线 | 账号 | 装什么 | 语言 | 我们的位置 |
|---|---|---|---|---|
| Mineflayer | 要（在线模式要设备码） | 玩家不用装，开 LAN | JS | **P2 先做这个**（能马上动） |
| Fabric 假玩家（AIBot 式） | **不要** | 装 mod，锁版本 | Java | **产品化候选**，接口留好 |
| 键鼠宏 | 不要 | 不用装 | JS + 系统 API | 任意游戏/桌面，P1 |

---

## 4. 三个接口（照这个写，别自创）

### 4.1 driver（唯一需要适配的东西）

```js
// src/drivers/<name>.js —— 只要这 6 个成员
export function createDriver(opts = {}) {
  return {
    id: 'dryrun',                    // 唯一名，写进日志
    /** 能力声明，决定 LLM 能看到哪些动作。见 §5 的 requires */
    capabilities: ['input'],         // 'world' | 'input' | 'screen' | 'device'
    async init(ctx) {},              // 连上（可抛错，上层降级到 dryrun）
    /** 这个 driver 支持的动作 id 列表 */
    list() { return []; },
    /** 执行一个动作。**必须自己实现完成判定**，不许让上层轮询 */
    async run(actionId, args, ctx) {
      return { ok: true, detail: 'done', elapsedMs: 0 };
    },
    cancel() {},                     // 中断当前动作（超时/被打断时调）
    pause() {},                      // 可暂停（能 pause 的必须能 resume，抄 AIBot）
    resume() {},
    dispose() {},
  };
}
```

**五条硬要求**：
1. `run()` **自带完成判定**：`mine 64 个` 就等到 64 个才返回，不是"发出指令就返回成功"。
2. `run()` **必须能被打断**：`cancel()` 之后要尽快返回 `{ok:false, detail:'cancelled'}`。
3. **不许阻塞事件循环**：长活在 driver 内部用异步/子进程，别把主循环卡住（今天 `spawnSync` 卡 0.7 秒的教训）。
4. **能力没声明的动作不许执行**：`list()` 和 `capabilities` 是同一份真相。
5. **暂停要真的停**：`pause()` 之后不许再产生任何输入；`resume()` 要能接着做，不是重做。

### 4.2 动作目录（数据，不是代码）

`actions/minecraft.json`、`actions/desktop.json`、`actions/home.json` —— 一个场景一份。

```json
{
  "id": "goto",
  "title": "走到坐标",
  "requires": ["world"],
  "params": {
    "x": { "type": "number" }, "y": { "type": "number" }, "z": { "type": "number" }
  },
  "timeoutMs": 60000,
  "risk": "move",
  "sayHint": "我过去"
}
```

| 字段 | 作用 |
|---|---|
| `requires` | 和 `driver.capabilities` 求交集；缺一个就不给 LLM 看 |
| `timeoutMs` | 超时 → 降级（走路失败就 `come` 或直接报"到不了"） |
| `risk` | `read` / `move` / `build` / `destroy`。**`destroy` 默认禁用**（调研坑 3：它会拆你家） |
| `sayHint` | 模型没给台词时的兜底，别让它沉默 |
| **`postcondition`** | **只对 Goal 级动作有意义**：`inventory.count(stone) >= 16`。Task 停下来时要拿它验一遍（AIBot 那条） |

**换游戏的完整流程 = 换一份 JSON + 换一个 driver。** L2 代码零改动。

### 4.3 日志（对称设计，照抄 events.jsonl）

`actions.jsonl`，每次动作一行：

```json
{"v":1,"at":"2026-11-27T23:10:02.112Z","action":"goto","args":{...},
 "driver":"mineflayer","ok":true,"elapsedMs":8420,"detail":"arrived 1.3 blocks",
 "triggerEventSeq":42}
```

`triggerEventSeq` 指回 `events.jsonl` 里的第几条 —— **"看到什么 → 做了什么 → 结果如何"能串起来**。
这条链是后面调参的唯一依据（今天所有改进都是靠"把 27 张图逐张看"得来的）。

---

## 5. 安全闸（**必须先做，不是可选项**）

宏操作会真的动用户的电脑。先写这四条，再写功能：

抄 AIBot 的 **operating profile**：不是一个总开关，是**每个特权能力独立开关**，并且**默认关**（fail closed）。

| 能力（示例） | 默认 | 说明 |
|---|---|---|
| `injectInput` | **关** | 键鼠注入。不开就永远 dry-run |
| `destroyBlocks` | **关** | 挖/拆。开了也要过建筑白名单 |
| `teleport` | **关** | 瞬移类（作弊边界） |
| `readHidden` | **关** | 读视野外的方块（等于透视） |

另外四道横穿的闸：

| 闸 | 规则 | 为什么 |
|---|---|---|
| **dry-run 默认开** | 不显式 `--live` 就只打印不执行 | 第一次跑一定是观察 |
| **窗口白名单** | keyboard driver 只在标题匹配的窗口注入；焦点变了立刻 `cancel()` | 注入到聊天窗口会发出去 |
| **速率上限** | 每 100ms 最多 1 次注入，每秒上限可配 | 防止失控刷屏 |
| **急停** | `Ctrl+Alt+Q` 或杀进程；**任何异常先 `cancel()` 再说** | 必须有刹车 |

⚠️ **fail closed**：配置读不出来 / 值不认识 / 权限判定异常，一律**当成"没有这个权限"**，
不是"给个默认值放行"（AIBot 原话：invalid values fail closed to strict）。

额外：**玩家建筑保护** —— `mine/collect` 排除"最近 24h 玩家放置的方块"
（MC 侧要 driver 支持；其他场景靠白名单）。

---

## 6. 技术决策（已经比过的，别重走）

### 6.1 Mineflayer 一定是 sidecar，不许进主包

主包铁律：**零运行时 JS 依赖，只 import `node:*`**。Mineflayer 会拖进一长串 prismarine 包。

做法：`drivers/mineflayer/` 独立 `package.json`，子进程 + stdio JSON 行。
主包这边只看见 §4.1 那个接口。

### 6.2 键鼠注入用什么（三选一的实测建议）

| 方案 | 首次延迟 | 每次延迟 | 依赖 |
|---|---|---|---|
| **PowerShell 常驻 + `Add-Type` 编 SendInput** | 1～2s（编译一次） | <5ms | Windows 自带 |
| Python 常驻 + `ctypes` | ~100ms | <20ms | 要有 Python |
| 每次 spawn PowerShell | ~600ms | 600ms | 自带，但太慢 |

**建议先做 PowerShell 常驻**（系统自带，零额外依赖），Python 做备选。
⚠️ 别用 `SendKeys`：它不支持"按住"，而游戏里按住 W 是基本操作。

### 6.3 观察压缩照抄调研 §5.3

```
位置 (128,64,-33) 地下 12 层 | 血 14/20 饿 8/20 | 手持铁镐
背包: 圆石×37 铁矿石×5 木棍×12 面包×2
附近: 僵尸×2 (8格, 正在接近) 岩浆 (北 5格)
当前任务: 挖 32 个铁矿石 (进度 5/32, 已用 3 分钟)
```

150～250 token。**绝对不要喂方块列表**（成本差一个数量级）。

---

## 7. 分阶段（每阶段一个 go/no-go，先量再改）

| 阶段 | 做什么 | 判据 | 成本 |
|---|---|---|---|
| **P0** ✅ | `catalog` + `queue` + **1 个 Goal（`acquire`）** + `dryrun` + `actions.jsonl` | ✅ **2026-11-27 实测**：队列 20 个动作 **621ms**（串行下限 400ms；0 延迟时 20 个 1ms = 自身开销 0.05ms/个）；`acquire` 目标不存在 → `{ok:false,reason:'postcondition_failed'}`（`mine` 那步 `ok:true` 但背包仍 0 个，不谎报）；超时 50ms → 降级 `come` 成功（attempts=2，**超时不重试同一动作**）；暂停 250ms 不误判超时；`driver.injected=0`、`live=false`。单测 153 全绿（新增 56）。详见 `docs/P0-ACTIONS.md` | 1 天 |
| **P1** ✅ | `keyboard` driver（PowerShell 常驻 + SendInput；测试目标改成自写的 TextBox 窗口） | ✅ **2026-11-28 实测 12/12**：63 字混排逐字一致（9.4ms/字）；焦点切走 **26–35ms** 松手且下面的窗口 0 错投；白名单/暂停/恢复全过；速率闸 10 次 921–1012ms（下限 900ms）。详见 `docs/P1-P4-ACTIONS.md` §1 | 1 天 |
| **P2** ✅ | `mineflayer` sidecar：`follow` / `come` / `say` / `goto` / `stop` + 断线重连 | ✅ **真机 10/10**（自建 1.21.11 离线服 + 第二个 bot 当玩家）：连上 1.2s；`goto` 10 格 1.96s；**`follow` 30 秒 p50 6.39 格、92% 在 8 格内**；`cancel` 2ms 返回；`dispose` 进程退出。真机踩到两个坑（pathfinder 的 `goals` 在 default 上、`Movements` 2.x 是单参）已修 | 2 天 |
| **P3** ✅ | 接 DeepSeek 非思考 + **每次唤醒附截图** → 一个动作；参数校验 + 确定性兜底 | ✅ **2026-11-28 真实调用验过**：带图 **p50 146ms / p95 234ms**，10 次调用 0 失败；入 14203 token（缓存 67%）/ 出 491。模型能读出"血满饥饿15、旁边停着小飞机、右边有东西在动"——这些文字里没有，全是从图上看出来的。⚠️ 两个坑：① 默认开思考，必须 `thinking:{type:"disabled"}` 否则 content 空；② `v4-pro` **不收图**（回"我无法查看图片"），看图必须用 `deepseek-flash` | 1 天 |
| **P4** ✅ | 闭环：`events.jsonl` → （可选）LLM → `actions.jsonl` | ✅ 289 帧 / 18 唤醒 / **16 个动作**（真模型 + `--realtime`）/ 0 注入；2 条 `brain_busy` 丢弃（背压）。带动作层 p50 935µs vs 950µs。⚠️ 不加 `--realtime` 时回放比实时快，数字不可比 | 1 天 |

**P0 不做完不许碰 P1**；P1 不做完不许碰 keyboard 之外的 driver。

> **P0–P4 全部落地并验完（2026-11-28 凌晨）**：P0 见 `docs/P0-ACTIONS.md`，P1–P4 见
> `docs/P1-P4-ACTIONS.md`。P1 真机 12/12、P2 真机 10/10（自建 1.21.11 离线服）、
> P3 真模型**看图** p50 146ms、P4 实时闭环 10/15 且 bot 真的在游戏里说了话。单测 208 全绿。
> 唯一没验的：微软设备码登录（P2 只面向离线 / LAN）。

> 第一周的目标不是"能玩"，是**"能跟着我不卡墙"**（调研 §5.4）。别急着接模型。

---

## 8. 已知坑（都在别人或我们身上踩过）

| # | 坑 | 后果 |
|---|---|---|
| 1 | **账号摩擦**：在线模式要微软设备码；LAN 世界默认正版验证 | 引导"开 LAN + 关正版验证"，或者只支持离线/自建服 |
| 2 | **别进公共服**：本质是外挂 | 会被踢、会封号。产品层面直接禁 |
| 3 | **它会拆你家**：Mindcraft 有名的"把树屋当树砍了" | `destroy` 类默认禁 + 玩家建筑白名单 |
| 4 | **卡住是常态**：寻路失败、掉虚空、被水冲走 | 每个动作必须超时 + 降级 + 汇报，不能让模型"等" |
| 5 | **模型自我否定**（鱼眼上踩过） | 历史里说"做不到"就一直做不到 → `forcedTool()` 那种代码闸硬顶 |
| 6 | **独占全屏**：gdigrab 抓黑屏 | 今天验过 `--screen` 能用；但"全屏独占"仍要用户切成窗口化 |
| 7 | **单位混用**：`novelty.push(hsv, t)` 的 `t` 是**毫秒** | 今天按秒写过一次，窗口和热身全错，单测抓出来的 |
| 8 | **出参指向已删对象**：合并后 `track` 还指向被删的那条 | 今天导致同位置报两次。**队列取消动作时同样要真摘掉**，不是打个标记 |
| 9 | **`spawnSync` 卡帧** | 今天提示音踩过：同步起子进程卡 0.7 秒。长活一律异步 |
| 10 | **批处理必须 CRLF + ASCII** | `录制素材.cmd` 的注释里写着，别改 |
| 11 | **"Task 停了"当成"做成了"** | 挖到一半卡住 → 状态机 DONE → 汇报成功 → 玩家发现背包空的。必须有后置条件 |
| 12 | **权限异常时放行** | 判不出来就给默认权限 = 最危险的那种默认。一律 fail closed |

---

## 9. 目录结构（建议）

**已经建好的骨架**（可以直接用，别重复造）：
`actions/minecraft.json`（6 个动作）、`actions/desktop.json`（7 个，只有键鼠原语）、
`scripts/check-actions.mjs`（硬闸：id 重复 / requires 拼错 / risk 不合法 / 缺 timeoutMs / **缺 stop** /
**Goal 缺 postcondition 或用了没实现的谓词** 全部报错）。

```
actions/
  minecraft.json  ← 6 个 action + **2 个 goal**（acquire / follow_player，带后置条件）
  desktop.json    ← 7 个 action，**没有 goal**（只有 input 能力，定不了"完成"）—— 这本身就是示范
```

```
src/actions/
  catalog.js      读 actions/*.json，按 capabilities 过滤，给出 prompt 片段
  queue.js        队列：入队/取消/超时/重试/降级/串行保证
  safety.js       白名单、速率、急停、dry-run 判定
  log.js          actions.jsonl（格式见 §4.3）
src/drivers/
  index.js        注册表 + 选 driver（配置：名字 + 参数）
  dryrun.js       只打印（**默认**）
  keyboard/       index.js + host.ps1（常驻注入器）
  mineflayer/     独立 package.json + child.mjs（stdio JSON 行）
  http/           index.js（现实设备 / IoT）
actions/
  minecraft.json / desktop.json   ← ✅ 已有；再加 home.json（现实设备）
test/
  catalog.test.mjs / queue.test.mjs / safety.test.mjs
```

**和现有代码的关系**：`src/actions/` 读 `events.jsonl`（`src/events-log.js` 写的），
不 import 检测器的任何内部模块 —— 两层之间只通过文件通信。

---

## 10. 开工顺序（第一天的具体动作）

1. 读 `docs/ARCH-SIMPLIFY.md` §16，跑一次 `node scripts/tail-events.mjs --dir out/watch --follow`
   （没数据就先 `待机监视.cmd` 挂 5 分钟）
2. 跑一次 `node scripts/check-actions.mjs` 摸清目录格式（**改目录后必须重跑，退出码非 0 就是有错**）
3. 写 `catalog.js`（读 json + 按 capabilities 过滤）+ `queue.js` + `dryrun.js`，
   跑通"读 events → 选动作 → 打印 → 写 actions.jsonl"
4. 写 `safety.js`（**在写任何真实注入之前**）
5. 单测：队列超时降级、`destroy` 被禁用、dry-run 零注入、`stop` 一定能插队

做完这五步，P0 就完成了。**别在 P0 就接模型。**

---

## 11. 一句话风险提示

这一层和前面几轮最大的不同：**前面只是"看"，错了就少叫一次；这一层会真的动用户的电脑和游戏存档。**
所以顺序永远是 **dry-run → 白名单 → 假目标（记事本）→ 真游戏**，任何一步想跳过都要先问用户。

---

## 12. 参考与协议：**可以直接抄代码，署名就行**

> 用户定的调子（2026-11-27）：*"你给别人署名，可以抄代码，没必要南辕北辙。"*
> 上一版写成了"只抄思想、零行代码"——那是绕远路。MIT 就是让你抄的，只要署名。

### 12.1 结论先给

| 问题 | 答案 |
|---|---|
| AIBot 什么协议 | **MIT**（已核实 LICENSE：`Copyright (c) 2026 zoyluo`） |
| 能抄代码吗 | **能。** 商用、修改、闭源分发都行 |
| 代价是什么 | 只有两条：**保留版权声明** + **保留许可证全文** |
| 有没有传染性 | **没有**。它不要求你也开源（那是 GPL） |
| 要不要放我们仓库里 | 放一份 `THIRD-PARTY-NOTICES.md`，把上面两条写上就够 |

**本项目是 Apache-2.0，MIT 代码并进来是允许的**（宽松 → 严格 是兼容方向）。

### 12.2 抄哪几块最值（这是重点，别抄错地方）

AIBot 的 Java 目录（README 原文）：

```
src/main/java/io/github/zoyluo/aibot
├── action/        # movement, mining, interaction, inventory, building
├── brain/         # LLM requests, tools, authorization-aware dispatch
├── command/
├── coordination/  # shared jobs and idle coordination
├── goal/          # typed goals, planner, executor, postconditions   ← 抄
├── mode/          # strict/operator capability policy                ← 抄
├── persist/       # versioned runtime snapshot and atomic storage    ← 抄
├── task/          # deterministic Task state machines and safety     ← 抄
└── …              # entity · mining · network · observe · pathfinding
```

**要抄的四个目录，共同点是「跟 Minecraft 无关」**——纯策略、状态机、权限、快照，
移植成 JS 没有语言障碍：

| 目录 | 里面是什么 | 移植到你这边对应 |
|---|---|---|
| `goal/` | typed Goal、planner、executor、**后置条件求值** | `src/actions/goal.js` |
| `task/` | 34 个确定性 Task 状态机 + safety 层 | `src/actions/task.js` |
| `mode/` | strict/operator 的**能力策略 + fail closed** | `src/actions/safety.js` |
| `persist/` | 版本化原子快照、stale lease 重开 | `src/actions/persist.js` |

**不要抄的**：

| 不抄 | 为什么 |
|---|---|
| `action/`、`pathfinding` | 那是绑死 MC 世界模型的 Java 实现。我们走 mineflayer，它自带 pathfinder |
| `brain/` 的 tool-calling 封装 | 我们已经有自己的 LLM 接法（DSH 端点，`thinking` 与 `tools` 互斥） |
| 整个 32K 行 / 197 类 | 只需要上面四块的**形状和边界处理**，不是全部搬 |

> ⚠️ **别整包复制**。挑类移植，并在文件头写清楚：
> `// 移植自 mc_aiplayer (MIT, © 2026 zoyluo) —— https://github.com/zoyluoblue/mc_aiplayer`

### 12.3 署名怎么写（照抄这段）

新建 `THIRD-PARTY-NOTICES.md`：

```markdown
# 第三方代码声明

本项目的部分代码移植自以下项目，遵循其原始许可：

## mc_aiplayer / AIBot
- 来源：https://github.com/zoyluoblue/mc_aiplayer
- 许可：MIT License
- 版权：Copyright (c) 2026 zoyluo
- 移植范围：goal / task / mode / persist 的架构与状态机逻辑（已改写为 JavaScript）

MIT License

Permission is hereby granted, free of charge, ...（MIT 全文）
```

**文件头也要标**（否则单独拷走一个文件就丢了声明）：

```js
// 移植自 mc_aiplayer (MIT, © 2026 zoyluo) https://github.com/zoyluoblue/mc_aiplayer
```

### 12.4 仍然成立的两条红线

抄代码 ≠ 加依赖。这两条不变：

1. **四包零运行时 JS 依赖**（只 import `node:*`）：抄过来的代码要**移植成自包含的 .js**，
   不是 `npm i` 进来，也不是 vendor 一个带自己依赖的包。
2. **同步副本不许分叉**：`src/rules/*` 是 see-now 的副本，抄来的东西别往那儿塞。

### 12.5 三个跟开源协议无关、但更该操心的

| 风险 | 说明 |
|---|---|
| **专利** | MIT 不含明示专利授权（Apache-2.0 才有）。这类项目无已知专利主张，属低风险 |
| **商标** | `AIBot`、`Bob` 是它的产品名，**别拿来当我们的名字** |
| **Minecraft 本身** | 开源协议管不到这里。Mojang EULA 对自动化有约束，公共服会反作弊踢人/封号 → **只支持单机 / 自建服 / 离线模式**。本文档不做法律判断，商业化前自己看 EULA |

### 12.6 各参考的协议一览

| 项目 | 协议 | 我们能做什么 |
|---|---|---|
| **AIBot / mc_aiplayer** | **MIT**（已核实） | 抄代码 + 署名 |
| Voyager | MIT（调研 §6 所载） | 同上 |
| Mindcraft | MIT（同上） | 同上 |
| Mineflayer | MIT（同上） | 同上（作为 sidecar 依赖，不进主包） |
| Fabric Loader | Apache-2.0（同上） | 抄代码要保留 NOTICE |
| Player2 | 商业平台，非开源 | **只能调 API，不能抄** |
