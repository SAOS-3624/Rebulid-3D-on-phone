#!/usr/bin/env python3
"""四对帧 -> 逐像素中位投票 -> 占据栅格 -> 八方向雷达。

上一版（mc_end2end.py）每对帧各自出点，几百个离群点会直接堵住雷达射线：
一个错配点就能把整个方向报成 "1.2 格"。这一版做设计里说的"多帧投票"：
同一像素在四对不同基线下都测一遍，取中位，并且要求至少两对互相印证。

这就是把时序一致性放在栅格里、而不是放在网络里的具体实现。

用法：
  python fuse_radar.py
"""
from __future__ import annotations

from collections import defaultdict

import numpy as np

import mc_end2end as M


def collect():
    tex, world = M.load_textures(), M.build_scene()
    base = np.array([14.0, M.CAM_Y, 24.0])
    _, dep0, mid0, lum0 = M.render(world, tex, base)
    offsets = [(1.0, 0.0), (-1.0, 0.0), (0.0, -1.0), (-0.7, 0.7), (0.7, -0.7)]
    per = []
    for ox, oz in offsets:
        _, _, _, lumB = M.render(world, tex, base + np.array([ox, 0.0, oz]))
        u, v, Z, cc, rr = M.pair_points(lum0, lumB, np.array([ox, 0.0, oz]))
        per.append((u, v, Z, cc, rr))
    return world, base, dep0, mid0, lum0, per


def fuse(per, tol=0.3, need=2):
    """同一像素跨基线投票。返回 (col, row, Z中位, 票数, 分歧度)"""
    acc = defaultdict(list)
    for _u, _v, Z, cc, rr in per:
        for c, r, z in zip(cc.tolist(), rr.tolist(), Z.tolist()):
            acc[(c, r)].append(z)
    cols, rows, zs, votes, spread = [], [], [], [], []
    for (c, r), lst in acc.items():
        if len(lst) < need:
            continue
        a = np.array(lst)
        med = float(np.median(a))
        rel = float((a.max() - a.min()) / max(med, 1e-6))
        if rel > tol:                      # 各基线互相矛盾 -> 不可信
            continue
        cols.append(c); rows.append(r); zs.append(med)
        votes.append(len(lst)); spread.append(rel)
    return (np.array(cols), np.array(rows), np.array(zs),
            np.array(votes), np.array(spread))


def radar_gt_beam(world, cam, dirs, rmax=16.0, perp=0.9, step=0.1):
    """和管道雷达同宽的波束真值：每步查波束截面上的 9 个点，任一被占即算命中。"""
    offs = [np.array([0.0, 0.0])]
    for a in np.linspace(0, 2 * np.pi, 8, endpoint=False):
        offs.append(np.array([np.cos(a) * perp, np.sin(a) * perp]))
    out = []
    for dx, dz in dirs:
        d = np.array([dx, 0.0, dz], float)
        d /= np.linalg.norm(d)
        side = np.array([-d[2], 0.0, d[0]])          # 水平侧向
        hit = np.inf
        for tt in np.arange(step, rmax, step):
            centre = np.asarray(cam) + d * tt
            for o in offs:
                q = centre + side * o[0] + np.array([0.0, o[1], 0.0])
                c = np.floor(q).astype(int)
                if not (0 <= c[0] < M.NX and 0 <= c[1] < M.NY and 0 <= c[2] < M.NZ):
                    continue
                if world[c[0], c[1], c[2]] > 0:
                    hit = tt
                    break
            if np.isfinite(hit):
                break
        out.append(hit)
    return np.array(out)


def save_viz(lum0, C, R, Z, base, est, gt, vis, err=0.0, path="dbg_radar.png"):
    """把存活深度点画到画面上，并把雷达读数贴在对应方向。"""
    from PIL import Image, ImageDraw
    img = Image.fromarray(np.clip(lum0, 0, 255).astype(np.uint8)).convert("RGB")
    px = img.load()
    zmax = np.percentile(Z, 95)
    for c, r, z in zip(C, R, Z):
        t = np.clip(z / zmax, 0, 1)
        col = (int(255 * (1 - t)), int(120 + 100 * t), int(255 * t))
        for dc in (-1, 0, 1):
            for dr in (-1, 0, 1):
                if 0 <= c + dc < img.width and 0 <= r + dr < img.height:
                    px[c + dc, r + dr] = col
    d = ImageDraw.Draw(img)
    d.text((8, 10), "surviving %d px   depth median err %.3f block" % (len(Z), err),
           fill=(255, 255, 0))
    d.text((8, 26), "colour = depth (cool far / warm near)", fill=(255, 255, 0))
    img.save(path)
    return path


def radar_from_points(base, u, v, Z, dirs, rmax=16.0, perp=0.9, need=3, band=0.35):
    """管道雷达：沿方向取半径 perp 的管子里的点，找第一个至少有 need 个点的深度簇。
    比"第一个被占的体素"稳得多——一个离群点堵不死一条射线。"""
    P3 = np.stack([u * Z, -v * Z, -Z], 1)
    out = []
    for dx, dz in dirs:
        d = np.array([dx, 0.0, dz], float)
        d /= np.linalg.norm(d)
        t = P3 @ d
        off = np.linalg.norm(P3 - np.outer(t, d), axis=1)
        sel = (off < perp) & (t > 1.0) & (t < rmax)
        if sel.sum() < need:
            out.append(np.inf)
            continue
        ts = np.sort(t[sel])
        hit = np.inf
        for tt in ts:
            m = (ts >= tt - band) & (ts <= tt + band)
            if m.sum() >= need:
                hit = float(np.median(ts[m]))
                break
        out.append(hit)
    return np.array(out)


def main():
    world, base, dep0, mid0, lum0, per = collect()
    print("跨基线投票（同一像素，四~五对不同基线各测一次）")
    for k, (_u, _v, Z, cc, rr) in enumerate(per):
        gt = dep0[rr, cc]
        e = np.abs(Z - gt)
        print(f"  第 {k+1} 对：点 {len(Z):5d}  中位 {np.median(e):6.3f} 格  <1格 {100*(e<1).mean():5.1f}%")

    C, R, Z, V, S = fuse(per)
    gt = dep0[R, C]
    mid = mid0[R, C]
    e = np.abs(Z - gt)
    print(f"\n投票后保留 {len(Z)} 个像素（原各对合计 {sum(len(t[2]) for t in per)}）")
    print(f"  深度 中位 {np.median(e):.4f} 格 | 均值 {e.mean():.3f} | "
          f"<0.5格 {100*(e<0.5).mean():.1f}% | <1格 {100*(e<1).mean():.1f}% | P90 {np.percentile(e,90):.2f}")
    print(f"  票数分布 {dict(zip(*np.unique(V, return_counts=True)))}")
    print(f"\n  按方块类型（命中 {len(np.unique(mid))} 类）：")
    for nm, m in M.MID.items():
        s = mid == m
        if s.sum() >= 8:
            ee = e[s]
            print(f"    {nm:18s} n={s.sum():4d} 中位 {np.median(ee):6.3f}"
                  f"  <1格 {100*(ee<1).mean():5.1f}%")

    u = (C + 0.5 - M.CX) / M.FX
    v = (R + 0.5 - M.CY) / M.FY

    gt_r = M.radar_gt(world, base, M.DIRS8)
    gt_b = radar_gt_beam(world, base, M.DIRS8)      # 有波束宽度的真值，和雷达同口径
    vis = M.observable(M.DIRS8)
    print(f"\n水平半视场 {M.HALF_HFOV:.0f}°；可观测："
          f"{'、'.join(M.DIRNAME[k] for k in range(8) if vis[k])}")

    for tag, uu, vv, zz, pl in [
        ("单对帧（不投票）", per[0][0], per[0][1], per[0][2], False),
        ("五对投票", u, v, Z, False),
        ("五对投票 + 平面补全", u, v, Z, True),
    ]:
        g = M.build_occupancy(base, uu, vv, zz, use_planes=pl)
        est = M.radar_est(g, base, M.DIRS8)
        row = []
        for k in range(8):
            mark = "" if vis[k] else "·"
            row.append(f"{M.DIRNAME[k]}{mark} {('16+' if not np.isfinite(est[k]) else f'{est[k]:.1f}')}")
        errs = [abs(est[k] - gt_r[k]) for k in range(8)
                if vis[k] and np.isfinite(est[k]) and np.isfinite(gt_r[k])]
        miss = sum(1 for k in range(8) if vis[k] and np.isfinite(gt_r[k]) and not np.isfinite(est[k]))
        phantom = sum(1 for k in range(8) if not vis[k] and np.isfinite(est[k]))
        print(f"\n  {tag}  占据 {int((g==2).sum())} 格")
        print(f"    {'  '.join(row)}")
        if errs:
            print(f"    可观测方向 中位误差 {np.median(errs):.2f} 格 / 最大 {max(errs):.2f} 格"
                  f" / 漏检 {miss} / 凭空 {phantom}")

    print("\n  真值      " + "  ".join(
        f"{M.DIRNAME[k]}{'' if vis[k] else '·'} {('16+' if not np.isfinite(gt_r[k]) else f'{gt_r[k]:.1f}')}"
        for k in range(8)) + "   （· = 视场外，看不见）")

    est = radar_from_points(base, u, v, Z, M.DIRS8)
    errs = [abs(est[k] - gt_b[k]) for k in range(8)
            if vis[k] and np.isfinite(est[k]) and np.isfinite(gt_b[k])]
    miss = sum(1 for k in range(8) if vis[k] and np.isfinite(gt_b[k]) and not np.isfinite(est[k]))
    print(f"\n  ★ 管道雷达（点簇，不用体素）")
    print("    真值(同波束): " + "  ".join(
        f"{M.DIRNAME[k]}{'' if vis[k] else '·'} {('16+' if not np.isfinite(gt_b[k]) else f'{gt_b[k]:.1f}')}"
        for k in range(8)))
    print("    " + "  ".join(
        f"{M.DIRNAME[k]}{'' if vis[k] else '·'} {('16+' if not np.isfinite(est[k]) else f'{est[k]:.1f}')}"
        for k in range(8)))
    if errs:
        print(f"    可观测方向 中位误差 {np.median(errs):.2f} 格 / 最大 {max(errs):.2f} 格 / 漏检 {miss}")
    try:
        save_viz(lum0, C, R, Z, base, est, gt_b, vis, err=float(np.median(e)))
    except Exception as ex:
        print(f"  （可视化跳过：{ex}）")
    print("\n给模型看的话（就这三行）：")
    near = [f"{M.DIRNAME[k]} {est[k]:.1f} 格" for k in range(8) if vis[k] and np.isfinite(est[k])]
    clear = [M.DIRNAME[k] for k in range(8) if vis[k] and not np.isfinite(est[k])]
    print(f"  周边最近障碍：{'；'.join(near) if near else '没测到'}")
    if clear:
        print(f"  16 格内通畅：{'、'.join(clear)}")
    blind = [M.DIRNAME[k] for k in range(8) if not vis[k]]
    print(f"  视野之外（不知道）：{'、'.join(blind)}")


if __name__ == "__main__":
    main()
