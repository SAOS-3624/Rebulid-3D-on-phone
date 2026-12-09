# 第三方代码声明

本项目的部分**架构设计与状态机形状**参考了下列项目。参考部分已用 JavaScript 独立实现
（原项目是 Java，且绑死 Minecraft 世界模型，逐行移植没有意义），**未包含原始源码**；
下面仍按原许可保留版权行与许可证全文。

## mc_aiplayer / AIBot

- 来源：<https://github.com/zoyluoblue/mc_aiplayer>
- 许可：MIT License
- 版权：Copyright (c) 2026 zoyluo
- 参考范围（`src/actions/`，均为自写实现）：
  - `goal.js` —— 类型化 Goal + **后置条件判定**（"Task 停了 ≠ 任务成功"）
  - `safety.js` —— 能力级开关（operating profile）+ **默认关 / fail closed**
  - `queue.js` —— 确定性 Task 状态机：超时、重试、降级、取消、暂停/续
  - `catalog.js` —— 动作目录按 driver 能力过滤（它的 tool 清单是代码，我们做成数据）
- **没有**移植：`action/`、`pathfinding`（绑 Java 世界模型）、`brain/` 的 tool-calling 封装、
  32K 行 / 197 类的规模、它那套 evidence bundle。
- 对应文件头都有一行 `架构参考 mc_aiplayer (MIT, © 2026 zoyluo) <链接>`，
  单独拷走一个文件也能看到出处。

```
MIT License

Copyright (c) 2026 zoyluo

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 许可兼容性

本项目是 Apache-2.0。MIT → Apache-2.0 是**宽松 → 更严格**的方向，兼容；
MIT 没有传染性，不要求本项目也以 MIT 分发。代价只有两条：保留版权声明、保留许可证全文
（就是本文件）。

## 其他参考（只读文档，未使用代码）

| 项目 | 协议 | 用在哪 |
|---|---|---|
| Voyager | MIT | 只作为"技能库 / 课程"的路线参考 |
| MINDcraft | MIT | 只作为"别做代码执行"的反面案例 |
| Mineflayer | MIT | P2 的 sidecar 依赖（**不进主包**，主包仍然零运行时依赖） |

## 立体视觉算法（`src/scene/sgm.js`）

**这里是论文引用，不是代码许可。** `src/scene/sgm.js` 是按下列论文的公式**独立编写**的，
**没有拷贝任何代码**（也没有引用 OpenCV 的任何源码）。论文本身不附带软件许可，
所以这里不写许可证全文，只按学术惯例给出完整出处；每一项都同时写在
`src/scene/sgm.js` 的文件头里，单独拷走那个文件也能看到出处。

- **半全局匹配（SGM）** —— 本实现的核心
  - H. Hirschmüller, "Accurate and Efficient Stereo Processing by Semi-Global Matching
    and Mutual Information", *CVPR* 2005.
  - H. Hirschmüller, "Stereo Processing by Semiglobal Matching and Mutual Information",
    *IEEE TPAMI* 30(2):328–341, 2008. DOI: 10.1109/TPAMI.2007.1166
  - 用在哪：`aggregate()` 的多路径动态规划递推与归一化。
  - **没有照搬**：论文的互信息（MI）代价、层级/粗到细策略、原作者的 P1/P2 取值。
    本实现的 P1=6 / P2=24 是自己的取值，路径数默认 4（论文常用 8）。

- **Census 变换代价**
  - R. Zabih, J. Woodfill, "Non-parametric Local Transforms for Computing Visual
    Correspondence", *ECCV* 1994.
  - 用在哪：`census()`。比较局部灰度序而非灰度值，对曝光/增益变化免疫。

- **AD-Census 组合**
  - X. Mei, X. Sun, M. Zhou, S. Jiao, H. Wang, X. Zhang, "On Building an Accurate Stereo
    Matching System on Graphics Hardware", *ICCV Workshops* 2011.
  - 用在哪：`costVolume()` 的绝对差 + Census 加权组合（本实现 0.5/0.5）。

- **左右一致性检查**：立体匹配领域的通行做法，语义等同 OpenCV `StereoSGBM` 的
  `disp12MaxDiff`。本实现独立跑反向匹配后比对，不作近似。

- **亚像素抛物线细化**：经典块匹配做法（1980s 多篇文献），SGM 原文亦采用。

- **对照基线（未使用其代码）**：OpenCV `cv::StereoSGBM`
  —— G. Bradski, "The OpenCV Library", *Dr. Dobb's Journal of Software Tools*, 2000.
  仅在 `tools/proto/sgm_compare.py` 里作为**性能与精度对照组**调用，产物不进主包。

Minecraft 本身不适用以上任何许可。本项目只面向单机 / 自建服 / 离线模式，不做公共服。
