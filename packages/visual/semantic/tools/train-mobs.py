#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""train-mobs.py — 用采集来的数据集微调 YOLO（认 MC 生物）。

## 为什么类别数是"免费"的

YOLO 的检测头是 `4 + nc` 列。nc 从 1 变 71，只多 280 个输出神经元 ——
**训练时间由"图片数 × epoch × 分辨率"决定，和类别数几乎无关**。
所以一次就把所有生物练了，不要分批。

## 用法

```bash
python space3d/tools/train-mobs.py --data space3d/datasets/mobs-v1/data.yaml --epochs 50
python space3d/tools/train-mobs.py --model yolo11s.pt --imgsz 640   # 换更大的
```

产出：`space3d/runs/mobs/<name>/weights/best.pt` + `best.onnx`（给 `yolo_worker` 用）
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=os.path.join("space3d", "datasets", "mobs-v1", "data.yaml"))
    ap.add_argument("--model", default="yolo11n.pt")
    ap.add_argument("--epochs", type=int, default=50)
    ap.add_argument("--imgsz", type=int, default=640)
    ap.add_argument("--batch", type=int, default=16)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--device", default="0")
    ap.add_argument("--name", default="mobs-v1")
    ap.add_argument("--project", default=os.path.join("space3d", "runs", "mobs"))
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--export-only", default=None, help="已有 best.pt，只导出 ONNX")
    args = ap.parse_args()

    import torch
    from ultralytics import YOLO

    print(f"torch {torch.__version__}  cuda={torch.cuda.is_available()}")
    device = args.device
    if device.startswith("0") and not torch.cuda.is_available():
        print("⚠ 没检测到 CUDA，退回 CPU（会慢 20~40 倍）")
        device = "cpu"
    if torch.cuda.is_available():
        print(f"GPU: {torch.cuda.get_device_name(0)}  "
              f"{torch.cuda.get_device_properties(0).total_memory / 1e9:.1f} GB")

    if args.export_only:
        model = YOLO(args.export_only)
        out = model.export(format="onnx", imgsz=args.imgsz, opset=12, simplify=True)
        print("ONNX →", out)
        return 0

    if not os.path.exists(args.data):
        print("找不到 data.yaml:", args.data)
        return 2

    t0 = time.time()
    model = YOLO(args.model)
    model.train(
        data=args.data,
        epochs=args.epochs,
        imgsz=args.imgsz,
        batch=args.batch,
        workers=args.workers,
        device=device,
        project=args.project,
        name=args.name,
        exist_ok=True,
        resume=args.resume,
        # 小数据集：多打点增强，别过拟合背景
        hsv_h=0.02, hsv_s=0.7, hsv_v=0.45,
        degrees=3.0, translate=0.12, scale=0.35, shear=2.0,
        fliplr=0.5, mosaic=1.0, mixup=0.0, close_mosaic=10,
        verbose=True,
        plots=True,
    )
    dt = time.time() - t0
    best = os.path.join(args.project, args.name, "weights", "best.pt")
    print(f"\n训练完成 {dt / 60:.1f} min → {best}")

    if os.path.exists(best):
        m = YOLO(best)
        out = m.export(format="onnx", imgsz=args.imgsz, opset=12, simplify=True)
        print("ONNX →", out)
        meta = {"model": args.model, "epochs": args.epochs, "imgsz": args.imgsz,
                "minutes": round(dt / 60, 2), "onnx": str(out), "best": best,
                "device": device}
        with open(os.path.join(args.project, args.name, "train-meta.json"), "w",
                  encoding="utf-8") as f:
            json.dump(meta, f, ensure_ascii=False, indent=2)
    return 0


if __name__ == "__main__":
    sys.exit(main())
