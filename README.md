# dsh-play-now

**一个动作，一张图。** 首帧末帧给大格，中间按权重缩 —— 让 AI 陪玩时"看得见自己干了什么、干成了没有"。

> 阶段 1：**管线**。插件接线（cordis / 工具 / 会话）等这一版验完再接。

## 分层：两块基础 + 三个应用

**分界线只有一条：验收怎么算过。** 但代码是**分层**的，不是三个平行的仓库。

| 层 | 目录 | 一句话 | **验收** |
|---|---|---|---|
| base | `packages/visual` | 看到什么（深度/位姿/地图/认东西） | 重建指标 + 认怪 12/12 |
| base | `packages/plan` | 能不能走、怎么走、多快走（走行图/A*/小地图/导航/伺服） | 点一个标号 → 到；误差 ≤ 0.6 m |
| base | `packages/core` | 抓帧/出图/LLM/窗口 —— 谁都能用 | 一个项目都不 import（否则不通用） |
| 应用 | `apps/mc-now` | MC 考场（当前重点） | 点标号走过去 + 砌墙改道 + 台阶 |
| 应用 | `apps/play-now` | 任意游戏（只靠画面） | 3 个不同类型的游戏各 1 个任务 |
| 应用 | `apps/robot` | 现实小车 | 一条有门槛的室内路线 |

> **视觉与规划是同级、依赖单向**：plan 可以用 visual，visual **绝不**认识 plan。
> 走行图那一步是注入的（`run(scene, opts, { walkPlan })`），有测试钉着。
> 为什么不能合成一个：①要低延迟小算力、②什么都能接、③有真值可考，三者最优解互相打架。

### 每一层不许做什么（12 条会红的测试钉着）

| 目录 | 不许做什么 |
|---|---|
| `packages/visual` | 不认识规划/游戏/伺服 |
| `packages/plan` | 不认识 core/apps（可以 import visual） |
| `packages/plan/servo` | 不 await、不读网络 |
| `packages/core` | 一个项目都不许 import |
| `packages/bench` | 只许 `node:` 内置 |
| `apps/*` | 三个应用互不知道对方 |

**完整蓝图（分层理由、迁移对照表、下一步）：`docs/结构-目录蓝图-20261204.md`**
—— 老文档里的 `packages/vision` 全部按那一页的对照表翻。

指标（延迟/精度/内存）：**`packages/visual/METRICS.md`**。

---

## 它和 see-now 的区别

| | dsh-see-now | dsh-play-now |
|---|---|---|
| 切点 | **画面变了**（视觉事件） | **动作做完了**（语义事件） |
| 一张图回答 | "这段时间像什么样" | "**我做了 X，结果是这样**" |
| 首尾帧 | 和别的帧一样参与打分 | **强制保留，且给最大格** |
| 模型什么时候看图 | 有图就叫醒 | 挂在**下一次决策请求**上（不单独唤醒） |
| 空闲时 | 继续看屏幕 | 只留一个"新东西"门，等触发 |

取帧规则（打分 / 64×36 网格 / HSV 差分）是 see-now 的**同步副本**，放在 `packages/core/rules/`，`npm run check:rules` 逐字节比对。

---

## 快速跑

```bash
# 不用游戏、不用装任何依赖：拿一段录屏就能跑
node apps/mc-now/main.mjs --file 你的录像.mp4 --every 15 --out out/demo

# 实时抓屏（Windows）
node apps/mc-now/main.mjs --screen --every 30 --out out/live --limit 120
```

输出：每张图一个 PNG + `manifest.json`（label / 起止时间 / 挑了哪几帧 / 每格角色）。

## 当成库用

```js
import { createPlayPipeline } from 'dsh-play-now';

const p = createPlayPipeline({ width: 800, height: 450 });

p.begin('mine', Date.now());                 // 派发动作
const r = p.push({ t, wall, buf });          // 每帧喂进来（同步，天然背压）
if (r.events.length) { /* 待机时冒出新东西，r.sheet 里已经有一张小图 */ }

const sheet = p.end(Date.now());             // 动作结束 → 一张图
// sheet.png / sheet.cells / sheet.picks / sheet.outcome
```

---

## 一张图长什么样

```
┌──────────────┬──────────────┐
│   首帧(大)    │   末帧(大)    │   各占一半，左边"做之前"，右边"做之后"
├────────┬─────┴──────┬───────┤
│  中 1   │    中 2     │ 中 3  │   宽度按权重分（变化越大越宽）
└────────┴────────────┴───────┘
```

- 一图最多 **9 帧**（再多每格就认不出画面了）
- 动作超过 **45 秒**中途先出一张
- 动作短于 **3 秒且不足 3 帧**不单独出图，帧并进下一个动作

---

## 调参（帧率可热改）

所有旋钮都在 `packages/core/params.js`，**名字带单位**（`lagSec` / `confirmMs` / `maxBoxWidthPct`），
帧数一律在构造时由 `fps` 折出来 —— 所以改帧率不会改动任何阈值。

```bash
node apps/mc-now/main.mjs --print-params                    # 列出全部旋钮
node apps/mc-now/main.mjs --screen --fps 20 --set gate.tau=22
node apps/mc-now/main.mjs --file x.mp4 --params p.json      # 从文件读
```

```js
pipeline.setFps(20);                        // 不重建管线、不打断动作窗口
pipeline.setParams({ 'gate.lagSec': 3 });   // 只改这一个
pipeline.params;                            // 全部生效值（也写进 manifest）
```

完整说明见 `docs/PARAMS.md`；`test/invariance.test.mjs` 保证 8/12/24fps 下行为一致（±150ms）。

## 录评估素材（不做开发也能干）

双击仓库根目录的 **`录制素材.cmd`**：选一段 → 回车 → 切到游戏窗口。就这。

要录四段：`base` / `field` / `night`（站着别动，各 10 分钟）+ `events`（照平时玩 10 分钟）。
录完说一句「录好了」，剩下切语料、标事件、出表都是自动的。
**安静素材的准入清单**（什么算"事件"）在 `eval/README.md` §3.1，别录错。

## 唤醒到底准不准（先看数字，再谈优化）

只认三个数：**误报/小时、召回、平均延迟**。不看 AUC。

```bash
node scripts/eval-wake.mjs --normal 正常素材/ --events 事件素材/ --out out/eval.json
```

- 协议、语料切法、标注格式：**`eval/README.md`**
- 现有数字（含"为什么现在还不能当验收数字"）：**`docs/BASELINE.md`**
- 合成自检（任意机器可重建，用来证明工具没坏）：`npm run corpus:synth` 再跑上面那条

没有这组数字，任何"更灵敏了"的说法都不作数。

## 实测开销（800×450 / 12fps / node 22，本机）
| 环节 | 每帧 | 12fps 占单核 |
|---|---|---|
| scorer（降采样 + HSV + 打分） | 385µs | 0.46% |
| **新东西门 novelty（零模型）** | **90µs** | **0.11%** |
| 语义记忆 score（512 维 × 512 条） | 50–93µs | 0.06–0.11% |
| pipeline 全链路（含留帧拷贝） | 524µs | 0.63% |

**对比：ffmpeg 采集本身就要 28% 单核。** 算法全部加起来还不到它的 1/25。

另外两个一次性成本：收窗出图 **34ms**（一次动作一张），云端模型 0.5–1s。
完整的分档位、延迟预算、内存、坑，看 **`docs/COST.md`**。

`node scripts/bench.mjs` 自己量一遍（三轮取最小，笔电会升降频）。

---

## 现在有什么 / 还没有什么

**有**：动作窗口状态机、首尾强制、权重排布、PNG 合成、待机新物体门（含记忆去重）、
唤醒评估协议（`scripts/eval-wake.mjs`）、CLI、待机监视模式（`--watch`）、208 个单测、
**动作层（P0–P4）**：`actions/*.json` 目录 → 串行队列（超时/重试/降级/取消/暂停）→
后置条件 → `actions.jsonl`；三个 driver（`dryrun` / `keyboard` / `mineflayer`）；
可选的大脑（**每次唤醒附一张截图**，模型先看清"自己在哪、周围有什么"，再选一个动作；
参数由代码校验，模型挂了自动退回确定性规则）。
接在监视器上：`--watch --actions`；真跑要 `--live --driver … --allow … --window-title …`。

```bash
node scripts/actions-demo.mjs            # 3 条事件 → 3 个动作（dry-run）
node scripts/actions-demo.mjs --brain    # 同上，但走"大脑"（离线桩，链路全真）
node scripts/keyboard-selftest.mjs --yes # P1 真机验收（会抢焦点）
```

说明：P0 见 `docs/P0-ACTIONS.md`，P1–P4 见 `docs/P1-P4-ACTIONS.md`。

**唤醒的两层**（`packages/core/gate/` + `packages/core/novelty.js`）：

| 层 | 文件 | 要训练吗 | 每帧 |
|---|---|---|---|
| 感知差（"这块变了多少"） | `gate/vision.js` | 不要 | 16µs（含下面两层） |
| 场景适应 + 形状 + 时间判决 | `novelty.js` | 不要 | 含在上面 |
| 记忆（"还是刚才那个东西"） | `gate/track.js` | 不要 | 含在上面 |
| 速率预算（"一小时最多吵几次"） | `gate/rate.js` | 不要 | 0（默认关） |

⚠️ **语义层已经删除**（`src/wake/`、`sidecar/`、CLIP 模型都不在仓库里了）。
三次实测都分不开"小目标出现"（`docs/BASELINE.md` §8），而且分类需要按域换词表，和"通用"冲突。
删除的理由与新架构见 `docs/ARCH-SIMPLIFY.md`。

**为什么不是 YOLO**：COCO 没有苦力怕，自训 500–2000 张且换材质包就废；常驻 12–45% 单核。
**没有**：
- 待机 + 低对比度小目标的事件素材（现在只有 2 个"牛走进画面"，见 `eval/idle-events.json`）
- cordis 接线（工具 / 会话 / 服务）—— 现在还只能跑命令行，
  但**闭包的接口已经有了**：每次唤醒往 `<out>/events.jsonl` 追加一行结构化记录，
  下游只读那个文件（示例 `scripts/tail-events.mjs`），不用碰检测代码
- HUD 读取（血条 / 饥饿 / GUI 打开）—— mineflayer 那条线有 `status()`（位置/血/饿/背包），
  但**画面里**的 HUD 还没读
- 微软设备码登录（P2 只面向离线 / 局域网；单人世界"对局域网开放"就能接）
- `http` driver（现实设备 / IoT）
- `persist`（进程重启后恢复队列；AIBot 的 versioned snapshot 还没做）
- 真正的语义编码器（MobileCLIP / YOLO-World 都还没接）

---

## 许可与出处

Apache-2.0。`packages/core/rules/` 的同步副本来自 `dsh-see-now`（同许可）。

**MIT 的代码可以直接抄，署名即可**（见 `docs/HANDOFF-MACRO-20261127.md` §12）。

| 参考 | 协议 | 借了什么 |
|---|---|---|
| [AIBot / mc_aiplayer](https://github.com/zoyluoblue/mc_aiplayer) | MIT | `goal/ task/ mode/` 的**架构与状态机形状**（后置条件判定、能力级 fail closed、确定性任务机）—— P0 是自写的 JS，不是逐行移植；`persist` 未做 |
| [Mineflayer](https://github.com/PrismarineJS/mineflayer) | MIT | P2 的 MC driver，**独立 sidecar 进程**（`drivers/mineflayer/`），不进主包 |
| [mineflayer-pathfinder](https://github.com/PrismarineJS/mineflayer-pathfinder) | MIT | sidecar 内部寻路（同上，只在独立包里） |

> 抄代码的唯一代价是两条：保留版权声明、保留许可证全文（放 `THIRD-PARTY-NOTICES.md` + 文件头一行）。
> 抄 ≠ 加依赖：主包仍然零运行时依赖；mineflayer 只活在 `drivers/mineflayer/node_modules`。

## 交接文档

> ⚠️ **当前方向（2026-11-30 起）**：**`docs/交接-三维重建与寻路-20261130.md`** ——
> 从"宏操作"转"三维空间寻路"：LLM 只定目标、规划器算路、控制器闭环。
> 第 1 步只做静态三维重建（TSDF 10cm + 块哈希），任务清单、验收线、参考文献都在里面。
> 下面这些是**上一阶段（宏操作）**的交接，讲"动作层怎么长成现在这样"。

- **`docs/P0-ACTIONS.md`** —— 动作层 P0：目录/队列/后置条件/日志、怎么演示、实测数字。
- **`docs/P1-P4-ACTIONS.md`** —— P1 真键鼠（12 项验收 + 五个坑）、P2 sidecar、P3 大脑、P4 闭环。
- **`docs/HANDOFF-MACRO-20261127.md`** —— 宏操作的完整方案（四层架构、三个接口、安全闸、P0–P4 分阶段）。
- **`docs/HANDOFF-20261127.md`** —— 唤醒那条线的交接：用户原始目标逐条对账、现有数字、
  **三个失败的方向（都带数字，别再试）**、20 条已知坑、下一步三条路的成本。
- `docs/BASELINE.md` —— 全部实测数字与推导（含 §8 的负面结果）。
- 最初的执行方案在仓库外：`D:/deepseek/3-Life/PlayNow-执行方案-20261126.md`。

> 先读 HANDOFF，再读 BASELINE §8，然后再决定要不要动判定逻辑。
