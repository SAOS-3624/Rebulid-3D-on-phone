# P0 动作层：catalog / queue / goal / safety / dryrun / log

> 2026-11-27 夜。状态：**P0 完成，全链路 dry-run 可跑，零真实输入**。
> 方案见 `HANDOFF-MACRO-20261127.md`；本文只说"做了什么、怎么演、数字是多少"。
> 后续阶段（P1 真键鼠 / P2 sidecar / P3 大脑 / P4 闭环）见 **`docs/P1-P4-ACTIONS.md`**。

---

## 0. 一句话

`events.jsonl` → 选一个动作 → 串行队列执行（超时/重试/降级/取消/暂停）→ 验后置条件 →
写 `actions.jsonl`（每条带 `triggerEventSeq` 指回事件）。**这一轮没有任何键鼠注入代码。**

---

## 1. 做了什么

| 文件 | 干什么 | 关键决策（不是"实现了接口"那种废话） |
|---|---|---|
| `src/actions/catalog.js` | 读 `actions/*.json`，按能力过滤，拼 prompt 片段 | 过滤**分两层**：`canRun`（driver 物理上能不能做）和 `isVisible`（要不要给模型看）。混成一层会导致"风险闸把 Goal 的计划也挡掉" |
| `src/actions/queue.js` | 串行队列 + 超时 + 重试 + 降级 + 取消 + 暂停/续 | **超时不重试**（超时=这条路不通，重试只是再卡一遍，直接走降级）；暂停时**超时计时也停**，续上接着算剩余时间 |
| `src/actions/goal.js` | `acquire` + 后置条件 DSL（5 个谓词） | 执行完**必须再验一遍**；验不过返回 `postcondition_failed`，不是 `ok:true`（坑 11） |
| `src/actions/safety.js` | 能力级开关（默认全关）+ dry-run + 速率闸 + 急停 | dry-run **不跳过安全闸**，而是返回 `wouldDeny`：告诉你"真跑会被谁拦" |
| `src/drivers/dryrun.js` | 只打印不执行 | 文件里**不存在**注入通道（不是靠 `if` 分支）；`injected` 恒为 0 |
| `src/drivers/index.js` | driver 注册表 + dry-run 默认 | `live !== true` 就一定是 dryrun，配置写 mineflayer 也一样；`live` + 未实现 → 直接抛错，不许悄悄降级 |
| `src/actions/log.js` | `actions.jsonl` + 读事件行号 | `triggerEventSeq` = `events.jsonl` 的**行号（1 起）** |
| `src/actions/pick.js` | **额外**：P0 的确定性选择器（P3 换成 LLM 只改这一个文件） | 三条规则：同 trackId 去重、强度≥200 先停手、其余报方位 |
| `src/actions/runner.js` | **额外**：把上面这套接进 `--watch` 的实时链路 | `handleEvent()` **同步返回、永不抛**（抓帧循环里抛一次就瞎了）；`drain(maxMs)` 有上限，不会被卡住的动作拖死 |
| `scripts/actions-demo.mjs` | 当场演示 / 冒烟 | `--bench` 顺便量串行吞吐；`--live` 直接退出 1 |

参数全部进 `src/params.js`（`action.*`，名字带单位）：`retryMax` `retryBackoffMs` `cancelGraceMs`
`injectMinGapMs` `injectMaxPerSec` `queueMaxDepth` `pickBigStrength` `pickDedupeSec`。

---

## 2. 怎么演示

```bash
cd D:/deepseek/3-Life/dsh-play-now

node scripts/actions-demo.mjs            # 3 条事件 → 3 个动作，全 dry-run
node scripts/actions-demo.mjs --goal     # 目标不存在 → postcondition_failed
node scripts/actions-demo.mjs --goal-ok  # 背包已有 → already_satisfied
node scripts/actions-demo.mjs --bench    # 20 个动作，量串行吞吐
```

`out/watch/events.jsonl` 没有数据时，脚本自己造 3 条样本（`out/actions/events.demo.jsonl`，
`source:"demo"`，一眼能看出不是真的）。

### 2.1 三条事件 → 三个动作（实测输出）

```
事件：out\actions\events.demo.jsonl（样本，source=demo） 取 3 条

── 执行（全部 dry-run） ──────────────────────────────────────
[dryrun] say {"text":"左边下方有东西"}
[dryrun] say → ok
[seq=1] say {"text":"左边下方有东西"} → ok · 0ms · 强度 56.8（左边下方）
[dryrun] say {"text":"右边有东西"}
[seq=2] say {"text":"右边有东西"} → ok · 0ms · 强度 167.2（右边）
[dryrun] stop {}
[seq=3] stop {} → ok · 0ms · 强度 241.9 ≥ 200（正前上方）

队列：{"pushed":3,"ok":3,"failed":0,"cancelled":0,"pending":0,"depth":0,"simulated":3,"logErrors":0}
日志：out/actions/actions.jsonl（3 行）
零注入证据：driver.injected=0｜simulated 3/3｜live=false

✓ 读到 3 条事件   ✓ 选出并执行 >=1 个动作
✓ 每条都写了 actions.jsonl（带 triggerEventSeq）   ✓ 零真实输入
```

`actions.jsonl` 的一行（注意 `triggerEventSeq:1`）：

```json
{"v":1,"at":"2026-11-27T15:09:11.280Z","action":"say","args":{"text":"左边下方有东西"},
 "driver":"dryrun","ok":true,"elapsedMs":0,"detail":"dryrun（没有执行任何真实操作）",
 "reason":null,"simulated":true,"attempt":1,"taskId":"t1","fallbackOf":null,"triggerEventSeq":1}
```

### 2.2 目标不存在 → 不谎报成功

```
── 目标 acquire（背包 空） ──────────────────────────────────
{
  "ok": false,
  "goal": "acquire",
  "reason": "postcondition_failed",
  "detail": "没做到：inventory.count(stone) = 0，要求 >= 16",
  "steps": [{ "actionId": "mine", "ok": true, "detail": "dryrun（没有执行任何真实操作）" }],
  "deficit": { "item": "stone", "want": 16, "have": 0 }
}
```

**这一步是 P0 的重点**：`mine` 那一步确实"成功发出去"了（`steps[0].ok = true`），
但背包还是 0 个 → 判 `postcondition_failed`。这就是"Task 停了 ≠ 任务成功"。
`deficit` 是留给 P3 的：下一轮该补 16 个，不是重新规划整件事。

（dry-run 下 `acquire` **必然**是 `postcondition_failed`——它没真的挖。这不是 bug，
是"我们没有把发完指令当成做成了"的证据。）

### 2.3 接进 `--watch`（真实素材端到端）

动作层不只活在演示脚本里，它已经挂在待机监视的写事件那一行上：

```bash
node apps/mc-now/main.mjs --file "<视频>" --watch --actions --limit 24 --out out/actions-e2e
```

实测（`2026-09-22 13-47-06.mp4`，24 秒，289 帧，18 次唤醒）：

```
🎮 say ← seq=17 · 强度 189.4（左边）（dry-run）
🔔 ▸ 017-watch-watch.png  1066×1004  3 格  325KB  fel
...
动作日志：处理 18 条事件 → 排队 18（跳过 0）· ok 18 / 失败 0 / 取消 0
  dryrun：真实注入 0 次（live=false）
```

| 项 | 带 `--actions` | 不带（对照） |
|---|---|---|
| 唤醒条数 | 18 | 18 |
| 每帧管线 p50 / p95 / max | 935µs / 27.1ms / 49.1ms | 950µs / 27.6ms / 50.4ms |

**动作层对抓帧循环的开销 = 噪声级**（差异在 ±1.5% 内，比测量抖动还小）：18 次事件，
每次只做一次目录查表 + 一次 `queue.push`，执行全在后台。
⚠️ p95/max 的 27/49ms **不是动作层**——289 帧里有 18 帧要合成 9 格图（6.2%，正好压在 p95 上），
那是出图成本。别看着 p95 去"优化动作层"。

`handleEvent()` 是**同步返回**的（单测断言 <40ms，实际 <1ms），并且**永不抛**——
抓帧循环里抛一次，整个监视器就瞎了。

**重启续号也已经验过**：同一个 `--out` 目录再跑一次，事件接着写第 19–23 行，
`actions.jsonl` 的 `triggerEventSeq` 也是 19–23（不是从 1 重来）。
这条靠 `events-log.js` 启动时从文件里数行数（`seq`），`count` 仍然是"本次运行写了几条"。


---

## 3. 数字

| 项 | 数 | 口径 |
|---|---|---|
| 单测 | **160 条全绿**（新增 63） | `node --test --test-timeout=60000`，~2s |
| 新增单测分布 | catalog 7 / queue 12 / goal 9 / safety 11 / dryrun 6 / log 5 / pick 6 / runner 6 / events-log +1 | |
| 队列压测 | 20 个动作 / **621ms** / 32.2 个每秒 | 每个动作模拟 20ms，理论下限 400ms |
| 队列自身开销 | 20 个动作 / **1ms**（0.05ms/个） | 模拟耗时 0 |
| 端到端（`--watch --actions`） | 289 帧 / 18 唤醒 / 18 动作 / **0 注入** | 24 秒真实素材，见 §2.3 |
| 动作目录 | 13 个动作 / 2 个目标 / 2 个场景 | `check-actions.mjs` 全过 |
| 真实注入 | **0 次** | `driver.injected === 0`，`live === false` |

⚠️ 压测的 621ms vs 400ms 下限：差的是 **Windows 定时器粒度（~15.6ms）**，
不是队列开销（0 延迟时 20 个 1ms）。别把这个数当"性能问题"去优化。

---

## 4. 安全模型（四条闸，都在 `safety.js`）

| 闸 | 规则 | 默认 |
|---|---|---|
| 能力 | `injectInput` / `destroyBlocks` / `teleport` / `readHidden` 各自独立，**只有严格 `true` 才算开** | 全关 |
| 风险映射 | `read`→无、`move`/`build`→`injectInput`、`destroy`→`injectInput`+`destroyBlocks`；动作可用 `needs` 追加 | — |
| 速率 | `injectMinGapMs`（100ms）与 `injectMaxPerSec`（10）两道独立闸，谁先撞上按谁等；dry-run 不受限 | 开 |
| 急停 | `safety.stop()` → 之后一律 `emergency_stop`；`queue.cancelAll()` / `stop` 插队 | — |

**fail closed 的五个入口**（每个都有单测）：未知能力名、非布尔值、未知 risk、空动作、
判定过程抛错。另加两条：`requires` 写错能力名 = 缺能力（`catalog`）；`cancel` 后
driver 超宽限期不停 = **关闭整个队列**（不许在还在动的 driver 上接着发动作）。

---

## 5. 和 AIBot（MIT）的关系

抄的是**形状**，不是代码：Goal 类型化 + 后置条件、能力级 fail closed、确定性 Task 状态机、
取消/暂停是一等公民。`action/`、`pathfinding`、32K 行规模、evidence bundle **没抄**
（绑 Java 世界模型，抄了没用）。署名与 MIT 全文见 `THIRD-PARTY-NOTICES.md`，
每个相关文件头也有一行。

为什么自写而不是移植：原实现是 Java + 绑 Minecraft 世界模型，逐行翻过来会带进一堆
用不上的抽象；P0 只需要 4 个文件、可单测、零依赖。

---

## 6. 已知限制（下一轮别当 bug 修）

1. **`acquire` 的计划只有一步**（`mine`）。P2 接 mineflayer 后要换真 plan（找方块→靠近→挖→捡）。
2. **没有 `persist`**：进程重启后队列是空的（AIBot 的 versioned snapshot 留到 P2/P3）。
3. **没有世界视图的真实现**：`createWorldView()` 是给 dry-run 和测试用的仪表盘，P2 由 driver 提供。
4. **选择器不是智能**：三条确定性规则，只为把管子接通；P3 换成 LLM 时只改 `pick.js`。
5. **`follow_player` 没实现**：`goal_not_implemented`（P2 的持续型目标，靠 cancel 停）。
6. **`stop` 插队的延迟 = `cancelGraceMs`**：driver 秒停就是 0ms，driver 不听话就是 500ms 后关队列。
7. **队列满会拒绝**（`queueMaxDepth` 16，写一行 `queue_full`）：dry-run 瞬间完成所以撞不到，
   但 P1 起一个动作 30 秒 + 活跃场景（实测 2700 次唤醒/小时）必然撞上——那是**背压**，
   不是 bug。要么调大深度，要么在 pick 层加"忙时只记不排队"。

## 7. 下一轮入口

- **P1**：`drivers/keyboard/`（PowerShell 常驻 + `Add-Type` SendInput，别用 `SendKeys`）→
  只用记事本验证：打字 100%、焦点切走 ≤100ms `cancel()`、速率闸生效。
- 闸已经在了：`live` 之外的路径一条都不通，P1 只需要实现 `run/cancel/pause/resume` 四个方法。
