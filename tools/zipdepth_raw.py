#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
zipdepth_raw.py — 导出 **未缩放** 的单目逆深度（float32），交给 JS 侧自己解尺度。

## 为什么必须"未缩放"

`zipdepth_to_dsh.py` 用真值求尺度（`--use-gt-scale`），那是**上限评估**，手机端做不到。
手机端要的是：**尺度靠地图反解**（`mono-pipeline.mjs`）。

所以这里把网络的原始输出 `pred_inv` 原样存下来，不乘任何 s。
好处是同一批数据可以反复用不同的尺度策略跑，不用每次重新推理。

## 输出

```
data-mono-raw/<scene>/inv/<id>.f32.z   float32（小端）+ zlib，形状 (h, w)，行优先
data-mono-raw/<scene>/meta.json        与 data-real 一致的 meta（含 w/h/f/cx/cy/frames）
```

`inv` 是**逆深度**（近=大），量级由网络决定（实测 0.5~6 左右）。
真实深度 `Z = 1 / (s · inv)`，`s` 由调用方给。

## 用法

  python tools/zipdepth_raw.py --model D:/Datasets/zipdepth/zipdepth_fp32.onnx \
      --scene space3d/data-real/office0 --out space3d/data-mono-raw/office0 --frames 60
"""
import argparse
import json
import os
import struct
import time
import zlib

import numpy as np


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--scene", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--frames", type=int, default=60)
    ap.add_argument("--size", type=int, default=384)
    ap.add_argument("--threads", type=int, default=4)
    a = ap.parse_args()

    import cv2
    import onnxruntime as ort

    so = ort.SessionOptions()
    so.intra_op_num_threads = a.threads
    sess = ort.InferenceSession(a.model, so, providers=["CPUExecutionProvider"])
    inp, out = sess.get_inputs()[0], sess.get_outputs()[0]

    meta = json.load(open(os.path.join(a.scene, "meta.json"), encoding="utf-8"))
    w, h = meta["w"], meta["h"]
    frames = meta["frames"][: a.frames]
    os.makedirs(os.path.join(a.out, "inv"), exist_ok=True)
    print(f"{meta['scene']}  {w}×{h}  {len(frames)} 帧  → 原始逆深度")

    kept = []
    t0 = time.time()
    for i, fr in enumerate(frames):
        fid = fr["id"]
        png = os.path.join(a.scene, "rgb", fid + ".png")
        if os.path.exists(png):
            img = cv2.cvtColor(cv2.imread(png, cv2.IMREAD_COLOR), cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
        else:
            g = np.frombuffer(zlib.decompress(open(os.path.join(a.scene, "gray", fid + ".u8.z"), "rb").read()),
                              dtype=np.uint8).reshape(h, w)
            img = np.stack([g, g, g], 2).astype(np.float32) / 255.0
        x = np.transpose(cv2.resize(img, (a.size, a.size), interpolation=cv2.INTER_AREA), (2, 0, 1))[None]
        pred = sess.run([out.name], {inp.name: x})[0][0, 0].astype(np.float32)
        # 升回原分辨率（网络在 384² 上算，用双线性还原；逆深度空间插值比深度空间稳）
        inv = cv2.resize(pred, (w, h), interpolation=cv2.INTER_LINEAR)
        open(os.path.join(a.out, "inv", fid + ".f32.z"), "wb").write(zlib.compress(inv.tobytes(), 1))
        kept.append(fr)
        if (i + 1) % 20 == 0:
            print(f"  {i + 1}/{len(frames)}  {time.time() - t0:.1f}s")

    m2 = dict(meta)
    m2["frames"] = kept
    m2["monoInv"] = {"model": os.path.basename(a.model), "size": a.size,
                     "note": "inv 是逆深度（近=大），真实深度 Z = 1/(s·inv)，s 由调用方解"}
    json.dump(m2, open(os.path.join(a.out, "meta.json"), "w", encoding="utf-8"), indent=1, ensure_ascii=False)
    print(f"  → {a.out}  共 {len(kept)} 帧  {time.time() - t0:.1f}s")


if __name__ == "__main__":
    main()
