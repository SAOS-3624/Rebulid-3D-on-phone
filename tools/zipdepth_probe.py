#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
zipdepth_probe.py — 在真实数据上验 ZipDepth：**精度够不够、速度够不够**。

## 为什么要在 Replica 上验而不是"看张图挺像"

单目深度的评价有一个陷阱：**输出是"相对逆深度"，没有绝对尺度**。
把一张好看的深度图给人看，人只能说"像"，说不出差几厘米。
但我们要的是把它接进 TSDF（5 cm 体素），差 20% 尺度就是一片糊。

所以这里做两件事：
1. **尺度对齐后**（最小二乘求 s，使 s·pred ≈ 1/truth）比绝对误差；
2. **报"尺度本身漂多少"** —— 这是单目深度能不能单独用的关键：
   如果每帧的最优 s 都不一样（比如 0.7~1.4 乱跳），说明它只能当**形状先验**，
   必须靠 IMU/地图/帧到图来定尺度，不能自己用。

## 用法

  python zipdepth_probe.py --model D:/Datasets/zipdepth/zipdepth_fp32.onnx \
                           --scene D:/deepseek/3-Life/dsh-play-now/space3d/data-real/office0 \
                           --frames 20
"""
import argparse
import json
import os
import sys
import time
import zlib

import numpy as np


def load_npy(path):
    """极简 .npy 读取（不依赖 numpy 的 mmap 语义，只要 float32/bool 就够）。"""
    with open(path, "rb") as f:
        buf = f.read()
    assert buf[:6] == b"\x93NUMPY", "不是 npy"
    major = buf[6]
    if major == 1:
        hlen = int.from_bytes(buf[8:10], "little")
        off = 10
    else:
        hlen = int.from_bytes(buf[8:12], "little")
        off = 12
    hdr = buf[off:off + hlen].decode("latin1")
    shape = tuple(int(x) for x in hdr.split("'shape':")[1].split("(")[1].split(")")[0].split(",") if x.strip())
    dtype = hdr.split("'descr':")[1].split("'")[1]
    data = np.frombuffer(buf, dtype=dtype, offset=off + hlen).reshape(shape)
    return data


def read_depth_dsh(scene, fid):
    """读本仓库格式的深度（uint16 毫米 + zlib）。"""
    p = os.path.join(scene, "depth", fid + ".u16.z")
    u = zlib.decompress(open(p, "rb").read())
    mm = np.frombuffer(u, dtype=np.uint16).astype(np.float32)
    d = mm / 1000.0
    d[mm == 0] = np.nan
    return d


def read_gray_dsh(scene, fid):
    p = os.path.join(scene, "gray", fid + ".u8.z")
    return np.frombuffer(zlib.decompress(open(p, "rb").read()), dtype=np.uint8)


def fit_scale(pred_inv, truth_depth, mask, lo=0.3, hi=12.0):
    """
    求 s 使 `s · pred_inv ≈ 1/truth`（最小二乘，只用两边都有效的像素）。

    为什么用逆深度对齐而不是深度对齐：网络输出的是**逆深度**（disparity 类量），
    在这个空间里误差是均匀的；换到深度空间后远处会被放大 20 倍权重，
    对齐出来的 s 会被远处的几个像素带偏。
    """
    t = truth_depth[mask]
    p = pred_inv[mask]
    ok = np.isfinite(t) & np.isfinite(p) & (t > lo) & (t < hi) & (p > 0)
    if ok.sum() < 100:
        return None
    inv = 1.0 / t[ok]
    num = float((p[ok] * inv).sum())
    den = float((p[ok] * p[ok]).sum())
    return num / den if den > 0 else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--scene", required=True)
    ap.add_argument("--frames", type=int, default=20)
    ap.add_argument("--size", type=int, default=384, help="推理边长（必须被 32 整除）")
    ap.add_argument("--threads", type=int, default=4)
    a = ap.parse_args()

    import onnxruntime as ort
    so = ort.SessionOptions()
    so.intra_op_num_threads = a.threads
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    t0 = time.perf_counter()
    sess = ort.InferenceSession(a.model, so, providers=["CPUExecutionProvider"])
    print(f"模型加载 {time.perf_counter() - t0:.2f} s")
    inp = sess.get_inputs()[0]
    out = sess.get_outputs()[0]
    print(f"  输入 {inp.name} {inp.shape} {inp.type}")
    print(f"  输出 {out.name} {out.shape} {out.type}")

    meta = json.load(open(os.path.join(a.scene, "meta.json"), encoding="utf-8"))
    w, h = meta["w"], meta["h"]
    f, cx, cy = meta["f"], meta["cx"], meta["cy"]
    ids = [fr["id"] for fr in meta["frames"]][: a.frames]
    print(f"场景 {meta['scene']} {w}×{h} f={f}  测 {len(ids)} 帧")

    S = a.size
    times, scales, errs_med, errs_p90 = [], [], [], []
    d1s, rels = [], []          # δ1（1.25 内）与尺度无关相对误差
    import cv2
    for k, fid in enumerate(ids):
        # 🔴 **必须喂真彩色。**
        #
        # 第一版图省事，把灰度图复制三遍当 RGB 喂进去，量出中位误差 33 cm。
        # 但 ZipDepth 是在**彩色自然图像**上训练的 —— 灰度输入等于把它的输入分布
        # 整个挪了一个域（颜色是判断材质/距离的重要线索：白墙 vs 木桌）。
        # Replica 的 rgb/<id>.png 是转换时导出的真彩色，必须用它。
        png = os.path.join(a.scene, "rgb", fid + ".png")
        if os.path.exists(png):
            bgr = cv2.imread(png, cv2.IMREAD_COLOR)
            img = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
        else:
            g = read_gray_dsh(a.scene, fid).reshape(h, w)
            img = np.stack([g, g, g], axis=2).astype(np.float32) / 255.0
            if k == 0:
                print("  ⚠ 没有 rgb/*.png，退回灰度（精度会明显变差）")
        # 缩到 S×S
        img = cv2.resize(img, (S, S), interpolation=cv2.INTER_AREA)
        x = np.transpose(img, (2, 0, 1))[None]                    # 1,3,S,S

        t0 = time.perf_counter()
        y = sess.run([out.name], {inp.name: x})[0]                # 1,1,S,S
        dt = (time.perf_counter() - t0) * 1000
        times.append(dt)

        pred = y[0, 0]                                            # S×S 逆深度
        # 升回原始分辨率
        pred_full = cv2.resize(pred, (w, h), interpolation=cv2.INTER_LINEAR)
        truth = read_depth_dsh(a.scene, fid).reshape(h, w)
        mask = np.isfinite(truth) & (truth > 0.3) & (truth < 12)

        s = fit_scale(pred_full, truth, mask)
        if s is None:
            continue
        scales.append(s)
        # 用 s 把预测折成深度，算绝对误差
        d_pred = 1.0 / np.maximum(1e-6, s * pred_full)
        e = np.abs(d_pred[mask] - truth[mask])
        errs_med.append(float(np.median(e)))
        errs_p90.append(float(np.percentile(e, 90)))

        # 单目深度文献的标准指标（尺度无关）：
        #   δ1 = max(预测/真值, 真值/预测) < 1.25 的像素占比（越高越好）
        #   rel = |预测-真值|/真值 的中位（与 δ1 一起看才不会被大物体骗）
        ratio = np.maximum(d_pred[mask] / truth[mask], truth[mask] / d_pred[mask])
        d1s.append(float((ratio < 1.25).mean()))
        rels.append(float(np.median(np.abs(d_pred[mask] - truth[mask]) / truth[mask])))

        if k == 0:
            print(f"  第 0 帧：推理 {dt:.1f} ms  尺度 s={s:.4f}  "
                  f"中位误差 {np.median(e)*100:.1f} cm  P90 {np.percentile(e,90)*100:.1f} cm")

    times = np.array(times[1:] if len(times) > 1 else times)
    print("\n=== 汇总 ===")
    print(f"  推理耗时（{S}×{S}，{a.threads} 线程 CPU）：中位 {np.median(times):.1f} ms  "
          f"P90 {np.percentile(times,90):.1f} ms  min {times.min():.1f}")
    print(f"  尺度 s：min {min(scales):.4f}  max {max(scales):.4f}  "
          f"中位 {np.median(scales):.4f}  变动 {100*(max(scales)-min(scales))/np.median(scales):.1f}%")
    print(f"  绝对误差（尺度对齐后）：中位 {np.median(errs_med)*100:.1f} cm  "
          f"P90 {np.percentile(errs_p90,90)*100:.1f} cm")
    print(f"  尺度无关指标：δ1(<1.25) {np.median(d1s)*100:.1f}%   相对误差中位 {np.median(rels)*100:.1f}%")
    print("\n判读：")
    print("  · 尺度变动 >20% ⇒ 单目深度**不能单独定尺度**，必须靠 IMU/地图（帧到图）来锚")
    print("  · 绝对误差中位 <20 cm ⇒ 能当 TSDF 的形状先验；>50 cm ⇒ 只能当粗略提示")
    print("  · δ1 <70% ⇒ 形状本身也不够，别指望它顶替双目")


if __name__ == "__main__":
    main()
