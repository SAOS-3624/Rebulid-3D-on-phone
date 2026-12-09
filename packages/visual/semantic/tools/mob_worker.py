#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mob_worker.py — **认怪侧车**：常驻进程，喂一张图，回一组框 + 类别。

和 `yolo_worker.py` 是同一套路（行 JSON、stdin/stdout、模型常驻），
区别只有一个：那个给"遮罩"，这个给"**这是谁、在哪**"。

## 为什么要常驻

模型加载 1~3 s。打怪循环 4~15 Hz，每次重启进程等于每帧多花 2 s。
所以：**进程长活，模型只加载一次**，之后每帧只付推理那 30 ms。

## 协议

```
{"cmd":"ping"}
  → {"ok":true,"nc":71,"names":["zombie",...]}

{"cmd":"detect","path":"f.ppm","conf":0.25,"imgsz":640,"max":8}
  → {"ok":true,"ms":31,"w":1495,"h":703,
     "boxes":[{"cls":0,"name":"zombie","conf":0.87,"x0":687,"y0":285,"x1":815,"y1":581}]}

{"cmd":"quit"}
```

`path` 支持 `.ppm`（`capture.py` 直接吐的格式）和常见图片格式。
**不要传 PNG 编码后的数据** —— PPM 少一次解码。

## 用法

```bash
python space3d/tools/mob_worker.py --model space3d/runs/mobs/mobs-v1/weights/best.onnx
python space3d/tools/mob_worker.py --selftest frame.ppm
```
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time

import cv2
import numpy as np
import onnxruntime as ort


def letterbox(img, size):
    h, w = img.shape[:2]
    r = min(size / w, size / h)
    nw, nh = int(round(w * r)), int(round(h * r))
    resized = cv2.resize(img, (nw, nh), interpolation=cv2.INTER_LINEAR)
    canvas = np.full((size, size, 3), 114, np.uint8)
    dx, dy = (size - nw) // 2, (size - nh) // 2
    canvas[dy:dy + nh, dx:dx + nw] = resized
    return canvas, r, dx, dy


def nms(boxes, scores, thr=0.45):
    """贪心 NMS。**导出的 ONNX 不带 NMS**，不做这一步同一个目标会出 2~4 个框
    （实测 wither_skeleton 一次出了 3 个一模一样的）。"""
    order = np.argsort(-scores)
    keep = []
    while order.size:
        i = order[0]
        keep.append(i)
        if order.size == 1:
            break
        xx0 = np.maximum(boxes[i, 0], boxes[order[1:], 0])
        yy0 = np.maximum(boxes[i, 1], boxes[order[1:], 1])
        xx1 = np.minimum(boxes[i, 2], boxes[order[1:], 2])
        yy1 = np.minimum(boxes[i, 3], boxes[order[1:], 3])
        iw = np.clip(xx1 - xx0, 0, None)
        ih = np.clip(yy1 - yy0, 0, None)
        inter = iw * ih
        a = (boxes[i, 2] - boxes[i, 0]) * (boxes[i, 3] - boxes[i, 1])
        b = ((boxes[order[1:], 2] - boxes[order[1:], 0])
             * (boxes[order[1:], 3] - boxes[order[1:], 1]))
        iou = inter / np.maximum(a + b - inter, 1e-6)
        order = order[1:][iou <= thr]
    return keep


class Detector:
    def __init__(self, model_path: str, names_path: str | None, imgsz: int = 640):
        self.sess = ort.InferenceSession(model_path, providers=["CPUExecutionProvider"])
        self.inp = self.sess.get_inputs()[0]
        self.imgsz = imgsz
        self.names = []
        if names_path and os.path.exists(names_path):
            self.names = json.load(open(names_path, encoding="utf-8"))
        print(f"模型 {os.path.basename(model_path)}  {len(self.names)} 类", file=sys.stderr, flush=True)

    def detect(self, img, conf=0.25, maxn=8):
        H, W = img.shape[:2]
        blob, r, dx, dy = letterbox(img, self.imgsz)
        x = blob[:, :, ::-1].transpose(2, 0, 1)[None].astype(np.float32) / 255.0
        t0 = time.perf_counter()
        out = self.sess.run(None, {self.inp.name: x})[0]
        ms = (time.perf_counter() - t0) * 1000

        pred = out
        while pred.ndim > 2:
            pred = pred[0]
        if pred.shape[0] < pred.shape[1]:
            pred = pred.T
        boxes = pred[:, :4]
        scores = pred[:, 4:]
        cls = scores.argmax(1)
        sc = scores.max(1)
        keep = sc >= conf
        if not keep.any():
            return ms, W, H, []
        b = boxes[keep]; c = cls[keep]; s = sc[keep]
        # 🔴 YOLO 输出的是 **cx,cy,w,h**，不是 x0,y0,x1,y1 —— 直接拿去算 IoU 会得到垃圾
        xyxy = np.stack([b[:, 0] - b[:, 2] / 2, b[:, 1] - b[:, 3] / 2,
                         b[:, 0] + b[:, 2] / 2, b[:, 1] + b[:, 3] / 2], axis=1)
        # 逐类 NMS（不同类之间不抑制：骷髅站在僵尸前面时两个都要）
        keep_idx = []
        for k in np.unique(c):
            ids = np.where(c == k)[0]
            for j in nms(xyxy[ids], s[ids], 0.45):
                keep_idx.append(ids[j])
        keep_idx = np.array(keep_idx)
        b = b[keep_idx]; c = c[keep_idx]; s = s[keep_idx]
        idx = np.argsort(-s)[:maxn]
        out_boxes = []
        for i in idx:
            cx, cy, bw, bh = [float(v) for v in b[i]]
            out_boxes.append({
                "cls": int(c[i]),
                "name": self.names[int(c[i])] if int(c[i]) < len(self.names) else str(int(c[i])),
                "conf": round(float(s[i]), 3),
                "x0": round((cx - bw / 2 - dx) / r, 1),
                "y0": round((cy - bh / 2 - dy) / r, 1),
                "x1": round((cx + bw / 2 - dx) / r, 1),
                "y1": round((cy + bh / 2 - dy) / r, 1),
            })
        return ms, W, H, out_boxes


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="space3d/runs/mobs/mobs-v1/weights/best.onnx")
    ap.add_argument("--names", default=None, help="类别名 JSON（默认找同目录 names.json）")
    ap.add_argument("--imgsz", type=int, default=640)
    ap.add_argument("--selftest", default=None)
    args = ap.parse_args()

    names_path = args.names
    if names_path is None:
        cand = os.path.join(os.path.dirname(args.model), "names.json")
        names_path = cand if os.path.exists(cand) else None

    det = Detector(args.model, names_path, args.imgsz)

    if args.selftest:
        img = cv2.imread(args.selftest)
        if img is None:
            print(json.dumps({"ok": False, "error": "读不到图"}), flush=True)
            return 2
        ms, W, H, boxes = det.detect(img, conf=0.2)
        print(json.dumps({"ok": True, "ms": round(ms, 1), "w": W, "h": H, "boxes": boxes},
                         ensure_ascii=False))
        return 0

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:
            print(json.dumps({"ok": False, "error": f"bad json: {e}"}), flush=True)
            continue
        cmd = req.get("cmd")
        if cmd == "quit":
            break
        if cmd == "ping":
            print(json.dumps({"ok": True, "nc": len(det.names), "names": det.names}))
            continue
        if cmd != "detect":
            print(json.dumps({"ok": False, "error": f"unknown cmd {cmd}"}), flush=True)
            continue
        img = cv2.imread(req["path"])
        if img is None:
            print(json.dumps({"ok": False, "error": "读不到图"}), flush=True)
            continue
        ms, W, H, boxes = det.detect(img, conf=float(req.get("conf", 0.25)),
                                     maxn=int(req.get("max", 8)))
        print(json.dumps({"ok": True, "ms": round(ms, 1), "w": W, "h": H, "boxes": boxes},
                         ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
