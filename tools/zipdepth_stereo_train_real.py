#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
zipdepth_stereo_train_real.py — 用**真实相邻帧（带整流）**训练双目 head。

## 为什么必须换训练数据

第一版用"真值深度合成右图"训练，合成对 8.3 cm、真实帧 61.6 cm —— **差 7 倍**。
合成对把真实世界里最脏的三件事全抹掉了：

  ① **两帧亮度差**（office0 灰度均值 17 vs 29，差 70%）
  ② **整流重采样损失**（双线性重采样 + 边界一圈混色）
  ③ **真实遮挡**（合成右图的遮挡被标成无效、干脆不算损失，真实数据躲不掉）

而且训练基线只覆盖 0.10~0.30 m，真实相邻帧有 0.16~0.45 m ⇒
**基线越大误差越大**（实测 0.32 m → 4.4 px，0.45 m → 14.0 px），就是分布外。

所以这一版：**直接拿真实相邻帧 + 整流 + 真值深度当标签**，再叠亮度增强。

## 标签怎么来

整流后的深度图属于"左相机位置 + 标准朝向 M_c"，把源相机的真值深度重投影过去即可
（`rectify_depth`）。视差 `d = f·b/Z` 在整流后严格沿 x 轴。

## 用法

  python tools/zipdepth_stereo_train_real.py --pairs 400 --epochs 10
"""
import argparse
import json
import math
import os
import random
import sys
import time

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from zipdepth_stereo_train import DATA, MODEL, read_rgb, read_depth, half_rgb, half_depth, build_net  # noqa: E402
from zipdepth_stereo_real import M_of, K_of, plan_rectify, warp, rectify_depth  # noqa: E402


def brightness_aug(rgb, rng):
    """亮度/伽马扰动 —— 真实两帧亮度能差 70%，训练里必须见过。"""
    import cv2
    gain = rng.uniform(0.75, 1.3)
    gamma = rng.uniform(0.85, 1.2)
    x = rgb.astype(np.float32) / 255.0
    x = np.clip(x * gain, 0, 1) ** gamma
    return (x * 255).astype(np.uint8)


def make_pair(scdir, meta, i, step, rng, S, dmax, max_rot=20.0, aug=True):
    fr = meta["frames"]
    if i + step >= len(fr):
        return None
    fA, fB = fr[i], fr[i + step]
    rgbA, rgbB = read_rgb(scdir, fA["id"]), read_rgb(scdir, fB["id"])
    if rgbA is None or rgbB is None:
        return None
    rgbA, rgbB = half_rgb(rgbA), half_rgb(rgbB)
    h, w = rgbA.shape[:2]
    f_ = meta["f"] / 2.0
    cx, cy = w / 2 - 0.5, h / 2 - 0.5
    K = K_of(f_, cx, cy)

    M_A, M_B = M_of(fA), M_of(fB)
    cosr = float(np.clip(np.dot(M_A[:, 2], M_B[:, 2]), -1, 1))
    rot = math.degrees(math.acos(cosr))
    if rot > max_rot:
        return None

    M_c, b = plan_rectify(M_A, M_B, fA["pos"], fB["pos"])
    dC = np.asarray(fB["pos"], float) - np.asarray(fA["pos"], float)
    dA = half_depth(read_depth(scdir, fA["id"]).reshape(meta["h"], meta["w"]))
    if float(np.dot(dC, M_c[:, 0])) < 0:
        fA, fB = fB, fA
        rgbA, rgbB = rgbB, rgbA
        M_A, M_B = M_B, M_A
        dA = half_depth(read_depth(scdir, fA["id"]).reshape(meta["h"], meta["w"]))

    H_L = K @ M_c.T @ M_A @ np.linalg.inv(K)
    H_R = K @ M_c.T @ M_B @ np.linalg.inv(K)
    L, vL = warp(rgbA, H_L, w, h)
    R, vR = warp(rgbB, H_R, w, h)
    import cv2
    valid = cv2.erode((vL & vR).astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)
    if valid.mean() < 0.10:
        return None
    if aug:
        R = brightness_aug(R, rng)
        if rng.random() < 0.3:
            L = brightness_aug(L, rng)

    dRect = rectify_depth(dA, M_A, M_c, f_, cx, cy, w, h)
    gt_disp = f_ * b / dRect

    q = S // 4
    sc_f = (S / w) / 4.0
    gt = cv2.resize(np.nan_to_num(gt_disp, nan=0.0), (q, q), interpolation=cv2.INTER_NEAREST) * sc_f
    mk = cv2.resize((valid & np.isfinite(gt_disp)).astype(np.float32), (q, q),
                    interpolation=cv2.INTER_NEAREST)
    mk = mk * (gt > 0) * (gt < dmax)
    if mk.sum() < 200:
        return None
    return L, R, gt, mk, b, rot, float(valid.mean())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--epochs", type=int, default=10)
    ap.add_argument("--pairs", type=int, default=400)
    ap.add_argument("--batch", type=int, default=6)
    ap.add_argument("--lr", type=float, default=2e-3)
    ap.add_argument("--dmax", type=int, default=24)
    ap.add_argument("--size", type=int, default=320)
    ap.add_argument("--steps", default="2,3,4")
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--max-rot", type=float, default=20.0)
    ap.add_argument("--init", default=None, help="从哪个 ckpt 接着训（默认从头）")
    ap.add_argument("--out", default=r"D:\Datasets\zipdepth\stereo_head_real.pt")
    a = ap.parse_args()

    import cv2
    import onnxruntime as ort
    import torch

    dev = "cuda" if torch.cuda.is_available() else "cpu"
    so = ort.SessionOptions()
    so.intra_op_num_threads = a.threads
    sess = ort.InferenceSession(MODEL, so, providers=["CPUExecutionProvider"])
    iname = sess.get_inputs()[0].name
    tap = [o.name for o in sess.get_outputs() if o.name != "predicted_depth"][0]
    S = a.size

    def feats(rgb):
        x = cv2.resize(rgb, (S, S), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
        x = np.transpose(x, (2, 0, 1))[None]
        # 🔴 `[0][0]`：先取列表第一个输出，再去掉 batch 维 ⇒ (48,S/4,S/4)。
        #    只写 `[0]` 拿到的是 (1,48,S/4,S/4)，`np.stack` 之后变 5 维，
        #    `net` 里 `B,C,H,W = fL.shape` 直接炸（"too many values to unpack"）。
        return sess.run([tap], {iname: x})[0][0]

    scenes = sorted(d for d in os.listdir(DATA) if os.path.isdir(os.path.join(DATA, d)))
    steps = [int(x) for x in a.steps.split(",")]
    idx = []
    for sc in scenes:
        meta = json.load(open(os.path.join(DATA, sc, "meta.json"), encoding="utf-8"))
        for i in range(len(meta["frames"])):
            for st in steps:
                idx.append((os.path.join(DATA, sc), meta, i, st))
    random.Random(3).shuffle(idx)
    idx = idx[: a.pairs * 3]          # 留余量：会有一批被转角/有效率筛掉
    print(f"设备 {dev}  候选 {len(idx)}  目标 {a.pairs} 对/轮")

    net = build_net(a.dmax, 48).to(dev)
    if a.init and os.path.exists(a.init):
        ck = torch.load(a.init, map_location="cpu", weights_only=False)
        net.load_state_dict(ck["state"])
        print(f"  从 {os.path.basename(a.init)} 接着训")
    opt = torch.optim.AdamW(net.parameters(), lr=a.lr, weight_decay=1e-4)

    t_all = time.time()
    for ep in range(a.epochs):
        random.shuffle(idx)
        rng = random.Random(100 + ep)
        losses, used, t_ep = [], 0, time.time()
        for i in range(0, len(idx), a.batch):
            batch = idx[i: i + a.batch]
            fLs, fRs, gts, mks = [], [], [], []
            for scdir, meta, fi, st in batch:
                p = make_pair(scdir, meta, fi, st, rng, S, a.dmax, a.max_rot)
                if p is None:
                    continue
                L, R, gt, mk, _b, _r, _v = p
                fLs.append(feats(L))
                fRs.append(feats(R))
                gts.append(gt)
                mks.append(mk)
            if len(fLs) < 2:
                continue
            FL = torch.from_numpy(np.stack(fLs)).to(dev)
            FR = torch.from_numpy(np.stack(fRs)).to(dev)
            DT = torch.from_numpy(np.stack(gts)).float().to(dev).unsqueeze(1)
            MK = torch.from_numpy(np.stack(mks)).float().to(dev).unsqueeze(1)
            pred = net(FL, FR)
            loss = (torch.abs(pred - DT) * MK).sum() / MK.sum().clamp(min=1)
            opt.zero_grad()
            loss.backward()
            opt.step()
            losses.append(float(loss.detach()))
            used += len(fLs)
            if used >= a.pairs:
                break
        print(f"  epoch {ep + 1}/{a.epochs}  L1 {np.mean(losses):.4f}  用 {used} 对  "
              f"({time.time() - t_ep:.0f}s)")

    torch.save({"state": net.state_dict(), "dmax": a.dmax, "size": S}, a.out)
    print(f"\n→ {a.out}   总 {time.time() - t_all:.0f}s")


if __name__ == "__main__":
    main()
