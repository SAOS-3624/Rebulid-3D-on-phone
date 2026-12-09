#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""make_cutouts.py — 从真实照片里抠出「人」的 RGBA 贴片，给合成世界当动态物体。

## 为什么需要这一步
合成世界里摆一个方块当"人"，YOLO 是认不出来的（它只见过真实照片）。
而**不认出来就没法验证"遮罩 → 融合"这条路**。所以反过来做：
用 YOLO 自己在真实照片上抠出人形贴片，再把贴片按已知的深度/位置合成进渲染帧 ——
这样"检测器认得出"和"真值已知"两件事同时成立。

这也是标准的 cut-and-paste 增强做法。

来源：`space3d/models/{bus,zidane}.jpg`（Ultralytics 官方示例图，Apache-2.0）。

用法：
  python space3d/tools/make_cutouts.py            # 写到 space3d/models/cutouts/
"""
from __future__ import annotations

import os
import sys

import cv2
import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import yolo_worker as Y                                    # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
MODELS = os.path.abspath(os.path.join(HERE, "..", "models"))
OUT = os.path.join(MODELS, "cutouts")


def main():
    os.makedirs(OUT, exist_ok=True)
    seg = Y.Seg(Y.MODEL)
    made = []
    for name in ("bus", "zidane"):
        path = os.path.join(MODELS, f"{name}.jpg")
        img = np.asarray(Image.open(path).convert("RGB"))
        # 只取"人"，阈值放高一点：我们要的是干净贴片，不是召回
        mask, boxes, ms = seg.run(img, thr=0.55, classes={0}, dilate=0)
        if not boxes:
            print(f"  {name}: 没检出人")
            continue
        # 用连通域拆开每一块（多个人的掩膜可能连在一起）
        n_lab, lab = cv2.connectedComponents(mask)
        for k in range(1, n_lab):
            m = (lab == k).astype(np.uint8)
            area = int(m.sum())
            if area < 0.004 * img.shape[0] * img.shape[1]:
                continue                                        # 太小（远景里的人）不要
            ys, xs = np.where(m)
            y0, y1 = ys.min(), ys.max() + 1
            x0, x1 = xs.min(), xs.max() + 1
            h, w = y1 - y0, x1 - x0
            if h < 60 or w < 25 or not (1.2 < h / max(w, 1) < 6):
                continue                                        # 长宽比不像人
            # 轮廓内缩 2 px：去掉混进来的背景边
            m = cv2.erode(m, np.ones((3, 3), np.uint8), iterations=2)
            m = cv2.GaussianBlur(m.astype(np.float32), (5, 5), 0)
            rgba = np.dstack([img[y0:y1, x0:x1], (m[y0:y1, x0:x1] * 255).astype(np.uint8)])
            f = os.path.join(OUT, f"person-{name}-{k}.png")
            Image.fromarray(rgba, "RGBA").save(f)
            made.append((f, w, h, area))
            print(f"  {f}  {w}x{h}  {area} px")
    print(f"共 {len(made)} 个贴片 → {OUT}")


if __name__ == "__main__":
    main()
