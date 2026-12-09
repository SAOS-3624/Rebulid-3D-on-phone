# Bot 联机 —— 现在的链路、这次修了什么、以后怎么扩（2026-11-28）

> 起因：用户要「优化一下这个 Bot 的联机，让它适配 PlayNow」。
> 结论：**能连不等于连对**。这次把「端口发现 → 版本协商 → 连接参数 → 断线处理」四段都按
> 真机踩过的坑 tighten 了一遍，并且把 `--mc auto` 从"TCP 连上了就算"改成"真的讲 MC 协议才算"。

---

## 1. 三条腿，缺一条 AI 就是瞎的

```
     ┌────────────────────┐        协议（方块/坐标/聊天）        ┌──────────────┐
     │  dsh (mineflayer)  │ ───────────────────────────────────▶ │              │
     │  协议级 bot        │ ◀─────────────────────────────────── │  服务端       │
     └────────────────────┘        没有图像！                    │  (独立服 /    │
                                                               │   单人 LAN)   │
     ┌────────────────────┐        它自己渲染出来的帧            │              │
     │  cam (真客户端)     │ ───────────────────────────────────▶ │              │
     │  只渲染、不操作     │                                      └──────────────┘
     └────────────────────┘
              │
              │  framebuffer（native）/ 客户区（window）
              ▼
        PlayNow 的一张动作图
```

- **bot 有状态没画面**：mineflayer 拿得到坐标、方块、血量、聊天，拿不到一个像素。
- **cam 有画面没决策**：它是个真客户端，但没人给它按键。
- 所以两个**必须进同一个世界**。这是联机部分唯一真正的需求。

---

## 2. 三种拓扑，坑完全不一样

| | 单人「对局域网开放」 | 独立服（`D:\Minecraft\server`） | 远程服 |
|---|---|---|---|
| 端口 | **每次随机** 49152–65535 | 固定（`server.properties` 的 `server-port`） | 已知 |
| 账号 | `online-mode` 必须 **false** | 同上（`online-mode=false`） | 通常 true → 离线 bot **进不去** |
| 谁开服 | 玩家点一下 | `开服.cmd` | 别人 |
| 主要坑 | `server.properties` 在**存档目录**里；改完要重开 LAN | OP 名单只在启动时读 | 会话/白名单/反作弊 |

**这张表里最容易误判的一条**：`online-mode=true` 时，mineflayer **能进**（它不发签名），
真客户端反而进不去（"登录失败：无效会话"）。所以"bot 连上了但 cam 连不上"不是网络问题，
是服务端配置问题。

单人 LAN 的 `server.properties` 在 `<gameDir>/saves/<世界名>/server.properties` ——
`IntegratedServer` 用的是 `DedicatedServerSettings(session.getLevelDirectory())`。
写在 gameDir 或版本目录**完全不会被读**。验证方法：重开 LAN 后文件被**补全成几十行** = 读到了；
原样不动 = 位置错。

---

## 3. 这次改了什么

### 3.1 端口发现：从「TCP 能连」升级到「真的讲 MC 协议」

以前：日志里读到最后一次 LAN 端口 → `net.connect` 一下通了就认。
问题：日志是**历史**，端口会被系统回收给别的程序。连到别人身上，mineflayer 收到一堆乱码，
报出来的错跟真实原因毫无关系。

现在（`src/discover.js`）：

1. `pingServer(host, port)` —— 走完整的 **Server List Ping**：握手（next state=1）→
   状态请求 → 读 JSON。拿得到 `version.name` / `version.protocol` / `motd` / `players`。
2. `findServer()` —— 候选源按优先级排：`--mc` 显式指定 → 独立服的 `server.properties` →
   游戏日志里的 LAN 端口 → 局域网广播；**每个候选都 ping**，只留真的会讲 MC 协议的。
3. 排序偏好：**在线人数 > 0** 的那个（说明玩家就在这个世界里）→ 独立服（端口稳）→ 日志新的。

实测（本机独立服）：

```
$ node apps/mc-now/act.mjs --discover --mc auto
  25565  1.21.11  「AI playground」  在线 0/8  D:\Minecraft\server\server.properties
```

顺带把协议版本也拿到了 —— 直接塞给 mineflayer 的 `version`，不让它再猜一次
（服务器前面挂代理/隐藏版本时，自动探测会猜错）。

### 3.2 连接参数：省带宽 + 别自己把自己判死

`drivers/mineflayer/child.mjs` 的 `createBot` 加了三项，每一项都对应一个具体的失败：

| 参数 | 值 | 为什么 |
|---|---|---|
| `viewDistance` | `4` | bot 只关心身边几格。服务端按 12 给它推区块，等于白烧带宽 —— **单机开 LAN 时这笔账记在玩家那一帧上**（同一个 JVM） |
| `checkTimeoutInterval` | `90000` | 默认 30s 收不到 keepalive 就断。一条 `walk` 能跑 30 秒，单机存档保存卡一下就被判超时，整条动作白做 |
| `respawn` | `true` | 死了必须自己重生。否则 bot 躺着不动，上层只看到"动作全部超时" |

### 3.3 超时倒挂（这个是纯 bug）

父进程 `request('connect', …, connectTimeoutMs=10000)`，子进程等 `spawn` 是 **30000**。
于是：连一个正在生成区块的单机世界，15 秒才 spawn → **父进程 10 秒就超时** →
报「sidecar 响应超时：connect」。看着像 sidecar 挂了，其实是客户端慢。

现在：`connectTimeoutMs` 默认 **45000**，`spawnTimeoutMs` 显式传给子进程（默认 30000）。
两个数在一处对齐，不会再倒挂。

### 3.4 断线分类：有些原因重连只会更糟

`classifyDisconnect()`：

| 原因 | 判定 | 为什么 |
|---|---|---|
| `You logged in from another location` | **致命** | 同名玩家在别处登录。你再连一次会把人挤下线，来回互踢 |
| `Invalid session` / `Failed to verify username` | **致命** | `online-mode=true` + 离线登录，重试三次只是把同一句话打印三遍 |
| `Outdated client` / `unsupported protocol` | **致命** | 版本对不上，提示用 `--mc-version` |
| 白名单 / 封禁 | **致命** | 重试无意义 |
| `Server closed` / `ECONNRESET` / socket 断 | 可重连 | 1s / 2s / 4s 退避 |

致命原因**直接置 `connectionFailed`**，后续 `run` 立刻返回 `disconnected`，
不会挂在半空中等一个永远不来的回包。

### 3.5 死亡不再是"静默失败"

`death` 事件单独报一条，带位置 + 最后一条聊天（"你被僵尸杀死了"就在那条里）：

```json
{"event":"death","pos":{"x":12.5,"y":64,"z":-3.2},"lastChat":"dsh 被僵尸杀死了"}
```

`respawn` 之后再来一条。没有这两条事件，AI 只能看到"动作全部超时"，查不出为什么。

---

## 4. 让 cam 看见**bot 的视角**（这需要 op）

现在 cam 和 bot 是两个人站在同一个世界里，位置无关 —— cam 拍的是它自己站的地方。
如果要让 cam 拍 bot 的第一人称，三条路：

| 做法 | 谁执行 | 需要 | 备注 |
|---|---|---|---|
| `/gamemode spectator cam` + `/spectate dsh` | 在 cam 里手打 | 作弊/op | 最稳，画面就是 bot 眼睛 |
| `/execute as cam run spectate dsh` | **bot 代打** | bot 是 op | 不用碰 cam 的键盘 —— 推荐 |
| `/tp cam dsh` 每几秒一次 | bot 代打 | bot 是 op | 不是第一人称，但视角一致 |

`/execute as cam run spectate dsh` 这条值得记：**命令以 cam 的身份执行**，
所以不需要去 cam 那个窗口里打字（那要走 UNICODE 灌字，P1 的那堆坑）。
独立服的 `ops.json` 是手写 UUID（抄 `usercache.json`），**只在启动时读，改完要重启**。

> ⚠️ bot 进 `spectator` 就不能动了（穿墙、无碰撞）。PlayNow 的动作层要真的走路挖方块，
> 所以 bot 得留在 survival/creative —— 只能让 **cam** 变成 spectator。这两个不要搞混。

---

## 5. PlayNow 三件套的适配矩阵

| 组件 | 要什么 | 从哪来 | 断了会怎样 |
|---|---|---|---|
| 动作层（driver） | 状态 + 执行 | mineflayer（协议级） | 动作全部 `disconnected`，必须重连 |
| 画面层（capture） | 一帧像素 | cam 的 framebuffer（native）/ 客户区（window） | 少一格图，动作照做（`grabFrame` 返回 null 不抛） |
| 唤醒层（gate） | 帧差 | 同画面层 | 退化成"定时问一次" |

**关键设计：画面可选，状态必需。** 这条不是偷懒 —— 现实设备（小车、摄像头）天生有画面，
但 MC 的协议级 bot 天生没有。所以架构上不能让"没画面"变成硬失败。

---

## 6. 已知限制 / 下一步

- **bot 和 cam 是两个进程，位置不会自动同步**。要"跟着走"就得上面那三条路之一，都需要 op。
- **远程服基本没戏**：`online-mode=true` + 微软登录 + 反作弊。PlayNow 定位是本地/局域网。
- **没做多 bot**：一个会话一套 `(bot, cam)`。多 bot 要改 `docs/AI自己玩-执行方案-20261128.md` 里那个队列。
- **cam 的 `pauseOnLostFocus:false` 必须留着**：它被挪到屏幕外，如果失焦就停渲染，
  native/window 两条通道都会拿到冻结帧 —— 看起来像"AI 卡住了"。
