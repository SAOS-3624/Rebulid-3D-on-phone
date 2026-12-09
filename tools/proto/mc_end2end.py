#!/usr/bin/env python3
"""端到端：真实 Minecraft 贴图 + 已知位移视差测深 -> 多帧融合 -> 占据栅格 -> 八方向雷达。

一次算一对帧只能看到画面里那一小块墙，所以按设计里的 `scan` 原语扫四次
（从同一站位分别往 +x / -x / -z / 斜后 各挪 1 格，每次都回到原位），
把四对帧的深度点全部投到同一相机系里融合。

真值来自体素世界直接 raycast。

用法：
  python mc_end2end.py
"""
from __future__ import annotations

import io
import sys
import zipfile
from pathlib import Path

import numpy as np
from PIL import Image

import parallax_depth as P

JAR = Path("D:/Minecraft/.minecraft/versions/1.21.11/1.21.11.jar")

R_W, R_H = 640, 360
FX = FY = (R_H / 2) / np.tan(np.radians(70.0 / 2))     # 257.05
CX, CY = R_W / 2, R_H / 2
P.W, P.H, P.FX, P.FY, P.CX, P.CY = R_W, R_H, FX, FY, CX, CY

NX, NY, NZ = 28, 9, 28
CAM_Y = 2.0 + 1.62
STRIDE, PATCH, CONF, LRTOL = 8, 7, 1.05, 0.15
RADAR_R = 16

MATS = ["stone", "dirt", "sand", "gravel", "oak_planks", "stone_bricks",
        "deepslate", "cobblestone", "grass_block_side", "oak_log"]
MID = {m: i + 1 for i, m in enumerate(MATS)}
DIRS8 = [(0, -1), (0.707, -0.707), (1, 0), (0.707, 0.707),
         (0, 1), (-0.707, 0.707), (-1, 0), (-0.707, -0.707)]
DIRNAME = ["前", "前右", "右", "右后", "后", "左后", "左", "左前"]


# ── 世界与贴图 ───────────────────────────────────────────────────────────
def load_textures():
    out = {}
    with zipfile.ZipFile(JAR) as z:
        for name, mid in MID.items():
            img = Image.open(io.BytesIO(z.read(f"assets/minecraft/textures/block/{name}.png"))).convert("RGB")
            arr = np.asarray(img, dtype=np.float32)
            lv = [arr]
            for _ in range(3):
                h, w, _ = lv[-1].shape
                lv.append(lv[-1].reshape(h // 2, 2, w // 2, 2, 3).mean((1, 3)))
            out[mid] = lv
    return out


def build_scene(seed=3):
    rng = np.random.default_rng(seed)
    w = np.zeros((NX, NY, NZ), np.uint8)
    w[:, 0, :] = MID["stone"]
    w[:, 1, :] = MID["grass_block_side"]
    w[0, :, :] = MID["stone_bricks"]
    w[NX - 1, :, :] = MID["stone_bricks"]
    w[:, :, 0] = MID["stone_bricks"]
    w[:, :, NZ - 1] = MID["stone_bricks"]
    # 前方 6 格一堵墙，右侧留 2 格宽门洞
    w[:, 2:8, 18] = MID["stone_bricks"]
    w[16:18, 2:6, 18] = 0
    # 左前方一根柱子（约 5 格远，角度 37°）
    w[11, 2:6, 20] = MID["oak_planks"]
    # 右侧近处的圆石垛
    w[18:20, 2:4, 21] = MID["cobblestone"]
    # 门洞后面 3 格再放一道矮墙（测"透过门洞能不能看到第二个面"）
    w[16:18, 2:4, 15] = MID["sand"]
    for _ in range(26):
        w[rng.integers(2, 26), 1, rng.integers(2, 26)] = MID["gravel"]
    for cx in range(12, 18):                              # 相机活动区必须是空气
        for cz in range(20, 27):
            w[cx, 3:7, cz] = 0
    return w


# ── 渲染（精确 DDA + 真贴图 + mip）────────────────────────────────────────
def dda(world, origin, dirs, max_t=48.0):
    n = dirs.shape[0]
    pos = np.broadcast_to(origin, (n, 3)).copy()
    cell = np.floor(pos).astype(np.int64)
    step = np.sign(dirs).astype(np.int64)
    idx = np.arange(n)
    with np.errstate(divide="ignore", invalid="ignore"):
        td = np.where(dirs != 0, np.abs(1.0 / dirs), np.inf)
        tm = np.where(dirs != 0, ((cell + (dirs > 0)) - pos) / np.where(dirs != 0, dirs, 1.0), np.inf)
        tm = np.where(tm < 1e-9, 1e-9, tm)                 # 防止正好站在格边界时 t=0
    t_hit = np.full(n, np.inf)
    bid = np.zeros(n, np.int64)
    axis = np.zeros(n, np.int64)
    sgn = np.zeros(n, np.int64)
    alive = np.ones(n, bool)
    for _ in range(220):
        if not alive.any():
            break
        a = np.where(tm[:, 0] <= tm[:, 1], 0, 1)
        a = np.where(tm[idx, a] <= tm[:, 2], a, 2)
        te = tm[idx, a]
        cell[idx, a] += step[idx, a]
        tm[idx, a] += td[idx, a]
        oob = ((cell[:, 0] < 0) | (cell[:, 0] >= NX) | (cell[:, 1] < 0)
               | (cell[:, 1] >= NY) | (cell[:, 2] < 0) | (cell[:, 2] >= NZ))
        alive &= ~(oob | (te >= max_t))
        c = np.clip(cell, 0, [NX - 1, NY - 1, NZ - 1])
        h = alive & (world[c[:, 0], c[:, 1], c[:, 2]] > 0)
        if h.any():
            t_hit[h], bid[h], axis[h], sgn[h] = te[h], world[c[h, 0], c[h, 1], c[h, 2]], a[h], step[idx[h], a[h]]
            alive &= ~h
    return t_hit, bid, axis, sgn


def render(world, tex, cam, yaw=0.0, pitch=0.0):
    u = (np.arange(R_W) + 0.5 - CX) / FX
    v = (np.arange(R_H) + 0.5 - CY) / FY
    uu, vv = np.meshgrid(u, v)
    d = np.stack([uu, -vv, -np.ones_like(uu)], -1).reshape(-1, 3)
    d /= np.linalg.norm(d, axis=1, keepdims=True)
    cy, sy = np.cos(np.radians(yaw)), np.sin(np.radians(yaw))
    cp, sp = np.cos(np.radians(pitch)), np.sin(np.radians(pitch))
    R = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]]) @ np.array([[1, 0, 0], [0, cp, -sp], [0, sp, cp]])
    wd = d @ R.T
    cam = np.asarray(cam, float)
    t, bid, axis, sgn = dda(world, cam, wd)
    fin = np.isfinite(t)
    Pp = cam + wd * np.where(fin, t, 0.0)[:, None]
    depth = np.where(fin, -((Pp - cam) @ R)[:, 2], 0.0)

    rgb = np.zeros((t.size, 3), np.float32)
    lum = np.zeros(t.size, np.float32)
    for mid, levels in tex.items():
        m = fin & (bid == mid)
        if not m.any():
            continue
        p, ax, tg = Pp[m], axis[m], t[m]
        uv = np.zeros((m.sum(), 2))
        for k in range(m.sum()):
            a = ax[k]
            uv[k] = (p[k, 2], p[k, 1]) if a == 0 else ((p[k, 0], p[k, 2]) if a == 1 else (p[k, 0], p[k, 1]))
        lvl = np.clip(np.floor(np.log2(np.maximum(16.0 * tg / FX, 1.0))), 0, 3).astype(int)
        col = np.zeros((m.sum(), 3), np.float32)
        for L in range(4):
            sel = lvl == L
            if not sel.any():
                continue
            s = 16 >> L
            px = np.mod(np.floor(uv[sel, 0] * s), s).astype(int)
            py = np.mod(np.floor(uv[sel, 1] * s), s).astype(int)
            col[sel] = levels[L][py, px]
        col = col * np.where(np.abs(sgn[m]) == 1, 1.0, 0.72)[:, None]
        rgb[m] = col
        lum[m] = col.mean(1)
    return rgb.reshape(R_H, R_W, 3), depth.reshape(R_H, R_W), bid.reshape(R_H, R_W), lum.reshape(R_H, R_W)


# ── 一对帧 -> 相机系里的稀疏深度点 ────────────────────────────────────────
def pair_points(lum_a, lum_b, tvec, stride=STRIDE):
    pa, Za, _, cA, _, oa = P.parallax_depth(lum_a, lum_b, tvec, stride=stride, patch=PATCH)
    pb, Zb, _, _, _, _ = P.parallax_depth(lum_b, lum_a, -np.asarray(tvec, float), stride=stride, patch=PATCH)
    cc, rr = pa[:, 0].astype(int), pa[:, 1].astype(int)
    u = (cc + 0.5 - CX) / FX
    v = (rr + 0.5 - CY) / FY
    zb = Za + tvec[2]
    with np.errstate(divide="ignore", invalid="ignore"):
        pu = FX * (u * Za - tvec[0]) / zb + CX
        pv = -FY * (-v * Za - tvec[1]) / zb + CY
    r0 = stride // 2
    nr, nc = len(np.arange(r0, R_H, stride)), len(np.arange(r0, R_W, stride))
    g2 = Zb.reshape(nr, nc)
    kr = np.clip(np.rint((pv - r0) / stride).astype(int), 0, nr - 1)
    kc = np.clip(np.rint((pu - r0) / stride).astype(int), 0, nc - 1)
    Zlr = g2[kr, kc]
    lr = np.isfinite(Zlr) & (np.abs(Zlr - zb) / np.maximum(zb, 1e-6) < LRTOL)
    ok = oa & np.isfinite(Za) & (cA > CONF) & lr & (Za > 1.5) & (Za < 30)
    return u[ok], v[ok], Za[ok], cc[ok], rr[ok]


# ── 栅格 ────────────────────────────────────────────────────────────────
def build_occupancy(cam, u, v, Z, R=RADAR_R, use_planes=True):
    grid = np.zeros((2 * R + 1,) * 3, np.int8)          # 0 未知 1 空 2 占据
    c0 = np.floor(cam).astype(int)

    def g_of(pw):
        return np.floor(pw).astype(int) - c0 + R

    pts_w = []
    for i in range(len(Z)):
        X = np.array([u[i] * Z[i], -v[i] * Z[i], -Z[i]])
        pw = cam + X
        pts_w.append(pw)
        n = max(int(np.linalg.norm(X) / 0.4), 1)
        for s in range(1, n):
            g = g_of(cam + X * (s / n))
            if np.all((g >= 0) & (g <= 2 * R)) and grid[g[0], g[1], g[2]] == 0:
                grid[g[0], g[1], g[2]] = 1
        if np.linalg.norm(X) > 1.2:                      # 自己身边不算障碍
            g = g_of(pw)
            if np.all((g >= 0) & (g <= 2 * R)):
                grid[g[0], g[1], g[2]] = 2
    if not use_planes or len(pts_w) < 40:
        return grid
    pts_w = np.array(pts_w)

    for ax in range(3):
        d = pts_w[:, ax]
        if d.max() - d.min() < 1.0:
            continue
        edges = np.arange(np.floor(d.min()), np.ceil(d.max()) + 1.0, 0.5)
        if len(edges) < 3:
            continue
        h, _ = np.histogram(d, bins=edges)
        need = max(8, int(0.12 * len(d)))
        for bi in range(1, len(h) - 1):
            if h[bi] >= need and h[bi] >= h[bi - 1] and h[bi] >= h[bi + 1]:
                val = float(0.5 * (edges[bi] + edges[bi + 1]))
                sel = np.abs(d - val) <= 0.6
                if sel.sum() < 8:
                    continue
                free = [k for k in range(3) if k != ax]
                lo = [int(np.floor(pts_w[sel, k].min())) for k in free]
                hi = [int(np.ceil(pts_w[sel, k].max())) for k in free]
                for i in range(lo[0], hi[0] + 1):
                    for j in range(lo[1], hi[1] + 1):
                        vox = np.zeros(3)
                        vox[ax] = round(val)
                        vox[free[0]], vox[free[1]] = i, j
                        if np.linalg.norm(vox - cam) < 1.5:
                            continue
                        g = g_of(vox)
                        if np.all((g >= 0) & (g <= 2 * R)) and grid[g[0], g[1], g[2]] == 0:
                            grid[g[0], g[1], g[2]] = 2
    return grid


def radar_gt(world, cam, dirs, rmax=RADAR_R):
    out = []
    for dx, dz in dirs:
        d = np.array([dx, 0.0, dz], float)
        d /= np.linalg.norm(d)
        hit = np.inf
        for tt in np.arange(0.1, rmax, 0.1):
            c = np.floor(np.asarray(cam) + d * tt).astype(int)
            if not (0 <= c[0] < NX and 0 <= c[1] < NY and 0 <= c[2] < NZ):
                break
            if world[c[0], c[1], c[2]] > 0:
                hit = tt
                break
        out.append(hit)
    return np.array(out)


def radar_est(grid, cam, dirs, rmax=RADAR_R, step=0.25, R=RADAR_R):
    c0 = np.floor(cam).astype(int)
    out = []
    for dx, dz in dirs:
        d = np.array([dx, 0.0, dz], float)
        d /= np.linalg.norm(d)
        hit = np.inf
        for tt in np.arange(step, rmax, step):
            g = np.floor(np.asarray(cam) + d * tt).astype(int) - c0 + R
            if not np.all((g >= 0) & (g <= 2 * R)):
                break
            if grid[g[0], g[1], g[2]] == 2:
                hit = tt
                break
        out.append(hit)
    return np.array(out)


HALF_HFOV = np.degrees(np.arctan(np.tan(np.radians(35.0)) * R_W / R_H))   # ≈51.3°


def observable(dirs):
    """方向与正前方(0,0,-1)夹角在水平半视场内的才算可观测。"""
    out = []
    for dx, dz in dirs:
        d = np.array([dx, 0.0, dz], float)
        d /= np.linalg.norm(d)
        ang = np.degrees(np.arccos(np.clip(np.dot(d, [0, 0, -1.0]), -1, 1)))
        out.append(ang <= HALF_HFOV)
    return np.array(out)


def describe(est, gt=None):
    parts = []
    for k in range(8):
        e = est[k]
        parts.append(f"{DIRNAME[k]} {('16+' if not np.isfinite(e) else f'{e:.1f}')}")
    return "  ".join(parts)


def main():
    if not JAR.exists():
        print(f"找不到 {JAR}")
        return
    tex, world = load_textures(), build_scene()
    base = np.array([14.0, CAM_Y, 24.0])
    print(f"贴图 {len(tex)} 种（1.21.11.jar）· 渲染 {R_W}x{R_H} · f={FX:.1f}px · 眼高 1.62\n")

    rgb0, dep0, mid0, lum0 = render(world, tex, base)
    Image.fromarray(rgb0.astype(np.uint8)).save("dbg_view.png")

    # 四对帧：同一站位，分别往 +x / -x / -z / 斜后 挪 1 格（scan 原语）
    offsets = [(1.0, 0.0), (-1.0, 0.0), (0.0, -1.0), (-0.7, 0.7)]
    allu, allv, allZ = [], [], []
    print("每一对帧：")
    for ox, oz in offsets:
        cam_b = base + np.array([ox, 0.0, oz])
        _, _, _, lumB = render(world, tex, cam_b)
        tv = np.array([ox, 0.0, oz])
        u, v, Z, cc, rr = pair_points(lum0, lumB, tv)
        gt = dep0[rr, cc]
        mid = mid0[rr, cc]
        e = np.abs(Z - gt)
        print(f"  ({ox:+.1f},{oz:+.1f})  点 {len(Z):4d}  中位 {np.median(e):6.3f} 格"
              f"  <1格 {100*(e<1).mean():5.1f}%")
        allu.append(u); allv.append(v); allZ.append(Z)

        if (ox, oz) == (1.0, 0.0):
            print("    按方块类型：")
            for m, nm in MID.items():
                s = mid == m
                if s.sum() >= 8:
                    ee = e[s]
                    print(f"      {nm:18s} n={s.sum():4d} 中位 {np.median(ee):6.3f}"
                          f"  <1格 {100*(ee<1).mean():5.1f}%")

    U, V, Zall = np.concatenate(allu), np.concatenate(allv), np.concatenate(allZ)
    print(f"\n融合后总点数 {len(Zall)}")

    gt_r = radar_gt(world, base, DIRS8)
    vis = observable(DIRS8)
    print(f"\n水平半视场 {HALF_HFOV:.0f}°，可观测方向："
          f"{'、'.join(DIRNAME[k] for k in range(8) if vis[k])}")
    print("不可观测的方向只能报「没看到」，不能算错——那不是算法失败，是没看见。")
    for tag, use_pl in [("单对帧 (1 对)", False), ("四对帧 + 平面补全", True)]:
        if tag.startswith("单对"):
            grid = build_occupancy(base, allu[0], allv[0], allZ[0], use_planes=False)
        else:
            grid = build_occupancy(base, U, V, Zall, use_planes=True)
        est = radar_est(grid, base, DIRS8)
        errs = [abs(est[k] - gt_r[k]) for k in range(8)
                if vis[k] and np.isfinite(est[k]) and np.isfinite(gt_r[k])]
        miss = sum(1 for k in range(8) if vis[k] and np.isfinite(gt_r[k]) and not np.isfinite(est[k]))
        phantom = sum(1 for k in range(8) if not vis[k] and np.isfinite(est[k]))
        print(f"\n  {tag}  占据 {int((grid==2).sum())} 格")
        print(f"    算: {describe(est)}")
        row = []
        for k in range(8):
            mark = "" if vis[k] else "·"
            row.append(f"{DIRNAME[k]}{mark} {('16+' if not np.isfinite(est[k]) else f'{est[k]:.1f}')}")
        print(f"    算: {'  '.join(row)}")
        if errs:
            print(f"    可观测方向误差 中位 {np.median(errs):.2f} 格 / 最大 {max(errs):.2f} 格"
                  f" / 漏检 {miss} 向 / 凭空报出 {phantom} 向")

    print(f"\n  真值: {describe(gt_r)}")
    print("\n给模型看的话（四对帧版）：")
    grid = build_occupancy(base, U, V, Zall, use_planes=True)
    est = radar_est(grid, base, DIRS8)
    near = [f"{DIRNAME[k]} {est[k]:.1f}" for k in range(8) if np.isfinite(est[k])]
    far = [DIRNAME[k] for k in range(8) if not np.isfinite(est[k])]
    print(f"  周边 16 格内最近障碍：{' | '.join(near) if near else '没测到'}")
    if far:
        print(f"  这 8 个方向 16 格内无遮挡：{'、'.join(far)}")


if __name__ == "__main__":
    if "--help" in sys.argv:
        print(__doc__)
        sys.exit(0)
    main()
