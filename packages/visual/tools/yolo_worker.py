#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""yolo_worker.py — 动态物体遮罩侧车（YOLO11-seg，ONNX Runtime）。

**它只做一件事：给每个像素打一个"这个像素别信"的标记。** 不是识别，是遮蔽。

## 为什么用分割而不是检测框
检测框会把框内的**静态背景**一起抹掉（一个人站在墙前面，框里有 60% 是墙），
那部分静态表面就白丢了。实例分割给的是像素级掩膜，只抹人本身。
代价一样（yolo11n-seg 和 yolo11n 同为 11 MB 级、CPU 同量级）。

## 为什么是 yolo11n 而不是 yolov8n
官方 release 直接给 `yolo11n-seg.onnx`（v8 只给 `.pt`，导出要 ultralytics + 匹配的
torchvision）。yolo11n 是 v8n 的下一代，同速更准，输出格式一致。

## 协议（行 JSON，与 `tools/capture.py serve` 同一套路）
    {"cmd":"ping"}                                  → {"ok":true,...}
    {"cmd":"mask","path":"f.png","thr":0.25,"dilate":3}
        → {"ok":true,"out":"f.mask.u8","w":640,"h":360,"n":2,"ms":31,"cover":0.07,...}
    {"cmd":"quit"}

mask 文件是**原始 uint8**（w*h，1 = 动态，别信），不是 PNG —— 省一次编解码。
每次请求重新读图，所以调用方可以随便换文件；进程常驻是为了省掉 3 s 的模型加载。

自检：`python yolo_worker.py --selftest bus.jpg`
"""
from __future__ import annotations

import json
import os
import sys
import time

import cv2
import numpy as np
import onnxruntime as ort
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL = os.environ.get("DSH_YOLO_MODEL", os.path.join(HERE, "..", "models", "yolo11n-seg.onnx"))
IMGSZ = 640
PERSON = 0                      # COCO 类号 0 = person
# 会动、且"动了就毁地图"的类。宁可宽一点：误遮一帧只是少一点覆盖，漏遮会留下幽灵墙。
DYNAMIC_CLASSES = {0, 1, 2, 3, 5, 7}   # person, bicycle, car, motorcycle, bus, truck


class Seg:
    def __init__(self, model_path: str):
        so = ort.SessionOptions()
        # 🔴 线程数**必须显式限制**。24 核机器上用 23 线程 → 400 ms/帧（严重超订，
        # 线程互相抢），8 线程 → 45 ms。实测 1/2/4/8 线程是 230/120/66/45 ms，
        # 到 8 就不再加了。默认给 8，可用 DSH_YOLO_THREADS 覆盖。
        so.intra_op_num_threads = int(os.environ.get("DSH_YOLO_THREADS",
                                                     min(8, os.cpu_count() or 4)))
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.sess = ort.InferenceSession(model_path, so, providers=["CPUExecutionProvider"])
        self.inp = self.sess.get_inputs()[0].name
        self.outs = [o.name for o in self.sess.get_outputs()]

    def run(self, img: np.ndarray, thr=0.25, classes=None, dilate=3, iou=0.5):
        """img: HxWx3 uint8 RGB。返回 (mask HxW uint8, boxes, ms)。"""
        t0 = time.perf_counter()
        h0, w0 = img.shape[:2]
        r = min(IMGSZ / h0, IMGSZ / w0)
        nw, nh = int(round(w0 * r)), int(round(h0 * r))
        canvas = np.full((IMGSZ, IMGSZ, 3), 114, np.uint8)
        resized = np.asarray(Image.fromarray(img).resize((nw, nh), Image.BILINEAR))
        dx, dy = (IMGSZ - nw) // 2, (IMGSZ - nh) // 2
        canvas[dy:dy + nh, dx:dx + nw] = resized
        x = canvas.astype(np.float32).transpose(2, 0, 1)[None] / 255.0

        out = self.sess.run(self.outs, {self.inp: x})
        pred, proto = out[0][0], out[1][0]
        # 统一成"通道在前"：(116, N)。有的导出是 (N, 116)，转过来。
        if pred.shape[0] != 116 and pred.shape[1] == 116:
            pred = pred.T
        if pred.shape[0] != 4 + 80 + 32:
            raise RuntimeError(f"pred 形状不认识 {pred.shape}（期望 (116,N)），proto {proto.shape}")
        boxes = pred[:4]                              # cx,cy,w,h (640 系)
        cls = pred[4:4 + 80]
        coeff = pred[4 + 80:]
        scores = cls.max(0)
        keep_cls = cls.argmax(0)
        sel = scores > thr
        if classes is not None:
            sel &= np.isin(keep_cls, list(classes))
        mask = np.zeros((h0, w0), np.uint8)
        if not sel.any():
            return mask, [], (time.perf_counter() - t0) * 1000

        idx = np.where(sel)[0]
        # 按类做 NMS
        order = idx[np.argsort(-scores[idx])]
        picked = []
        for i in order:
            b = boxes[:, i]
            x0, y0 = b[0] - b[2] / 2, b[1] - b[3] / 2
            x1, y1 = b[0] + b[2] / 2, b[1] + b[3] / 2
            if any(_iou([x0, y0, x1, y1], p[1]) > iou and keep_cls[i] == p[2] for p in picked):
                continue
            picked.append((i, [x0, y0, x1, y1], int(keep_cls[i]), float(scores[i])))
            if len(picked) >= 16:
                break

        ph, pw = proto.shape[1:]
        # 每个目标只做**一次**缩放：从 160×160 的原型窗口直接缩到它的框尺寸再贴回去。
        # 旧版走 PIL 做了三次 resize（160→640→nw→w0），后处理比前向还慢（77 ms vs 45 ms）。
        for i, bb, c, sc in picked:
            m = 1 / (1 + np.exp(-(coeff[:, i] @ proto.reshape(32, -1)).reshape(ph, pw)))
            # 画布坐标（640 系）→ 原型坐标（160 系，÷4）
            x0 = max(0.0, bb[0]); y0 = max(0.0, bb[1])
            x1 = min(float(IMGSZ), bb[2]); y1 = min(float(IMGSZ), bb[3])
            if x1 - x0 < 2 or y1 - y0 < 2:
                continue
            # 画布坐标 → 原图坐标（去 letterbox）
            ox0 = (x0 - dx) / r; oy0 = (y0 - dy) / r
            ox1 = (x1 - dx) / r; oy1 = (y1 - dy) / r
            ox0 = max(0, int(np.floor(ox0))); oy0 = max(0, int(np.floor(oy0)))
            ox1 = min(w0, int(np.ceil(ox1))); oy1 = min(h0, int(np.ceil(oy1)))
            if ox1 - ox0 < 2 or oy1 - oy0 < 2:
                continue
            # 对应的原型窗口（含半像素外扩，避免边界锯齿）
            px0 = max(0, int(x0 / 4) - 1); py0 = max(0, int(y0 / 4) - 1)
            px1 = min(pw, int(np.ceil(x1 / 4)) + 1); py1 = min(ph, int(np.ceil(y1 / 4)) + 1)
            sub = m[py0:py1, px0:px1]
            if sub.size == 0:
                continue
            up = cv2.resize(sub, (ox1 - ox0, oy1 - oy0), interpolation=cv2.INTER_LINEAR)
            mask[oy0:oy1, ox0:ox1] = np.maximum(mask[oy0:oy1, ox0:ox1], (up > 0.5).astype(np.uint8))

        if dilate > 0:
            k = cv2.getStructuringElement(cv2.MORPH_RECT, (2 * dilate + 1, 2 * dilate + 1))
            mask = cv2.dilate(mask, k)
        # 一定要 float()：numpy 的 float32 不能 json.dumps（会抛 not JSON serializable）
        return mask, [(int(c), round(float(s), 3), [round(float(v), 1) for v in bb])
                      for _, bb, c, s in picked], (time.perf_counter() - t0) * 1000


def _iou(a, b):
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / ua if ua > 0 else 0.0


def _dilate(m: np.ndarray, r: int) -> np.ndarray:
    """方形膨胀（掩膜边缘留余量：立体匹配在轮廓上本来就不可信）。"""
    out = m.copy()
    for _ in range(r):
        p = np.pad(out, 1)
        out = np.maximum.reduce([p[0:-2, 1:-1], p[2:, 1:-1], p[1:-1, 0:-2], p[1:-1, 2:], out])
    return out


def main():
    if "--selftest" in sys.argv:
        path = sys.argv[sys.argv.index("--selftest") + 1]
        seg = Seg(MODEL)
        img = np.asarray(Image.open(path).convert("RGB"))
        mask, boxes, ms = seg.run(img, classes=DYNAMIC_CLASSES)
        print(f"{MODEL.split(os.sep)[-1]}  {img.shape[1]}x{img.shape[0]}  {ms:.0f} ms  "
              f"目标 {len(boxes)}  覆盖 {100 * mask.mean():.1f}%")
        for c, s, b in boxes:
            print(f"   class {c}  score {s}  box {b}")
        Image.fromarray((mask * 255)).save(path.rsplit(".", 1)[0] + ".mask.png")
        print("mask →", path.rsplit(".", 1)[0] + ".mask.png")
        return

    seg = Seg(MODEL)
    sys.stderr.write(f"[yolo] loaded {MODEL}\n")
    sys.stderr.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:
            print(json.dumps({"ok": False, "err": f"bad json: {e}"}), flush=True)
            continue
        cmd = req.get("cmd")
        if cmd == "quit":
            print(json.dumps({"ok": True}), flush=True)
            return
        if cmd == "ping":
            print(json.dumps({"ok": True, "model": os.path.basename(MODEL), "imgsz": IMGSZ,
                              "providers": ort.get_available_providers()}), flush=True)
            continue
        if cmd != "mask":
            print(json.dumps({"ok": False, "err": f"unknown cmd {cmd}"}), flush=True)
            continue
        try:
            path = req["path"]
            img = np.asarray(Image.open(path).convert("RGB"))
            classes = req.get("classes", sorted(DYNAMIC_CLASSES))
            mask, boxes, ms = seg.run(img, thr=float(req.get("thr", 0.25)),
                                      classes=set(classes), dilate=int(req.get("dilate", 3)))
            out = req.get("out") or (path.rsplit(".", 1)[0] + ".mask.u8")
            mask.tofile(out)
            print(json.dumps({"ok": True, "out": out, "w": int(mask.shape[1]), "h": int(mask.shape[0]),
                              "n": len(boxes), "ms": round(ms, 1),
                              "cover": round(float(mask.mean()), 4), "boxes": boxes}), flush=True)
        except Exception as e:
            print(json.dumps({"ok": False, "err": f"{type(e).__name__}: {e}"}), flush=True)


if __name__ == "__main__":
    main()
