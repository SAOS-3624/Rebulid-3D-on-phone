#!/usr/bin/env python3
"""真存档 + 点式地图：多站位累积，看覆盖会不会涨、精度会不会掉。

对照组是同一份数据喂给 1 格体素格（上一轮的容器），比"可见表面覆盖率"。
另外做 等权 vs 1/σ² 的 A/B —— 这一次权重加在**位置精度**上，不是 log-odds 上。

用法：python real_world_multi.py
"""
from __future__ import annotations

import numpy as np
from scipy.ndimage import binary_erosion
from scipy.spatial import cKDTree

import mc_end2end as M
import real_world_test as R
import point_map as PM

STANCES = 6


def pick_walk(cls, x0, z0):
    """从落脚点往 -Z 走，只要眼高处是空的就继续。"""
    solid = (cls == 2)
    empty = (cls == 0)
    H = cls.shape[1]
    hmap = np.where(solid.any(1), H - 1 - np.argmax(solid[:, ::-1, :], axis=1), 0)
    out = []
    for k in range(STANCES):
        z = z0 - k
        if z < 3:
            break
        h = hmap[x0, z]
        if not empty[x0, h + 1:h + 5, z].all():
            break
        out.append((x0, h, z))
    return out


def visible_surface(cls, cam, R=16):
    solid = (cls == 2)
    surf = solid & ~binary_erosion(solid, np.ones((3, 3, 3), bool))
    idx = np.argwhere(surf)
    if len(idx) == 0:
        return np.zeros((0, 3))
    d = idx.astype(float) - cam
    dist = np.linalg.norm(d, axis=1)
    horiz = d.copy(); horiz[:, 1] = 0
    hn = np.linalg.norm(horiz, axis=1)
    ok = (dist > 1.5) & (dist < R) & (hn > 1e-6)
    cosang = np.zeros(len(d))
    cosang[ok] = (horiz[ok] / hn[ok, None]) @ np.array([0, 0, -1.0])
    ok &= cosang >= np.cos(np.radians(M.HALF_HFOV))
    return idx[ok].astype(float)


def main():
    # ── 载入真存档（沿用上一轮的候选扫描）──
    cands = [("D:/Minecraft/.minecraft/saves/001", -33, -53),
             ("D:/Minecraft/.minecraft/saves/001", -32, -52),
             ("D:/Minecraft/.minecraft/saves/test", -3, -33),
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
    world_arr = np.zeros(cls.shape, np.uint8)
    for n, i in idmap.items():
        world_arr[names == n] = i
    tex = {i: R.tex_for(n, {}) for n, i in idmap.items()}
    M.NX, M.NY, M.NZ = cls.shape

    walk = pick_walk(cls, x, z)
    print(f"区域 {cls.shape}（{world}）  起步 {x},{z}  可走 {len(walk)} 个站位\n")

    solid_pts = np.argwhere(cls == 2).astype(float) + 0.5      # 方块中心，不是索引
    kd_solid = cKDTree(solid_pts)

    for weight, merge in [("equal", True), ("equal", False), ("info", False)]:
        pmap = PM.PointMap(weight=weight, merge=merge)
        print(f"=== 权重 {weight}  合并={merge} ===")
        print(f"{'站位':>4}{'点数':>7}{'点总数':>7}{'覆盖':>7}{'表面偏移':>9}{'雷达中位':>11}{'可比':>6}")
        cam0 = None
        for k, (sx, sh, sz) in enumerate(walk):
            cam = np.array([sx + 0.5, sh + 1 + 1.62, sz + 0.5])
            if cam0 is None:
                cam0 = cam
                vis = visible_surface(cls, cam)
            _, _, _, lumA = M.render(world_arr, tex, cam)
            _, _, _, lumB = M.render(world_arr, tex, cam + np.array([1.0, 0, 0]))
            u, v, Z, cc, rr = M.pair_points(lumA, lumB, np.array([1.0, 0.0, 0.0]))
            if len(Z) == 0:
                pmap.tick(1.0)
                continue
            Pw, w = PM.build_from_scan(cam, u, v, Z, M.FX, weight=weight)
            pmap.tick(1.0)
            pmap.update(Pw, w)

            P, WP = pmap.points()
            kd = cKDTree(P)
            d, _ = kd.query(vis)
            cov = float((d < 1.0).mean())
            ds, _ = kd_solid.query(P)
            off = float(np.median(np.abs(ds - 0.5)))
            est = pmap.radar(M.DIRS8, cam)
            gtr = _radar_truth(cls, cam)
            visd = M.observable(M.DIRS8)
            errs = [abs(est[i] - gtr[i]) for i in range(8)
                    if visd[i] and np.isfinite(est[i]) and np.isfinite(gtr[i])]
            print(f"{k:>4}{len(Z):>7}{len(P):>7}{100*cov:>6.1f}%{off:>9.3f}", end="")
            # 只在"存档里这个方向 16 格内确实有东西"时才可比
            print(f"{(f'{np.median(errs):.2f}' if errs else '无可比方向'):>11}"
                  f"{f'{len(errs)}/8':>6}")
            if k == 0:
                print("       方向:  " + "  ".join(
                    f"{M.DIRNAME[i]}{'' if visd[i] else '·'} "
                    f"{('16+' if not np.isfinite(est[i]) else f'{est[i]:.1f}')}/"
                    f"{('16+' if not np.isfinite(gtr[i]) else f'{gtr[i]:.1f}')}"
                    for i in range(8)))
        print()

    # 对照组：同一批点喂给 1 格体素格
    print("=== 对照：1 格体素格（上一轮的容器）===")
    grid = np.zeros((33, 33, 33), np.int8)
    c0 = np.floor(cam0).astype(int)

    def g_of(pw):
        return np.floor(pw).astype(int) - c0 + 16

    npts = 0
    for k, (sx, sh, sz) in enumerate(walk):
        cam = np.array([sx + 0.5, sh + 1 + 1.62, sz + 0.5])
        _, _, _, lumA = M.render(world_arr, tex, cam)
        _, _, _, lumB = M.render(world_arr, tex, cam + np.array([1.0, 0, 0]))
        u, v, Z, cc, rr = M.pair_points(lumA, lumB, np.array([1.0, 0.0, 0.0]))
        Pw, _ = PM.build_from_scan(cam, u, v, Z, M.FX, weight="equal")
        for p in Pw:
            g = g_of(p)
            if np.all((g >= 0) & (g <= 32)):
                grid[g[0], g[1], g[2]] = 2
                npts += 1
    grid_pts = np.argwhere(grid == 2).astype(float) + c0 - 16 + 0.5
    kd = cKDTree(grid_pts)
    d, _ = kd.query(vis)
    print(f"  体素格：占据 {int((grid==2).sum())} 格，喂进 {npts} 次观测")
    print(f"  可见表面覆盖 {100*float((d < 1.0).mean()):.1f}%  ←  和点式地图比同一个指标")


def _radar_truth(cls, cam, rmax=16.0, perp=0.9):
    side = lambda d: np.array([-d[2], 0.0, d[0]])
    offs = [np.zeros(2)] + [np.array([np.cos(a) * perp, np.sin(a) * perp])
                            for a in np.linspace(0, 2 * np.pi, 8, endpoint=False)]
    out = []
    for dx, dz in M.DIRS8:
        d = np.array([dx, 0.0, dz], float)
        d /= np.linalg.norm(d)
        sd = side(d)
        hit = np.inf
        for tt in np.arange(0.2, rmax, 0.2):
            c = cam + d * tt
            for o in offs:
                q = np.floor(c + sd * o[0] + np.array([0.0, o[1], 0.0])).astype(int)
                if np.all((q >= 0) & (q < np.array(cls.shape))) and cls[q[0], q[1], q[2]] == 2:
                    hit = tt
                    break
            if np.isfinite(hit):
                break
        out.append(hit)
    return np.array(out)


if __name__ == "__main__":
    main()
