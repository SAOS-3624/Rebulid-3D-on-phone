#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
stereo_fuse_export.py — 把「SGBM + 网络融合」的深度导出成**本仓库数据集格式**，
然后用 `step1.mjs --real-dir` 跑建图 —— 这条路线的**最终验证**。

## 🔴 深度属于**整流相机**，不是原帧

整流后的深度图在"左相机位置 + 标准朝向 `M_c`"的相机系里，而原 meta 的
yaw/pitch/roll 是原帧朝向。直接用原位姿融合 = 整个地图歪掉。
所以导出时**每帧的朝向要换成 `M_c` 的**（`ypr_of_basis`，照搬
`scene/depth.js::yprOfBasis`）。位置不变（整流只转朝向、不动光心）。

## 每帧都做立体（不是每 `step` 帧一次）

第一版只做 `(i, i+step)`，60 帧只导出 44 帧（丢掉一半观测），覆盖率 45.3%。
现在每帧都试 `i+step` 和 `i-step` 两个搭档，取**有效率更高**的那个。

## 用法

  python tools/stereo_fuse_export.py --scene office0 --step 2 \
      --ckpt D:/Datasets/zipdepth/stereo_head_fix.pt --out space3d/data-fuse/office0
  node tools/step1.mjs --real --real-dir space3d/data-fuse/office0 --scene office0 --res 640 --eval 1
"""
import argparse
import json
import math
import os
import shutil
import sys
import time
import zlib

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from zipdepth_stereo_train import DATA, MODEL, read_rgb, read_depth, half_rgb, half_depth, build_net  # noqa: E402
from zipdepth_stereo_real import M_of, K_of, plan_rectify, warp, rectify_depth  # noqa: E402
from stereo_fuse_eval import sgbm_disp  # noqa: E402


def ypr_of_basis(M):
    """`M` 的列 = [right up fwd] → (yaw, pitch, roll) 度。照搬 scene/depth.js::yprOfBasis。"""
    right, fwd = M[:, 0], M[:, 2]
    pitch = -math.asin(max(-1.0, min(1.0, fwd[1])))
    yaw = math.atan2(-fwd[0], fwd[2])
    k = -fwd
    # 无滚转参考 right0 = normalize(fwd × worldUp)，worldUp=(0,1,0)
    r0 = np.array([-fwd[2], 0.0, fwd[0]])
    n = np.linalg.norm(r0)
    if n < 1e-9:                       # 正上/正下看时参考系退化
        r0 = np.array([right[0], 0.0, right[2]])
        n = np.linalg.norm(r0) or 1.0
    r0 = r0 / n
    cosR = float(np.dot(r0, right))
    sinR = float(np.dot(np.cross(r0, right), k))
    return math.degrees(yaw), math.degrees(pitch), math.degrees(math.atan2(sinR, cosR))


class Ctx:
    """一次立体需要的全部上下文（网络 / ONNX 会话 / 几何参数）。"""

    def __init__(self, ckpt, meta, threads, min_conf=0.0):
        import onnxruntime as ort
        import torch
        ck = torch.load(ckpt, map_location="cpu", weights_only=False)
        self.S, self.dmax = ck["size"], ck["dmax"]
        self.net = build_net(self.dmax, 48)
        self.net.load_state_dict(ck["state"])
        self.net.eval()
        self.dev = "cuda" if torch.cuda.is_available() else "cpu"
        self.net.to(self.dev)
        so = ort.SessionOptions()
        so.intra_op_num_threads = threads
        self.sess = ort.InferenceSession(MODEL, so, providers=["CPUExecutionProvider"])
        self.iname = self.sess.get_inputs()[0].name
        self.tap = [o.name for o in self.sess.get_outputs() if o.name != "predicted_depth"][0]
        self.meta = meta
        self.min_conf = min_conf

    def feats(self, rgb):
        import cv2
        x = cv2.resize(rgb, (self.S, self.S), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
        x = np.transpose(x, (2, 0, 1))[None]
        return self.sess.run([self.tap], {self.iname: x})[0][0]


def one_pair(ctx, scdir, fA, fB, max_rot):
    """A、B 两帧做一次立体，返回**属于整流后左相机**的深度。失败返回 None。"""
    import cv2
    import torch

    meta = ctx.meta
    rgbA, rgbB = half_rgb(read_rgb(scdir, fA["id"])), half_rgb(read_rgb(scdir, fB["id"]))
    h, w = rgbA.shape[:2]
    f_ = meta["f"] / 2.0
    cx, cy = w / 2 - 0.5, h / 2 - 0.5
    K = K_of(f_, cx, cy)
    M_A, M_B = M_of(fA), M_of(fB)
    rot = math.degrees(math.acos(float(np.clip(np.dot(M_A[:, 2], M_B[:, 2]), -1, 1))))
    if rot > max_rot:
        return None
    M_c, b = plan_rectify(M_A, M_B, fA["pos"], fB["pos"])
    dC = np.asarray(fB["pos"], float) - np.asarray(fA["pos"], float)
    if float(np.dot(dC, M_c[:, 0])) < 0:
        # 搭档在左边 ⇒ A 是右相机。换过来，让深度归属的那台当左。
        fA, fB = fB, fA
        rgbA, rgbB = rgbB, rgbA
        M_A, M_B = M_B, M_A
    dA = half_depth(read_depth(scdir, fA["id"]).reshape(meta["h"], meta["w"]))

    H_L = K @ M_c.T @ M_A @ np.linalg.inv(K)
    H_R = K @ M_c.T @ M_B @ np.linalg.inv(K)
    L, vL = warp(rgbA, H_L, w, h)
    R, vR = warp(rgbB, H_R, w, h)
    valid = cv2.erode((vL & vR).astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)
    if valid.mean() < 0.05:
        return None

    dRect = rectify_depth(dA, M_A, M_c, f_, cx, cy, w, h)      # 只用来算精度
    gt_disp = f_ * b / dRect

    gL, gR = cv2.cvtColor(L, cv2.COLOR_RGB2GRAY), cv2.cvtColor(R, cv2.COLOR_RGB2GRAY)
    dcap = min(256, f_ * b / 0.35)
    sd, num = sgbm_disp(gL, gR, dcap)
    sg_ok = (sd > 0.5) & (sd < num) & valid

    with torch.no_grad():
        FL = torch.from_numpy(ctx.feats(L)[None]).to(ctx.dev)
        FR = torch.from_numpy(ctx.feats(R)[None]).to(ctx.dev)
        nd_q, cf_q = ctx.net(FL, FR, return_conf=True)
        nd_q = nd_q[0, 0].float().cpu().numpy()
        cf_q = cf_q[0, 0].float().cpu().numpy()
    sc_f = (ctx.S / w) / 4.0
    nd = cv2.resize(nd_q / sc_f, (w, h), interpolation=cv2.INTER_LINEAR)
    cf = cv2.resize(cf_q, (w, h), interpolation=cv2.INTER_LINEAR)

    # 🔴 网络置信度门限：分布平坦（低纹理）的像素**不许硬撑**。
    #    实测不设门限时网络输出的 P90 误差 8.24 px，投进 TSDF 就长幽灵。
    nt_ok = valid & (nd > 0.5) & (nd < dcap) & (cf > ctx.min_conf)
    fused = np.where(sg_ok, sd, np.where(nt_ok, nd, np.nan))
    ok = np.isfinite(fused)
    if ok.mean() < 0.05:
        return None
    Z = np.full((h, w), np.nan, np.float32)
    Z[ok] = f_ * b / fused[ok]
    Z = np.where((Z > 0.3) & (Z < 16), Z, np.nan)

    gt_ok = ok & np.isfinite(gt_disp) & (gt_disp > 0) & (gt_disp < dcap)
    stat = None
    if gt_ok.sum() > 200:
        e = np.abs(fused[gt_ok] - gt_disp[gt_ok])
        stat = (float(np.median(e)), float(np.percentile(e, 90)), float(ok.mean()),
                float(sg_ok.mean()), b, rot)
    yaw, pitch, roll = ypr_of_basis(M_c)
    return {"Z": Z, "id": fA["id"], "pos": fA["pos"], "yaw": yaw, "pitch": pitch, "roll": roll,
            "valid": float(ok.mean()), "stat": stat, "w": w, "h": h, "f": f_, "cx": cx, "cy": cy}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scene", required=True)
    ap.add_argument("--step", type=int, default=2)
    ap.add_argument("--ckpt", default=r"D:\Datasets\zipdepth\stereo_head_fix.pt")
    ap.add_argument("--out", required=True)
    ap.add_argument("--frames", type=int, default=100)
    ap.add_argument("--max-rot", type=float, default=25.0)
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--min-conf", type=float, default=0.0, help="网络置信度门限（0=不设）")
    a = ap.parse_args()

    scdir = os.path.join(DATA, a.scene)
    meta = json.load(open(os.path.join(scdir, "meta.json"), encoding="utf-8"))
    fr = meta["frames"][: a.frames]
    for sub in ("depth", "gray"):
        os.makedirs(os.path.join(a.out, sub), exist_ok=True)
    ctx = Ctx(a.ckpt, meta, a.threads, a.min_conf)
    print(f"{a.scene}  间隔 {a.step}（每帧都做）  网络置信度门限 {a.min_conf}  → {a.out}")

    kept, stat, t0 = [], [], time.time()
    last = None
    for i in range(len(fr)):
        best = None
        for pj in (i + a.step, i - a.step):
            if pj < 0 or pj >= len(fr):
                continue
            r = one_pair(ctx, scdir, fr[i], fr[pj], a.max_rot)
            if r is not None and (best is None or r["valid"] > best["valid"]):
                best = r
        if best is None:
            continue
        last = best
        u = np.zeros((best["h"], best["w"]), np.uint16)
        good = np.isfinite(best["Z"])
        u[good] = np.clip(best["Z"][good] * 1000, 1, 65535).astype(np.uint16)
        open(os.path.join(a.out, "depth", best["id"] + ".u16.z"), "wb").write(zlib.compress(u.tobytes(), 6))
        shutil.copy(os.path.join(scdir, "gray", best["id"] + ".u8.z"),
                    os.path.join(a.out, "gray", best["id"] + ".u8.z"))
        kept.append({"id": best["id"], "pos": best["pos"],
                     "yaw": best["yaw"], "pitch": best["pitch"], "roll": best["roll"]})
        if best["stat"]:
            stat.append(best["stat"])
        if len(kept) % 10 == 0:
            print(f"  {len(kept)} 帧  {time.time() - t0:.0f}s")

    if not kept:
        print("没有任何帧可用")
        return
    m2 = dict(meta)
    m2["frames"] = kept
    m2["w"], m2["h"] = last["w"], last["h"]
    m2["f"], m2["cx"], m2["cy"] = last["f"], last["cx"], last["cy"]
    m2["source"] = f"Replica + ZipDepth 双目改造（SGBM+网络融合），间隔 {a.step}，深度属整流相机"
    m2["fuse"] = {"step": a.step, "ckpt": os.path.basename(a.ckpt),
                  "note": "yaw/pitch/roll 是整流后 M_c 的，不是原帧的"}
    json.dump(m2, open(os.path.join(a.out, "meta.json"), "w", encoding="utf-8"), indent=1, ensure_ascii=False)

    if stat:
        A = np.array(stat, dtype=float)
        print(f"\n导出 {len(kept)}/{len(fr)} 帧  {time.time() - t0:.0f}s")
        print(f"  视差误差 中位 {np.median(A[:, 0]):.2f} px  P90 中位 {np.median(A[:, 1]):.2f} px")
        print(f"  有效率   融合 {np.median(A[:, 2]) * 100:.0f}%   其中 SGBM {np.median(A[:, 3]) * 100:.0f}%")
        print(f"  基线中位 {np.median(A[:, 4]):.2f} m   转角中位 {np.median(A[:, 5]):.1f}°")
    print(f"  → {a.out}")
    print(f"  跑：node tools/step1.mjs --real --real-dir {a.out} --scene {a.scene} --res 640 --eval 1")


if __name__ == "__main__":
    main()
