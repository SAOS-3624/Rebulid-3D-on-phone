#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
ground_worker.py — 地面语义分割侧车（常驻，一行 JSON 一问一答）。

## 它和 `sgbm_worker.py` / `yolo_worker.py` 的关系

同一套协议：Node 发一行 JSON，这边回一行 JSON，图走**文件路径**（掩膜写盘）。
区别只在"干什么"：这个是 `models/groundseg.onnx` 的单目语义分割，
输出 `ground` 类（1 = 地面）。

## 三个必须说清楚的口径

1. **输入只吃 RGB**。深度、位姿、TSDF 一概不进来 —— 那正是这个方法存在的理由
   （几何判据都被证伪过，见 `docs/地面平面先验-20261202.md`）。
2. **输出是"模型认为的地面"**，不是真理。评估要在**留出的场景**上看 IoU，
   训练场景上的数字没有意义。
3. **必须按模型尺寸（320×160）推理，再放大回去**。直接在原图上跑会改输入分布，
   MC 的贴图在高分辨率下细节完全不同，模型没见过。
"""

import base64
import json
import os
import sys
import time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import cv2
import numpy as np

MODEL = os.environ.get('DSH_GROUND_MODEL', '')
W, H = 320, 160
SESS = None
INPUT = None
TORCH = None


def _load_onnx():
    import onnxruntime as ort
    so = ort.SessionOptions()
    so.intra_op_num_threads = int(os.environ.get('DSH_ORT_THREADS', '4'))
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    sess = ort.InferenceSession(MODEL, sess_options=so, providers=['CPUExecutionProvider'])
    return ('onnx', sess, sess.get_inputs()[0].name)


def _load_torch():
    """
    退路：直接跑 `.pt`。

    🔴 为什么需要这条路：这个 venv 装了 `onnxruntime` 但**没装 `onnx`**，
    `torch.onnx.export` 两个导出器都要它。为了不因为一个导出依赖把训练白跑，
    训练端把 `.pt` 当主产物，这边能读哪个读哪个。
    """
    import torch
    import importlib
    import train_ground  # 同目录，拿模型定义
    ck = torch.load(MODEL, map_location='cpu', weights_only=False)
    net = train_ground.SmallUNet(ch=tuple(ck.get('ch', [16, 32, 64, 96])))
    net.load_state_dict(ck['state'])
    net.eval()
    return ('torch', net, 'rgb')


def ensure():
    global SESS, INPUT, TORCH
    if SESS is not None or TORCH is not None:
        return
    if MODEL.endswith('.onnx'):
        kind, obj, name = _load_onnx()
        SESS = obj; INPUT = name
    else:
        kind, obj, name = _load_torch()
        TORCH = obj; INPUT = name


def run_mask(req):
    path = req['path']
    out = req['out']
    thr = float(req.get('thr', 0.5))
    img = cv2.imread(path, cv2.IMREAD_COLOR)
    if img is None:
        return {'ok': False, 'err': f'读不了图 {path}'}
    h0, w0 = img.shape[:2]
    rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
    small = cv2.resize(rgb, (W, H), interpolation=cv2.INTER_AREA)
    x = small.astype(np.float32).transpose(2, 0, 1)[None] / 255.0
    ensure()
    t0 = time.perf_counter()
    if TORCH is not None:
        import torch
        with torch.no_grad():
            logits = TORCH(torch.from_numpy(x)).numpy()
    else:
        logits = SESS.run(None, {INPUT: x})[0]
    ms = (time.perf_counter() - t0) * 1000.0
    # 2 类 logits → ground 概率
    e = np.exp(logits - logits.max(axis=1, keepdims=True))
    p = e / e.sum(axis=1, keepdims=True)
    prob = p[0, 1]
    m = (prob >= thr).astype(np.uint8)
    m = cv2.resize(m, (w0, h0), interpolation=cv2.INTER_NEAREST)
    os.makedirs(os.path.dirname(out) or '.', exist_ok=True)
    open(out, 'wb').write(m.tobytes())
    return {'ok': True, 'w': int(w0), 'h': int(h0), 'ms': round(ms, 2),
            'cover': round(float(m.mean()), 4), 'out': out}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:  # noqa: BLE001
            print(json.dumps({'ok': False, 'err': f'bad json: {e}'}), flush=True)
            continue
        cmd = req.get('cmd', 'mask')
        try:
            if cmd == 'quit':
                print(json.dumps({'ok': True}), flush=True)
                break
            if cmd == 'ping':
                ensure()
                print(json.dumps({'ok': True, 'input': INPUT,
                                  'backend': 'torch' if TORCH is not None else 'onnx',
                                  'shape': [1, 3, H, W]}), flush=True)
                continue
            if cmd == 'mask':
                print(json.dumps(run_mask(req)), flush=True)
                continue
            print(json.dumps({'ok': False, 'err': f'unknown cmd {cmd}'}), flush=True)
        except Exception as e:  # noqa: BLE001
            import traceback
            print(json.dumps({'ok': False, 'err': str(e), 'tb': traceback.format_exc()[-800:]}), flush=True)


if __name__ == '__main__':
    main()
