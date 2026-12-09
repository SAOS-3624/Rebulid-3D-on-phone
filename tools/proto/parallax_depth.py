#!/usr/bin/env python3
"""视差测深的离线验证：已知位移 + 已知焦距 -> 连续帧三角测量。

造一个 Minecraft 风格的体素世界（轴对齐、16x16 贴图、含纯色无纹理方块），
用精确 DDA 光线投射渲染出两帧（位姿精确已知），再用「已知位姿的 1D 对极搜索 +
亚像素抛物线细化」把深度解回来，和真值比。

回答三个问题：
  Q1 两帧 + 1 格基线，深度能测多准？（对比解析误差公式 σ_Z = Z²σ_d/(f·B)）
  Q2 侧移 vs 直走差多少？（直走时极点落在画面中心 = 最想看清的地方没视差）
  Q3 纯色无纹理方块上会怎样？（决定要不要"轴对齐平面补全"）

用法：
  python parallax_depth.py
"""
from __future__ import annotations

import sys
import time

import numpy as np

# ── 相机 / 渲染参数 ───────────────────────────────────────────────────────
W, H = 320, 180
VFOV_DEG = 70.0                                     # MC 默认垂直 FOV
FY = (H / 2) / np.tan(np.radians(VFOV_DEG / 2))     # ≈128.5 @180p；1280x720 下 514.1
FX = FY
CX, CY = W / 2, H / 2
MAX_DEPTH = 40.0
EYE = 1.62
GROUND_Y = 2.0
CAM_Y = GROUND_Y + EYE                              # 3.62

NX, NY, NZ = 24, 8, 24
FLAT = {2, 5}                                       # 纯色块（无纹理）


def build_world(seed: int = 7) -> np.ndarray:
    rng = np.random.default_rng(seed)
    w = np.zeros((NX, NY, NZ), dtype=np.uint8)
    w[:, 0, :] = 1
    w[:, 1, :] = 2
    w[0, :, :] = 1
    w[NX - 1, :, :] = 1
    w[:, :, 0] = 1
    w[:, :, NZ - 1] = 1
    for (x, z) in [(6, 8), (7, 8), (17, 12), (17, 13)]:
        w[x, 1:5, z] = 3
    w[10:16, 1:3, 14] = 5                            # 一堵纯色矮墙
    for _ in range(60):
        w[rng.integers(3, 21), rng.integers(3, 7), rng.integers(3, 21)] = 4
    for _ in range(30):
        w[rng.integers(1, 23), 1, rng.integers(1, 23)] = 3
    return w


def tile_textures(seed: int = 11) -> dict[int, np.ndarray]:
    rng = np.random.default_rng(seed)
    t = {
        1: rng.integers(100, 160, (16, 16, 3)).astype(np.float32),
        2: np.full((16, 16, 3), 134.0, np.float32),
        3: np.zeros((16, 16, 3), np.float32),
        4: rng.integers(40, 210, (16, 16, 3)).astype(np.float32),
        5: np.full((16, 16, 3), 216.0, np.float32),
    }
    for i in range(16):
        t[3][i, :, :] = 180.0 if (i // 4) % 2 == 0 else 140.0
    return t


def dda(world, origin, dirs):
    n = dirs.shape[0]
    pos = np.broadcast_to(origin, (n, 3)).copy()
    cell = np.floor(pos).astype(np.int64)
    step = np.sign(dirs).astype(np.int64)
    with np.errstate(divide="ignore", invalid="ignore"):
        t_delta = np.where(dirs != 0, np.abs(1.0 / dirs), np.inf)
        t_max = np.where(dirs != 0, ((cell + (dirs > 0)) - pos) / np.where(dirs != 0, dirs, 1.0), np.inf)
    t_hit = np.full(n, np.inf)
    bid = np.zeros(n, np.int64)
    axis = np.zeros(n, np.int64)
    sgn = np.zeros(n, np.int64)
    alive = np.ones(n, bool)
    idx = np.arange(n)
    for _ in range(160):
        if not alive.any():
            break
        a = np.where(t_max[:, 0] <= t_max[:, 1], 0, 1)
        a = np.where(t_max[idx, a] <= t_max[:, 2], a, 2)
        t_enter = t_max[idx, a]
        cell[idx, a] += step[idx, a]
        t_max[idx, a] += t_delta[idx, a]
        oob = ((cell[:, 0] < 0) | (cell[:, 0] >= NX) | (cell[:, 1] < 0)
               | (cell[:, 1] >= NY) | (cell[:, 2] < 0) | (cell[:, 2] >= NZ))
        dead = oob | (t_enter >= MAX_DEPTH)
        alive &= ~dead
        c = np.clip(cell, 0, [NX - 1, NY - 1, NZ - 1])
        solid = world[c[:, 0], c[:, 1], c[:, 2]] > 0
        hit = alive & solid
        if hit.any():
            t_hit[hit] = t_enter[hit]
            bid[hit] = world[c[hit, 0], c[hit, 1], c[hit, 2]]
            axis[hit] = a[hit]
            sgn[hit] = step[idx[hit], a[hit]]
            alive &= ~hit
    return t_hit, bid, axis, sgn


def render(world, tex, cam_pos, yaw_deg=0.0, pitch_deg=0.0):
    """返回 rgb(H,W,3), 前向深度 Z(H,W), 方块 id(H,W), 亮度(H,W)。"""
    u = (np.arange(W) + 0.5 - CX) / FX
    v = (np.arange(H) + 0.5 - CY) / FY
    uu, vv = np.meshgrid(u, v)
    d_cam = np.stack([uu, -vv, -np.ones_like(uu)], -1).reshape(-1, 3)
    d_cam /= np.linalg.norm(d_cam, axis=1, keepdims=True)

    cy, sy = np.cos(np.radians(yaw_deg)), np.sin(np.radians(yaw_deg))
    cp, sp = np.cos(np.radians(pitch_deg)), np.sin(np.radians(pitch_deg))
    R = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]]) @ np.array([[1, 0, 0], [0, cp, -sp], [0, sp, cp]])
    wdir = d_cam @ R.T

    cam = np.asarray(cam_pos, np.float64)
    t, bid, axis, sgn = dda(world, cam, wdir)
    finite = np.isfinite(t)
    P = cam + wdir * np.where(finite, t, 0.0)[:, None]     # 未命中先置 0，避免 inf*0=nan
    pcam = (P - cam) @ R
    depth = np.where(finite, -pcam[:, 2], 0.0)             # ← 前向深度 Z，不是欧氏距离

    rgb = np.zeros((t.size, 3), np.float32)
    lum = np.full(t.size, 40.0, np.float32)
    hit = np.isfinite(t)
    for b, tile in tex.items():
        m = hit & (bid == b)
        if not m.any():
            continue
        p, ax = P[m], axis[m]
        uv = np.zeros((m.sum(), 2))
        for k in range(m.sum()):
            a = ax[k]
            uv[k] = (p[k, 2], p[k, 1]) if a == 0 else ((p[k, 0], p[k, 2]) if a == 1 else (p[k, 0], p[k, 1]))
        px = np.mod(np.floor(uv[:, 0] * 16), 16).astype(int)
        py = np.mod(np.floor(uv[:, 1] * 16), 16).astype(int)
        c = tile[py, px] * np.where(np.abs(sgn[m]) == 1, 1.0, 0.82)[:, None]
        rgb[m] = c
        lum[m] = c.mean(1)
    return (rgb.reshape(H, W, 3), depth.reshape(H, W),
            bid.reshape(H, W), lum.reshape(H, W))


# ── 算法：已知位姿 -> 1D 对极搜索 + 亚像素抛物线细化 ────────────────────────
def sample_bilinear(img, pu, pv):
    x0, y0 = np.floor(pu).astype(int), np.floor(pv).astype(int)
    ax, ay = pu - x0, pv - y0
    x1, y1 = np.minimum(x0 + 1, W - 1), np.minimum(y0 + 1, H - 1)
    x0, y0 = np.clip(x0, 0, W - 1), np.clip(y0, 0, H - 1)
    return (img[y0, x0] * (1 - ax) * (1 - ay) + img[y0, x1] * ax * (1 - ay)
            + img[y1, x0] * (1 - ax) * ay + img[y1, x1] * ax * ay)


def _cost_at(u, v, a_patch, lum_b, z, tx, ty, tz, off, r, Rcam=None):
    """给定每点一个假设深度 z（标量或数组），返回该点的 SAD 代价与可见性。
    Rcam 给定时按任意相对姿态 Xb = R^T (Xa - t) 投影（真实相机有旋转，不能省）。"""
    z = np.asarray(z, dtype=np.float64)
    if Rcam is None:
        Xb = u * z - tx
        Yb = -v * z - ty
        Zb = -z - tz
    else:
        XA = np.stack([u * z, -v * z, -np.ones_like(u) * z])
        XB = Rcam.T @ (XA - np.array([[tx], [ty], [tz]], np.float64))
        Xb, Yb, Zb = XB[0], XB[1], XB[2]
    zb = -Zb
    with np.errstate(divide="ignore", invalid="ignore"):
        pu = np.where(zb > 1e-6, FX * Xb / np.where(zb > 1e-6, zb, 1) + CX, -1e4)
        pv = np.where(zb > 1e-6, -FY * Yb / np.where(zb > 1e-6, zb, 1) + CY, -1e4)
    ok = (pu >= r) & (pu < W - r) & (pv >= r) & (pv < H - r) & (zb > 1e-6)
    pua = np.clip(pu, r, W - r - 1.001)
    pva = np.clip(pv, r, H - r - 1.001)
    pb = np.stack([sample_bilinear(lum_b, pua + dx, pva + dy) for dy in off for dx in off], axis=1)
    c = np.abs(a_patch - pb).mean(1)
    return np.where(ok, c, np.inf)


def parallax_depth(lum_a, lum_b, tvec, stride=6, patch=7, n_coarse=129, n_fine=21,
                   z_lo=0.7, z_hi=32.0, Rcam=None):
    """tvec = 相机 B 在 A 系里的位置（同朝向）。
    两级：粗搜索（1/Z 上等间隔全扫）+ 逐点局部细化（只搜上一个峰的两侧邻格）。"""
    r = patch // 2
    rows = np.arange(stride // 2, H, stride)
    cols = np.arange(stride // 2, W, stride)
    rr, cc = np.meshgrid(rows, cols, indexing="ij")
    rr, cc = rr.ravel(), cc.ravel()
    u = (cc + 0.5 - CX) / FX
    v = (rr + 0.5 - CY) / FY
    off = np.arange(-r, r + 1)
    a_patch = np.stack(
        [lum_a[np.clip(rr + dy, 0, H - 1), np.clip(cc + dx, 0, W - 1)]
         for dy in off for dx in off], axis=1
    )
    tx, ty, tz = float(tvec[0]), float(tvec[1]), float(tvec[2])

    inv = np.linspace(1.0 / z_hi, 1.0 / z_lo, n_coarse)
    N = len(rr)
    cost = np.empty((N, n_coarse), np.float32)
    for j, z in enumerate(1.0 / inv):
        cost[:, j] = _cost_at(u, v, a_patch, lum_b, z, tx, ty, tz, off, r, Rcam)

    allinf = ~np.isfinite(cost).any(axis=1)
    cost[allinf, :] = 1e9
    jb = np.argmin(cost, axis=1)
    coarse_best = cost[np.arange(N), jb].copy()
    inv_coarse = inv[jb].copy()

    def _subpixel(cst, grid):
        c1 = cst[np.arange(N), np.argmin(cst, axis=1)]
        j = np.argmin(cst, axis=1)
        jm, jp = np.clip(j - 1, 0, cst.shape[1] - 1), np.clip(j + 1, 0, cst.shape[1] - 1)
        c0, c2 = cst[np.arange(N), jm], cst[np.arange(N), jp]
        den = c0 - 2 * c1 + c2
        with np.errstate(divide="ignore", invalid="ignore"):
            d = np.where(np.abs(den) > 1e-6, 0.5 * (c0 - c2) / den, 0.0)
        d = np.clip(d, -0.5, 0.5)
        step = grid[1] - grid[0] if len(grid) > 1 else 0.0
        return c1 + 0.0 * d, grid[j] + d * step, j

    # 细化：每点在 [inv[jb-1], inv[jb+1]] 上再采 n_fine 档
    lo = inv[np.clip(jb - 1, 0, n_coarse - 1)]
    hi = inv[np.clip(jb + 1, 0, n_coarse - 1)]
    fine_grid = np.linspace(0.0, 1.0, n_fine)
    cost_fine = np.empty((N, n_fine), np.float32)
    for k, w in enumerate(fine_grid):
        cost_fine[:, k] = _cost_at(u, v, a_patch, lum_b, 1.0 / (lo + w * (hi - lo)),
                                   tx, ty, tz, off, r, Rcam)
    cost_fine[allinf, :] = 1e9
    _, inv_fine, _ = _subpixel(cost_fine, fine_grid)
    inv_ref = lo + inv_fine * (hi - lo)
    valid = ~allinf

    Z = np.where(valid, 1.0 / np.maximum(inv_ref, 1e-6), np.nan)
    Z_coarse = np.where(valid, 1.0 / np.maximum(inv_coarse, 1e-6), np.nan)

    tmp = cost.copy()
    tmp[np.arange(N), jb] = np.inf
    conf = np.where(valid, (np.min(tmp, axis=1) + 1e-6) / (np.where(valid, coarse_best, 1e9) + 1e-6), 0.0)

    if Rcam is not None:
        tB = Rcam.T @ np.array([tx, ty, tz])
        tx2, ty2, tz2 = float(tB[0]), float(tB[1]), float(tB[2])
    else:
        tx2, ty2, tz2 = tx, ty, tz
    if abs(tx2) + abs(tz2) > 1e-9:
        pu0 = FX * (-tx2) / max(-tz2, 1e-6) + CX
        pv0 = -FY * (-ty2) / max(-tz2, 1e-6) + CY
    else:
        pu0, pv0 = 1e4, 1e4
    epi = np.hypot(cc - pu0, rr - pv0)
    return np.stack([cc, rr], 1), Z, Z_coarse, conf, epi, valid


def run_case(name, world, tex, cam_a, cam_b, stride=6):
    t0 = time.time()
    _, dep_a, blk_a, lum_a = render(world, tex, cam_a)
    _, _, _, lum_b = render(world, tex, cam_b)
    t_r = time.time() - t0

    tvec = np.asarray(cam_b, float) - np.asarray(cam_a, float)
    t0 = time.time()
    pts, Z, Z_c, conf, epi, ok_alg = parallax_depth(lum_a, lum_b, tvec, stride=stride)
    t_m = time.time() - t0

    cc, rr = pts[:, 0].astype(int), pts[:, 1].astype(int)
    gt, blk = dep_a[rr, cc], blk_a[rr, cc]
    m = ok_alg & np.isfinite(Z) & (gt > 0.5) & (gt < 30) & (conf > 1.05)
    if m.sum() < 20:
        print(f"[{name}] 有效点太少 ({m.sum()})")
        return
    err = np.abs(Z - gt)[m]
    ok = err < 0.5
    flat = np.isin(blk, list(FLAT))[m]
    tx_ = ~flat
    B = float(np.linalg.norm(tvec))

    print(f"\n[{name}]  基线 {B:.2f} 格  t={tvec.round(2).tolist()}"
          f"  渲染 {t_r*1000:.0f}ms  匹配 {t_m*1000:.0f}ms  有效 {m.sum()}/{len(gt)} 点")
    err_c = np.abs(Z_c - gt)[m]
    print(f"  细化后 中位 {np.median(err):.3f} 格 | 均值 {err.mean():.3f}"
          f" | <0.5格 {100*ok.mean():.1f}% | <1格 {100*(err<1).mean():.1f}%")
    print(f"  仅粗扫 中位 {np.median(err_c):.3f} 格 | <0.5格 {100*(err_c<0.5).mean():.1f}%")
    if flat.any() and tx_.any():
        print(f"  · 有纹理块 中位 {np.median(err[tx_]):.3f} / <0.5格 {100*ok[tx_].mean():.1f}%"
              f"  ‖  纯色块 中位 {np.median(err[flat]):.3f} / <0.5格 {100*ok[flat].mean():.1f}%")
    for lo, hi, tag in [(0, 40, "极点附近<40px"), (40, 90, "40~90px"), (90, 1e9, ">90px")]:
        s = (epi[m] >= lo) & (epi[m] < hi)
        if s.sum() > 15:
            print(f"    {tag:14s}: n={s.sum():4d}  中位 {np.median(err[s]):.3f}"
                  f" / <0.5格 {100*ok[s].mean():.1f}%")
    z_med = float(np.median(gt[m]))
    print(f"  解析 σ_Z = {z_med:.1f}²×0.2/({FX:.1f}×{B:.2f}) = {z_med**2*0.2/(FX*B):.3f} 格")


def main():
    world, tex = build_world(), tile_textures()
    f720 = 360 / np.tan(np.radians(35))
    print(f"焦距 {FX:.1f}px @ {W}x{H}（1280x720 下 = {f720:.1f}px）；眼高 {EYE}，站立面 y={GROUND_Y}")
    base = (12.0, CAM_Y, 20.0)
    run_case("A 侧移 1 格（横向基线，最理想）", world, tex, base, (13.0, CAM_Y, 20.0))
    run_case("B 直走 1 格（极点落在画面中心）", world, tex, base, (12.0, CAM_Y, 19.0))
    run_case("C 直走 3 格（攒长基线，极点仍在中心）", world, tex, base, (12.0, CAM_Y, 17.0))
    run_case("D 斜走 1 格（前进+侧移折中）", world, tex, base, (12.7, CAM_Y, 19.3))


if __name__ == "__main__":
    if "--help" in sys.argv:
        print(__doc__)
        sys.exit(0)
    main()
