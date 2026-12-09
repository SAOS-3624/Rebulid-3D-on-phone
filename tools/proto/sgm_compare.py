#!/usr/bin/env python3
"""我的匹配器 vs OpenCV SGBM：同一对真存档帧，同一个真值。

为什么能直接比：侧移产生的两帧**朝向完全相同、基线沿 x 轴**，所以它们天然是
已校正的立体对——SGBM 不需要任何 rectify。这是"侧移"这个设计自带的副作用。

SGBM = Hirschmüller 2005/2008 的半全局匹配。我现在的匹配器是"逐点 SAD + 唯一性 +
左右一致"，**没有空间聚合**，也就是没有任何邻域正则——这正是不重复贴图和
低纹理上崩掉的原因。

用法：python sgm_compare.py
"""
from __future__ import annotations

import cv2
import numpy as np

import mc_end2end as M
import real_world_test as R
import fuse_radar as F


def main():
    cands = [("D:/Minecraft/.minecraft/saves/001", -33, -53),
             ("D:/Minecraft/.minecraft/saves/001", -32, -52),
             ("D:/Minecraft/server/world", -32, -1)]
    for world, cx0, cz0 in cands:
        try:
            cls, names, y0 = R.load_region(world, 3, 3, cx0, cz0)
            x, z, gy = R.pick_camera(cls)
            break
        except SystemExit:
            continue
    else:
        raise SystemExit("没有可用区域")

    used = [str(n) for n in np.unique(names[cls > 0])]
    idmap = {n: i + 1 for i, n in enumerate(used)}
    w_arr = np.zeros(cls.shape, np.uint8)
    for n, i in idmap.items():
        w_arr[names == n] = i
    tex = {i: R.tex_for(n, {}) for n, i in idmap.items()}
    M.NX, M.NY, M.NZ = cls.shape

    cam = np.array([x + 0.5, gy + 1 + 1.62, z + 0.5])
    rgbA, depA, _, lumA = M.render(w_arr, tex, cam)
    _, _, _, lumB = M.render(w_arr, tex, cam + np.array([1.0, 0, 0]))
    gA = np.clip((lumA - lumA.min()) / max(float(np.ptp(lumA)), 1e-6) * 255, 0, 255).astype(np.uint8)
    gB = np.clip((lumB - lumB.min()) / max(float(np.ptp(lumB)), 1e-6) * 255, 0, 255).astype(np.uint8)
    f, B = M.FX, 1.0
    gt = depA
    valid_gt = (gt > 1.5) & (gt < 30)
    print(f"帧 {gA.shape}  f={f:.1f}px  基线 {B} 格  真值有效像素 {100*valid_gt.mean():.0f}%\n")

    # ── 1. 我的匹配器 ────────────────────────────────────────────
    u, v, Z, cc, rr = M.pair_points(lumA, lumB, np.array([1.0, 0.0, 0.0]))
    e = np.abs(Z - gt[rr, cc])
    print("① 我的（SAD + 唯一性 + 左右一致，点式）")
    print(f"   可用点 {len(Z)}  中位 {np.median(e):.3f} 格  <1格 {100*(e<1).mean():.1f}%"
          f"  P90 {np.percentile(e,90):.2f}")

    # ── 2. OpenCV SGBM ──────────────────────────────────────────
    for win in (3, 5, 7):
        for ur in (5, 10):
            sgbm = cv2.StereoSGBM_create(
                minDisparity=0, numDisparities=176, blockSize=win,
                P1=8 * 3 * win * win, P2=32 * 3 * win * win,
                disp12MaxDiff=1, uniquenessRatio=ur, speckleWindowSize=100,
                speckleRange=2, mode=cv2.STEREO_SGBM_MODE_SGBM_3WAY)
            disp = sgbm.compute(gA, gB).astype(np.float32) / 16.0
            with np.errstate(divide="ignore", invalid="ignore"):
                Zd = np.where(disp > 0.5, f * B / np.maximum(disp, 1e-6), np.nan)
            m = valid_gt & np.isfinite(Zd)
            if m.sum() < 100:
                continue
            ee = np.abs(Zd - gt)[m]
            print(f"② SGBM win={win} uniq={ur:2d}: 可用 {100*m.mean():5.1f}% 像素"
                  f"  中位 {np.median(ee):.3f} 格  <1格 {100*(ee<1).mean():5.1f}%"
                  f"  P90 {np.percentile(ee,90):5.2f}")

    # ── 3. 顺带：SGBM 的稠密度 vs 我的稀疏点 ─────────────────────
    sgbm = cv2.StereoSGBM_create(minDisparity=0, numDisparities=176, blockSize=5,
                                 P1=8 * 3 * 25, P2=32 * 3 * 25, disp12MaxDiff=1,
                                 uniquenessRatio=10, speckleWindowSize=100,
                                 speckleRange=2, mode=cv2.STEREO_SGBM_MODE_SGBM_3WAY)
    disp = sgbm.compute(gA, gB).astype(np.float32) / 16.0
    with np.errstate(divide="ignore", invalid="ignore"):
        Zd = np.where(disp > 0.5, f * B / np.maximum(disp, 1e-6), np.nan)
    m = valid_gt & np.isfinite(Zd)
    ee = np.abs(Zd - gt)[m]
    print(f"\n③ 同口径对比（只用两者都有值的像素）")
    print(f"   我的：{len(Z)} 个点 = 全图 {100*len(Z)/(640*360):.1f}%")
    print(f"   SGBM：{int(m.sum())} 个像素 = 全图 {100*m.mean():.1f}%")
    print(f"   我的点里 <1 格占 {100*(e<1).mean():.1f}%，SGBM 全图 <1 格占 {100*(ee<1).mean():.1f}%")

    # 存一张 SGBM 深度图，和真值并排
    from PIL import Image
    vis = np.zeros((360, 640, 3), np.uint8)
    zz = np.nan_to_num(Zd, nan=0, posinf=0)
    vis[..., 0] = np.clip(zz / 30 * 255, 0, 255)
    gtv = np.zeros((360, 640, 3), np.uint8)
    gtv[..., 1] = np.clip(gt / 30 * 255, 0, 255)
    Image.fromarray(np.hstack([vis, gtv])).save("sgm_vs_gt.png")
    print("   图 sgm_vs_gt.png（左 SGBM 深度，右真值）")


if __name__ == "__main__":
    main()
