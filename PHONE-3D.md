# Rebuild 3D on Phone

手机拍视频 → **本地实时预览重建** + **PC 离线精修**。同一份采集数据，两条流。

> 本仓库是整个 `play-now` 代码树的一个快照起点，重点在 `packages/visual/`（三维重建核心）。
> 目标约束：**不用 Termux、不依赖 GMS / ARCore / 厂商 SDK，所有手机都能用。**

## 现在能跑什么

```
手机（待做）                          电脑（已通）
Camera2 + IMU ─┐
               ├─ 采集包 ─┬─→ 预览流：单目深度 → IMU 位姿 → TSDF → GL 预览
相机内参 ──────┘           └─→ 精修流：SGM / VO / PGO → 可量网格
```

**PC 端链路已跑通**（真实扫描数据集 Replica，真值深度）：

| 场景 | 帧 | 顶点 | 面积 | 精度中位 | P90 | 覆盖率 |
|---|---|---|---|---|---|---|
| office0 | 100 | 9608 | 70.2 m² | **1.9 cm** | 6.7 cm | 81.2% |
| room0 | 100 | 16068 | 128.0 m² | **1.8 cm** | 5.9 cm | 79.5% |

走行图与 A* 寻路也一起出来了。

## 三个关键能力（都是这一轮加的）

**1. 相机模型 3 个自由度（yaw / pitch / roll）**

真实手持 / 真实扫描几乎总有滚转 —— Replica 首帧就是 pitch −40°、roll −34°。
原来只有 yaw/pitch，滚转表达不出来。现在：

```js
import { basisOfYPR, yprOfBasis, basisOfQuat, quatOfBasis } from './packages/visual/scene/depth.js';
```

- `basisOfYPR(yaw, pitch, roll)` — `roll=0` 时**逐位**等于旧路径，老数据集一个数不漂。
- `basisOfCam(cam)` — 统一取基：优先 `cam.basis`，其次 `(yaw,pitch,roll)`，最后退旧路径。
  **六个模块都改成走它**，包括覆盖率那处（只读 yaw/pitch 会让覆盖率静默变 0）。
- 四元数 ↔ 相机基：本项目基是 `[right up fwd]`、**det = −1**（左手系），
  四元数只能表 det=+1，中间固定翻转第 0 列。推导与测试都在 `test/scene-roll.test.mjs`。

**2. TSDF 反投影出「预测深度」（帧到模型跟踪的地基）**

```js
const rc = tsdf.raycastDepth(w, h, cam, { stride: 4 });
// rc.depth 是前向深度；没打到 = NaN
```

沿每个像素的射线问地图"表面在哪"，按块跳空 + 块内半体素步进 + 二分找零穿越。

实测（office0，体素 5 cm，前 60 帧建图，问第 70 帧）：

| 指标 | stride=1 | stride=4 |
|---|---|---|
| 耗时 | 2776 ms | **192 ms** |
| 命中率 | 98.9% | 98.8% |
| 预测 vs 实拍 中位 | **0.3 cm** | **0.3 cm** |
| P90 | 2.6 cm | 2.5 cm |

**0.3 cm** —— 意味着位姿修正只剩 3 mm 要收敛。stride=4 精度不掉、快 14 倍，手机上是可行预算。

**3. 点云真值（替代盒子真值）**

真实扫描没有 `world.json` 那种轴对齐盒子。`pointgt.mjs` 用体素哈希做点云最近邻：

- `distance()` 极远处返回 `Infinity`（与盒子版一致，不要返回 1e6 污染 P90）
- `inside()` **恒 false** 且用 `canInside=false` 声明能力 —— 点云不封闭，内外不可判。
  于是三态占位评分**直接跳过报 `—`**，而不是算出恒 0% 的假红灯。

## 怎么跑

```bash
# 1) 下数据集（约 3.3 GB，8 场景 × 100 帧 1200×680，带真值深度/位姿/内参）
bash fetch-replica.sh

# 2) 转成本仓库格式（每场景约 18 s）
python tools/replica_to_dsh.py <replica原始目录> space3d/data-real

# 3) 跑重建（真值深度）
node tools/step1.mjs --real --scene office0 --res 640 --eval 1

# 4) 验"帧到模型"的前提：预测深度 vs 实拍深度
node packages/visual/tools/probe-raycast.mjs office0 60 70 --stride 4

# 5) 测试
node --test "test/*.test.mjs"
```

数据集来源：HuggingFace `helioom/3dvlm-replica_subset`（Replica 官方许可，仅限研究用途）。
**官方 huggingface.co 在部分网络下握手失败，`hf-mirror.com` 可用**：
单连接约 900 KB/s，6 路并发分块约 3.8 MB/s。

## 路线图

- [x] 相机模型补滚转（两条流共同前提）
- [x] Replica 接入 + 点云真值
- [x] TSDF 反投影预测深度
- [ ] **ICP 目标换成预测深度**（帧到帧 → 帧到图，压掉累积漂移）
- [ ] 残差 → 位姿置信度 / 重扫触发
- [ ] 单目深度前端（ZipDepth；已实测否决 DA2-Small 手机 ncnn 2.4 s/帧）
- [ ] ChArUco + 屏幕标定（每台手机摄像头不同，含独立体检）
- [ ] IMU 预积分（EuRoC 验）
- [ ] 颜色（体素 3 B → 6 B）
- [ ] 原生 APK（纯 Java 约束：零三方库、无 Gradle、targetSdk 29）

## 两个已知语义限制（不要假装补上）

1. **点云真值判不了内外** ⇒ 幽灵顶点 / "多长肉"这类指标在真实数据上量不了，报 `—`。
2. **`views()` 对真实数据给的是逐帧单相机视角**（`b`/`c` 为 null），
   因为真实扫描是连续单目序列，没有"同一时刻两个位置"的双目对。
   `--depth sgm` 因此在真实数据上不可用 —— 这是待做的运动基线立体，不是 bug。

## 相关文档

- `docs/纯视觉空间感-管线.md` — 这条线的唯一入口
- `docs/场景重建-选型调研.md` — 神经深度选型（含已否决项）
- `packages/visual/METRICS.md` — 权威指标表

## 许可

本仓库代码沿用 `play-now` 的许可；Replica 数据集为 **research use only**，见其官方条款。
