# dsh-play-now-mineflayer（P2 sidecar）

mineflayer 的**独立子进程**。主包零运行时依赖，不能把 mineflayer 和 prismarine-* 一串包塞进去，
所以它们只装在这里；主包 `spawn` 这个子进程，用 **stdio 的 JSON 行**说话。

```
主包 src/drivers/mineflayer/index.js
   │  spawn(node drivers/mineflayer/child.mjs)
   │  stdin/stdout 一行一个 JSON
   ▼
drivers/mineflayer/child.mjs  ──import──▶  mineflayer
                                             └─ mineflayer-pathfinder
```

## 安装

```bash
cd drivers/mineflayer
npm i
```

会装 `mineflayer@^4` 和 `mineflayer-pathfinder@^2`。**不需要**在主包根目录装任何东西，
主包 `package.json` 也不用改。

`child.mjs` 是懒加载 `import('mineflayer')` 的：没装时 `hello` 会回一条明确错误
（“mineflayer 没装上：……（在 drivers/mineflayer 下跑 npm i）”），子进程不会崩。

## 起法

正常情况不用手动起，主包适配器会：

```js
import { createDriver } from './src/drivers/mineflayer/index.js';
const d = createDriver({ host: '127.0.0.1', port: 25565, username: 'dsh', auth: 'offline' });
await d.init();
await d.run('say', { text: 'hi' });
await d.dispose();
```

调试时可以手动跑：

```bash
node drivers/mineflayer/child.mjs
{"id":1,"op":"hello","version":1}
{"id":2,"op":"connect","host":"127.0.0.1","port":25565,"username":"dsh","auth":"offline","version":false}
{"id":3,"op":"run","action":"say","args":{"text":"hi"},"timeoutMs":5000}
{"id":4,"op":"dispose"}
```

## 连哪个服

| 场景 | 怎么连 | 说明 |
|---|---|---|
| **单机 + 开放到 LAN** | 游戏里“对局域网开放”，把聊天栏显示的端口填进 `port`（不一定 25565） | 最省事，`auth: 'offline'` |
| **自建服务器**（本地/自己机器） | `host` 填 IP，`port` 填服务器端口 | 离线模式服直接用；正版验证服要 `auth: 'microsoft'` |
| **离线模式** | `auth: 'offline'`，用户名随便 | 默认值，P2 主要验证路径 |
| 正版在线模式 | `auth: 'microsoft'` | mineflayer 会走设备码登录；P2 没在这台机器上验过 |

### 明确不支持公共服务器

**不要把 bot 连到别人的公共服务器。** 原因不是技术做不到，而是：

- 多数公共服规则禁止 bot / 自动挂机，连上去就是违规，可能连坐封号；
- 公共服有反作弊、频繁传送、领地保护，`follow`/`goto` 会被踢或卡住；
- 用别人的服务器做自动化测试，影响的是别人的玩家。

这个 sidecar 只面向**你自己的单机世界 / 你自己的服务器**。

## 支持的动作（P2 只有五个）

| action | args | 完成判定 |
|---|---|---|
| `follow` | `{ radius?: 2..8 }` 默认 4 | 每 250ms 量一次与最近玩家的距离；超过 `radius*1.5` 就重新寻路，进圈就停。持续型，靠 `cancel`/超时结束 |
| `come` | `{}` | 走到最近玩家 2 格内才返回 |
| `say` | `{ text }`（≤120 字） | `bot.chat` 调用成功 |
| `goto` | `{ x, y, z }` | `pathfinder.goto` 到 1.5 格内才返回 |
| `stop` | `{}` | 停寻路 + `clearControlStates()` + 逐个松开控制键，任何状态都返回成功 |

其它动作（如 `mine`）返回 `{ ok:false, reason:'unsupported' }`，不会“假装做了”。

## 取消 / 暂停 / 断线

- **cancel**：立刻 `pathfinder.stop()`、`setGoal(null)`、松开 W/空格等所有控制键，然后在
  100ms 内回 `{ok:false,reason:"cancelled"}`。只置标志不停寻路的话，人会一直往前跑。
- **pause**：停寻路 + 松键，动作循环进入等待；**resume** 后从当前进度继续（follow 继续跟、
  goto/come 重新算到同一目标的路径），不是把整个动作重做。
- **断线**：子进程发 `{"event":"disconnect","reason":"..."}`；主包适配器自动重连，
  退避 1s / 2s / 4s，最多 3 次。重连也失败后，后续 `run` 一律返回
  `{ok:false,reason:"disconnected"}`，不会永远挂着。

## 已知限制

1. **公共服务器不支持**（见上）。
2. `follow`/`come`/`goto` 依赖 `mineflayer-pathfinder`；没装时这三个动作会返回失败并说明原因，
   `say`/`stop` 仍可用。
3. P2 只做 5 个动作；`mine`/`collect` 等 `destroy` 类动作留给 P3，默认禁用。
4. 寻路是格子级 A*，遇到水、脚手架、玩家堵门、未加载区块可能走不过去；`come`/`goto`
   有有限重试，仍失败就返回 `failed`，不会无限重试。
5. `follow` 跟的是“最近的玩家”（不含 bot 自己），不是按名字指定；P2 没做目标选择。
6. 正版 `auth: 'microsoft'` 的设备码登录流程未在本机实测；P2 只在离线/LAN 场景下验证。
7. 单机“对局域网开放”的端口每次可能变，需要从游戏聊天栏抄到 `port`。
8. 子进程只认一行一个 JSON；非常大的一行（> 几 MB）没有做上限保护，正常协议消息远小于这个量级。

## 协议速查

父 → 子（每条带 `id`，子进程回同 `id`）：

```
hello    {version:1}
connect  {host,port,username,auth,version}
run      {action,args,timeoutMs}
cancel   {}
pause    {} / resume {}
status   {}
say      {text}
dispose  {}
```

子 → 父主动事件（无 `id`）：

```
{"event":"ready"}                         启动、协议就绪（一次）
{"event":"log","level":"info","msg":"..."}
{"event":"status","connected":true}
{"event":"disconnect","reason":"..."}
```

`run` 的成功/失败：

```
{"id":3,"ok":true,"detail":"..."}
{"id":3,"ok":false,"reason":"cancelled|timeout|failed|unsupported","detail":"..."}
```

## 测试

主包侧测试全部跑 `test/fixtures/mineflayer-stub.mjs`，**不装 mineflayer、不连 25565、不碰网络**：

```bash
node --test --test-timeout=60000 test/drivers-mineflayer.test.mjs
```
