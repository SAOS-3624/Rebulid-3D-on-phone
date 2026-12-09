#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
zipdepth_stereo_eval.py — 训练好的双目 head 到底准不准。

## 量三件事

1. **合成对**（和训练同分布）—— 这是**上限**。它好只说明 head 学会了匹配，
   不代表真实数据能用。
2. **真实相邻帧**（不做整流，原图直接喂）—— 真实数据有转角 6~11°，
   不整流就是**几何不满足**。这里量的是"域差距 + 几何偏差"合起来有多伤，
   用来判断还差多少（要不要把整流接上）。
3. **对照 SGM**：之前合成对 SGM 是 9.3 cm 中位误差，网络要明显好过它才有意义。

## 用法

  python tools/zipdepth_stereo_eval.py --ckpt D:/Datasets/zipdepth/stereo_head.pt --n 20
"""
import argparse
import json
import os
import random
import sys
import zlib

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from zipdepth_stereo_train import (  # noqa: E402
    DATA, MODEL, read_rgb, read_depth, half_rgb, half_depth, synth_right, build_net,
)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", default=r"D:\Datasets\zipdepth\stereo_head.pt")
    ap.add_argument("--n", type=int, default=20)
    ap.add_argument("--threads", type=int, default=8)
    a = ap.parse_args()

    import cv2
    import onnxruntime as ort
    import torch

    ck = torch.load(a.ckpt, map_location="cpu", weights_only=False)
    S, dmax = ck["size"], ck["dmax"]
    net = build_net(dmax, 48)
    net.load_state_dict(ck["state"])
    net.eval()
    dev = "cuda" if torch.cuda.is_available() else "cpu"
    net.to(dev)
    print(f"head: dmax={dmax} size={S} 设备 {dev}")

    so = ort.SessionOptions()
    so.intra_op_num_threads = a.threads
    sess = ort.InferenceSession(MODEL, so, providers=["CPUExecutionProvider"])
    iname = sess.get_inputs()[0].name
    tap = [o.name for o in sess.get_outputs() if o.name != "predicted_depth"][0]

    def feats(rgb):
        x = cv2.resize(rgb, (S, S), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
        x = np.transpose(x, (2, 0, 1))[None]
        return sess.run([tap], {iname: x})[0]

    scenes = sorted(d for d in os.listdir(DATA) if os.path.isdir(os.path.join(DATA, d)))
    samples = []
    for sc in scenes:
        meta = json.load(open(os.path.join(DATA, sc, "meta.json"), encoding="utf-8"))
        for fr in meta["frames"][::5]:
            samples.append((os.path.join(DATA, sc), fr["id"], meta))
    random.Random(11).shuffle(samples)
    samples = samples[: a.n]

    def run(rgbL, rgbR):
        with torch.no_grad():
            FL = torch.from_numpy(feats(rgbL)).to(dev)
            FR = torch.from_numpy(feats(rgbR)).to(dev)
            d = net(FL, FR)[0, 0].float().cpu().numpy()   # (S/4,S/4) 视差（1/4 分辨率档）
        return d

    print("\n合成对（和训练同分布 = 上限）：")
    print("  场景        b      视差误差(px@600)   深度误差中位   P90     有效")
    rows = []
    for sc, fid, meta in samples:
        rgb = read_rgb(sc, fid)
        if rgb is None:
            continue
        rgb = half_rgb(rgb)
        d = half_depth(read_depth(sc, fid).reshape(meta["h"], meta["w"]))
        f_ = meta["f"] / 2.0
        cx = rgb.shape[1] / 2 - 0.5
        b = random.uniform(0.10, 0.30)
        R, m, disp = synth_right(rgb, d, f_, cx, b)
        if m.sum() < 2000:
            continue
        dq = run(rgb, R)                       # (S/4,S/4)
        q = S // 4
        sc_f = (S / rgb.shape[1]) / 4.0
        gt = cv2.resize(disp, (q, q), interpolation=cv2.INTER_NEAREST) * sc_f
        mk = cv2.resize(m, (q, q), interpolation=cv2.INTER_NEAREST) * np.isfinite(
            cv2.resize(disp, (q, q), interpolation=cv2.INTER_NEAREST))
        ok = (mk > 0) & np.isfinite(gt) & (gt < dmax)
        if ok.sum() < 500:
            continue
        e_disp = np.abs(dq - gt)[ok] / sc_f      # 换回 600 宽的像素
        # 深度：Z = f·b/d，视差用网络输出（换回 600 宽）
        pred_d = np.maximum(dq, 1e-3) / sc_f
        gt_d = gt / sc_f
        Zp = f_ * b / pred_d
        Zt = f_ * b / gt_d
        eZ = np.abs(Zp - Zt)[ok]
        rows.append((os.path.basename(sc), b, float(np.median(e_disp)),
                     float(np.median(eZ)), float(np.percentile(eZ, 90)), float(ok.mean())))
        print(f"  {os.path.basename(sc):10s} {b:.2f}m  {np.median(e_disp):8.2f}      "
              f"{np.median(eZ) * 100:8.1f}cm  {np.percentile(eZ, 90) * 100:7.1f}cm  {ok.mean() * 100:5.0f}%")

    if rows:
        r = np.array([x[2:] for x in rows])
        print(f"\n  汇总（{len(rows)} 对）：视差误差中位 {np.median(r[:, 0]):.2f} px  "
              f"深度误差中位 {np.median(r[:, 1]) * 100:.1f} cm  P90 {np.median(r[:, 2]) * 100:.1f} cm")
        print("  对照：合成对 SGM 9.3 cm ／ 真值深度 1.9 cm")
        print("  判据：深度误差 <6 cm 才够喂 5 cm 体素的 TSDF")


if __name__ == "__main__":
    main()
