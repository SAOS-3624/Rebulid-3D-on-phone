# P1–P4：从"能看"到"能动一点点"

> 2026-11-28 凌晨。P0（目录/队列/后置条件/日志）见 `docs/P0-ACTIONS.md`。
> 这篇讲后面四个阶段：**真键鼠**（P1）、**mineflayer sidecar**（P2）、**模型选动作**（P3）、
> **实时闭环**（P4）。所有数字都是本机实测，没测的会明写"未验"。

## 0. 一屏看完

| 阶段 | 做了什么 | 状态 | 数字 |
|---|---|---|---|
| **P1** | `keyboard` driver：PowerShell 常驻 + SendInput，四道闸 | ✅ 真机验收 12/12 | 宿主 0.8s；打字 9.4ms/字；焦点切走 27ms 内松手；速率闸 10 次 921ms |
| **P2** | `mineflayer` sidecar：独立子进程 + stdio JSON 行 | ✅ **真机 10/10**（1.21.11 离线服） | 连上 1.2s；goto 10 格 1.96s；follow 30 秒 p50 6.39 格、92% 在 8 格内；cancel 2ms |
| **P3** | `brain`：**看图** + 选动作 + 参数校验 + 确定性兜底 | ✅ 14 条测试 + **真实调用验过** | 带图 p50 **146ms** / p95 234ms；10 次调用 0 失败；入 14203 token（缓存 67%）/ 出 491 |
| **P4** | `--watch --actions [--brain]` 实时闭环 | ✅ 实测（含真模型） | 289 帧 / 18 唤醒 / **16 个动作** / 0 注入；3 条因背压丢弃 |

单测：**208 条全绿**（P0 时 160）。`node --test --test-timeout=60000`，约 2.7 秒。

---

## 1. P1：真键鼠（`src/drivers/keyboard/`）

### 1.1 结构

```
host.ps1    常驻注入器：Add-Type 编 SendInput，一行一个 JSON 地收命令
host.js     跟它说话的客户端（按 id 配对、被动事件、死掉叫醒所有等待者）
keys.js     键名 → VK 码（**只这一份表**，host 只收数字）
index.js    driver：白名单、焦点监控、完成判定、松手
```

### 1.2 四道闸（缺一个都不注入）

| 闸 | 规则 | 默认 |
|---|---|---|
| 能力 | `injectInput` 只有严格 `true` 才算开 | 关 |
| 白名单 | `windowTitle` 正则；**不配就一步都不走**（`no_whitelist`） | 空 |
| 焦点 | 开始前查一次，运行中每 50ms 再查；一变就松键 + `focus_lost` | 开 |
| 速率 | 队列层 `injectMinGapMs`(100) + `injectMaxPerSec`(10) | 开 |

**铁律：任何退出路径都 `releaseAll`** —— 正常/取消/暂停/异常/宿主进程死（stdin EOF → finally）。
按住 W 不松手是这类工具的头号事故；`Release-All` 还会**强制补一遍修饰键**（Shift/Ctrl/Alt/Win），
因为打字时 Shift 的抬起是在 C# 里发的，丢包就会粘住。

### 1.3 验收（`node scripts/keyboard-selftest.mjs --yes`，真注入）

```
✓ PowerShell 宿主起来了  726ms
✓ 假目标窗口在前台  「kbtA20624_1」
✓ 63 字混排逐字一致  63 字 / 592ms / 9.40ms 每字 / 4 次注入
✓ 目标窗口没了 → 立刻取消并松手  26ms / focus_lost
✓ 顶上来那个窗口一个字都没收到  0 字
✓ 窗口不在白名单 → 一个键都不发  focus_lost
✓ 暂停期间拒绝注入  cancelled
✓ 暂停期间一个字都没打进去  0 字
✓ 恢复后能继续  type=true｜文本框="w"
✓ 速率闸生效（10 次按键排队）  921ms，下限 900ms（每 100ms 最多 1 次）
```

另有 `node scripts/keyboard-matrix.mjs`：8 组文本（16/17/20/24 字、带空格、中文、大写+符号、
200 字长文本），每组一个全新窗口，**8/8 全对**（93～778ms，长文本最慢）。
连跑 3 轮 24 次无一次错字——这条比 selftest 更适合当"打字正确性"的回归。

多跑几次的波动范围（都在判据内）：焦点取消 **26～35ms**、速率闸 **921～1012ms**（下限 900ms）、
63 字耗时 **592～612ms**。差的是 Windows 定时器粒度（15.6ms），不是逻辑。

### 1.4 踩过的五个坑（都花了时间，别再踩）

| # | 坑 | 现象 | 解法 |
|---|---|---|---|
| 1 | `KEYEVENTF_UNICODE` 全程灌字 | "HELLO-12345 second line" → "HELLO-12345 eeeee…"，**空格之后全变成最后一个字** | 改用 `VkKeyScanW` 逐字发 **真实按键**（该按 Shift 就按），UNICODE 只做中文兜底 |
| 2 | 连发太快 | 丢字 + **乱序**（`abcdeimnopjkl…`） | 字间忙等 `SpinMs`（默认 8ms）。`Thread.Sleep(1)` 在 Windows 上是 15.6ms，不能用，要 `Stopwatch` 自旋 |
| 3 | Win11 记事本会吞键 | 4ms/字丢一半，8ms/字才 100% | 默认 `typeCharSpinMs=8`；200 字多花 1.6 秒，值 |
| 4 | 记事本多标签 + 会话恢复 | 每次 `notepad.exe <临时文件>` 都并进同一窗口；删了临时目录后它去恢复，弹"系统找不到指定的路径"，留一屏空标签 | **测试不用记事本**，用 `test/fixtures/kb-target.ps1`（自己写的 TextBox 窗口，100ms 落盘一次）；记事本只做人工冒烟 |
| 5 | `AttachThreadInput` 硬抢前台 | 想验证"焦点切走"，结果把输入队列挂住（node 被 SIGTERM） | 换成**关掉目标窗口**让系统自己换前台：既真实又不会挂 |

另外两条小的：`Add-Type` 的 .ps1 **必须带 UTF-8 BOM**（否则 PS 5.1 按 GBK 读，中文字符串字面量把 C# 编崩）；
`INPUT` 结构的 union 在 x64 上偏移是 **8** 不是 4（用 `Sequential` 套 `Explicit`，别写死 `FieldOffset(4)`）。

### 1.5 用法

```bash
# 只看：默认 dry-run，一个键都不按
node apps/mc-now/main.mjs --screen --watch --actions

# 真的动键盘：三样必须同时给
node apps/mc-now/main.mjs --screen --watch --actions \
  --live --driver keyboard --allow injectInput --window-title "我的世界|Minecraft"

# 单独验收（会抢焦点，必须 --yes）
node scripts/keyboard-selftest.mjs --yes
```

`--live` 少给一样就直接退出 1，并列出缺什么 —— 没有"猜你想要"的默认。

---

## 2. P2：mineflayer sidecar

### 2.1 为什么是独立进程

主包铁律是**零运行时 JS 依赖**；mineflayer 会拖进一整串 prismarine 包。所以：

```
drivers/mineflayer/          独立包（private，deps: mineflayer + mineflayer-pathfinder）
  child.mjs                  stdio JSON 行：hello/connect/run/cancel/pause/resume/status/dispose
  README.md                  怎么装、连哪种服（单机 LAN / 自建 / 离线；**明确不支持公共服**）
src/drivers/mineflayer/      主包侧适配器（只 import node:child_process / node:url）
```

协议细节见 `drivers/mineflayer/README.md`。要点：
- `run` **阻塞到完成**（`follow` 每 250ms 量距离，超过 `radius*1.5` 才重新寻路），不是发完就 ok；
- `cancel` 先同步 `pathfinder.stop()` + `clearControlStates()` + 逐键松开，再回包（<100ms）；
- 断线由**父进程**重连：1s/2s/4s，3 次；超限后 `run` 直接 `disconnected`，不挂在一个永不 resolve 的请求上；
- 子进程把 `console.*` 全部转成 `log` 事件，stdout 只留 JSON 行；坏行由父进程跳过。

### 2.2 测试（对桩子进程，不装 mineflayer、不连网）

9 条：say 成功、超时→cancel→timeout、cancel 打断阻塞的 run、stop 在任意状态可用、
`mine`→unsupported、断线重连后能继续、重连超限→disconnected、dispose 真的退出、坏 JSON 跳过。

未安装时 `init` 的报错（实测 137ms，不卡）：

```
sidecar hello 失败：mineflayer 没装上：Cannot find package 'mineflayer' imported from
drivers/mineflayer/child.mjs（在 drivers/mineflayer 下跑 npm i）
```

### 2.3 实测（2026-11-28，真 1.21.11 服务器）

自己起了一个**离线模式**的 1.21.11 原版服（超平坦、创造、和平），用第二个 mineflayer bot 当"玩家"：

```bash
# 起服（Java 21；端口 25599；online-mode=false）
java -Xms512M -Xmx1G -jar server.jar nogui
# 验收
node drivers/mineflayer/selftest.mjs --port 25599 --seconds 30
```

```
✓ 假玩家进服  名字 walker
✓ sidecar 连上服务器  1181ms
✓ 动作清单是那五个  follow/come/say/goto/stop
✓ status 有位置/血/饱食度  pos -4.5,-60.0,-8.5 · 血 20 · 饿 20
✓ say 发出去且对方收到  ok｜对方收到 1 条
✓ goto 走到了（不是"发完指令算成功"）  10.0 格 / 1962ms
✓ follow 30 秒跟住了  59 次采样 · p50 6.39 / p95 9.27 格 · 92% 在 8 格内
✓ follow 被 cancel 后立刻返回  2ms / cancelled
✓ stop 能停
✓ dispose 后子进程退出
```

`mineflayer 4.39` + `minecraft-data` **有 1.21.11 的协议数据**（`mcd('1.21.11')` 能解析），所以能直连。

### 2.4 真机踩的两个坑（都在 `child.mjs`，已修）

| # | 坑 | 现象 |
|---|---|---|
| 1 | `mineflayer-pathfinder` 是 CJS，`goals` **只在 `default` 上** | 明明 `npm i` 过，`goto` 还是报"需要 mineflayer-pathfinder" |
| 2 | `Movements` 的签名：**2.x 是 `(bot)`**，1.x 才是 `(mcData, bot)` | 传两个参数 → 构造函数里读 `undefined.blocksByName`，被误判成"没装" |

第 2 条特别坑：错误信息看起来像"依赖没装"，实际是**传参按老版本写的**。
现在 `setupPathfinder` 先按 2.x 调，失败再退回 1.x，两个版本都能用。

### 2.5 怎么接你自己的世界（不用起服）

你玩的是 HMCL + 1.21.11 + Fabric（Fabulously Optimized），**不用装任何东西**：

1. 进游戏，ESC → **对局域网开放** → 记下聊天框里的端口号（比如 `52134`）
2. 跑：
   ```bash
   node apps/mc-now/main.mjs --screen --watch --actions --live \
     --driver mineflayer --allow injectInput \
     --mc 127.0.0.1:52134 --mc-user dsh --brain auto
   ```
3. 你会看到一个叫 `dsh` 的玩家进来，事件触发时它会说话 / 跟着你

⚠️ 单人世界的"对局域网开放"只在你退出前有效；**别连公共服**（那是外挂，会被封）。

---

## 3. P3：大脑（`src/brain/`）

### 3.1 两条路，接口一样

| 大脑 | 花不花钱 | 说明 |
|---|---|---|
| `scripted` | 不花 | P0 那三条规则（`pick.js`），**也是 llm 的兜底** |
| `llm` | 花 | 一次调用选一个动作；超时/坏 JSON/参数越界 → 退回 scripted |

**模型不碰执行**：它只回答"选哪个动作 + 参数"，超时/重试/降级/安全闸全在队列里。
这和 AIBot 那条总纲一致：*LLM chooses intent, deterministic tasks execute.*

### 3.2 prompt 结构（`prompt.js`）——**一张截图 + 几十个字**

模型不是只读文字：每次唤醒都会把**当时的画面**（`events.jsonl` 里的 `sheet`）一起发过去。
不看图它不知道自己在哪、周围有什么，"决策"就只是照着几个数字瞎猜。

```
system: 你是决策层…先看"现在"那格（玩家在哪/血/饿/准星/有没有怪），再说处境，再选动作
        + 动作清单（按 driver 的支持列表过滤）
user:   [图] + 当前：52.5s · 20 格 · 强度 167.2 · 右边 · track 2
        之前：25.0s · 4 格 · 强度 56.8 · 左边下方
```

| 部分 | 体积 | 说明 |
|---|---|---|
| 截图（3 格 / 9 格 PNG） | 292KB → **约 660 token** | 3 格图 1066×1004；watching 事件是 3 格 |
| 观察文字 | 73 字 ≈ 46 token | 时间/面积/强度/方位/最近几条 |
| 动作表（system） | 约 900 字 ≈ 560 token | **可缓存**（实测命中 67%） |
| 每次新增 | 约 1400 token | 图 660 + 文字 46 + 输出 30 |

成本对比（实测）：纯文字 p50 **82ms**；带图 p50 **146ms / p95 234ms**。贵一倍时间、十倍 token，
但这是"能玩游戏"和"瞎按"的区别 —— 所以**没有关掉图的开关**。
（曾经有过 `--no-brain-image`，删了：那等于让模型闭着眼下判断，不是省钱的正确姿势。
要省钱该调 `action.brainMaxInFlight` 或者降低唤醒频率。）

**截图丢了会喊**：`events.jsonl` 里的 `sheet` 找不到时（被 `--keep-frames` 清了），
决策照做但会标 `vision:false`，控制台打一行 `⚠️ 这一帧没有截图`，收尾统计 `blind` 次数。
这个数字长期不该大于 0。

模型输出多了一个 `see` 字段：

```json
{"see":"玩家站在星尘机场的草地上，血条满、饥饿15，右边有东西在动，附近没看到怪",
 "action":"say","args":{"text":"右边有动静"},"say":"右边有动静"}
```

`see` 不参与执行，**只写进 `actions.jsonl` 给你核对"它到底看懂没有"**。控制台也会打一行 `👁`。

### 3.3 校验（`validate.js`）—— 不指望模型守规矩

| 情况 | 处理 |
|---|---|
| 抠不出 JSON / 没有 action | 拒（`bad_json` / `no_action`） |
| 动作不存在 / 不可见（destroy）/ driver 不支持 | 拒 |
| 数字越界 | **夹回去并记录**（和 params.js 一个口径） |
| 类型不对 / 枚举不在表里 / 缺必填 | 拒 |
| 字符串超长 | 截断并记录 |
| 多余参数 | 丢掉并记录 |

被拒不是终点：`createLlmBrain` 会**退回确定性规则**，并在日志里写 `fallbackReason`。

### 3.4 测试（14 条，本地 `node:http` 桩服务器，不联网）

覆盖：围栏 JSON 抠取、合法决策、未知动作/不可见/不支持、越界夹取、类型错误、缺必填、
多余参数、超长截断、prompt 只含支持的动作、200/500/超时、坏 JSON→兜底、500→兜底、
没 key→自动 scripted。

### 3.5 真实调用（2026-11-28，`api.deepseek.com`）

**可用模型**：`deepseek-flash`、`deepseek-v4-pro`（`/v1/models` 实测）。

⚠️ **这两个默认都开思考**：`max_tokens:200` 时 200 token 全进 `reasoning_tokens`，
`content` 是**空字符串**（第一版就栽在这，判定为"抠不出 JSON"→ 全部兜底）。
加 `thinking:{type:"disabled"}` 之后：

| 项 | 数 |
|---|---|
| 延迟 | p50 **82ms**、p95 **100ms**（16 次调用，实时素材 24 秒 / 18 唤醒） |
| 成功 / 失败 / 兜底 | 16 / 0 / 0 |
| token | 入 **10142**（缓存命中 6770，**67%**）/ 出 **449** → 每次约 634 入 / 28 出 |
| 成本 | 按 Flash 谷时价，24 秒这批 ≈ **不到 1 分钱**；挂一天（14 次/小时）≈ **几毛** |

**实际决策**（不是规则，是模型看着图自己选的，原话摘自 `actions.jsonl.saw`）：

```
👁 玩家骑着飞行器停在马路上，血满饥饿0，正前方下方有东西在动，周围是草地和树
👁 玩家在星尘机场的公路上骑着白色载具，血量满、饥饿21，速度显示失速，右边上方有东西在动
👁 玩家站在星尘机场的跑道上，旁边停着一架小飞机，血满饥饿22，右边有东西在动
👁 玩家站在星尘机场的草地上，血条满、饥饿15，右边有东西在动，附近没看到怪
   → say「右边有东西在动，小心点」

seq 强度 241.9 正前上方 → stop（大动静先停手）
```

它读得出来：血条/饥饿数值、载具、飞机、跑道、草地和树、"附近没看到怪"。
这些**文字里一个都没有**，全是从图上看的。

**坏 key 的兜底**（`sk-bad-key` 实测）：`HTTP 401` → 退回 `scripted`，三条动作照常执行，
`actions.jsonl` 里写 `fallbackReason:"llm_failed:HTTP 401 …"`（截断 140 字，不带一长串 request_id）。

用法：

```bash
export DEEPSEEK_API_KEY=sk-...
node scripts/actions-demo.mjs --brain-live        # 3 条事件走真模型
node apps/mc-now/main.mjs --screen --watch --actions --brain auto
node apps/mc-now/main.mjs --file <视频> --watch --actions --brain auto --realtime --limit 24   # 可复现的实时测量
```

---

## 4. P4：实时闭环

### 4.1 接在哪

**两条路都出图，出图之后都进同一个动作层**（这就是用户要的架构）：

```
                        ┌─ 操作时：宏开始 ─→ (攒帧) ─→ 宏结束 ─→ 9 格图 ─┐
  play now ─────────────┤                                                  ├─→ events.jsonl ─→ 大脑（看图）→ 动作 → 回到 play now
                        └─ 待机时：画面变动 ─→ 确认 ─→ 响一声 ─→ 3 格图 ─┘
```

`apps/mc-now/main.mjs` 写 `events.jsonl` 的那一行之后（`writeSheet` 里）：

```js
const rec = eventLog.append({ kind, action, result, sheet, ... });
const picked = runner ? runner.handleEvent(rec, eventLog.seq) : null;   // 同步返回
```

`handleEvent` **同步返回、永不抛**：抓帧循环一帧都不能等它（12fps = 83ms/帧）。

**`kind` 决定模型怎么理解这张图**（写进 prompt）：

| kind | 什么时候 | 图的格数 | 模型要做的事 |
|---|---|---|---|
| `idle` | 待机时画面冒出东西 | 3（之前/中途/现在） | 判断要不要提醒/躲/动手 |
| `action` | 一个宏**做完了** | 9（含"做之前"那格） | **先判断做成了没有**，再决定下一步 |
| `action_mid` | 宏跑了 45 秒还没完 | 9 | 看是不是卡住了 |
| `action_failed` | 宏被打断/超时 | 9（标 `aborted`） | 判断现在什么处境、要不要保命 |

**宏的开始/结束是真的**：`runner` 用 `Object.create(driver)` 包了一层 `run`，在前后发
`onActionStart` / `onActionEnd` → `pipeline.begin()/end({force:true})`。
`force` 是必须的：说一句话只有 200ms，按原来的"太短就并到下一窗"规则根本出不了图，
而闭环要的正是"我做完这个动作，画面现在什么样"。

| 模式 | 行为 |
|---|---|
| 无大脑 | 同步 `pick` → `queue.push` → 立刻返回 |
| 有大脑 | 同步返回 `deciding`，模型在后台想；`brainMaxInFlight=1` → 上一个没回来时不接新事件（`brain_busy`），**宁可少动一次，也别让延迟堆成雪崩** |
| 关窗口 | `runner.drain(3000)` 先等模型回包再等队列；`close()` 把未跑的取消并写进日志 |

**两个防自激的闸**（AI 做完动作 → 出图 → 又进 AI，是能自己喂自己的）：

1. **`stop` 不产生反馈事件**。它不是没做好，是"回到待机等下一次"；给它出一张没变化的图，
   模型只能继续选 `stop`。实测不设这条：20 秒空转 12 圈，白烧 1.6 万 token。
2. **`action.brainChainMaxPerMin`（默认 12）**。一分钟超过就 `chain_limit` 跳过，
   留个底，防止哪天某个动作特别短+画面一直在动。

### 4.2 实测

| 场景 | 结果 |
|---|---|
| `--watch --actions`（289 帧 / 24 秒真实素材） | 18 唤醒 → 18 动作，全部 `simulated:true`，注入 0 |
| 同上 + **真模型 + 看图** + `--realtime` | 20 秒素材：15 唤醒 → **10 个动作**（5 条 `brain_busy`），p50 146ms |
| **闭环（动作完成 → 出图 → 再进 AI）** | 20 秒素材：15 条 idle + **2 条 action** → 11 次决策，0 失败；`stop` 被正确排除在反馈之外 |
| 同上但把截图清掉（`--keep-frames 1`） | 决策照做，但每次都该出现 `⚠️ 这一帧没有截图`（没有开关能关掉看图） |
| 同上但不加 `--realtime` | 24 秒素材 3 秒跑完 → 事件挤在一起，只做 3 条。**这不是 bug，是回放比实时快** |
| 抓帧开销（带 vs 不带动作层） | p50 935µs vs 950µs（无可测差异） |
| `--brain`（离线桩，3 条事件） | 3/3 入队执行，`actions.jsonl` 里 `decidedBy:"llm"` |
| 重启续号 | 同目录再跑，事件 19–23，动作也指 19–23 |

背压的取舍值得记一笔：`brainMaxInFlight=1` 时，**事件间隔 < 决策延迟就丢**。
实时场景（12fps 抓屏，事件间隔 0.5–4 秒）配 82ms 的模型，24 秒里只丢了 2 条；
如果换成更慢的模型或更密的事件，就该调 `action.brainMaxInFlight` 或者干脆让它丢（宁可少动）。

### 4.3 日志多了两个字段

```json
{"v":1,... ,"decidedBy":"llm","fallbackReason":null,"triggerEventSeq":3}
```

`decidedBy`：这一步是模型选的还是规则选的；`fallbackReason`：模型为什么没用上（超时/坏 JSON/参数不对）。
调参时要回答"这次动得对不对"，这两个字段比什么都直接。

---

## 5. 安全总账（四层，默认都不给）

| 层 | 默认 | 谁能打开 | 打开后还受什么限制 |
|---|---|---|---|
| `--live` | 关（dry-run） | 命令行显式 | 还必须给 `--driver` + `--allow`（keyboard 还要 `--window-title`） |
| 能力开关 | 全关 | `--allow injectInput,destroyBlocks…` | 每次 `decide()` 逐动作判定；异常 → fail closed |
| 窗口白名单 | 空 | `--window-title <正则>` | 空 = 拒绝一切注入 |
| 速率 | 开 | 参数调 | 每 100ms 一次 / 每秒 10 次，两道独立闸 |

`destroyBlocks` 还有第二道：目录层 `risk:destroy` 默认不列给模型看（`isVisible`），
真执行时再由 safety 拦一次。

---

## 6. 已知限制（下一轮别当 bug 修）

1. **`say` 在 keyboard 上没实现**：聊天要先按 T（游戏相关），P1 不猜。所以 `--live` 下
   `pick` 选出的 `say` 会被标 `unsupported_by_driver` 跳过；只有 `stop` 能真跑。
2. **微软设备码登录没验**：只验了离线 / LAN（`auth:"offline"`）。在线模式要设备码，P2 不面向那个场景。
3. **模型默认开思考**：不显式 `thinking:{type:"disabled"}` 就会拿到空 content（token 全烧在推理上）。
   客户端已经默认关掉，但换端点/换模型时要重验一次这条。
4. **`follow_player` 仍是 `goal_not_implemented`**：持续型目标要靠 cancel 停，P2 之后再说。
5. **没有 `persist`**：进程重启后队列是空的（AIBot 的 versioned snapshot 没做）。
6. **长文本 200 字 ≈ 1.6 秒**（8ms/字）：这是"不丢字"的代价，别为了快把 `typeCharSpinMs` 调到 0。
7. **Win11 记事本不适合当测试目标**：多标签 + 会话恢复 + 高速输入吞键，三重坑。

---

## 7. 这轮清掉的债（2026-11-28 凌晨）

用户的原话是"先 debug 和删一点屎山代码，避免好几层叠一起的补丁"。按"先修真 bug、再删死代码、
最后才动结构"的顺序做了一遍：

### 7.1 真 bug（都是今晚自己改出来的）

| # | 症状 | 根因 | 修法 |
|---|---|---|---|
| 1 | **没有大脑时闭着自己喂自己**：`say` 做完 → 出图 → 又进选择器 → 又 `say`，40 秒刷 2600 条 | 动作完成图无条件回灌给选择器，而选择器只看"变化了多少"，看到"刚说完话"的事件就再说一句 | 宏窗口那套**只在接了大脑时挂上**；没大脑就退回原来"每 N 秒一张" |
| 2 | `actions.jsonl` 里 `vision:true` 但根本没发过图（scripted 决策） | 用 `vision !== false` 判的，`undefined` 也算 true | 改 `=== true`，只有明确带图的决策才是 true；`blind` 也只在 llm 决策里数 |
| 3 | 中途那张图（`action_mid`）没有动作名、时长写死"45 秒" | 写 `writeSheet` 时没传 meta | 记 `currentAction` / `macroStartAt`，按真实时长写 |

### 7.2 删掉的重复与错层

- **`brainRef` 删了**：它只是修"`brain` 作用域"那次留下的补丁，现在函数作用域只有一个 `brain`。
- **`--actions-live` 别名删了**：文档早就写着"没有这个参数"，代码里却还留着一条别名，两头不一致。
- **`NO_FEEDBACK = new Set(['stop'])` 挪进动作目录**：改成 `actions/*.json` 里的 `"feedback": false`。
  "这个动作做完要不要叫醒 AI"是动作的属性，不该硬编码在命令行里；加新动作的人不用再去改 bin。
- **CLI 拆成 `src/cli.js`**：`apps/mc-now/main.mjs` 从 577 行降到 501 行，参数表和帮助文本搬出去，
  只做纯解析、不碰文件与进程，于是能单测。新增一条不变式测试：
  **帮助里写的每个开关，解析器都必须认识**（防止文档和代码再次走散）。
- **driver 包装提成 `wrapDriverWithHooks()`**：原来是内联在工厂里的 20 行，现在单独可测
  （getter 不被拍平、`list()` 还在、抛异常也先通知 `onEnd` 再往外抛）。

### 7.3 单测

**223 条全绿**（P0 时 160 → P1–P4 208 → 现在 223）。新增 11 条：

- `test/cli.test.mjs`（8 条）：默认值、三种输入源、`--set` 折算、`--mc` 拆端口、帮助↔解析器一致性
- `wrapDriverWithHooks`、事件字段落盘、宏开始/结束通知（3 条）
