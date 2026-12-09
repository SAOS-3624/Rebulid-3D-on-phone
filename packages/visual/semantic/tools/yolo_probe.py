#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""tmp_yolo_probe.py — 一次性探针：COCO 模型对 MC 僵尸到底认不认。

用法：python tmp_yolo_probe.py <image.ppm|png> [loops]
输出：前 5 个检测（类别 id / 置信度 / 框）+ 5 次推理耗时
"""
import sys
import time

import cv2
import numpy as np
import onnxruntime as ort

COCO = (
    "person bicycle car motorcycle airplane bus train truck boat traffic_light fire_hydrant "
    "stop_sign parking_meter bench bird cat dog horse sheep cow elephant bear zebra giraffe "
    "backpack umbrella handbag tie suitcase frisbee skis snowboard sports_ball kite "
    "baseball_bat baseball_glove skateboard surfboard tennis_racket bottle wine_glass cup fork "
    "knife spoon bowl banana apple sandwich orange broccoli carrot hot_dog pizza donut cake "
    "chair couch potted_plant bed dining_table toilet tv laptop mouse remote keyboard "
    "cell_phone microwave oven toaster sink refrigerator book clock vase scissors teddy_bear "
    "hair_drier toothbrush"
).split()

MODEL = "D:/deepseek/3-Life/dsh-play-now/space3d/models/yolo11n-seg.onnx"


def letterbox(img, size=640):
    h, w = img.shape[:2]
    r = min(size / w, size / h)
    nw, nh = int(round(w * r)), int(round(h * r))
    resized = cv2.resize(img, (nw, nh), interpolation=cv2.INTER_LINEAR)
    canvas = np.full((size, size, 3), 114, np.uint8)
    dx, dy = (size - nw) // 2, (size - nh) // 2
    canvas[dy:dy + nh, dx:dx + nw] = resized
    return canvas, r, dx, dy


def main():
    path = sys.argv[1]
    loops = int(sys.argv[2]) if len(sys.argv) > 2 else 5
    img = cv2.imread(path)
    if img is None:
        print("读不到图:", path)
        return 2
    print(f"图 {img.shape[1]}x{img.shape[0]}")
    sess = ort.InferenceSession(MODEL, providers=["CPUExecutionProvider"])
    inp = sess.get_inputs()[0]
    print("输入", inp.name, inp.shape)

    blob, r, dx, dy = letterbox(img)
    x = blob[:, :, ::-1].transpose(2, 0, 1)[None].astype(np.float32) / 255.0

    ts = []
    out = None
    for i in range(loops):
        t0 = time.perf_counter()
        out = sess.run(None, {inp.name: x})
        ts.append((time.perf_counter() - t0) * 1000)

    pred = out[0]
    # YOLO11 ONNX 输出是 (1, 特征, 预测量) —— 要转置成 (预测量, 特征)
    while pred.ndim > 2:
        pred = pred[0]
    if pred.shape[0] < pred.shape[1]:
        pred = pred.T
    print("输出形状", pred.shape, "（行=预测量, 列=特征；seg 通常 116 列 = 4+80+32）")

    ncls = 80
    boxes = pred[:, :4]
    scores = pred[:, 4:4 + ncls]
    coeff = pred[:, 4 + ncls:4 + ncls + 32]
    cls_id = scores.argmax(1)
    conf = scores.max(1)
    order = np.argsort(-conf)[:5]
    print("\n前 5 个候选：")
    best = None
    for i in order:
        c = float(conf[i])
        if c < 0.05:
            continue
        cx, cy, bw, bh = [float(v) for v in boxes[i]]
        # letterbox → 原图
        x0 = (cx - bw / 2 - dx) / r
        y0 = (cy - bh / 2 - dy) / r
        print(f"  {COCO[int(cls_id[i])]:<14} conf={c:.3f}  "
              f"框({x0:.0f},{y0:.0f}) 宽{bw / r:.0f} 高{bh / r:.0f}")
        if best is None:
            best = (i, x0, y0, bw / r, bh / r)

    # 分割掩膜质量：最好的那个框里，掩膜覆盖了多少、形状像不像人
    if best is not None and len(out) > 1:
        i, x0, y0, bw_, bh_ = best
        protos = out[1]
        while protos.ndim > 3:
            protos = protos[0]
        m = 1.0 / (1.0 + np.exp(-(coeff[i] @ protos.reshape(protos.shape[0], -1))))
        m = m.reshape(protos.shape[1], protos.shape[2])
        ms = cv2.resize(m, (640, 640), interpolation=cv2.INTER_LINEAR)
        mb = (ms[dy:dy + int(round(img.shape[0] * r)), dx:dx + int(round(img.shape[1] * r))] > 0.5)
        mb = cv2.resize(mb.astype(np.uint8), (img.shape[1], img.shape[0]),
                        interpolation=cv2.INTER_NEAREST)
        bx0, by0 = max(0, int(x0)), max(0, int(y0))
        bx1 = min(img.shape[1], int(x0 + bw_))
        by1 = min(img.shape[0], int(y0 + bh_))
        if bx1 > bx0 and by1 > by0:
            boxarea = (bx1 - bx0) * (by1 - by0)
            maskarea = int(mb[by0:by1, bx0:bx1].sum())
            print(f"\n分割掩膜：框内 {maskarea} px / 框 {boxarea} px = 填充率 {maskarea / boxarea:.2f}"
                  f"（人形剪影一般 0.45~0.70；< 0.2 说明掩膜是散的）")
            cv2.imwrite("D:/deepseek/3-Life/dsh-play-now/.workbuddy/probe.mask.png", mb[by0:by1, bx0:bx1] * 255)

    print("\n推理耗时（640×640, CPU, 单线程会话）：")
    print("  " + "  ".join(f"{t:.0f}" for t in ts) + " ms")
    print(f"  中位 {sorted(ts)[len(ts) // 2]:.0f} ms")
    return 0


if __name__ == "__main__":
    sys.exit(main())
