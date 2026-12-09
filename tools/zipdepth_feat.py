#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
zipdepth_feat.py — 让 ZipDepth 的 ONNX 把 **encoder 中间特征** 吐出来。

## 为什么走这条路（而不是重建 PyTorch 模型）

ZipDepth 的 encoder 有 RepVGG 双分支 + SE + SPP + 跨尺度融合 + convex 上采样，
283 个张量，全靠 key 名反推，stride/padding/激活/连接顺序都得试——
**重建的正确性没有任何保证**，而 ONNX 里保留了完整的模块路径
（`/encoder/stage2/stage2.1/act/Relu` 这种），直接把中间节点加成输出即可。

所以改造方案是：
  · **encoder 用 ZipDepth 原样的 ONNX 提特征**（冻结，不改一个权重）；
  · 自己写 **cost volume + 轻量 decoder**（PyTorch，只有这部分要训练）；
  · 标签是 Replica 真值深度换算的视差。

先验证特征能不能取出来、形状对不对（`--check`），再谈训练。

## 提取哪几层

| 节点 | 通道 | 分辨率 | 用途 |
|---|---|---|---|
| `/encoder/stage1/stage1.1/act/Relu_output_0` | 48 | 1/4 | **cost volume 主层**（视差分辨率够） |
| `/encoder/stage2/stage2.3/Add_output_0` | 96 | 1/8 | 上下文 |
| `/encoder/stage3/stage3.7/Add_output_0` | 192 | 1/16 | 全局上下文 |

用 1/4 而不是 1/8：600 宽下 32px 视差在 1/8 只有 4 档整数、1/4 有 8 档，
配合亚像素才够喂 5 cm 体素。

## 用法

  python tools/zipdepth_feat.py --model D:/Datasets/zipdepth/zipdepth_fp32.onnx --check
  python tools/zipdepth_feat.py --model ... --out D:/Datasets/zipdepth/zipdepth_feat.onnx
"""
import argparse
import sys

import numpy as np

TAPS = [
    ("/encoder/stage1/stage1.1/act/Relu_output_0", "s4", 48, 4),
    ("/encoder/stage2/stage2.3/Add_output_0", "s8", 96, 8),
    ("/encoder/stage3/stage3.7/Add_output_0", "s16", 192, 16),
]


def build(model_in, model_out):
    import onnx
    m = onnx.load(model_in)
    g = m.graph
    have = {o.name for o in g.output}
    added = 0
    for name, _tag, _c, _d in TAPS:
        if name in have:
            continue
        g.output.append(onnx.helper.make_tensor_value_info(name, onnx.TensorProto.FLOAT, None))
        added += 1
    onnx.save(m, model_out)
    print(f"加了 {added} 个中间输出 → {model_out}")
    return model_out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--out", default=None)
    ap.add_argument("--check", action="store_true", help="只验证能不能跑通、形状对不对")
    ap.add_argument("--size", type=int, default=384)
    ap.add_argument("--threads", type=int, default=8)
    a = ap.parse_args()

    import onnxruntime as ort
    path = build(a.model, a.out) if a.out else a.model
    so = ort.SessionOptions()
    so.intra_op_num_threads = a.threads
    sess = ort.InferenceSession(path, so, providers=["CPUExecutionProvider"])
    print("输出：")
    for o in sess.get_outputs():
        print(f"  {o.name:56s} {o.shape}")

    if a.check:
        S = a.size
        x = np.random.rand(1, 3, S, S).astype(np.float32)
        import time
        t0 = time.perf_counter()
        outs = sess.run(None, {"pixel_values": x})
        dt = (time.perf_counter() - t0) * 1000
        print(f"\n跑通，{dt:.0f} ms（{S}×{S}）")
        for o, v in zip(sess.get_outputs(), outs):
            ok = "" if v.ndim == 4 else "  ← 形状不对"
            print(f"  {o.name.split('/')[-3] if o.name.count('/') >= 3 else o.name:28s} {v.shape}{ok}")
            if v.ndim == 4:
                exp_c = next((c for n, _t, c, _d in TAPS if n == o.name), None)
                if exp_c and v.shape[1] != exp_c:
                    print(f"     ⚠ 通道应为 {exp_c}，实测 {v.shape[1]}")


if __name__ == "__main__":
    main()
