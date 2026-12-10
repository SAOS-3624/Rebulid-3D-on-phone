#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
sgbm_tune.py — **系统扫描 SGBM 参数**，在"视差/深度误差不坏超过 30%"的前提下把有效率拉上去。

## 🔴 评估几何和主流程一致：整流到**大画布**，再把深度**回投到原帧**

本项目的相机是**前向运动**（基线 93% 沿光轴），标准整流（x = 基线方向）必须把图像
转 70~99°。原来的 600×340 画布只能装下整流后内容的一半（`vL` 只有 44%），
所以「有效率低」的大头根本不是 SGBM 参数，而是**画布把一半像素转出去了**。

所以这里评估的是新几何：
  1. 源内参固定（600×340, f=300, cx=299.5, cy=169.5）
  2. 整流到 `--canvas` 指定的大画布（主点 = 画布中心）
  3. SGBM 出视差 → `Z_r = f·b/d`
  4. **回投到 A 的原帧**：`Z_A(p) = Z_r(H_A(p)) / z'(p)`，`H_A` 是 A 像素→整流像素的单应
     （纯旋转，与深度无关），`z' = (M_cᵀ·M_A·r_A).z`
  5. 用**原帧真值深度**算有效率与误差 —— 这正是喂给 TSDF 的东西

往返几何已验证：真值深度整流→回投，误差中位 0.00 cm / P90 0.10 cm。

## 扫描维度

  blockSize ∈ {3,5,7,9,11}      块越小越细、噪点越多；越大越平滑、边缘越糊
  uniquenessRatio ∈ {-1,0,5,10,15}
  P1/P2 倍数                     都按 3·blockSize² 归一
  disp12MaxDiff ∈ {-1,1,2,3}    左右一致性；-1 = 关掉（有效率暴涨但错误视差也多）
  speckleWindowSize/Range        去掉小连通斑块
  mode ∈ {SGBM, SGBM_3WAY, HH}
  预处理 pre ∈ {none, clahe, match}   🔴 两帧亮度差很大（office0 灰度均值 17 vs 29），
                                       不做亮度对齐，BT 代价在暗处直接失配

## 用法

  python tools/sgbm_tune.py --scene office0 --pairs 10                 # 基线 + 粗扫
  python tools/sgbm_tune.py --scene office0 --pairs 10 --stage mode    # 只扫 mode
  python tools/sgbm_tune.py --scene office0 --pairs 10 --spec 'bs=5,7;uniq=0,5;pre=clahe'

## 🔴 `--geom export`：在**导出脚本实际用的几何**上扫，并且直接评估**融合后**的指标

`canvas` 几何（上面那套）整流到大画布再回投原帧，和 `stereo_fuse_export.py`
用的 600×340 同内参整流**不是一回事**，参数不能直接搬过去。所以真正要选参数
时用 `--geom export`：

  · 几何 = `stereo_fuse_export.one_pair` 逐行一致（`warp`/`rectify_depth`/`dcap`）
  · 网络输出（视差 + 置信度）**只算一次并缓存**，扫 SGBM 参数时复用
  · 于是每组参数都能算出**融合后**的有效率 / 视差误差 / 深度误差 —— 那才是判据
    （SGBM 有效率涨了但把错视差放进来，融合反而更差）

  python tools/sgbm_tune.py --geom export --scene office0 --pairs 16 --stage coarse

## 🔴🔴 `--geom back`：**最终采用的几何**（大画布 + 回投原帧 + 双搭档中值）

实测结论（office0，间隔 2）：

| 几何 | 有效率 | 深度中位 | P90 |
|---|---|---|---|
| export（600×340 整流相机） | 38% | 3.5 cm | 20.1 cm |
| back（大画布回投，单搭档） | 53% | 2.3 cm | 17.1 cm |
| **back + 双搭档中值** | **67%** | **2.26 cm** | **16.9 cm** |

三条原因：
  1. 600×340 画布装不下整流后的内容（整流重叠只 40%）⇒ 有效率被**几何**卡死，
     跟 SGBM 参数无关（`--geom export` 扫 54 组，融合有效率全卡在 38.4%）。
  2. 回投到原帧后深度回到 600×340、**位姿直接用原帧的**（不再需要 `ypr_of_basis`）。
  3. 回投后两个搭档（`i±step`）的深度在同一像素系下 ⇒ 可以取**中值**，
     既涨有效率又降 P90（单搭档 P90 17.1 → 中值 16.9，有效率 53 → 67）。

🔴 **大画布下网络是负收益**：纯 SGBM 55.2% / P90 16.7cm，开网络（门限 0.6）
    只涨到 58.1% 却把 P90 拉到 34.4cm。`--no-net` 是当前最优。

  python tools/sgbm_tune.py --geom back --scene office0 --pairs 16 --stage bcoarse
"""
import argparse
import json
import math
import os
import sys
import time

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from zipdepth_stereo_train import DATA, read_rgb, read_depth, half_rgb, half_depth  # noqa: E402
from zipdepth_stereo_real import M_of, K_of, plan_rectify  # noqa: E402


# ───────────────────────── 几何（新几何，导出脚本也用这一套）─────────────────────────
def rectify_depth_to(depth, Ms, Mc, f, cxs, cys, cxt, cyt, W, H):
    """源相机深度 → **任意画布**的整流相机深度图（z-buffer 前向抛雪球）。

    🔴 `zipdepth_stereo_real.rectify_depth` 的源/目标内参是**同一组**，只能用于
    "整流前后画布一样大"的情况。这里源内参固定、目标画布可变，必须分开传。
    """
    ys, xs = np.nonzero(np.isfinite(depth) & (depth > 0.3))
    Z = depth[ys, xs]
    ps = np.stack([(xs - cxs) / f * Z, (cys - ys) / f * Z, Z], 1)
    pc = ps @ Ms.T @ Mc
    ok = pc[:, 2] > 0.3
    pc = pc[ok]
    u = np.rint(cxt + f * pc[:, 0] / pc[:, 2]).astype(int)
    v = np.rint(cyt - f * pc[:, 1] / pc[:, 2]).astype(int)
    ok2 = (u >= 0) & (u < W) & (v >= 0) & (v < H)
    out = np.full((H, W), np.nan, np.float32)
    u, v, zz = u[ok2], v[ok2], pc[ok2, 2]
    o = np.argsort(-zz)
    out[v[o], u[o]] = zz[o]
    return out


def warp_to(img, Hm, W, H):
    """按单应把源图重采样到画布，返回 (图, 有效掩膜)。`Hm`: 源像素 → 画布像素。"""
    import cv2
    Hinv = np.linalg.inv(Hm)
    ys, xs = np.mgrid[0:H, 0:W]
    p = np.stack([xs.ravel(), ys.ravel(), np.ones(xs.size)], 0).astype(np.float64)
    q = Hinv @ p
    mx = (q[0] / q[2]).reshape(H, W).astype(np.float32)
    my = (q[1] / q[2]).reshape(H, W).astype(np.float32)
    h0, w0 = img.shape[:2]
    out = cv2.remap(img, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
    valid = (mx >= 1) & (mx <= w0 - 2) & (my >= 1) & (my <= h0 - 2) & (q[2] > 0).reshape(H, W)
    return out, valid


def back_to_src(Zr, HA, Ms, Mc, f, cxs, cys, w0, h0):
    """整流画布深度 → **源相机原帧**深度。

    `HA` = K_t·M_cᵀ·M_A·K_s⁻¹（A 像素 → 整流像素，纯旋转，与深度无关）。
    `Z_A(p) = Z_r(HA(p)) / z'(p)`，`z' = (M_cᵀ·M_A·r_A).z`。
    最近邻采样：实测双线性会在深度断层处把 0/邻居混进来（误差中位 10~90 cm）。
    """
    import cv2
    ZrA = cv2.warpPerspective(np.nan_to_num(Zr, nan=0.0), HA, (w0, h0),
                              flags=cv2.INTER_NEAREST | cv2.WARP_INVERSE_MAP)
    mA = cv2.warpPerspective(np.isfinite(Zr).astype(np.float32), HA, (w0, h0),
                             flags=cv2.INTER_NEAREST | cv2.WARP_INVERSE_MAP) > 0.5
    ys, xs = np.mgrid[0:h0, 0:w0]
    rA = np.stack([(xs - cxs) / f, (cys - ys) / f, np.ones_like(xs)], -1)
    zp = (rA @ Ms.T @ Mc)[..., 2]
    ZA = np.where((zp > 1e-6) & mA, ZrA / np.maximum(zp, 1e-6), np.nan)
    return ZA.astype(np.float32)


# ───────────────────────── 预处理 ─────────────────────────
def prep_gray(gL, gR, pre):
    """SGBM 前的灰度预处理。返回 (gL, gR)。"""
    import cv2
    if pre == "none":
        return gL, gR
    c = cv2.createCLAHE(clipLimit=3.0, tileGridSize=(8, 8))
    if pre == "clahe":
        return c.apply(gL), c.apply(gR)
    if pre == "match":
        # 🔴 右图对齐到左图的均值/方差：两帧亮度差 17 vs 29 时 BT 代价会整片失配
        a, b = c.apply(gL).astype(np.float32), c.apply(gR).astype(np.float32)
        ma, mb, sa, sb = a.mean(), b.mean(), a.std() + 1e-6, b.std() + 1e-6
        return a.astype(np.uint8), np.clip((b - mb) * (sa / sb) + ma, 0, 255).astype(np.uint8)
    raise ValueError(pre)


# ───────────────────────── SGBM ─────────────────────────
_MODES = {}


def _mode(name):
    import cv2
    if name not in _MODES:
        _MODES[name] = {"sgbm": cv2.STEREO_SGBM_MODE_SGBM,
                        "3way": cv2.STEREO_SGBM_MODE_SGBM_3WAY,
                        "hh": cv2.STEREO_SGBM_MODE_HH}[name]
    return _MODES[name]


def make_sgbm(p, num):
    import cv2
    bs = p["bs"]
    return cv2.StereoSGBM_create(
        minDisparity=0, numDisparities=num, blockSize=bs,
        P1=int(p["p1"] * 3 * bs * bs), P2=int(p["p2"] * 3 * bs * bs),
        disp12MaxDiff=p["d12"], uniquenessRatio=p["uniq"],
        speckleWindowSize=p["sws"], speckleRange=p["sr"], mode=_mode(p["mode"]))


def sgbm_run(gL, gR, dmax, p):
    num = max(16, (int(dmax) // 16) * 16)      # 🔴 numDisparities 必须是 16 的倍数
    return make_sgbm(p, num).compute(gL, gR).astype(np.float32) / 16.0, num


BASE = dict(bs=7, uniq=10, p1=8, p2=32, d12=1, sws=100, sr=2, mode="3way", pre="none")


# ───────────────────────── 样本对 ─────────────────────────
def prep_pair(scdir, meta, fA, fB, max_rot, W, H):
    """整流到大画布 + 原帧真值深度。返回 dict 或 None。"""
    import cv2
    rgbA, rgbB = half_rgb(read_rgb(scdir, fA["id"])), half_rgb(read_rgb(scdir, fB["id"]))
    h0, w0 = rgbA.shape[:2]
    f_ = meta["f"] / 2.0
    cxs, cys = w0 / 2 - 0.5, h0 / 2 - 0.5
    cxt, cyt = W / 2 - 0.5, H / 2 - 0.5
    Ks, Kt = K_of(f_, cxs, cys), K_of(f_, cxt, cyt)
    M_A, M_B = M_of(fA), M_of(fB)
    rot = math.degrees(math.acos(float(np.clip(np.dot(M_A[:, 2], M_B[:, 2]), -1, 1))))
    if rot > max_rot:
        return None
    M_c, b = plan_rectify(M_A, M_B, fA["pos"], fB["pos"])
    HL, HR = Kt @ M_c.T @ M_A @ np.linalg.inv(Ks), Kt @ M_c.T @ M_B @ np.linalg.inv(Ks)
    L, vL = warp_to(rgbA, HL, W, H)
    R, vR = warp_to(rgbB, HR, W, H)
    valid = cv2.erode((vL & vR).astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)
    if valid.mean() < 0.02:
        return None
    dA = half_depth(read_depth(scdir, fA["id"]).reshape(meta["h"], meta["w"]))
    gt_r = rectify_depth_to(dA, M_A, M_c, f_, cxs, cys, cxt, cyt, W, H)
    return dict(gL=cv2.cvtColor(L, cv2.COLOR_RGB2GRAY), gR=cv2.cvtColor(R, cv2.COLOR_RGB2GRAY),
                valid=valid, gt_r=gt_r, dA=dA, b=b, rot=rot, id=fA["id"], f=f_,
                cxs=cxs, cys=cys, w0=w0, h0=h0, HA=Kt @ M_c.T @ M_A @ np.linalg.inv(Ks),
                M_A=M_A, M_c=M_c, dcap=min(256, f_ * b / 0.35))


def load_pairs(scene, n, step, max_rot, W, H):
    scdir = os.path.join(DATA, scene)
    meta = json.load(open(os.path.join(scdir, "meta.json"), encoding="utf-8"))
    fr = meta["frames"]
    pairs, stride = [], max(1, (len(fr) - step) // max(1, n))
    for i in range(0, len(fr) - step, stride):
        r = prep_pair(scdir, meta, fr[i], fr[i + step], max_rot, W, H)
        if r is not None:
            pairs.append(r)
        if len(pairs) >= n:
            break
    return pairs


# ───────────────────────── 评估 ─────────────────────────
def eval_params(pairs, p, want_canvas_stats=False):
    """返回 (原帧有效率, 深度误差中位cm, P90cm, 视差误差中位px, 视差P90, >5cm占比, 画布内有效率)。"""
    val, med, p90, dmed, dp90, bad, cval = [], [], [], [], [], [], []
    for pr in pairs:
        gL, gR = prep_gray(pr["gL"], pr["gR"], p["pre"])
        sd, num = sgbm_run(gL, gR, pr["dcap"], p)
        ok = (sd > 0.5) & (sd < num) & pr["valid"]
        Zr = np.where(ok, pr["f"] * pr["b"] / np.maximum(sd, 1e-3), np.nan).astype(np.float32)
        Zr = np.where((Zr > 0.3) & (Zr < 16), Zr, np.nan)
        ZA = back_to_src(Zr, pr["HA"], pr["M_A"], pr["M_c"], pr["f"], pr["cxs"], pr["cys"],
                         pr["w0"], pr["h0"])
        m = np.isfinite(ZA) & np.isfinite(pr["dA"])
        val.append(float(np.isfinite(ZA).mean()))
        cval.append(float(np.isfinite(Zr).mean()))
        if m.sum() < 200:
            continue
        e = np.abs(ZA[m] - pr["dA"][m])
        med.append(float(np.median(e)) * 100)
        p90.append(float(np.percentile(e, 90)) * 100)
        bad.append(float((e > 0.05).mean()))
        gt_ok = pr["valid"] & np.isfinite(pr["gt_r"]) & (pr["gt_r"] > 0)
        mm = ok & gt_ok
        if mm.sum() > 200:
            ed = np.abs(sd[mm] - pr["f"] * pr["b"] / pr["gt_r"][mm])
            dmed.append(float(np.median(ed)))
            dp90.append(float(np.percentile(ed, 90)))
    if not med:
        return None
    return (float(np.median(val)), float(np.median(med)), float(np.median(p90)),
            float(np.median(dmed)) if dmed else float("nan"),
            float(np.median(dp90)) if dp90 else float("nan"),
            float(np.median(bad)), float(np.median(cval)))


def _grid(dims):
    g = [dict(BASE)]
    for k, vals in dims.items():
        g = [dict(x, **{k: v}) for x in g for v in vals]
    return g


GRIDS = {
    "coarse": lambda: _grid({"bs": (5, 7, 9), "uniq": (0, 5, 10), "d12": (1, 3),
                             "pre": ("none", "clahe", "match")}),
    "mode": lambda: _grid({"mode": ("sgbm", "3way", "hh"), "bs": (5, 7),
                           "pre": ("none", "match")}),
    "fine": lambda: _grid({"bs": (3, 5, 7, 9, 11), "uniq": (-1, 0, 5, 10),
                           "p1p2": ((8, 32), (4, 16), (16, 64)), "d12": (-1, 1, 2, 3)}),
    "speckle": lambda: _grid({"sws": (0, 50, 100, 200), "sr": (1, 2, 3), "bs": (5, 7)}),
}


def grid_custom(spec, base=None):
    dims = {}
    for part in spec.split(";"):
        if not part.strip():
            continue
        k, v = part.split("=")
        vals = [x.strip() for x in v.split(",")]
        dims[k.strip()] = [int(x) if x.lstrip("-").isdigit() else x for x in vals]
    g = [dict(base or BASE)]
    for k, vals in dims.items():
        g = [dict(x, **{k: v}) for x in g for v in vals]
    return g


# ═══════════════════════ --geom export：在导出脚本的几何上扫 ═══════════════════════
# 几何与 `stereo_fuse_export.one_pair` 逐行一致；网络输出缓存一次、扫参时复用，
# 于是每组参数都能算出**融合后**的指标（这才是判据）。
E_BASE = dict(bs=7, uniq=10, p1=8, p2=32, d12=1, sws=100, sr=2, mode="3way", pre="none")


def _e_grid(dims):
    g = [dict(E_BASE)]
    for k, vals in dims.items():
        g = [dict(x, **{k: v}) for x in g for v in vals]
    return g


E_GRIDS = {
    # 第一轮：找方向（哪个维度把有效率拉上去、误差没跟着爆）
    "ecoarse": lambda: _e_grid({"bs": (5, 7, 9), "uniq": (0, 5, 10), "d12": (1, 3),
                                "pre": ("none", "clahe", "match")}),
    # 第二轮：围绕第一轮的最优做细化
    "efine": lambda: _e_grid({"bs": (3, 5, 7, 9, 11), "uniq": (-1, 0, 5, 10, 15),
                              "d12": (-1, 1, 2, 3), "sws": (0, 50, 100, 200), "sr": (1, 2, 3)}),
    "emode": lambda: _e_grid({"mode": ("sgbm", "3way", "hh"), "bs": (5, 7, 9),
                              "pre": ("none", "match")}),
    "ep12": lambda: _e_grid({"p1p2": ((8, 32), (4, 16), (16, 64), (8, 64), (2, 8)),
                             "bs": (5, 7), "uniq": (0, 5)}),
    "especkle": lambda: _e_grid({"sws": (0, 25, 50, 100, 200), "sr": (1, 2, 3, 4), "bs": (5, 7)}),
    "ebase": lambda: [dict(E_BASE)],
}


def _expand(p):
    """`p1p2` 是元组维度 —— 展开成 p1/p2 两个标量键。"""
    q = dict(p)
    if "p1p2" in q:
        q["p1"], q["p2"] = q.pop("p1p2")
    return q


def load_pairs_export(scene, n, step, max_rot, ckpt, threads, min_conf, frames=100):
    """按 `stereo_fuse_export.one_pair` 的几何准备帧对，并**预先算好网络输出**。"""
    import cv2
    import torch
    from stereo_fuse_export import Ctx
    from zipdepth_stereo_real import warp, rectify_depth

    scdir = os.path.join(DATA, scene)
    meta = json.load(open(os.path.join(scdir, "meta.json"), encoding="utf-8"))
    fr = meta["frames"][:frames]
    ctx = Ctx(ckpt, meta, threads, min_conf)
    pairs, stride = [], max(1, (len(fr) - step) // max(1, n))
    for i in range(0, len(fr) - step, stride):
        fA, fB = fr[i], fr[i + step]
        rgbA, rgbB = half_rgb(read_rgb(scdir, fA["id"])), half_rgb(read_rgb(scdir, fB["id"]))
        h, w = rgbA.shape[:2]
        f_ = meta["f"] / 2.0
        cx, cy = w / 2 - 0.5, h / 2 - 0.5
        K = K_of(f_, cx, cy)
        M_A, M_B = M_of(fA), M_of(fB)
        rot = math.degrees(math.acos(float(np.clip(np.dot(M_A[:, 2], M_B[:, 2]), -1, 1))))
        if rot > max_rot:
            continue
        M_c, b = plan_rectify(M_A, M_B, fA["pos"], fB["pos"])
        dC = np.asarray(fB["pos"], float) - np.asarray(fA["pos"], float)
        if float(np.dot(dC, M_c[:, 0])) < 0:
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
            continue
        dRect = rectify_depth(dA, M_A, M_c, f_, cx, cy, w, h)
        gt_disp = f_ * b / dRect
        with torch.no_grad():
            FL = torch.from_numpy(ctx.feats(L)[None]).to(ctx.dev)
            FR = torch.from_numpy(ctx.feats(R)[None]).to(ctx.dev)
            nd_q, cf_q = ctx.net(FL, FR, return_conf=True)
            nd_q = nd_q[0, 0].float().cpu().numpy()
            cf_q = cf_q[0, 0].float().cpu().numpy()
        sc_f = (ctx.S / w) / 4.0
        nd = cv2.resize(nd_q / sc_f, (w, h), interpolation=cv2.INTER_LINEAR)
        cf = cv2.resize(cf_q, (w, h), interpolation=cv2.INTER_LINEAR)
        pairs.append(dict(gL=cv2.cvtColor(L, cv2.COLOR_RGB2GRAY),
                          gR=cv2.cvtColor(R, cv2.COLOR_RGB2GRAY),
                          valid=valid, gt=gt_disp, nd=nd, cf=cf, min_conf=min_conf,
                          b=b, rot=rot, f=f_, dcap=min(256, f_ * b / 0.35), id=fA["id"]))
        if len(pairs) >= n:
            break
    return pairs


def eval_export(pairs, p):
    """返回融合后的指标 dict（有效率/视差误差/深度误差），与导出脚本口径一致。

    融合规则照搬 `one_pair`：SGBM 有效处用 SGBM，否则用网络（过置信度门限）。
    有效率分母是**整幅图**（`ok.mean()`），不是 valid —— 和导出脚本一样。
    """
    import cv2
    rows = []
    for pr in pairs:
        gL, gR = prep_gray(pr["gL"], pr["gR"], p["pre"])
        sd, num = sgbm_run(gL, gR, pr["dcap"], p)
        valid, dcap = pr["valid"], pr["dcap"]
        sg_ok = (sd > 0.5) & (sd < num) & valid
        nt_ok = valid & (pr["nd"] > 0.5) & (pr["nd"] < dcap) & (pr["cf"] > pr["min_conf"])
        fused = np.where(sg_ok, sd, np.where(nt_ok, pr["nd"], np.nan))
        ok = np.isfinite(fused)
        if ok.mean() < 0.05:
            continue
        gt = pr["gt"]
        gt_ok = ok & np.isfinite(gt) & (gt > 0) & (gt < dcap)
        r = dict(sg=float(sg_ok.mean()), nt=float(nt_ok.mean()), fu=float(ok.mean()),
                 valid=float(valid.mean()))
        if gt_ok.sum() > 200:
            e = np.abs(fused[gt_ok] - gt[gt_ok])
            r["dmed"] = float(np.median(e))
            r["dp90"] = float(np.percentile(e, 90))
            # 深度误差（喂 TSDF 的东西）—— 视差误差小不代表深度误差小（近处 1px 很贵）
            Zp = pr["f"] * pr["b"] / np.maximum(fused[gt_ok], 1e-3)
            Zg = pr["f"] * pr["b"] / gt[gt_ok]
            ez = np.abs(Zp - Zg)
            r["zmed"] = float(np.median(ez)) * 100
            r["zp90"] = float(np.percentile(ez, 90)) * 100
            r["bad5"] = float((ez > 0.05).mean())
        gs = sg_ok & np.isfinite(gt) & (gt > 0) & (gt < dcap)
        if gs.sum() > 200:
            es = np.abs(sd[gs] - gt[gs])
            r["sg_dmed"] = float(np.median(es))
            r["sg_dp90"] = float(np.percentile(es, 90))
        rows.append(r)
    if not rows:
        return None

    def med(k):
        v = [x[k] for x in rows if k in x]
        return float(np.median(v)) if v else float("nan")

    return {k: med(k) for k in ("sg", "nt", "fu", "valid", "dmed", "dp90", "zmed", "zp90",
                                "bad5", "sg_dmed", "sg_dp90")}


def _fmt_export(r, p):
    return (f"  SGBM {r['sg'] * 100:5.1f}%  融合 {r['fu'] * 100:5.1f}%  | 视差 中位 {r['dmed']:.2f} "
            f"P90 {r['dp90']:.2f} | 深度 中位 {r['zmed']:.2f}cm P90 {r['zp90']:.1f}cm "
            f">5cm {r['bad5'] * 100:.1f}% | bs{p['bs']} uniq{p['uniq']} p1{p['p1']} p2{p['p2']} "
            f"d12{p['d12']} sws{p['sws']} sr{p['sr']} {p['mode']} {p['pre']}")


# ═══════════════════════ --geom back：大画布 + 回投原帧 + 双搭档中值 ═══════════════════════
B_BASE = dict(bs=5, uniq=0, p1=8, p2=32, d12=3, sws=100, sr=2, mode="3way", pre="clahe")


def _b_grid(dims):
    g = [dict(B_BASE)]
    for k, vals in dims.items():
        g = [dict(x, **{k: v}) for x in g for v in vals]
    return g


B_GRIDS = {
    "bbase": lambda: [dict(B_BASE)],
    # 逐维扫：看谁涨有效率、谁坏误差
    "bcoarse": lambda: _b_grid({"bs": (3, 5, 7, 9), "uniq": (-1, 0, 5, 10),
                                "d12": (-1, 1, 2, 3, 5), "pre": ("none", "clahe", "match")}),
    "bfine": lambda: _b_grid({"bs": (3, 5, 7), "uniq": (-1, 0, 5), "d12": (1, 2, 3, 5),
                              "sws": (0, 50, 100, 200), "sr": (1, 2, 3)}),
    "bmode": lambda: _b_grid({"mode": ("sgbm", "3way", "hh"), "bs": (3, 5, 7),
                              "pre": ("clahe", "match")}),
    "bp12": lambda: _b_grid({"p1p2": ((8, 32), (4, 16), (16, 64), (8, 64), (2, 8), (8, 16)),
                             "bs": (3, 5), "d12": (2, 3)}),
    "bspeckle": lambda: _b_grid({"sws": (0, 25, 50, 100, 200), "sr": (1, 2, 3, 4), "bs": (3, 5)}),
}


def load_frames_back(scene, n, step, max_rot, W, H, frames=100):
    """按**帧**（不是帧对）准备：每帧收集 `i±step` 两个搭档的整流结果。

    回投到原帧后，两个搭档的深度在同一像素系下，可以取中值 —— 这是 `--geom back`
    相对 `--geom export` 的核心增量（有效率 53% → 67%）。
    """
    import cv2
    scdir = os.path.join(DATA, scene)
    meta = json.load(open(os.path.join(scdir, "meta.json"), encoding="utf-8"))
    fr = meta["frames"][:frames]
    out, stride = [], max(1, len(fr) // max(1, n))
    for i in range(0, len(fr), stride):
        fA0 = fr[i]
        rgbA = half_rgb(read_rgb(scdir, fA0["id"]))
        h0, w0 = rgbA.shape[:2]
        f_ = meta["f"] / 2.0
        cxs, cys = w0 / 2 - 0.5, h0 / 2 - 0.5
        cxt, cyt = W / 2 - 0.5, H / 2 - 0.5
        Ks, Kt = K_of(f_, cxs, cys), K_of(f_, cxt, cyt)
        dA = half_depth(read_depth(scdir, fA0["id"]).reshape(meta["h"], meta["w"]))
        partners = []
        for pj in (i + step, i - step):
            if pj < 0 or pj >= len(fr):
                continue
            fB = fr[pj]
            M_A, M_B = M_of(fA0), M_of(fB)
            rot = math.degrees(math.acos(float(np.clip(np.dot(M_A[:, 2], M_B[:, 2]), -1, 1))))
            if rot > max_rot:
                continue
            M_c, b = plan_rectify(M_A, M_B, fA0["pos"], fB["pos"])
            # 🔴 搭档在左边 ⇒ 本帧是"右相机"。这里**不换** A/B（深度要归属 fA0 的原帧），
            #    而是记下 `swap`，SGBM 时把左右图对调 —— 深度归属的那台始终当左。
            dC = np.asarray(fB["pos"], float) - np.asarray(fA0["pos"], float)
            swap = float(np.dot(dC, M_c[:, 0])) < 0
            HL = Kt @ M_c.T @ M_A @ np.linalg.inv(Ks)
            HR = Kt @ M_c.T @ M_B @ np.linalg.inv(Ks)
            L, vL = warp_to(rgbA, HL, W, H)
            R, vR = warp_to(half_rgb(read_rgb(scdir, fB["id"])), HR, W, H)
            valid = cv2.erode((vL & vR).astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)
            if valid.mean() < 0.02:
                continue
            partners.append(dict(gL=cv2.cvtColor(L, cv2.COLOR_RGB2GRAY),
                                 gR=cv2.cvtColor(R, cv2.COLOR_RGB2GRAY),
                                 valid=valid, HA=HL, M_A=M_A, M_c=M_c, b=b, rot=rot,
                                 swap=swap, f=f_, cxs=cxs, cys=cys, w0=w0, h0=h0,
                                 dcap=min(256, f_ * b / 0.35), pid=fB["id"]))
        if partners:
            out.append(dict(id=fA0["id"], dA=dA, partners=partners))
        if len(out) >= n:
            break
    return out


def _sgbm_ZA(pr, p):
    """一个搭档：整流 SGBM → 深度 → 回投到原帧。返回 (ZA, 画布内 SGBM 占比)。"""
    gL, gR = prep_gray(pr["gL"], pr["gR"], p["pre"])
    if pr["swap"]:
        gL, gR = gR, gL                       # 本帧是右相机 ⇒ 对调，让它当左
    sd, num = sgbm_run(gL, gR, pr["dcap"], p)
    ok = (sd > 0.5) & (sd < num) & pr["valid"]
    Zr = np.where(ok, pr["f"] * pr["b"] / np.maximum(sd, 1e-3), np.nan).astype(np.float32)
    Zr = np.where((Zr > 0.3) & (Zr < 16), Zr, np.nan)
    ZA = back_to_src(Zr, pr["HA"], pr["M_A"], pr["M_c"], pr["f"], pr["cxs"], pr["cys"],
                     pr["w0"], pr["h0"])
    return ZA, float(ok.mean())


def eval_back(frames, p, combine="median"):
    """返回原帧口径的指标 dict。`combine` ∈ {best, union, median}。"""
    rows = []
    for fm in frames:
        zs, sgs = [], []
        for pr in fm["partners"]:
            ZA, s = _sgbm_ZA(pr, p)
            zs.append(ZA)
            sgs.append(s)
        if not zs:
            continue
        if len(zs) == 1 or combine == "best":
            Z = max(zs, key=lambda z: np.isfinite(z).mean())
        elif combine == "union":
            Z = zs[0].copy()
            for z in zs[1:]:
                Z = np.where(np.isfinite(Z), Z, z)
        else:                                              # median（两个搭档时 = 均值）
            with np.errstate(all="ignore"):
                Z = np.nanmedian(np.stack(zs), 0).astype(np.float32)
        dA = fm["dA"]
        m = np.isfinite(Z) & np.isfinite(dA)
        r = dict(val=float(np.isfinite(Z).mean()), sg=float(np.median(sgs)), np_=len(zs))
        if m.sum() > 200:
            e = np.abs(Z[m] - dA[m]) * 100
            r["zmed"] = float(np.median(e))
            r["zp90"] = float(np.percentile(e, 90))
            r["bad5"] = float((e > 5).mean())
            r["bad10"] = float((e > 10).mean())
        rows.append(r)
    if not rows:
        return None

    def med(k):
        v = [x[k] for x in rows if k in x]
        return float(np.median(v)) if v else float("nan")

    return {k: med(k) for k in ("val", "sg", "zmed", "zp90", "bad5", "bad10", "np_")}


def _fmt_back(r, p, combine):
    return (f"  有效 {r['val'] * 100:5.1f}%  | 深度 中位 {r['zmed']:.2f}cm P90 {r['zp90']:5.1f}cm "
            f">5cm {r['bad5'] * 100:4.1f}% >10cm {r['bad10'] * 100:4.1f}% | {combine:6s} "
            f"bs{p['bs']} uniq{p['uniq']} p1{p['p1']} p2{p['p2']} d12{p['d12']} "
            f"sws{p['sws']} sr{p['sr']} {p['mode']} {p['pre']}")


def main_back(a):
    W, H = [int(x) for x in a.canvas.split("x")]
    t0 = time.time()
    frames = load_frames_back(a.scene, a.pairs, a.step, a.max_rot, W, H)
    npart = np.median([len(f["partners"]) for f in frames]) if frames else 0
    print(f"{a.scene}  帧 {len(frames)}  搭档数中位 {npart:.0f}  间隔 {a.step}  "
          f"几何=back(画布 {W}x{H} → 回投原帧)  ({time.time() - t0:.0f}s)")
    if not frames:
        print("没有可用帧")
        return

    for cb in ("best", "union", "median"):
        r = eval_back(frames, B_BASE, cb)
        print(f"基线 {B_BASE}  combine={cb}")
        print(_fmt_back(r, B_BASE, cb))
    if a.stage == "bbase":
        return

    grid = [_expand(x) for x in (grid_custom(a.spec, B_BASE) if a.stage == "custom"
                                 else B_GRIDS[a.stage]())]
    print(f"\n扫描 {len(grid)} 组（stage={a.stage}，combine={a.combine}）…\n")
    rows, t1 = [], time.time()
    for i, p in enumerate(grid):
        try:
            r = eval_back(frames, p, a.combine)
        except Exception as ex:                                   # noqa: BLE001
            print(f"  [{i}] 失败 {p}: {ex}")
            continue
        if r is None:
            continue
        rows.append((r, p))
        if (i + 1) % 10 == 0:
            print(f"  {i + 1}/{len(grid)}  {time.time() - t1:.0f}s")

    base = eval_back(frames, B_BASE, a.combine)
    lim = base["zmed"] * a.tol
    print(f"\n判据：深度中位 ≤ {lim:.2f} cm（基线 {base['zmed']:.2f} × {a.tol}）")
    ok_rows = sorted([x for x in rows if x[0]["zmed"] <= lim], key=lambda x: -x[0]["val"])
    print(f"满足的 {len(ok_rows)}/{len(rows)} 组。按**有效率**排序：")
    for r, p in ok_rows[: a.top]:
        print(_fmt_back(r, p, a.combine))

    print("\n（参考）有效率最高但误差超标的 —— 别选这些：")
    for r, p in sorted(rows, key=lambda x: -x[0]["val"])[:5]:
        if r["zmed"] <= lim:
            continue
        print(_fmt_back(r, p, a.combine))

    if a.json:
        json.dump({"base": base, "rows": [{"stat": r, "params": p} for r, p in rows]},
                  open(a.json, "w", encoding="utf-8"), indent=1)
        print(f"\n→ {a.json}")
    print(f"\n总 {time.time() - t1:.0f}s")


def main_export(a):
    t0 = time.time()
    pairs = load_pairs_export(a.scene, a.pairs, a.step, a.max_rot, a.ckpt, a.threads, a.min_conf)
    print(f"{a.scene}  样本对 {len(pairs)}  间隔 {a.step}  几何=export(600x340 同内参)  "
          f"网络门限 {a.min_conf}  ({time.time() - t0:.0f}s)")
    if not pairs:
        print("没有可用帧对")
        return
    print(f"  基线中位 {np.median([p['b'] for p in pairs]):.3f} m   转角中位 "
          f"{np.median([p['rot'] for p in pairs]):.1f}°   dcap 中位 {np.median([p['dcap'] for p in pairs]):.0f} px   "
          f"整流重叠中位 {np.median([p['valid'].mean() for p in pairs]) * 100:.1f}%")

    base = eval_export(pairs, _expand(E_BASE))
    print(f"\n基线 {E_BASE}")
    print(_fmt_export(base, _expand(E_BASE)))
    if a.stage == "ebase":
        return

    grid = [_expand(x) for x in (grid_custom(a.spec, E_BASE) if a.stage == "custom"
                                 else E_GRIDS[a.stage]())]
    print(f"\n扫描 {len(grid)} 组（stage={a.stage}）…\n")
    rows, t1 = [], time.time()
    for i, p in enumerate(grid):
        try:
            r = eval_export(pairs, p)
        except Exception as ex:                                   # noqa: BLE001
            print(f"  [{i}] 失败 {p}: {ex}")
            continue
        if r is None:
            continue
        rows.append((r, p))
        if (i + 1) % 10 == 0:
            print(f"  {i + 1}/{len(grid)}  {time.time() - t1:.0f}s")

    lim_d = base["dmed"] * a.tol
    lim_z = base["zmed"] * a.tol
    print(f"\n判据：视差中位 ≤ {lim_d:.2f} px 且 深度中位 ≤ {lim_z:.2f} cm（基线 × {a.tol}）")
    ok_rows = sorted([x for x in rows if x[0]["dmed"] <= lim_d and x[0]["zmed"] <= lim_z],
                     key=lambda x: -x[0]["fu"])
    print(f"满足的 {len(ok_rows)}/{len(rows)} 组。按**融合有效率**排序：")
    for r, p in ok_rows[: a.top]:
        print(_fmt_export(r, p))

    print("\n（参考）有效率最高但误差超标的 —— 别选这些：")
    for r, p in sorted(rows, key=lambda x: -x[0]["fu"])[:5]:
        if r["dmed"] <= lim_d and r["zmed"] <= lim_z:
            continue
        print(_fmt_export(r, p))

    if a.json:
        json.dump({"base": base, "rows": [{"stat": r, "params": p} for r, p in rows]},
                  open(a.json, "w", encoding="utf-8"), indent=1)
        print(f"\n→ {a.json}")
    print(f"\n总 {time.time() - t1:.0f}s")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scene", default="office0")
    ap.add_argument("--pairs", type=int, default=10)
    ap.add_argument("--step", type=int, default=2)
    ap.add_argument("--max-rot", type=float, default=25.0)
    ap.add_argument("--canvas", default="1200x900")
    ap.add_argument("--geom", default="canvas", choices=["canvas", "export", "back"],
                    help="export = 600x340 整流相机几何；back = 大画布+回投原帧+双搭档（最终采用）")
    ap.add_argument("--combine", default="median", choices=["best", "union", "median"],
                    help="back 几何下多个搭档深度图的合并方式")
    ap.add_argument("--stage", default="coarse",
                    choices=["coarse", "fine", "mode", "speckle", "base", "custom",
                             "ecoarse", "efine", "emode", "ep12", "especkle", "ebase",
                             "bbase", "bcoarse", "bfine", "bmode", "bp12", "bspeckle"])
    ap.add_argument("--ckpt", default=r"D:\Datasets\zipdepth\stereo_head_fix.pt")
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--min-conf", type=float, default=0.6, help="网络置信度门限（export 几何用）")
    ap.add_argument("--spec", default="")
    ap.add_argument("--top", type=int, default=15)
    ap.add_argument("--tol", type=float, default=1.3, help="深度误差中位允许相对基线的倍数")
    ap.add_argument("--json", default="")
    a = ap.parse_args()
    if a.geom == "export":
        return main_export(a)
    if a.geom == "back":
        return main_back(a)
    W, H = [int(x) for x in a.canvas.split("x")]

    t0 = time.time()
    pairs = load_pairs(a.scene, a.pairs, a.step, a.max_rot, W, H)
    print(f"{a.scene}  样本对 {len(pairs)}  间隔 {a.step}  画布 {W}x{H}  ({time.time() - t0:.0f}s)")
    if not pairs:
        print("没有可用帧对")
        return
    print(f"  基线中位 {np.median([p['b'] for p in pairs]):.3f} m   转角中位 "
          f"{np.median([p['rot'] for p in pairs]):.1f}°   dcap 中位 {np.median([p['dcap'] for p in pairs]):.0f} px")

    base = eval_params(pairs, BASE)
    print(f"\n基线 {BASE}")
    print(f"  原帧有效 {base[0] * 100:.1f}%   深度误差 中位 {base[1]:.2f} cm  P90 {base[2]:.1f} cm  "
          f">5cm {base[5] * 100:.1f}%   视差误差 中位 {base[3]:.2f} px  P90 {base[4]:.2f} px")
    if a.stage == "base":
        return

    grid = grid_custom(a.spec) if a.stage == "custom" else GRIDS[a.stage]()
    print(f"\n扫描 {len(grid)} 组（stage={a.stage}）…\n")
    rows, t1 = [], time.time()
    for i, p in enumerate(grid):
        try:
            r = eval_params(pairs, p)
        except Exception as ex:                                   # noqa: BLE001
            print(f"  [{i}] 失败 {p}: {ex}")
            continue
        if r is None:
            continue
        rows.append((r, dict(p)))
        if (i + 1) % 10 == 0:
            print(f"  {i + 1}/{len(grid)}  {time.time() - t1:.0f}s")

    lim = base[1] * a.tol
    ok_rows = sorted([x for x in rows if x[0][1] <= lim], key=lambda x: -x[0][0])
    print(f"\n满足「深度误差中位 ≤ {lim:.2f} cm」的 {len(ok_rows)}/{len(rows)} 组。按原帧有效率排序：")
    print("  有效%  深度中位cm  P90cm  >5cm%  视差中位  视差P90 | bs uniq p1 p2 d12 sws sr mode pre")
    for r, p in ok_rows[: a.top]:
        print(f"  {r[0] * 100:5.1f}  {r[1]:9.2f}  {r[2]:6.1f}  {r[5] * 100:5.1f}  {r[3]:8.2f}  {r[4]:7.2f}  | "
              f"{p['bs']:2d} {p['uniq']:3d} {p['p1']:2d} {p['p2']:2d} {p['d12']:2d} {p['sws']:3d} "
              f"{p['sr']} {p['mode']:4s} {p['pre']}")

    print("\n（参考）有效率最高但误差也最大的前 5 —— 别选这些：")
    for r, p in sorted(rows, key=lambda x: -x[0][0])[:5]:
        print(f"  {r[0] * 100:5.1f}%  深度中位 {r[1]:.2f} cm  P90 {r[2]:.1f} cm  >5cm {r[5] * 100:.1f}%  | {p}")

    if a.json:
        json.dump({"base": base, "rows": [{"stat": r, "params": p} for r, p in rows]},
                  open(a.json, "w", encoding="utf-8"), indent=1)
        print(f"\n→ {a.json}")
    print(f"\n总 {time.time() - t1:.0f}s")


if __name__ == "__main__":
    main()
