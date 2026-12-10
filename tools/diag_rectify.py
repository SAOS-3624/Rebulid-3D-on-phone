#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
diag_rectify.py — **整流到底对不对**？用 OpenCV 的 SGBM 做独立裁判。

## 为什么要用 SGM 当裁判

如果我的整流把极线对正了，SGBM（纯像素匹配、没有任何先验）就该能匹配上；
如果连 SGBM 都匹配不上，那问题在**几何**（整流/标签），不在我训的网络。

`cv2.StereoSGBM` 是工业界标准实现，和我们自己的 `sgmDense` 无关 ——
用它当裁判可以排除"我们自己那套 SGM 有 bug"的干扰。

## 同时查三件事

1. **整流有效性**：两图有效重叠区占比
2. **SGBM 匹配率 + 精度**：能匹配多少、视差对不对
3. **标签自洽性**：把 `rectify_depth` 的标签反投影回世界，和真值点云比
   —— 标签错了的话，训练和评估全是错的，而且很难发现

## 用法

  python tools/diag_rectify.py --scene office2 --step 2
"""
import argparse
import json
import math
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from zipdepth_stereo_train import DATA, read_rgb, read_depth, half_rgb, half_depth  # noqa: E402
from zipdepth_stereo_real import M_of, K_of, plan_rectify, warp, rectify_depth  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scene", default="office2")
    ap.add_argument("--step", type=int, default=2)
    ap.add_argument("--from", dest="start", type=int, default=0)
    ap.add_argument("--count", type=int, default=4)
    ap.add_argument("--out", default=None, help="把整流后的左右图存成 PNG 肉眼看")
    a = ap.parse_args()

    import cv2

    scdir = os.path.join(DATA, a.scene)
    meta = json.load(open(os.path.join(scdir, "meta.json"), encoding="utf-8"))
    fr = meta["frames"]

    print(f"{a.scene}  间隔 {a.step} 帧\n")
    print("  帧对    基线    转角  整流有效  SGBM有效  SGBM视差误差  SGBM深度误差  标签自洽")

    for i in range(a.start, min(a.start + a.count, len(fr) - a.step)):
        fA, fB = fr[i], fr[i + a.step]
        rgbA, rgbB = half_rgb(read_rgb(scdir, fA["id"])), half_rgb(read_rgb(scdir, fB["id"]))
        h, w = rgbA.shape[:2]
        f_ = meta["f"] / 2.0
        cx, cy = w / 2 - 0.5, h / 2 - 0.5
        K = K_of(f_, cx, cy)

        M_A, M_B = M_of(fA), M_of(fB)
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

        rot = math.degrees(math.acos(float(np.clip(np.dot(M_A[:, 2], M_B[:, 2]), -1, 1))))

        # 标签
        dRect = rectify_depth(dA, M_A, M_c, f_, cx, cy, w, h)
        gt_disp = f_ * b / dRect

        # ── SGBM 当裁判 ──
        gL = cv2.cvtColor(L, cv2.COLOR_RGB2GRAY)
        gR = cv2.cvtColor(R, cv2.COLOR_RGB2GRAY)
        dmax = int(min(256, f_ * b / 0.35))            # 最近 0.35 m 的视差
        num = 5
        sg = cv2.StereoSGBM_create(minDisparity=0, numDisparities=max(16, (dmax // 16) * 16),
                                   blockSize=7, P1=8 * 3 * 49, P2=32 * 3 * 49,
                                   disp12MaxDiff=1, uniquenessRatio=10, speckleWindowSize=100,
                                   speckleRange=2, mode=cv2.STEREO_SGBM_MODE_SGBM_3WAY)
        disp = sg.compute(gL, gR).astype(np.float32) / 16.0
        sg_ok = (disp > 0.5) & valid & np.isfinite(gt_disp) & (gt_disp > 0) & (gt_disp < dmax)
        if sg_ok.sum() > 200:
            e_d = np.abs(disp - gt_disp)[sg_ok]
            e_z = np.abs(f_ * b / np.maximum(disp, 1e-3) - f_ * b / gt_disp)[sg_ok]
            sg_txt = f"{100 * sg_ok.sum() / valid.sum():6.1f}%  {np.median(e_d):8.2f}px  {np.median(e_z) * 100:9.1f}cm"
        else:
            sg_txt = f"{100 * sg_ok.sum() / max(1, valid.sum()):6.1f}%  {'—':>10s}  {'—':>10s}"

        # ── 标签自洽：标签深度反投影回世界，和"源相机真值深度直接反投影"比 ──
        # 同一世界点，两条路（整流相机 vs 源相机）算出来的位置应该重合
        ok_t = valid & np.isfinite(dRect) & (dRect > 0.3)
        if ok_t.sum() > 200:
            ys, xs = np.nonzero(ok_t)
            Z = dRect[ys, xs]
            pc = np.stack([(xs - cx) / f_ * Z, (cy - ys) / f_ * Z, Z], 1)
            # 整流相机系 → 世界：P = C_A + M_c·pc
            Pw = np.asarray(fA["pos"], float) + pc @ M_c.T
            # 🔴 正确的自洽检查：把世界点投**回源相机**查真值深度，而不是"同索引比较"
            #    （整流后像素网格 ≠ 源相机像素网格，同索引比是错的方法 —— 第一版就错在这，
            #      报出 327.9cm 的假 alarm）。
            ps = (Pw - np.asarray(fA["pos"], float)) @ M_A        # 世界 → 源相机系
            ok2 = ps[:, 2] > 0.3
            us = np.rint(cx + f_ * ps[:, 0] / np.maximum(ps[:, 2], 1e-6)).astype(int)
            vs = np.rint(cy - f_ * ps[:, 1] / np.maximum(ps[:, 2], 1e-6)).astype(int)
            inb = ok2 & (us >= 0) & (us < w) & (vs >= 0) & (vs < h)
            Zs = np.full(len(us), np.nan)
            Zs[inb] = dA[vs[inb], us[inb]]
            good = inb & np.isfinite(Zs) & (Zs > 0.3)
            # 源相机下同一条视线上的真值深度，应该和整流标签一致（同一世界点）
            d = np.abs(Zs[good] - ps[good, 2])
            tag_txt = f"中位 {np.median(d) * 100:5.1f}cm  P90 {np.percentile(d, 90) * 100:5.1f}cm"
        else:
            tag_txt = "标签太少"

        print(f"  #{i:3d}→#{i + a.step:<3d} {b:.2f}m  {rot:5.1f}°  {100 * valid.mean():6.1f}%  "
              f"{sg_txt}   {tag_txt}")

        if a.out:
            os.makedirs(a.out, exist_ok=True)
            # 上下拼：左图在上、右图在下，画几条水平线 —— 极线对正的话，
            # 同一个物体在两图里应该落在**同一条水平线**上
            both = np.vstack([L, R])
            for y in range(20, both.shape[0], 40):
                cv2.line(both, (0, y), (both.shape[1] - 1, y), (255, 0, 0), 1)
            cv2.imwrite(os.path.join(a.out, f"{a.scene}-{i}-{a.step}.png"),
                        cv2.cvtColor(both, cv2.COLOR_RGB2BGR))

    print("\n判读：")
    print("  · SGBM 有效率高、视差误差小 ⇒ 整流是对的，问题在网络")
    print("  · SGBM 也匹配不上 ⇒ 整流/标签有 bug，先修几何")
    print("  · 标签自洽中位 >5cm ⇒ 标签本身错了（训练和评估都建立在它上面）")


if __name__ == "__main__":
    main()
