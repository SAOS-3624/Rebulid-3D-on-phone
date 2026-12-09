#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
zipdepth_to_dsh.py — 单目深度 → 本仓库数据集格式，用来验证"单目深度够不够建图"。

## 这一步在验证什么

实测 ZipDepth：δ1(1.25) = 80.4%、相对误差 13.7%，但**尺度每帧差 ±37%**。

所以单目深度有两条完全不同的用法，必须分开评估：

  A. **尺度用真值对齐**（本脚本的 `--use-gt-scale`）—— 这是**上限**。
     它回答"如果尺度完美已知，单目深度能建出什么水平的图"。
     ⚠️ 手机端做不到这个，别把这个数字当"手机端成绩"。

  B. **尺度靠帧到图反解**（待做）—— 手机端的真实路径。
     `tracking-map.mjs` 已经在做帧到图对齐，把它的残差对尺度求梯度就能定尺度。

## 输出

写到 `space3d/data-mono/<scene>/`，和 `data-real` 同构（meta.json + depth/*.u16.z + gray/*.u8.z），
所以 `step1.mjs --real` 能直接读 —— 但要换目录，见脚本末尾的提示。

## 用法

  python tools/zipdepth_to_dsh.py --model D:/Datasets/zipdepth/zipdepth_fp32.onnx \
      --scene space3d/data-real/office0 --out space3d/data-mono/office0 \
      --frames 40 --use-gt-scale
"""
import argparse
import json
import os
import shutil
import sys
import time
import zlib

import numpy as np


def read_depth_dsh(scene, fid):
    u = zlib.decompress(open(os.path.join(scene, "depth", fid + ".u16.z"), "rb").read())
    mm = np.frombuffer(u, dtype=np.uint16).astype(np.float32)
    d = mm / 1000.0
    d[mm == 0] = np.nan
    return d


def fit_scale(pred_inv, truth, mask, lo=0.3, hi=12.0):
    """最小二乘求 s：`s·pred_inv ≈ 1/truth`（在逆深度空间对齐，远处不会被放大权重）。"""
    t = truth[mask]
    p = pred_inv[mask]
    ok = np.isfinite(t) & np.isfinite(p) & (t > lo) & (t < hi) & (p > 0)
    if ok.sum() < 100:
        return None
    inv = 1.0 / t[ok]
    den = float((p[ok] * p[ok]).sum())
    return float((p[ok] * inv).sum()) / den if den > 0 else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--scene", required=True, help="源场景（data-real/<scene>）")
    ap.add_argument("--out", required=True)
    ap.add_argument("--frames", type=int, default=40)
    ap.add_argument("--size", type=int, default=384)
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--use-gt-scale", action="store_true",
                    help="用真值求尺度（上限评估；手机端做不到）")
    a = ap.parse_args()

    import cv2
    import onnxruntime as ort

    so = ort.SessionOptions()
    so.intra_op_num_threads = a.threads
    sess = ort.InferenceSession(a.model, so, providers=["CPUExecutionProvider"])
    inp, out = sess.get_inputs()[0], sess.get_outputs()[0]

    meta = json.load(open(os.path.join(a.scene, "meta.json"), encoding="utf-8"))
    w, h, f, cx, cy = meta["w"], meta["h"], meta["f"], meta["cx"], meta["cy"]
    frames = meta["frames"][: a.frames]
    print(f"{meta['scene']}  {w}×{h}  {len(frames)} 帧  尺度={'真值对齐(上限)' if a.use_gt_scale else '不缩放'}")

    for sub in ("depth", "gray"):
        os.makedirs(os.path.join(a.out, sub), exist_ok=True)
    # rgb 直接软链（若平台不支持就跳过，只影响可视化）
    rgb_src = os.path.join(a.scene, "rgb")
    rgb_dst = os.path.join(a.out, "rgb")
    if os.path.isdir(rgb_src) and not os.path.isdir(rgb_dst):
        try:
            os.symlink(os.path.abspath(rgb_src), rgb_dst, target_is_directory=True)
        except OSError:
            pass

    kept = []
    scales = []
    for fr in frames:
        fid = fr["id"]
        png = os.path.join(a.scene, "rgb", fid + ".png")
        if os.path.exists(png):
            img = cv2.cvtColor(cv2.imread(png, cv2.IMREAD_COLOR), cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
        else:
            g = np.frombuffer(zlib.decompress(open(os.path.join(a.scene, "gray", fid + ".u8.z"), "rb").read()),
                              dtype=np.uint8).reshape(h, w)
            img = np.stack([g, g, g], 2).astype(np.float32) / 255.0
        x = np.transpose(cv2.resize(img, (a.size, a.size), interpolation=cv2.INTER_AREA), (2, 0, 1))[None]
        pred = sess.run([out.name], {inp.name: x})[0][0, 0]
        pred_full = cv2.resize(pred, (w, h), interpolation=cv2.INTER_LINEAR)

        if a.use_gt_scale:
            truth = read_depth_dsh(a.scene, fid).reshape(h, w)
            mask = np.isfinite(truth) & (truth > 0.3) & (truth < 12)
            s = fit_scale(pred_full, truth, mask)
            if s is None:
                continue
            scales.append(s)
        else:
            s = 1.0

        d = 1.0 / np.maximum(1e-6, s * pred_full)
        # 单目没有"无效"概念，但太远/太近的极值不可信：按 TSDF 的量程截断
        good = np.isfinite(d) & (d > 0.3) & (d < 16)
        u = np.zeros(d.shape, dtype=np.uint16)
        u[good] = np.clip(d[good] * 1000, 1, 65535).astype(np.uint16)
        open(os.path.join(a.out, "depth", fid + ".u16.z"), "wb").write(zlib.compress(u.tobytes(), 6))
        # 灰度沿用源场景（建图不需要，但 loadRealScene 会读）
        shutil.copy(os.path.join(a.scene, "gray", fid + ".u8.z"), os.path.join(a.out, "gray", fid + ".u8.z"))
        kept.append(fr)
        if len(kept) % 10 == 0:
            print(f"  {len(kept)}/{len(frames)}")

    m2 = dict(meta)
    m2["frames"] = kept
    m2["source"] = meta.get("source", "") + f" + ZipDepth 单目深度（尺度={'GT' if a.use_gt_scale else 'raw'}）"
    m2["monoDepth"] = {"model": os.path.basename(a.model), "size": a.size, "scaleMode": "gt" if a.use_gt_scale else "none"}
    json.dump(m2, open(os.path.join(a.out, "meta.json"), "w", encoding="utf-8"), indent=1, ensure_ascii=False)
    if scales:
        print(f"  尺度 s：{min(scales):.3f}~{max(scales):.3f}（中位 {np.median(scales):.3f}）")
    print(f"  → {a.out}")
    print(f"  跑法：node tools/step1.mjs --real --real-dir {a.out} --scene {meta['scene']} --res 640 --eval 1")


if __name__ == "__main__":
    main()
