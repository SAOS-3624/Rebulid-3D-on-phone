#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""eval-mobs.py — 不看 mAP，直接回答"多远还能认出来"。

## 为什么不用 ultralytics 的 val

它给的是 mAP@50、mAP@50-95 —— 对"能不能打怪"这个问题太抽象。
真正要回答的是：

```
3 m 召回多少？  6 m？  8 m？  贴脸（<1.5 m）多少？
误检有多少（负样本上）？
一帧多少毫秒？
```

距离由**真值框的高度**反推：`d = h_m * fy / h_px`（僵尸 h=1.95、fy=502）。

## 用法

```bash
python space3d/tools/eval-mobs.py --weights space3d/runs/mobs/mobs-v1/weights/best.pt \
    --data space3d/datasets/mobs-v1 --split val
```
"""
from __future__ import annotations

import argparse
import glob
import os
import sys
import time

import cv2
import numpy as np


def iou(a, b):
    """a/b = [x0,y0,x1,y1]"""
    x0 = max(a[0], b[0]); y0 = max(a[1], b[1])
    x1 = min(a[2], b[2]); y1 = min(a[3], b[3])
    iw = max(0.0, x1 - x0); ih = max(0.0, y1 - y0)
    inter = iw * ih
    ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / ua if ua > 0 else 0.0


def load_gt(txt, W, H):
    out = []
    if not os.path.exists(txt):
        return out
    for line in open(txt, encoding="utf-8"):
        p = line.split()
        if len(p) < 5:
            continue
        c = int(p[0]); cx, cy, w, h = map(float, p[1:5])
        out.append((c, [(cx - w / 2) * W, (cy - h / 2) * H,
                        (cx + w / 2) * W, (cy + h / 2) * H]))
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--weights", required=True)
    ap.add_argument("--data", default="space3d/datasets/mobs-v1")
    ap.add_argument("--split", default="val")
    ap.add_argument("--imgsz", type=int, default=640)
    ap.add_argument("--conf", type=float, default=0.25)
    ap.add_argument("--iou", type=float, default=0.5)
    ap.add_argument("--max", type=int, default=0)
    args = ap.parse_args()

    from ultralytics import YOLO

    model = YOLO(args.weights)
    split_file = os.path.join(args.data, f"{args.split}.txt")
    if os.path.exists(split_file):
        imgs = [l.strip() for l in open(split_file, encoding="utf-8") if l.strip()]
    else:
        imgs = sorted(glob.glob(os.path.join(args.data, "images", "*.*")))
    if args.max:
        imgs = imgs[: args.max]
    print(f"{len(imgs)} 张图，conf {args.conf}，IoU {args.iou}")

    # 距离分桶（用 GT 框高度反推；僵尸 1.95 m / fy 502）
    buckets = [(0, 1.6), (1.6, 3), (3, 5), (5, 8), (8, 99)]
    stat = {b: [0, 0] for b in buckets}          # [命中, 总数]
    n_gt = 0
    n_hit = 0
    n_pred = 0
    n_fp = 0
    times = []
    empty_imgs = 0
    empty_fp = 0

    for i, p in enumerate(imgs):
        img = cv2.imread(p)
        if img is None:
            continue
        H, W = img.shape[:2]
        gt = load_gt(os.path.join(args.data, "labels",
                                  os.path.basename(p).rsplit(".", 1)[0] + ".txt"), W, H)
        t0 = time.perf_counter()
        r = model.predict(img, imgsz=args.imgsz, conf=args.conf, verbose=False)[0]
        times.append((time.perf_counter() - t0) * 1000)

        preds = []
        for b in r.boxes:
            xyxy = b.xyxy[0].tolist()
            preds.append((int(b.cls[0]), xyxy, float(b.conf[0])))
        n_pred += len(preds)

        if not gt:
            empty_imgs += 1
            empty_fp += len(preds)
            n_fp += len(preds)
            continue

        used = set()
        for c, g in gt:
            n_gt += 1
            h_px = g[3] - g[1]
            d = 1.95 * 502.0 / max(1.0, h_px)
            hit = False
            for k, (pc, pb, _) in enumerate(preds):
                if k in used:
                    continue
                if pc == c and iou(g, pb) >= args.iou:
                    used.add(k)
                    hit = True
                    break
            if hit:
                n_hit += 1
            for b in buckets:
                if b[0] <= d < b[1]:
                    stat[b][1] += 1
                    if hit:
                        stat[b][0] += 1
                    break
        n_fp += len(preds) - len(used)

    print("\n═══ 按距离（真值框高反推）的召回 ═══")
    for b in buckets:
        hit, tot = stat[b]
        if not tot:
            continue
        print(f"  {b[0]:>4.1f}~{b[1]:<4.1f} m   {hit:>4}/{tot:<4}  {100 * hit / tot:5.1f}%")
    print("\n═══ 总账 ═══")
    print(f"  召回 {n_hit}/{n_gt} = {100 * n_hit / max(1, n_gt):.1f}%  (IoU≥{args.iou})")
    print(f"  精确率 {n_hit}/{n_pred} = {100 * n_hit / max(1, n_pred):.1f}%")
    if empty_imgs:
        print(f"  负样本 {empty_imgs} 张，误检 {empty_fp} 个 "
              f"（{empty_fp / empty_imgs:.2f} 个/张）")
    print(f"  单帧 {np.median(times):.0f} ms（中位，{args.imgsz}px）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
