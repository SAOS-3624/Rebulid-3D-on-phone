#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
sgbm_worker.py — OpenCV SGBM 侧车（常驻，一行 JSON 一问一答）。

## 为什么要这个侧车

`space3d` 的 SGM 是纯 JS 写的（`src/scene/sgm.js` + `sgm-extra.mjs`），到
**45 ms/帧（640×360, 128 视差）就是天花板** —— 那是 JS 标量循环的极限，
不是算法的极限。C++/SIMD 的 SGBM（OpenCV 的 `StereoSGBM`）在同一台机器上是
个位数毫秒。

手机那条线最终要么 WASM SIMD，要么直接调 OpenCV。这一步先把**能拿到的**拿到：
在桌面上用 `cv2.StereoSGBM` 当第二条前端，用来回答"JS 到底慢多少倍、
而且快了以后覆盖率和精度掉不掉"。

## 协议（和 `dynamic.mjs` 的 yolo 侧车同一个套路）

请求一行 JSON：
```json
{"cmd":"sgbm","w":640,"h":360,"dmax":128,"L":"<base64 uint8>","R":"<base64 uint8>",
 "block":5,"p1":0,"p2":0,"uniq":8,"lr":1,"speckle":(100,2),"mode":"hh"}
```
响应一行 JSON：
```json
{"ok":true,"w":640,"h":360,"ms":8.4,"cpuMs":8.1,"disp":"<base64 float32>"}
```

🔴 **无效像素用 -1**（和 `depthsrc.mjs` 里 JS 版的约定一致）。OpenCV 自己用
`-16`/`-32768` 那一套，直接透传会让 `medianFilterDisparity` 把无效当有效。

## 三个容易踩的参数

| 参数 | 值 | 说明 |
|---|---|---|
| `numDisparities` | 上下取整到 16 | OpenCV 硬性要求 |
| `disp12MaxDiff` | 1 | 它自己会跑一遍左右一致检查（省掉我们手工镜像再算一遍） |
| `mode` | HH（8 路径） | 默认 5 路径；HH 慢一点但遮挡边缘好得多 |
"""

import base64
import json
import sys
import time

import cv2
import numpy as np


def _mk(params):
    w = int(params["w"])
    h = int(params["h"])
    dmax = int(params.get("dmax", 128))
    nd = int(np.ceil(max(16, dmax) / 16.0) * 16)
    block = int(params.get("block", 5))
    if block % 2 == 0:
        block += 1
    p1 = int(params.get("p1", 0)) or (8 * block * block)
    p2 = int(params.get("p2", 0)) or (32 * block * block)
    mode = cv2.STEREO_SGBM_MODE_HH if str(params.get("mode", "hh")).lower() == "hh" else cv2.STEREO_SGBM_MODE_SGBM
    sp = params.get("speckle", [100, 2])
    return cv2.StereoSGBM_create(
        minDisparity=0,
        numDisparities=nd,
        blockSize=block,
        P1=p1,
        P2=p2,
        disp12MaxDiff=int(params.get("lr", 1)),
        uniquenessRatio=int(params.get("uniq", 8)),
        speckleWindowSize=int(sp[0]),
        speckleRange=int(sp[1]),
        preFilterCap=int(params.get("precap", 31)),
        mode=mode,
    )


def do_sgbm(req):
    w, h = int(req["w"]), int(req["h"])
    L = np.frombuffer(base64.b64decode(req["L"]), dtype=np.uint8).reshape(h, w)
    R = np.frombuffer(base64.b64decode(req["R"]), dtype=np.uint8).reshape(h, w)
    matcher = _mk(req)
    t0 = time.perf_counter()
    c0 = time.process_time()
    disp = matcher.compute(L, R)
    ms = (time.perf_counter() - t0) * 1000.0
    cpu = (time.process_time() - c0) * 1000.0
    # 16.0 定点 → float，无效标 -1（见文件头）
    d = disp.astype(np.float32) / 16.0
    d[disp < 0] = -1.0
    d[d > float(req.get("dmax", 128))] = -1.0
    return {
        "ok": True, "w": w, "h": h,
        "ms": round(ms, 2), "cpuMs": round(cpu, 2),
        "disp": base64.b64encode(d.tobytes()).decode("ascii"),
    }


def main():
    cv2.setNumThreads(int(__import__("os").environ.get("DSH_CV_THREADS", "4")))
    out = sys.stdout
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:  # noqa: BLE001
            out.write(json.dumps({"ok": False, "err": f"bad json: {e}"}) + "\n")
            out.flush()
            continue
        cmd = req.get("cmd", "sgbm")
        try:
            if cmd == "quit":
                out.write(json.dumps({"ok": True}) + "\n")
                out.flush()
                break
            if cmd == "ping":
                out.write(json.dumps({"ok": True, "cv": cv2.__version__,
                                      "threads": cv2.getNumThreads()}) + "\n")
                out.flush()
                continue
            if cmd == "sgbm":
                out.write(json.dumps(do_sgbm(req)) + "\n")
                out.flush()
                continue
            out.write(json.dumps({"ok": False, "err": f"unknown cmd {cmd}"}) + "\n")
            out.flush()
        except Exception as e:  # noqa: BLE001
            import traceback
            out.write(json.dumps({"ok": False, "err": f"{e}", "tb": traceback.format_exc()[-800:]}) + "\n")
            out.flush()


if __name__ == "__main__":
    main()
