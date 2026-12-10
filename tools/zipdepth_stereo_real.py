#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
zipdepth_stereo_real.py — **真实相邻帧**上验 ZipDepth 双目 head。

## 为什么这一步决定生死

合成对（`zipdepth_stereo_eval.py`）上 head 是 8.3 cm，但那是"右图用真值深度 warp 出来的"
—— 几何完美、亮度一致、没有遮挡。真实相邻帧有：
  · 转角 6~11°/帧 ⇒ 必须整流，否则 SGM 那条链就是 2% 有效率
  · 两帧亮度差（office0 灰度均值 17 vs 29）
  · 真实遮挡

SGM 在合成对 93% 有效、真实 2%。**神经网络的优势恰恰应该在低纹理/暗区显出来** ——
如果这里也塌了，这条路就只是"合成数据上的自嗨"。

## 整流（照搬 rectify.mjs 的做法，Python 复现）

标准朝向 `M_c = [x y z]`（列）：
  · `x` = 基线方向（单位化）—— 保证极点在无穷远、极线水平
  · `z` = 两台 fwd 的平均（再对 x 正交化）
  · `y` = `x × z`
然后每张图做**纯旋转单应** `H = K·M_sᵀ·M_c·K⁻¹`（旋转绕光心，对任意深度的点精确）。

🔴 **K 的第二行是 `-f` 不是 `f`**：本项目的 `up` 向上为正，而像素 `v` 向下为正
（`v = cy - f·(P·up)/(P·fwd)`）。这里写错，整流后两张图会上下颠倒，
极线对不上、整幅锁错 —— 表现是"有效率很低"而不是报错，最难查。

## 用法

  python tools/zipdepth_stereo_real.py --ckpt D:/Datasets/zipdepth/stereo_head.pt --steps 2,3 --n 12
"""
import argparse
import json
import math
import os
import sys
import zlib

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from zipdepth_stereo_train import DATA, MODEL, read_rgb, read_depth, half_rgb, half_depth, build_net  # noqa: E402
from zipdepth_stereo_net2 import build_from_ckpt  # noqa: E402


# ───────────────────────── 相机基（照搬 scene/depth.js）─────────────────────────
def basis_of(yaw_deg, pitch_deg):
    y = math.radians(yaw_deg or 0)
    p = math.radians(pitch_deg or 0)
    cy_, sy_ = math.cos(y), math.sin(y)
    cp, sp = math.cos(p), math.sin(p)
    fwd = np.array([-sy_ * cp, -sp, cy_ * cp])
    right = np.array([-cy_, 0.0, -sy_])
    up = np.cross(right, fwd)
    return right, up, fwd


def basis_of_ypr(yaw, pitch, roll=0.0):
    """roll=0 时逐位等于 basis_of（老路径行为不能漂）。"""
    right, up, fwd = basis_of(yaw, pitch)
    r = math.radians(roll or 0)
    if r == 0:
        return right, up, fwd
    k = -fwd
    c, s = math.cos(r), math.sin(r)

    def rot(v):
        return v * c + np.cross(k, v) * s

    return rot(right), rot(up), fwd


def M_of(fr):
    """列 = [right up fwd] 的 3×3。"""
    r, u, f = basis_of_ypr(fr["yaw"], fr["pitch"], fr.get("roll", 0))
    return np.stack([r, u, f], axis=1)


def K_of(f, cx, cy):
    """🔴 第二行是 `-f`：up 向上为正、像素 v 向下为正。"""
    return np.array([[f, 0, cx], [0, -f, cy], [0, 0, 1]], dtype=np.float64)


def plan_rectify(M_L, M_R, C_L, C_R):
    """标准朝向 M_c。"""
    d = np.asarray(C_R, float) - np.asarray(C_L, float)
    x = d / np.linalg.norm(d)
    z = M_L[:, 2] + M_R[:, 2]
    z = z / np.linalg.norm(z)
    z = z - x * float(np.dot(x, z))          # 对 x 正交化
    z = z / np.linalg.norm(z)
    y = np.cross(x, z)                       # 与 basisOf 的 up = right × fwd 一致
    return np.stack([x, y, z], axis=1), float(np.linalg.norm(d))


def warp(img, H, w, h):
    """按单应把源图重采样到整流视角。返回 (图, 有效掩膜)。"""
    import cv2
    Hinv = np.linalg.inv(H)
    # 目标像素 → 源像素
    ys, xs = np.mgrid[0:h, 0:w]
    ones = np.ones_like(xs)
    p = np.stack([xs, ys, ones], -1).reshape(-1, 3).astype(np.float64)
    q = (Hinv @ p.T).T
    q = q[:, :2] / q[:, 2:3]
    mapx = q[:, 0].reshape(h, w).astype(np.float32)
    mapy = q[:, 1].reshape(h, w).astype(np.float32)
    out = cv2.remap(img, mapx, mapy, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
    valid = (mapx >= 1) & (mapx <= w - 2) & (mapy >= 1) & (mapy <= h - 2)
    return out, valid


def rectify_depth(depth, M_s, M_c, f, cx, cy, w, h):
    """把源相机的真值深度重投影成**整流相机**下的深度图（标签要用）。"""
    ys, xs = np.nonzero(np.isfinite(depth) & (depth > 0.3))
    Z = depth[ys, xs]
    ps = np.stack([(xs - cx) / f * Z, (cy - ys) / f * Z, Z], 1)      # 源相机系
    # 🔴 **矩阵顺序：`ps @ M_s.T @ M_c`，不是 `ps @ M_c @ M_s.T`。**
    #
    # 推导（ps 是 N×3 的**行**向量）：
    #   世界位移 = M_s·p_s  ⇒  行向量形式 `ps @ M_s.T`
    #   整流相机系 = M_cᵀ·(世界位移)  ⇒  行向量形式 `(ps @ M_s.T) @ M_c`
    # 第一版写成 `ps @ M_c @ M_s.T` —— 那是 M_c·M_sᵀ·p_s，两个旋转**次序反了**。
    # 转角小（<6°）时两者数值接近，所以首帧对看着"还行"；转角一大就彻底错
    # （实测 #1→#3 的标签自洽误差 327.9 cm）。这种 bug 不会报错，只会静默地
    # 把标签（也就是训练目标和评估基准）全带偏。
    pc = ps @ M_s.T @ M_c
    ok = pc[:, 2] > 0.3
    pc, xs2, ys2 = pc[ok], xs[ok], ys[ok]
    u = np.rint(cx + f * pc[:, 0] / pc[:, 2]).astype(int)
    v = np.rint(cy - f * pc[:, 1] / pc[:, 2]).astype(int)
    ok2 = (u >= 0) & (u < w) & (v >= 0) & (v < h)
    out = np.full((h, w), np.nan, np.float32)
    u, v, zz = u[ok2], v[ok2], pc[ok2, 2]
    # z-buffer：同一个整流像素取最近的
    order = np.argsort(-zz)
    out[v[order], u[order]] = zz[order]
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", default=r"D:\Datasets\zipdepth\stereo_head.pt")
    ap.add_argument("--scene", default=None, help="不给就 8 个场景轮着测")
    ap.add_argument("--steps", default="2,3", help="帧间隔（基线越大越准、转角越大重叠越少）")
    ap.add_argument("--n", type=int, default=12)
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--max-rot", type=float, default=20.0)
    ap.add_argument("--min-conf", type=float, default=1.01,
                    help="置信度门限；>1 = 不筛（默认行为不变）。给值后同时报筛后的误差与有效率")
    a = ap.parse_args()

    import cv2
    import onnxruntime as ort
    import torch

    ck = torch.load(a.ckpt, map_location="cpu", weights_only=False)
    S, dmax = ck["size"], ck["dmax"]
    net = build_from_ckpt(ck)
    net.load_state_dict(ck["state"])
    net.eval()
    dev = "cuda" if torch.cuda.is_available() else "cpu"
    net.to(dev)

    so = ort.SessionOptions()
    so.intra_op_num_threads = a.threads
    sess = ort.InferenceSession(MODEL, so, providers=["CPUExecutionProvider"])
    iname = sess.get_inputs()[0].name
    tap = [o.name for o in sess.get_outputs() if o.name != "predicted_depth"][0]

    def feats(rgb):
        x = cv2.resize(rgb, (S, S), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
        x = np.transpose(x, (2, 0, 1))[None]
        return sess.run([tap], {iname: x})[0]

    scenes = [a.scene] if a.scene else sorted(d for d in os.listdir(DATA) if os.path.isdir(os.path.join(DATA, d)))
    steps = [int(x) for x in a.steps.split(",")]
    print(f"head dmax={dmax} size={S} 设备 {dev}  场景 {len(scenes)}  间隔 {steps}\n")
    print("  场景      间隔  基线    转角   整流有效  视差误差   深度误差中位  P90     深度有效")
    rows = []
    for sc in scenes:
        scdir = os.path.join(DATA, sc)
        meta = json.load(open(os.path.join(scdir, "meta.json"), encoding="utf-8"))
        fr = meta["frames"]
        for step in steps:
            for i in range(0, len(fr) - step, max(1, (len(fr) - step) // max(1, a.n // len(scenes)))):
                fA, fB = fr[i], fr[i + step]
                rgbA, rgbB = read_rgb(scdir, fA["id"]), read_rgb(scdir, fB["id"])
                if rgbA is None or rgbB is None:
                    continue
                rgbA, rgbB = half_rgb(rgbA), half_rgb(rgbB)
                dA = half_depth(read_depth(scdir, fA["id"]).reshape(meta["h"], meta["w"]))
                h, w = dA.shape
                f_ = meta["f"] / 2.0
                cx, cy = w / 2 - 0.5, h / 2 - 0.5
                K = K_of(f_, cx, cy)

                M_A, M_B = M_of(fA), M_of(fB)
                M_c, b = plan_rectify(M_A, M_B, fA["pos"], fB["pos"])
                # 谁是左相机：基线沿标准 x 轴为正
                dC = np.asarray(fB["pos"], float) - np.asarray(fA["pos"], float)
                if float(np.dot(dC, M_c[:, 0])) < 0:
                    fA, fB = fB, fA
                    rgbA, rgbB = rgbB, rgbA
                    dA = half_depth(read_depth(scdir, fA["id"]).reshape(meta["h"], meta["w"]))
                    M_A, M_B = M_B, M_A

                H_L = K @ M_c.T @ M_A @ np.linalg.inv(K)
                H_R = K @ M_c.T @ M_B @ np.linalg.inv(K)
                L, vL = warp(rgbA, H_L, w, h)
                R, vR = warp(rgbB, H_R, w, h)
                valid = vL & vR
                # 腐蚀一圈（重采样会带进边界混色）
                valid = cv2.erode(valid.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)
                if valid.mean() < 0.05:
                    continue

                # 标签：真值深度在整流相机下的深度图
                dRect = rectify_depth(dA, M_A, M_c, f_, cx, cy, w, h)
                gt_disp = f_ * b / dRect                 # 整流后视差严格沿 x

                with torch.no_grad():
                    FL = torch.from_numpy(feats(L)).to(dev)
                    FR = torch.from_numpy(feats(R)).to(dev)
                    dq, cq = net(FL, FR, return_conf=True)
                    dq = dq[0, 0].float().cpu().numpy()    # (S/4,S/4)
                    cq = cq[0, 0].float().cpu().numpy()

                q = S // 4
                sc_f = (S / w) / 4.0
                gt = cv2.resize(np.nan_to_num(gt_disp, nan=0.0), (q, q), interpolation=cv2.INTER_NEAREST) * sc_f
                mk = cv2.resize((valid & np.isfinite(gt_disp)).astype(np.float32), (q, q),
                                interpolation=cv2.INTER_NEAREST)
                ok = (mk > 0) & (gt > 0) & (gt < dmax)
                if ok.sum() < 300:
                    continue

                # 置信度门限：只保留网络自己"敢说话"的像素（>1 = 不筛，行为同改动前）
                gate = ok if a.min_conf > 1.0 else (ok & (cq > a.min_conf))
                if gate.sum() < 100:
                    continue
                e_disp = np.abs(dq - gt)[gate] / sc_f
                pred600 = np.maximum(dq, 1e-3) / sc_f
                gt600 = gt / sc_f
                eZ = np.abs(f_ * b / pred600 - f_ * b / gt600)[gate]
                # 转角
                cosr = float(np.clip(np.dot(M_A[:, 2], M_B[:, 2]), -1, 1))
                rot = math.degrees(math.acos(cosr))
                # 🔴 转角超范围的直接跳过：转角 31° 时整流有效只剩 39%、深度有效 6%，
                #    拿它算统计会把结论带偏（那不是网络的错，是这对帧本来就不能用）。
                if rot > a.max_rot:
                    continue
                rows.append((sc, step, b, rot, float(valid.mean()), float(np.median(e_disp)),
                             float(np.median(eZ)), float(np.percentile(eZ, 90)),
                             float(ok.mean()), float(np.percentile(e_disp, 90)),
                             float(gate.sum() / max(1, ok.sum())),
                             float(gate.sum() / max(1, (mk > 0).sum()))))
                print(f"  {sc:9s} {step:3d}  {b:.2f}m  {rot:5.1f}°  {valid.mean() * 100:6.1f}%   "
                      f"{np.median(e_disp):7.2f}px  {np.median(eZ) * 100:8.1f}cm  "
                      f"{np.percentile(eZ, 90) * 100:7.1f}cm  {ok.mean() * 100:5.0f}%  "
                      f"P90 {np.percentile(e_disp, 90):6.2f}px  "
                      f"保留 {gate.sum() / max(1, ok.sum()) * 100:4.0f}%  "
                      f"覆盖 {gate.sum() / max(1, (mk > 0).sum()) * 100:4.0f}%")
                if len(rows) >= a.n * len(steps):
                    break
            if len(rows) >= a.n * len(steps):
                break

    if rows:
        r = np.array([x[2:] for x in rows], dtype=float)
        print(f"\n汇总（{len(rows)} 对，置信度门限 "
              f"{'关' if a.min_conf > 1.0 else '%.2f' % a.min_conf}）：")
        print(f"  基线中位 {np.median(r[:, 0]):.2f} m   转角中位 {np.median(r[:, 1]):.1f}°   "
              f"整流有效中位 {np.median(r[:, 2]) * 100:.0f}%")
        print(f"  视差误差中位 {np.median(r[:, 3]):.2f} px   P90 {np.median(r[:, 7]):.2f} px")
        print(f"  深度误差中位 {np.median(r[:, 4]) * 100:.1f} cm   P90 {np.median(r[:, 5]) * 100:.1f} cm")
        print(f"  有效率：门限后/标签有效 {np.median(r[:, 8]) * 100:.0f}%   "
              f"门限后/整流有效 {np.median(r[:, 9]) * 100:.0f}%")
        print("\n判据：")
        print("  · 真实数据 SGM 只有 2% 有效率 —— 若这里深度有效 >30%，神经网络的优势就成立了")
        print("  · 深度误差 <6 cm 才够喂 5 cm 体素的 TSDF")
    else:
        print("没有一对可用（整流有效率都 <5%）")


if __name__ == "__main__":
    main()
