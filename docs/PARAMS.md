# 可调参数

> 全部旋钮都在 `src/params.js` 一张表里。**名字带单位，值只写数字。**
> 完整清单用 `node apps/mc-now/main.mjs --print-params` 打，本文只讲怎么用和哪些会互相牵连。

---

## 1. 三个概念，别混

| | 是什么 | 例子 | 改起来 |
|---|---|---|---|
| **旋钮**（params） | 你调的东西 | `gate.tau`、`capture.fps` | 热改，不用重启 |
| **接线**（构造参数） | 插在哪 | `width` / `height` / `onEvent` | 得重建 |
| **派生量** | 框架自己折出来的 | `snapFrames = snapSec × fps` | 跟着旋钮自动重算 |

**规矩**：任何模块里都不许再出现魔法数字。要加一个新旋钮，就往 `params.js` 加一行，
CLI 的 `--set`、`--print-params`、文档会自动认。

---

## 2. 帧率是"一等公民"

所有跟时间有关的参数**都以秒/毫秒为单位**：

```js
{ 'gate.lagSec': 2 }        // 和 2 秒前比 —— 不是"和 24 帧前比"
{ 'gate.confirmMs': 250 }   // 连续 250ms 才算确认
{ 'wake.coverageSec': 2 }   // 每 2 秒补一帧
```

12fps 下 `lagSec: 2` 是 24 帧，30fps 下是 60 帧 —— **行为一样，数字不一样**。
这条有测试兜着（`test/invariance.test.mjs`）：同一段"4 秒时冒出一个东西"的素材，
12/24/8fps 三种采样，报警时刻差 ≤ 150ms。

改帧率有两种方式：

```js
pipeline.setFps(20);                        // 只改帧率
pipeline.setParams({ 'capture.fps': 20 });  // 走参数表（等价）

node apps/mc-now/main.mjs --screen --fps 20     // CLI
```

改帧率**不会**让已攒下的动作窗口作废（状态都按绝对时间记），
只有"按帧数存历史"的参照环会重建、需要重新热身 `lagSec` 秒。

---

## 3. 哪些参数会互相牵连（只有三处）

| 约束 | 为什么 | 违反了会怎样 |
|---|---|---|
| `gate.confirmMs ≤ gate.lagSec × 500` | 参照帧是 lagSec 秒前那一帧；东西待够 lagSec，参照帧里也有它，差分回 0 | **永远不触发**（不是"偶尔不灵"）。已自动夹住并留 warning |
| `action.minSec` 和 `action.minFrames` 是"与" | 两个都不满足才 carry | 想"短动作也出图"就两个都调小 |
| `wake.maxFrames` 和 `sheet.maxPerRow` | 中间帧要排满行 | 不冲突，只是排出来行数变化 |

除了这三处，**其他参数互不影响**。这是刻意的：改 `tau` 不该改变"多久算确认"。

---

## 4. 四组预设（从省电到灵敏）

```bash
# 省电：8fps，门更钝，只报大事件
--fps 8 --set gate.tau=26,gate.minCells=4,wake.coverageSec=4

# 默认：12fps，平衡
--fps 12

# 灵敏：20fps，门更灵，覆盖更密（更贵）
--fps 20 --set gate.tau=14,gate.confirmMs=150,wake.coverageSec=1

# 调试：每帧都留，看得见全部过程（只用于开发）
--set wake.cutAbs=0,wake.coverageSec=0.5,wake.maxFrames=16
```

---

## 5. 参数文件

`--params params.json`，两种写法都认：

```json
{ "gate.tau": 20, "capture.fps": 20 }
```
```json
{ "gate": { "tau": 20 }, "capture": { "fps": 20 } }
```

优先级：**默认值 < 参数文件 < `--set`**。
跑完会把**最终生效的全部参数**写进 `manifest.json` 的 `params` 字段 ——
下次要复现同一次结果，不用猜当时调了什么。

---

## 6. 在代码里读/写

```js
const p = createPlayPipeline({ params: { 'gate.tau': 20 } });

p.params                       // 当前全部生效值（扁平 key）
p.setParams({ 'wake.maxFrames': 6 })   // 返回 warnings
p.setFps(20)                   // 只改帧率
p.stats()                      // 含 fps / snapFrames / novelty.lagFrames
```

`setParams` 返回的 warnings 会告诉你"哪个键不认识 / 哪个值被夹了"。
**它不抛异常** —— 一份手改坏的配置不该让插件起不来。
