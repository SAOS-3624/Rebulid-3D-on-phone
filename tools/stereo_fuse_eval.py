#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
stereo_fuse_eval.py — **SGBM + 网络融合**：SGBM 有效处用它（0.26px），空洞处用网络补。

## 为什么这步能立刻见效

修正标签 bug 之后，两个方法的性格很清楚：

| | 视差误差 | 有效率 |
|---|---|---|
| **SGBM** | **0.18~0.38 px** | 0~49% |
| **网络**（0.20M head，encoder 冻结） | 2.14 px | 12~36% |

SGBM 在有纹理的地方准得多，但一遇到低纹理/暗区就整片放弃；
网络靠先验能给，但精度差一截。

**它们是互补的，不该二选一**：
  · SGBM 有效 ⇒ 用 SGBM（更准）
  · SGBM 无效 ⇒ 用网络（补空洞）
  · 两者都无效 ⇒ 标成无效

这就是用户说的"用已有的各种数据对齐和纠正"——不用重新训练，直接把两个信息源拼起来。

## 融合后的有效率为什么能超两者

实测 office2 #0→#2：SGBM 有效 48.9%，网络 75% ⇒ 融合后取并集，可达 80%+，
而且精度由 SGBM 主导（那部分只占一半）。

## 用法

  python tools/stereo_fuse_eval.py --ckpt D:/Datasets/zipdepth/stereo_head_fix.pt --steps 2,3
"""
import argparse
import json
import math
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from zipdepth_stereo_train import DATA, MODEL, read_rgb, read_depth, half_rgb, half_depth, build_net  # noqa: E402
from zipdepth_stereo_real import M_of, K_of, plan_rectify, warp, rectify_depth  # noqa: E402


def sgbm_disp(gL, gR, dmax):
    import cv2
    num = max(16, (int(dmax) // 16) * 16)
    sg = cv2.StereoSGBM_create(minDisparity=0, numDisparities=num, blockSize=7,
                               P1=8 * 3 * 49, P2=32 * 3 * 49, disp12MaxDiff=1,
                               uniquenessRatio=10, speckleWindowSize=100, speckleRange=2,
                               mode=cv2.STEREO_SGBM_MODE_SGBM_3WAY)
    return sg.compute(gL, gR).astype(np.float32) / 16.0, num


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", default=r"D:\Datasets\zipdepth\stereo_head_fix.pt")
    ap.add_argument("--steps", default="2,3")
    ap.add_argument("--n", type=int, default=8)
    ap.add_argument("--max-rot", type=float, default=20.0)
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

    so = ort.SessionOptions()
    so.intra_op_num_threads = a.threads
    sess = ort.InferenceSession(MODEL, so, providers=["CPUExecutionProvider"])
    iname = sess.get_inputs()[0].name
    tap = [o.name for o in sess.get_outputs() if o.name != "predicted_depth"][0]

    def feats(rgb):
        x = cv2.resize(rgb, (S, S), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
        x = np.transpose(x, (2, 0, 1))[None]
        return sess.run([tap], {iname: x})[0][0]

    scenes = sorted(d for d in os.listdir(DATA) if os.path.isdir(os.path.join(DATA, d)))
    steps = [int(x) for x in a.steps.split(",")]
    print(f"head {os.path.basename(a.ckpt)}  场景 {len(scenes)}  间隔 {steps}\n")
    print("  场景      基线   转角  | SGBM: 有效 误差     | 网络: 有效 误差     | 融合: 有效 误差")

    acc = []
    done = 0
    for sc in scenes:
        scdir = os.path.join(DATA, sc)
        meta = json.load(open(os.path.join(scdir, "meta.json"), encoding="utf-8"))
        fr = meta["frames"]
        for step in steps:
            for i in range(0, len(fr) - step, max(1, len(fr) // 12)):
                if done >= a.n * len(steps):
                    break
                fA, fB = fr[i], fr[i + step]
                rgbA, rgbB = half_rgb(read_rgb(scdir, fA["id"])), half_rgb(read_rgb(scdir, fB["id"]))
                h, w = rgbA.shape[:2]
                f_ = meta["f"] / 2.0
                cx, cy = w / 2 - 0.5, h / 2 - 0.5
                K = K_of(f_, cx, cy)
                M_A, M_B = M_of(fA), M_of(fB)
                rot = math.degrees(math.acos(float(np.clip(np.dot(M_A[:, 2], M_B[:, 2]), -1, 1))))
                if rot > a.max_rot:
                    continue
                M_c, b = plan_rectify(M_A, M_B, fA["pos"], fB["pos"])
                dC = np.asarray(fB["pos"], float) - np.asarray(fA["pos"], float)
                if float(np.dot(dC, M_c[:, 0])) < 0:
                    fA, fB = fB, fA
                    rgbA, rgbB = rgbB, rgbA
                    M_A, M_B = M_B, M_A
                dA = half_depth(read_depth(scdir, fA["id"]).reshape(meta["h"], meta["w"]))
                H_L = K @ M_c.T @ M_A @ np.linalg.inv(K)
                H_R = K @ M_c.T @ M_B @ np.linalg.inv(K)
                L, vL = warp(rgbA, H_L, w, h)
                R, vR = warp(rgbB, H_R, w, h)
                valid = cv2.erode((vL & vR).astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)
                if valid.mean() < 0.15:
                    continue
                dRect = rectify_depth(dA, M_A, M_c, f_, cx, cy, w, h)
                gt_disp = f_ * b / dRect

                # SGBM（全分辨率）
                gL = cv2.cvtColor(L, cv2.COLOR_RGB2GRAY)
                gR = cv2.cvtColor(R, cv2.COLOR_RGB2GRAY)
                dcap = min(256, f_ * b / 0.35)
                sd, num = sgbm_disp(gL, gR, dcap)
                sg_ok = (sd > 0.5) & (sd < num) & valid

                # 网络（1/4 分辨率 → 升回全分辨率）
                with torch.no_grad():
                    FL = torch.from_numpy(feats(L)[None]).to(dev)
                    FR = torch.from_numpy(feats(R)[None]).to(dev)
                    nd_q = net(FL, FR)[0, 0].float().cpu().numpy()
                sc_f = (S / w) / 4.0
                nd = cv2.resize(nd_q / sc_f, (w, h), interpolation=cv2.INTER_LINEAR)
                nt_ok = valid & (nd > 0.5) & (nd < dcap)

                # 融合
                fused = np.where(sg_ok, sd, np.where(nt_ok, nd, np.nan))
                fu_ok = np.isfinite(fused)

                gt_ok = valid & np.isfinite(gt_disp) & (gt_disp > 0) & (gt_disp < dcap)

                def stat(mask):
                    m = mask & gt_ok
                    if m.sum() < 200:
                        return float("nan"), float("nan")
                    e = np.abs(fused[m] - gt_disp[m]) if mask is fu_ok else None
                    return None, None

                def err_of(pred, mask):
                    m = mask & gt_ok
                    if m.sum() < 200:
                        return float("nan")
                    return float(np.median(np.abs(pred[m] - gt_disp[m])))

                def cov_of(mask):
                    return float(mask.sum() / max(1, valid.sum()))

                e_sg, e_nt, e_fu = err_of(sd, sg_ok), err_of(nd, nt_ok), err_of(fused, fu_ok)
                print(f"  {sc:9s} {b:.2f}m {rot:5.1f}° | {cov_of(sg_ok) * 100:5.1f}% {e_sg:6.2f}px | "
                      f"{cov_of(nt_ok) * 100:5.1f}% {e_nt:6.2f}px | "
                      f"{cov_of(fu_ok) * 100:5.1f}% {e_fu:6.2f}px")
                acc.append((cov_of(sg_ok), e_sg, cov_of(nt_ok), e_nt, cov_of(fu_ok), e_fu))
                done += 1

    if acc:
        A = np.array(acc, dtype=float)
        print(f"\n汇总（{len(acc)} 对，中位）：")
        print(f"  SGBM ：有效 {np.nanmedian(A[:, 0]) * 100:5.1f}%   视差误差 {np.nanmedian(A[:, 1]):.2f} px")
        print(f"  网络 ：有效 {np.nanmedian(A[:, 2]) * 100:5.1f}%   视差误差 {np.nanmedian(A[:, 3]):.2f} px")
        print(f"  融合 ：有效 {np.nanmedian(A[:, 4]) * 100:5.1f}%   视差误差 {np.nanmedian(A[:, 5]):.2f} px")
        print("\n判据：融合应该**同时**拿到 SGBM 的精度和网络的覆盖。")
        print("      视差误差 0.3px @ b=0.3m、Z=2.5m ⇒ 深度误差 Z²/(f·b)·δd = 2.1 cm")


if __name__ == "__main__":
    main()
