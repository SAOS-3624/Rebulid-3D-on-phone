> ⚠️ **2026-12-04 重排**：本文件从 `packages/vision/` 搬来，改名 `packages/visual/`。
> 文中所有 `space3d/…`、`packages/vision/…` 的路径**按旧世界写的**，对照：
>
> | 文里写的 | 现在在哪 |
> |---|---|
> | `packages/vision/x.mjs`（几何/深度/表面） | `packages/visual/x.mjs` |
> | `packages/vision/{walkmap,planner,minimap,navloop}` | `packages/plan/…` |
> | `packages/vision/tools/{step1,minimap,bench}` | 仓库根 `tools/{step1,minimap,bench-vision}.mjs` |
> | `packages/semantic/…` | `packages/visual/semantic/…` |
> | `attic/planeprior.mjs` | `packages/visual/planeprior.mjs` |
>
> **结构以 `docs/结构-目录蓝图-20261204.md` 为准**；这份留的是"为什么这么设计"的论述。

# space3d —— 三维重建（第 1 步）

> 一句话：**在一个自己造的世界里，把静态三维重建做到 5 cm 以内、10 fps 以上，

> 并且能被问到"这块地方能不能站、这扇门通不通"。**

>

> 这一步的验收口径和踩过的坑都在 [`docs/三维重建-实测.md`](docs/三维重建-实测.md)。

> 上位交接：`../docs/交接-三维重建与寻路-20261130.md`。

**为什么单独一个目录**：`src/` 里已经住了三条产品线（两万行）+ 约 1500 行重复废码。

这里的东西**没有一行被产品线用到**，它只是一条独立验证链，接 MC 之前不许进 `src/`。

---

## 30 秒上手

```bash

cd D:/deepseek/3-Life/dsh-play-now

NODE="C:/Users/10437/.workbuddy/binaries/node/versions/22.22.2-6/node.exe"

PY="D:/asr-local/.venv/Scripts/python.exe"

# 0) 生成真值数据集（5 个世界 × 20 视角 × 3 帧，约 3.5 分钟；已生成过就跳过）

"$PY" space3d/tools/gen_scenes.py

# 1) 一键验收（真值深度，五个场景）

"$NODE" space3d/tools/step1.mjs --all --depth gt --res 320
# 1b) 只要产品路径（跳过精度/覆盖/出图：跑消融表时最省的一刀）
"$NODE" space3d/tools/step1.mjs --scene natopen --depth sgm --res 373 --eval 0

# 2) 单个场景 + 转台视频（肉眼验收，最省事的一招）

"$NODE" space3d/tools/step1.mjs --scene room --res 640 --spin 60

# 3) 走真 SGM（端到端，慢：80 次匹配/场景）

"$NODE" space3d/tools/step1.mjs --scene room --depth sgm --res 320

# 4) 连续融合的节奏与内存

"$NODE" space3d/tools/bench.mjs --scene room --res 320 --stride 2 --frames 600

# 5) 交互式可视化（单文件 HTML，浏览器直接打开）

"$NODE" space3d/tools/make-viewer.mjs --scene room

# 6) 单测（85 条，约 3 秒）

"$NODE" --test --test-timeout=60000 space3d/test/*.test.mjs

```

> ⚠️ **灰度图曾经是错的**（`gen_scenes.py` 里 `150 * uint8` 溢出，100% 像素受影响，

> 2026-12-01 才发现）。现已修，旧图留在各场景的 `gray.overflow/`；

> A/B 实测对指标影响 ≤2 个百分点，结论不变。细节见 `docs/真帧通路与灰度复核-20261201.md`。

### 四件事（2026-12-02：尺子 → 换前端 → 认地面 → 寻路）

```bash
# ① 尺子：抓一条闭环轨迹（约 4 分钟）+ 量漂移/回环/两趟互差
"$NODE" space3d/tools/mc-capture-traj.mjs --scene trajopen --ox -706 --oz 156 --radius 4.5 --user ai --park 0
"$NODE" space3d/tools/traj-eval.mjs --scene trajopen --depth gt  --res 320   # 上界
"$NODE" space3d/tools/traj-eval.mjs --scene trajopen --depth sgm --res 320   # 产品口径

# ② 换前端：两条前端正面对比（匹配 ms / 有效% / 中位 / P90）
"$NODE" space3d/tools/front-bench.mjs --scenes natopen,natforest,mcroom5,trajopen --views 6 --res 320
"$NODE" space3d/tools/step1.mjs --scene natopen --depth sgm --res 320 --front opencv   # 管线里直接用

# ③ 认地面：真值 → 标签 → 训练 → 三档对照
"$NODE" space3d/tools/make-ground-labels.mjs --scenes natopen,natforest,mcroom5,mcstairs,mcyard,trajopen
D:/asr-local/.venv/Scripts/python.exe space3d/tools/train_ground.py \
  --train natopen,natforest,mcroom5,mcroom6,mcstairs,mcyard,trajopen --val nathill --epochs 10
"$NODE" space3d/tools/ground-prior-eval.mjs --scene trajopen --depth sgm --res 320 --level 72.0

# ④ 寻路：重建 → 走行图 → 规划 → 平滑 → 真值可行性
"$NODE" space3d/tools/plan-demo.mjs --scene trajopen --depth sgm --res 320 --cell 0.25
```

> 抓轨迹必须 `launch-ai.mjs --no-subtitles`（字幕是画面里每秒都在变的文字块）。
> 四份细节：`docs/尺子-20261202.md`、`docs/前端-OpenCV对比-20261202.md`、
> `docs/地面语义-20261202.md`、`docs/寻路-20261202.md`。

### 接现实（2026-12-03：高度场 → PGO → 增量走行图 → 真 VO 消融 → 前端扫参）

**判据**：换到真实相机 / 真实底盘上，这个改动还在吗？全部**不需要开 MC**。

```bash
# T1 地面先验：参考面从"全局水位"换成"局部地面高度场"（斜坡/起伏都能用）
"$NODE" space3d/tools/ground-prior-eval.mjs --scene trajopen --depth sgm --res 320 --views 24
#   → 地面像素 4.5→1.5 cm、>15cm 22.9→8.5%（六档对照，真值高度场只当上界）

# T2 位姿图优化：每圈一个回环边（相对位姿由 ICP 真算）
"$NODE" space3d/tools/traj-eval.mjs --scene trajopen --depth gt  --res 320 --stride 1 --pgo 1
"$NODE" space3d/tools/traj-eval.mjs --scene trajopen --depth sgm --res 320 --pgo 1
#   → 回环 6.53→0.108 m（gt/stride2）、0.71→0.054（gt/stride1）、8.53→0.035（sgm）

# T3 边走 / 边建图 / 边重规划（增量走行图 + Navigator + 速度指令）
"$NODE" space3d/tools/plan-replay.mjs --scene trajopen --depth gt --res 320 --cell 0.25
#   → 增量 vs 全量 可走格 0 差异；单次 13.3 ms；重规划 0.5 ms；新旧路几何偏差中位 0 m

# T4 真 VO 位姿接进消融（不是合成噪声）
"$NODE" space3d/tools/step1.mjs --scene trajopen --depth gt --res 320 --pose-from vo

# T5 前端扫参（扫完就收）
"$NODE" space3d/tools/front-bench.mjs --scenes natopen --res 373 --views 8 --sweep 1 --fill 1
#   → P90 147.8→66.5 cm（block 3 + uniq 16，而且更快）

# 接 MC 寻路：离线验"路合不合法"，在线验"真走不走得完"
"$NODE" space3d/tools/mc-plan-precheck.mjs --scene mcroom5 --depth gt --res 373 --cell 0.25 --goal-frame 20
"$NODE" space3d/tools/mc-live-run.mjs --scene mcroom5 --depth gt --res 373 --cell 0.25 --goal-frame 20 --stride-m 2.5
#   → 离线：长度比 1.00（和 MC 自己算的一样长）、航点 18/18 落地、逐步合法
#   → 在线：4/4 段全到达，实际走线偏离我们的路线 中位 8 cm
```

> 细节全在 **`docs/接现实-20261203.md`**（含 9 条新增的"别再试"）。
> 🔴 `--stride` 是**放大器**不是旋钮：gt 下 1 比 2 好 10 倍，SGM 下反而更差。
> 接 MC 的预实验与结论在 **`docs/接MC寻路-20261203.md`**（真服务器实跑 + 四件改变设计的事）。
> **下一步做这个：`docs/交接-寻路模块拆分-20261203.md`**（动作集抽象 → MC 动作集 → 跑酷普查 → 真机动作集）。

### 接 MC：真帧重建 —— 要一个真服务器 + 渲染客户端

```bash
# Ⅰ) 建真值场景 + 抓立体帧 + 自动内参体检（约 3 分钟）

"$NODE" space3d/tools/mc-capture.mjs --scene mcroom5 --want 36

"$NODE" space3d/tools/mc-capture.mjs --scene mcstairs --layout stairs --want 30

# Ⅱ) 跑同一套指标（gt = 真值深度上限，sgm = 真前端）

"$NODE" space3d/tools/step1.mjs --scene mcroom5 --depth sgm --res 747 --fill 1

"$NODE" space3d/tools/check-calib.mjs --scene mcroom5      # 内参对不对（错 13% = 全盘皆错）

# Ⅲ) 单帧深度误差（按距离分档）

"$NODE" space3d/tools/probe-depth.mjs --scene mcroom5 --res 373

```

**实测（三种布局，全分辨率，纹理掩膜 1.5）**：

| 布局 | 旧（census 5×5，无 fill/consensus） | **新（census 3×3 + 三件开关）** | 真值上限 |
|---|---|---|---|
| `room` 单间 | 89.5% / 0.9 / 6.0 cm | **90.0% / 0.8 / 5.0 cm** | 94.1% |
| `stairs` 房间+台阶+二层平台 | 74.6% / 1.1 / 7.8 cm | **79.0% / 1.2 / 12.1 cm** | 82.0% |
| `yard` 露天院子（天空可见） | 76.5% / 1.5 / 10.0 cm | **84.3% / 1.1 / 30.4 cm** | 87.9% |

> 🔴 **2026-12-01 晚上发现 `censusR` 实际是"窗口边长"而不是半径**（旧注释写"5 = 11×11"是错的，

> 一直是 5×5）。改成 3×3 后三个布局的覆盖全部上升，代价是 P90 变差（露天场景 10→30 cm）——

> **覆盖换精度**。`--censusR` 与 `--fill/--consensus/--allpairs` 的说明见

> [`docs/自然地形-20261201.md`](docs/自然地形-20261201.md) §5.2。

`texmin` 是**纹理掩膜**（局部标准差 < 1.5 灰阶的像素不参与融合）。没有它，

天空/磨光石这类"没纹理"的区域会被 SGM 自信地算错，户外 P90 从 10 cm 崩到 279 cm。

真 MC 数据集的 `meta.json` 自带 `texmin: 1.5`，`step1` 自动读；合成集没这个字段 → 行为不变。

详细数字与 13 条坑见 [`docs/MC真帧重建-20261201.md`](docs/MC真帧重建-20261201.md)。

**接手先看这一份**：[`docs/交接-20261202-收工.md`](docs/交接-20261202-收工.md)
—— 状态 / 数字 / **已证伪清单** / 下一步。读完就能上手，不用翻前面的。

要复核某个数或某条结论，再去查证据：
[`架构`](docs/架构-20261202.md)（代码结构）· [`地面平面先验`](docs/地面平面先验-20261202.md)（上一轮否掉的）·
[`交接-晚`](docs/交接-20261202-晚.md)（哪些数可信）· [`自然地形`](docs/自然地形-20261201.md)（五条失败尝试）。

> 🔴 **`--fill 1` / `--consensus 1` / `--allpairs 1` 曾经一直是空操作**（`arg()` 返回字符串

> `"1"`，`"1" === true` 是 false）。2026-12-01 修好，上面那三个数（89.5/74.6/76.5）

> 其实是**fill 关**下的数字。修完后同一批自然地形数据网格面积 18.4 → 169.9 m²。

> 现在的开关走 `bool()`，`1/true/yes/on` 都算开。

### 位姿脏化 —— 纯离线，不需要游戏

```bash
# 15 档噪声 × 整流开关，6 路并发，自动出 markdown 表（约 5 分钟）

"$NODE" space3d/tools/probe-pose.mjs --scene mcroom5 --res 373 --jobs 6 --rectify 0

"$NODE" space3d/tools/probe-pose.mjs --list        # 档位清单

# 单档（拍了转台视频，肉眼看"世界歪了还是糊了"）

"$NODE" space3d/tools/step1.mjs --scene mcroom5 --depth sgm --res 373 \

  --pose "fieldDeg=3,fieldM=0.1" --spin 48

```

**结论**：位置误差比朝向毒得多（0.21 m 位置漂移 → 覆盖 80%→47%；3° 朝向 → 58%）；

帧间抖动几乎无害（1.2° 只掉 3.6 个点）；`--rectify` 默认关（位姿脏时整流有害，

图真歪了才开，值 27 倍）。细节 [`docs/位姿脏化-20261201.md`](docs/位姿脏化-20261201.md)。

### 自然地形（不搭场景，直接读存档）—— 要一个真服务器 + 渲染客户端

```bash
# Ⅰ) 抓帧（自动预热区块 / 检空帧 / 防 /tp 吸附 / 补真值 / 内参体检，约 5 分钟）

"$NODE" space3d/tools/mc-capture-natural.mjs --scene natforest --ox -800 --oz -288 --radius 18 --want 20

# Ⅱ) 重建（当前最好的一档）与真值上限

"$NODE" space3d/tools/step1.mjs --scene natforest --depth sgm --res 373 --consensus 1 --allpairs 1 --fill 1 --maxblocks 8000

"$NODE" space3d/tools/step1.mjs --scene natforest --depth gt  --res 373

# Ⅲ) 只补真值（离线读 region，3 秒；存档改了才要重跑）

"$NODE" space3d/tools/gt-natural.mjs --scene natforest

```

| 场景 | 真值深度（上限，**2026-12-02 已更新**） | SGM（初始配置，373 档） | **SGM（前沿配置，747 档）** |
|---|---|---|---|
| `natforest` 密林陡坡 | 63.9% → **70.5%** / 0.3 / 3.0 cm | 12.4% / 4.9 / 22.4 cm | **43.5% → 40.7%** / 5.3 / 36.9 cm |
| `natopen` 开阔丘陵 | 74.1% → **82.4%** / 0.3 / 2.9 cm | 17.6% / 5.1 / 20.0 cm | **60.2% → 57.9%** / 4.7 / 21.0 cm |
| `nathill` 林中湖 | 71.4% → **78.5%** / 0.3 / 3.1 cm | 18.5% / 4.2 / 15.5 cm | **49.2% → 49.4%** / 4.0 / 18.9 cm |

🔴 **2026-12-02：`tsdf.js` 修了两个静默 bug（滚动窗口首帧自噬 + 块池扩容后引用失效），

上表的「真值上限」全部偏低**，SGM 那一列也要重跑。前后对照、还缺什么、

`--maxblocks 8000` 的来由见 [`docs/重建地基-20261202.md`](docs/重建地基-20261202.md)。

**三态占位（2026-12-02 新增）**：每跑一次都会多打两行 ——
`说空 P`（我说能走的地方多少真能走，**越低越会撞**）、`说占 P`（我说有东西的地方多少真有东西，
越低说明幽灵越多）、`贴脸带已判`（贴着障碍那一带敢下结论的比例）。
`natopen` 真值 100.0/96.1/19.7%，SGM 747 是 99.3/76.6/19.6%，密林 SGM 掉到 97.7/67.5/12.7%。
口径和三次踩坑记录见 [`docs/重建地基-20261202.md`](docs/重建地基-20261202.md) §8。

**同一个融合链路，只换深度来源差 50 个百分点 ⇒ 瓶颈 100% 在 SGM 前端。**

三个杠杆（都是 2026-12-01 晚上找到的）：**分辨率不能砍半**（373→747 覆盖 2.6 倍）、

**census 窗口 5×5→3×3**（旧默认就是个噪声描述子，`mcroom5` 也一起从 89.5→**90.0%**）、

**`--wCensus 0.3`**（覆盖换精度，默认没改）。达成率：前端能吃下真值上限的 **58~70%**

（2026-12-02 修正口径后的数；旧的 68~81% 是拿偏低的真值上限算的）。

剩下的缺口全是 **MC 相邻叶层不可区分**（不是"周期=基线"那种整数倍歧义，那条已被实测否掉）。

细节 + 五个失败的尝试 [`docs/自然地形-20261201.md`](docs/自然地形-20261201.md)。

### 侧移探测（第 2 步的前置测量）—— 要一个真服务器在跑

```bash
# Ⅰ) 先证明仪表准（人造墙/半砖/坑，4 项必须全过，不过就别信任何数）

"$NODE" space3d/tools/probe-strafe.mjs --selftest 1

# Ⅱ) 侧移 1 格成功率（凑双目基线的前提）—— 详见 docs/接MC-侧移实测-20261201.md

"$NODE" space3d/tools/probe-strafe.mjs --n 30 --radius 300 --ox -654 --oz 154 --precise 1

# Ⅲ) 地形普查：这片世界有多少能站的地面

"$NODE" space3d/tools/probe-land.mjs --ox -654 --oz 154 --radius 120 --step 8

```

`--user` 要是 op（`/tp`、`/setblock`、`/fill`）；服要 `online-mode=false`。

探测器自己关昼夜/天气/刷怪，**只量地形不量怪**。

可视化 `space3d/out/viewer-<场景>.html`：拖动旋转、滚轮缩放、切图层、切"融合到第几帧"、

调剖切高度。`?stage=0` 直接看单帧是什么样。

**扫描器 `space3d/out/scanner.html`（推荐先玩这个）**：

点画面锁鼠标 → WASD 走，地图跟着长出来。

左键拆方块、右键放方块，拆完走两步幽灵墙会被侵蚀掉。

三张地图下拉切换，可导出/导入 JSON。

- **材质**：每个材质默认一张程序化纹理；`导入贴图（可多选）` 选自己的图，

  **文件名 = 材质名**（`stone_bricks.png` 自动贴到 stone_bricks），

  会重采样到 64×64（WebGL1 只有 2 的幂贴图能用 REPEAT + mipmap）。"一张铺几米"可调。

- **NPC**：有个会走的人。`屏蔽动态像素` 用**两次深度求差**（渲一遍含 NPC、一遍不含），

  差 >12 cm 的像素判动态 —— 真实系统就这么判，比 YOLO 通用（MC 的怪也抓得到）。

  取消勾选能看到它在地图里留下的**拖影**。

- **AI 拿到的不是像素**：掩膜 → 连通域 → 反投影 → 3D 包围盒 + 质心 → 跨帧匹配估速度。

  HUD 里那句"3.4 m 偏右 21° 有个物体（1.5 m 高），正在走开 0.8 m/s"就是喂给 LLM 的

  affordance（**不放坐标点云**），3D 包围盒会在画面里画出来。

- `让它站着不动`：几何差分对静止物体**失效**（前后帧深度一样），它会被当静态建进地图

  —— 这就是 YOLO 存在的理由（补类别 + 补慢速/静止）。

### 为什么不上动态物体点云（决策记录）

用真实数据算过账：一个 NPC 在 200×112 深度图上约 **389 点**，

存点云 10 Hz × 12 B = 46 KB/s ≈ **2.7 MB/分钟**；存 AABB+轨迹约 **0.11 MB/分钟**，

差 23 倍。但**贵不是主要理由**：

1. **维度错了** —— 导航要的是"它会往哪走"，点云只描述"它现在长什么样"。
2. **0.2 s 就过时** —— 下一帧形状全变，存下来是历史包袱。
3. **进不了 LLM 上下文** —— 存了也传不上去，只能在本地算法用，而本地避障只要 AABB + 速度。
4. **YOLO 融合不需要它** —— YOLO 给 2D 框 + 类别，深度给 3D 位置，两者相乘即可。

所以记的是**轨迹**（每物体最近 10 个位置，240 B）+ **速度**（首尾差分 + 低通）+

**1.6 s 预测位置 + 威胁判断**，而不是点云。

GT 位姿只在**评测**时用（量估计误差），运行时一步都不碰 —— 那是仿真作弊。

**已知局限**：连通域只覆盖"深度变化了的像素"，人走过桌子后面时只有上半身可见，

量出来的高度会偏矮（截图里 1.0 m vs 真实 1.7 m）。要补得靠 YOLO 的完整 2D 框 + 先验尺寸。

- `?auto=1` 自动巡航（演示），`?nolock=1` 跳过开屏遮罩。

> ⚠️ 扫描器里的**深度是解析光栅**（拿你搭的世界当真实几何直接算出深度图），

> 所以它演示的是**融合/提取/侵蚀/编辑**这条链，不是立体前端。要试真 SGM 走 `step1.mjs --depth sgm`。

产物在 `space3d/out/<场景>-<源>-<档>/`：

`orbit.png`（外部视角）、`frame.png`（原视角对照）、`err.png`（误差上色）、

`plan.png`（走行图 + A* 路径）、`miss.png`（覆盖率诊断：绿=建出来了，红=漏了）、

`spin.mp4`（转台）、`stats.json`（全部指标）。

---

## 文件在干什么

| 文件 | 职责 | 关键设计 |
|---|---|---|
| `tools/gen_scenes.py` | 造 5 个合成世界（房间/街道/树林/楼梯/开阔地）+ 渲彩色/深度真值 | 世界就是 AABB 列表 ⇒ 深度和"到表面距离"都能**解析**算出来，真值完美且免费 |
| `tsdf.js` | TSDF 融合：块哈希 + 池化 + 滚动窗口 + 原子落盘 | 16³ 体素/块、key 压成整数、Amanatides-Woo DDA 每体素只写一次 |
| `surface.js` | Surface Nets 提表面 → 四边形网格 + 解析法向 | 比 Marching Cubes 少 5 倍代码，顶点自带平滑 |
| `walkmap.js` | TSDF → 2.5D 走行图（地面高度/净空/可走）+ A* | 高差是**边**的属性不是**格**的属性；地面取最低且有净空的层（森林里不能取最高的=树冠）；`seedWalkable()` 从相机站过的位置长可达区 |
| `occupancy.js` | **三态占位**（自由/占用/未知），25 cm 哈希块 + log-odds；只吃深度图，和 TSDF 平行 | 自由空间是一等公民：TSDF 的 `NaN` 和"确认为空"必须分得开；**说空 precision 才是撞车的那个数**。口径见下 |
| `measure.mjs` | 五条验收线：精度/覆盖率/可见性 | 覆盖率的分母是"**看得见**的、且在 16 m 工作距离内的表面" |
| `gt.js` | 解析式真值：点→表面距离、占位、射线、表面采样 | 内部面剔除用 1 mm 外推法，采样面积可信 |
| `render.mjs` | 自制 z-buffer 光栅器（陶土渲染）+ 点云 + 误差上色 | 刻意不上贴图：判断几何时贴图只会骗眼睛 |
| `depthsrc.mjs` | 一对帧 → 稠密深度：长短双基线 + 中值滤波 + 补洞 | 长基线管远处、短基线管近处；这一步的**全部教训都在文件头**。几何抽在 `preparePair()`（两条前端共用） |
| `cvsgbm.mjs` + `tools/sgbm_worker.py` | **第二条前端**：OpenCV `StereoSGBM` 侧车（`--front opencv`） | 匹配段快 21~36 倍；LR 检查交给 `disp12MaxDiff`；后处理和 JS 版共用 `sgmFinish` |
| `vo.mjs` | 双目视觉里程计（帧到帧、点-面 ICP、6 自由度） | 三个不写就崩的东西：**正交归一化**（不做误差每步翻倍）、`coarseAlign()` 粗搜索、邻域半径跟着先验走 |
| `planner.mjs` | 走行图 → 带净空代价的 A* → 平滑 → 航点 → **真值验收** | 平滑必须**逐格**验可走（只看端点会抄穿墙直线）；验收用真值方块，不用走行图自己 |
| `ground.mjs` + `tools/ground_worker.py` + `tools/train_ground.py` | 单目地面语义（`ground` 一个类，387k 参数） | 只吃 RGB —— 几何判据都不独立于那个坏掉的深度；标签由真值深度**自动**生成（三态：1/0/255） |
| `groundprior.mjs` | 用语义地面掩膜把地面像素按水平面拉平 | 水位必须**从图里读**（毫米级）；位移 > `maxShift` 的一律不动（那是别的物体） |
| `dynamic.mjs` + `tools/yolo_worker.py` | 动态物体遮罩：YOLO11-seg 侧车 | **只做 mask 不做识别**；模型由官方 release 直接给 onnx |
| `tools/make_cutouts.py` | 用 YOLO 自己从真实照片里抠人形贴片 | 合成世界摆方块，YOLO 认不出来 ⇒ 验不了遮罩这条路 |
| `tools/probe-change.mjs` | 「世界变了，地图跟不跟得上」的量化测试 | 挖掉一个方块 → 幽灵顶点必须归零 |
| `tools/probe-strafe.mjs` | 接 MC 前唯一必须先量的数：**侧移 1 格成功率**（凑双目基线） | mineflayer 当真协议客户端；`--selftest` 用人造墙/半砖/坑证明判据**会报错** |
| `tools/probe-land.mjs` | 地形普查：站得住的地面占多少（水面占多少） | 海底/湖底上方那格是水 ⇒ 不能站，不是"看得到沙就能站" |
| `pngread.mjs` | 零依赖 PNG 解码（8 bit、非隔行） | 真帧进链子的第一格：`pngjs` 会破坏"零运行时依赖"，16 bit/隔行**明确报错**不静默截断 |
| `mc/frames.mjs` | 真帧（PNG + 位姿）→ `depthsrc` 认识的 `scene` | `f = (h/2)/tan(vfov/2)`。**yaw 是度**（mineflayer 给弧度） |
| `mc/mcroom.mjs` | 在 MC 里搭真值场景（`room` / `stairs` 两种布局）+ **自动选视角** | 视线 2.2~8 m 才算合格视角；天花板要封（云是假视差）；灯每 2 格一颗 |
| `mc/voxdepth.mjs` | 方块网格 → 真值深度（体素 DDA） | `gt.raycast` 每像素遍历 834 个盒子太慢；规则网格 DDA 快两个数量级 |
| `tools/mc-capture.mjs` | 建场景 → 传送 → 抓帧 → 写数据集 → **内参体检** | 🔴 内参按**实际抓到的帧**算；抓帧走 `native`（F2 的 framebuffer，不经窗口拉伸） |
| `tools/check-calib.mjs` | 用图像自查 `f`（平坦区 NCC 反解 `f·b`） | `--depth gt` 对 f 不敏感（自洽），只有这个能抓出内参错 |
| `tools/make-viewer.mjs` + `viewer-template.html` | 打包成**单文件交互式 HTML**：真值世界 + 相机位姿 + 重建结果 | 数据必须内联（file:// 挡 fetch）；顶点量化 Int16 cm |
| `tools/make-scanner.mjs` + `scanner-template.html` | **浏览器内实跑**的扫描器：第一人称走进去、实时建图、放/删方块 | TSDF/Surface Nets/侵蚀全在浏览器里跑；深度用解析光栅 |
| `sgm-extra.mjs` | 在 `src/scene/sgm.js` 的零件上加**唯一性约束** | 周期性贴图必须靠它，左右一致检查抓不到"整块偏一个周期" |
| `dataset.mjs` | 读 `data/<scene>/` | |
| `mc/pose.mjs` | 位姿脏化（常值偏置/累积漂移/随机游走/独立抖动/空间相关场）+ 2D 对齐拟合 | 随机游走按**抓帧时间顺序**走（a/b/c 三帧必须相关）；对齐的 yaw 从朝向读、尺度从位置读 |
| `rectify.mjs` | 立体对整流：两台相机投到同一标准朝向，纯旋转单应重采样 | 🔴 **默认关**：位姿脏时整流有害；图真歪了才开（值 27 倍） |
| `attic/xcheck.mjs` | 跨视角几何一致性（一致/遮挡无证据/矛盾 三态） | **实测在这类错值上无效** —— 留在 attic 是为了别人不用再试一遍 |
| `mc/anvil.mjs` | Anvil/NBT 解析 → 逐方块表（离线真值） | 3 秒读 25 个 chunk，不用开服；只留表面方块（内部方块不改变并集） |
| `mc/blockgt.mjs` | 格点版真值 `BlockGT`（`GT` 同接口） | 环形搜索代替线性扫；和 `GT` 的 `distance()` 数值完全一致 |
| `mc/natural.mjs` | 自然地形读数 + 选眼位 + 组双目 | 选点用到了方块表（"别站进石头里"），但不参与位姿和深度；眼位 y 带取"每列最高实心"的极值（否则会选到洞穴层）；`--pitch` 可配俯仰档 |
| `tools/mc-capture-natural.mjs` | 抓自然地形帧 | 🔴 区块要预热（否则整屏天空）；整数 x/z 要加 0.0013（`/tp` 会吸到格心） |
| `tools/gt-natural.mjs` | 从 region 离线补真值 | 和抓帧解耦，真值口径改了不用重抓。**稠密网格**（`buildBlockGrid`）比字符串 Map 快 6 倍，逐位一致 |
| `tools/mc-capture-traj.mjs` | 抓**连续轨迹**（闭环 ≥100 位姿，2 圈 + 1 个精确回环帧） | 🔴 MC 的 pitch **低头为正**；字幕会毁整批帧（`--no-subtitles`）；地形要逐点找"站得住"（含 ±4 格高度约束） |
| `tools/traj-eval.mjs` | **尺子**：ATE（对齐/未对齐）、回环闭合、两趟互差 | 两趟互差要跑两遍位姿（真值=噪声地板 / VO=带漂移的真实值） |
| `tools/front-bench.mjs` | 两条前端正面对比（匹配 ms / 总 ms / 有效% / 中位 / P90） | 几何和后处理都共用，"快"不可能是少做了事 |
| `tools/make-ground-labels.mjs` | 真值深度 → 三态地面标签（1/0/255） | 255 = 不知道，**不计损失**；二值化会让模型去学"天空不是地面"这种废话 |
| `tools/ground-prior-eval.mjs` | 地面先验三档对照（none / labels / model） | 缺一档就看不出"方法没用"还是"模型不行"；`--level` 直接给真值水位 |
| `tools/plan-demo.mjs` | 重建 → 走行图 → 规划 → 平滑 → **真值可行性** | 路长/绕路/最小净空/碰撞数四个数一起看 |
| `tools/probe-pose.mjs` | 位姿脏化消融（多档 × 整流开关，并发，自动出表） | 报 raw + "对齐后"两栏 |
| `png.mjs` | 零依赖 PNG 写出（只用 `node:zlib`） | |

## 先记住这几组数（2026-12-02 全量重测，`--depth gt`）

精度早就不缺（需求 ±5 cm，实测中位 0.2~0.4 cm）。**真正要盯的是覆盖率**，
而它取决于场景里有多少掠射面和遮挡，不是算法。
| 场景 | 档 | 覆盖 | 中位 | P90 | 幽灵 | 顶点 | 走行图 |
|---|---|---|---|---|---|---|---|
| `room` | 320 | **90.1%** | 0.3cm | 2.8cm | 666 | 21083 | 路 8.51 m |
| `street` | 320 | **93.3%** | 0.2cm | 1.3cm | 634 | 93114 | 路 27.03 m |
| `forest` | 320 | **79.6%** | 0.3cm | 2.3cm | 2515 | 103268 | 路 24.02 m |
| `stairs` | 320 | **89.0%** | 0.2cm | 3.2cm | 1617 | 26161 | 路 20.67 m |
| `open` | 320 | **79.4%** | 0.3cm | 1.6cm | 57 | 125742 | 路 14.51 m |
| `changing` | 320 | **97.5%** | 0.2cm | 1.1cm | 44 | 19735 | 路 0 m（首尾同点） |
| `mcroom5` | 373 | **94.6%** | 0.3cm | 2.3cm | 331 | 25918 | 路 9.82 m |
| `mcstairs` | 373 | **82.0%** | 0.3cm | 2.5cm | 340 | 20192 | 路 3.42 m |
| `mcyard` | 373 | **89.6%** | 0.3cm | 2.8cm | 1188 | 45581 | 路 4.5 m |
| `natopen` | 373 | **82.4%** | 0.3cm | 2.9cm | 8592 | 356511 | 9.19 m（要 `--goal-nearest 1`） |
| `natforest` | 373 | **70.5%** | 0.3cm | 3.2cm | 7973 | 235483 | 无路（83% 列无地面数据） |
| `nathill` | 373 | **78.5%** | 0.3cm | 3.1cm | 7586 | 245591 | 无路（同上） |

**这三个 `nat*` 就是"真值上限"**（同参数复跑逐位一致）。SGM 前端在这三个场景上
只有 40~58%，所以瓶颈在前端，不在融合 —— 见 `docs/自然地形-20261201.md`。

**节奏**（`tools/bench.mjs --scene room --res 320 --stride 2 --frames 600`）：
单帧融合 **中位 6.2 ms / P95 8.0 ms ⇒ 126 fps**，内存 6 MiB，落盘回读逐位一致。

> ⚠️ 上表是 `--depth gt`（前沿之外的部分用真值）。要端到端数字看
> `natopen --depth sgm` 那一行：覆盖 **30.8%**、P90 24.3 cm —— 那是**当前真实水平**，
> 别拿 gt 的数去汇报产品能力。
## 两件"世界会变"的事（地基的一半）

1. **会动的东西**（人、车、怪）—— 双目里它们的视差是假的，必须遮掉。

   `--mask none|oracle|yolo`。判据：**漏遮率**（漏遮留幽灵，误遮只是少点覆盖）。
2. **会改的东西**（MC 里挖/放方块）—— TSDF 只在表面 ±μ 的壳子里更新，

   方块被挖掉之后那 1 m³ 离新表面太远，**没有任何观测能进得去**。

   所以必须显式沿光线侵蚀（`tsdf.js::_carve`），而且要清成「未知」而不是「自由」。

   `tools/probe-change.mjs` 量的是"A 里的幽灵顶点数"，实测 **235 → 0**。

## 性能：改了什么、值多少（2026-12-02 实测）
| 改动 | 收益 | 数字不变？ |
|---|---|---|
| **修 `integrate` 的走格子上界**（原来拿绝对深度 `Z+μ` 当相对上界，每根光线多走 ~100 格空路） | 融合 **2.01×**（natopen 373：5.23 → 2.60 s） | ✅ 逐位一致（20 帧的 sdf/wht 数组全等） |
| **`_carve` 整块跳过**（自由空间没分配块，原来每格都要算三次 floor 才发现没事干） | 侵蚀 1.28× | ✅ 逐位一致 |
| **SGM 前端按几何对去重**（`sgmDepth(a→b)` 与 `b→a` 逐位相同，`--allpairs` 里一半是重复） | 前端 **1.98×**（2844 → 1437 ms/视角） | ✅ 逐位一致（feed 照旧喂两份，权重不变） |
| **验收与产品分家**（`--eval 0`） | 省 3.2 s/次（363 万采样点的 distance + 131 万次可见性判定） | — |
| 缓冲复用（交接文档 §4.1 说值 2~5×） | **只值 3%**（379 → 367 ms/次聚合） | ❌ **没做**，见下 |

**为什么缓冲复用没用**：`aggregate` 是纯计算/带宽瓶颈，不是分配瓶颈。
证据两条：① `dmax` 172→86→43→22 时 CPU 是 704→343→234→141 ms，**线性**；
② gt 路径的 CPU profile 里 `(garbage collector)` 只占 **2.6%**。
`minz` 0.75→3.0（计算量降 4 倍）CPU 只降 15% 那条观察是**在整跑口径下量的**，
被前端之外的部分稀释了。
## 不要做的事

- 别把这里的东西搬进 `src/`；接 MC 之前它只是验证链。

- 别再用 MC 当真值（要开机、要抓帧、还受昼夜雨雾影响）。合成世界的真值是免费的。

- 别同时改三处再跑。`tools/sweep.mjs` 一次只变一个变量。

- 别再调 SGM 的 P1/P2：精度早就够了，瓶颈在**有效像素率**和**错值**，不在匹配代价。
- **别再为了性能去搞缓冲池/预分配**：实测只值 3%。前端的钱只有三处能省 ——
  去重（已做，2×）、降 `dmax`（= 抬 `minz`）、换实现（WASM SIMD / 原生）。
- **别把 `steps/` 再合回 `step1.mjs`**：拆开的判据是"stats 逐位一致"，合回去就没人守得住了。

