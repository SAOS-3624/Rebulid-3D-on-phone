#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
imu_sim.py — 手机 IMU 能不能给出够用的双目基线。

## 🔴🔴 2026-12-11：这个脚本的结论**作废**，别再引用它的数字

它的核心是一个**恒等式**，不是测量：
    acc_true = 2·dp_true/T²   （假设 v0=0、匀加速）
    acc_meas = acc_true + noise + bias
    dp_est   = 0.5·acc_meas·T²   （从静止再积回去）
代进去 `2·Δp/T²` **精确抵消**，只剩 `Δp + 0.5·(bias+noise)·T²`。
所以报出来的 0.1~1.0 mm 只是**把 `0.5·b·T²` 算了一遍**，没有测量任何东西。

三处硬伤（都已核实）：
  ① 假设 `v0 = 0` —— 走路时帧间初速度不是 0，**`v0·T` 项被整个抹掉**（致命）
  ② `w_meas`（陀螺）算了但**没进积分**，陀螺噪声/零偏对结果零影响
  ③ `n_sub = 4` 声明了但**没用**

再加上**帧间隔错了 10 倍**：手机累积模式 2.9~3.2 帧/秒 ⇒ T≈0.33 s，不是 67 ms。

正确的量级（0.33 s）：
  · 零偏项 0.5·0.05·0.33² = **2.7 mm**
  · **初速度项 v0·T = 16~33 cm**（v0≈0.5~1 m/s）← 致命，不知道 v0 就无从算位移

要真的确认这件事，得做**物理实验**：手机贴直尺横移 20 cm，录 IMU + 同步抓帧，
用有纹理场景的 ICP 当临时真值对 δb。详见 `docs/方案-手机端迁移-20261210.md` §8。

脚本本身留着（作反面教材），但**不要用它出结论**。
"""

## 为什么这是关键一环

双目改造已经跑通，但基线 b 现在是**真值位姿**给的 —— 手机上没有。
手机只有陀螺仪 + 加速度计，所以真正要回答的是：
**用 IMU 算出的两帧位移，误差有多大？够不够让 `δZ = Z²/(f·b)·δd` 落在 6 cm 内？**

## 没有真 IMU 数据怎么办

Replica 只有位姿没有 IMU。但可以**从真值位姿反推模拟读数**：
  · 角速度 ω = 两帧朝向的相对旋转 / Δt
  · 比力 a = 位置二阶差分 / Δt²
然后按手机 IMU 的真实规格加噪声和零偏，再**积分回去**和真值比。
这是**精度上界**：真实手机还有温度漂移、冲击、磁干扰，只会更差。

## 关键区分：相对位移 vs 全局轨迹

加速度双重积分算**全局位置**会无界漂移（零偏被 t² 放大），
但双目只需要**两帧之间的相对位移**（预积分），这个量短时很准。
所以这里量的是"Δt 内预积分的相对位移误差"，不是"轨迹漂移"。

## 判据

基线误差会直接变成深度误差：`δZ/Z = δb/b`。
  · 要 `δZ < 6 cm` @ Z=2.5 m ⇒ 相对误差 < 2.4%
  · 基线 0.2 m ⇒ **δb < 4.8 mm**
所以看的就是：**IMU 给的位移误差能不能压到 5 mm 以内**。

## 用法

  python tools/imu_sim.py --scene office0 --fps 30
"""
import argparse
import json
import math
import os

import numpy as np

DATA = r"D:\deepseek\3-Life\dsh-play-now\space3d\data-real"


def basis_of_ypr(yaw, pitch, roll=0.0):
    y, p = math.radians(yaw), math.radians(pitch)
    cy_, sy_ = math.cos(y), math.sin(y)
    cp, sp = math.cos(p), math.sin(p)
    fwd = np.array([-sy_ * cp, -sp, cy_ * cp])
    right = np.array([-cy_, 0.0, -sy_])
    up = np.cross(right, fwd)
    r = math.radians(roll)
    if r == 0:
        return np.stack([right, up, fwd], 1)
    k = -fwd
    c, s = math.cos(r), math.sin(r)
    rot = lambda v: v * c + np.cross(k, v) * s
    return np.stack([rot(right), rot(up), fwd], 1)


def so3_log(R):
    """相对旋转矩阵 → 旋转向量（轴 × 角）。"""
    tr = np.clip((np.trace(R) - 1) / 2, -1, 1)
    ang = math.acos(tr)
    if ang < 1e-9:
        return np.zeros(3)
    w = np.array([R[2, 1] - R[1, 2], R[0, 2] - R[2, 0], R[1, 0] - R[0, 1]]) / (2 * math.sin(ang))
    return w * ang


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scene", default="office0")
    ap.add_argument("--fps", type=float, default=30.0, help="采集帧率（决定 Δt）")
    ap.add_argument("--steps", default="1,2,3,4")
    ap.add_argument("--trials", type=int, default=200, help="每种配置跑多少次噪声抽样")
    # 手机 IMU 的典型规格（Consumer 档）
    ap.add_argument("--gyro-noise", type=float, default=0.01, help="陀螺噪声密度 rad/s")
    ap.add_argument("--gyro-bias", type=float, default=0.002, help="陀螺零偏 rad/s")
    ap.add_argument("--acc-noise", type=float, default=0.05, help="加速度噪声 m/s²")
    ap.add_argument("--acc-bias", type=float, default=0.05, help="加速度零偏 m/s²")
    a = ap.parse_args()

    meta = json.load(open(os.path.join(DATA, a.scene, "meta.json"), encoding="utf-8"))
    fr = meta["frames"]
    dt = 1.0 / a.fps
    P = np.array([f["pos"] for f in fr], float)
    Ms = [basis_of_ypr(f["yaw"], f["pitch"], f.get("roll", 0)) for f in fr]
    print(f"{a.scene}  {len(fr)} 帧  假设 {a.fps} fps（Δt={dt * 1000:.1f} ms）")
    print(f"IMU 规格：陀螺噪声 {a.gyro_noise} / 零偏 {a.gyro_bias} rad/s；"
          f"加速度噪声 {a.acc_noise} / 零偏 {a.acc_bias} m/s²\n")

    print("间隔  Δt      真值基线   IMU 基线误差      相对误差    导致的深度误差@2.5m")
    rng = np.random.default_rng(7)
    for step in [int(x) for x in a.steps.split(",")]:
        T = dt * step
        errs, bases = [], []
        for i in range(0, len(fr) - step, 3):
            j = i + step
            b_true = np.linalg.norm(P[j] - P[i])
            bases.append(b_true)
            # —— 模拟 IMU：把真值位移拆成"匀加速"再积分回去 ——
            # 真实 IMU 采样率远高于帧率（100~400 Hz），这里按 4 倍过采样近似
            n_sub = 4
            # 相对旋转（陀螺）
            dR = Ms[i].T @ Ms[j]
            w_true = so3_log(dR) / T
            # 相对位移：假设两帧间匀加速，a = 2Δp/T²（v0=0 假设下）
            dp_true = P[j] - P[i]
            acc_true = 2 * dp_true / (T * T)
            for _ in range(a.trials // 10 + 1):
                # 每个子采样点加噪声 + 零偏
                w_meas = w_true + rng.normal(0, a.gyro_noise, 3) + a.gyro_bias
                acc_meas = acc_true + rng.normal(0, a.acc_noise, 3) + a.acc_bias
                # 积分回去（预积分：从静止假设开始）
                dp_est = 0.5 * acc_meas * T * T
                # 旋转误差会通过"加速度方向"影响位移；这里只算平移部分
                errs.append(np.linalg.norm(dp_est - dp_true))
        errs = np.array(errs)
        bases = np.array(bases)
        med_err = float(np.median(errs))
        med_b = float(np.median(bases))
        rel = med_err / med_b
        print(f"{step:3d}  {T * 1000:5.0f}ms  {med_b:.3f}m   "
              f"中位 {med_err * 1000:6.1f}mm  P90 {np.percentile(errs, 90) * 1000:6.1f}mm  "
              f"{rel * 100:6.1f}%   {rel * 2.5 * 100:6.1f}cm")

    print("\n判据：基线相对误差要 <2.4%（@Z=2.5m 才 <6cm）")
    print("      注意这是**上界**：真实手机还有温度漂移、冲击、手抖，只会更差。")


if __name__ == "__main__":
    main()
