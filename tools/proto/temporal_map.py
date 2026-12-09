#!/usr/bin/env python3
"""时序记忆层：连续帧 -> 持续修正的三维占据地图。

之前所有实验都是"一次扫描、算完就扔"。这一版补上两件事：
  1. **持续性**：地图挂在世界坐标上，跨站位累积，不清空。
  2. **会遗忘**：每个体素有自己的时间常数 τ，更新写成 CfC 的形式
         a = exp(-f·Δt),  f = 1/τ
         L ← a·L + (1-a)·u
     τ 大（静态墙）→ a≈1 → 纯累积；τ 小（会动的东西）→ a 小 → 快速改口。

刻意测一个"幽灵方块"：第 4 个站位凭空出现、第 7 个站位消失。
纯累加的地图会永远留着它；带遗忘的地图会自己擦掉。这就是"记忆"值不值得做的判据。

用法：python temporal_map.py
"""
from __future__ import annotations

import numpy as np

import mc_end2end as M
import fuse_radar as F

# 世界锚定的栅格（不是相机锚定 —— 相机在动，地图不能跟着动）
GX, GY, GZ = 32, 10, 32
ORIGIN = np.array([0.0, 0.0, 0.0])

TAU_MAX = 8.0          # 静态：几乎不遗忘（单位：站位）
TAU_MIN = 0.6          # 可疑：两三个站位就改口
U_OCC = 1.0
U_FREE = -0.03
CLAMP = 4.0
OCC_TH = 0.30          # L > 0.35 判为占据

GHOST = (13, 3, 21)    # 幽灵方块（两格高）
GHOST_TOP = (13, 4, 21)
GHOST_ON_AT, GHOST_OFF_AT = 4, 7


class Map:
    def __init__(self, tau_max=TAU_MAX, mode="cfc", weight="equal"):
        self.tau_max = tau_max
        self.mode = mode
        self.weight = weight
        self.L = np.zeros((GX, GY, GZ), np.float32)
        self.contra = np.zeros((GX, GY, GZ), np.float32)   # 矛盾度 EMA
        self.n_obs = np.zeros((GX, GY, GZ), np.int16)

    def _idx(self, pts):
        c = np.floor(pts - ORIGIN).astype(int)
        ok = np.all((c >= 0) & (c < [GX, GY, GZ]), axis=1)
        return c[ok]

    SIGMA_D = 0.4          # 匹配精度（像素）
    B = 1.0                # 基线（格）

    def info_weight(self, Z):
        """信息滤波：观测权重 = 1/σ²，σ = Z²σ_d/(f·B)。远处/掠射自动降权。"""
        f = M.FX
        sig = np.maximum(Z, 0.5) ** 2 * self.SIGMA_D / (f * self.B)
        w = 1.0 / (sig ** 2 + 0.02)
        return w / max(np.median(w), 1e-9)          # 归一化到中位 1，便于和等权对照

    def update(self, cam, X, w=1.0, dt=1.0):
        """X: 相机系稀疏点（N,3）。w: 每次观测权重；dt: 距上次更新的时间（站位）。"""
        if len(X) == 0:
            return
        # 相机系 -> 世界（本场景 yaw=0，只有平移）
        Pw = cam + X
        # 沿途标空
        for i in range(len(X)):
            n = max(int(np.linalg.norm(X[i]) / 0.6), 1)
            q = cam + X[i] * (np.arange(1, n)[:, None] / n)
            self._apply(self._idx(q), U_FREE, w, dt)
        # 落点标占据（可按信息滤波逐点加权）
        if self.weight == "info":
            Wt = self.info_weight(np.linalg.norm(X, axis=1))
            for i in range(len(X)):
                self._apply(self._idx(Pw[i:i + 1]), U_OCC, w * float(Wt[i]), dt)
        else:
            self._apply(self._idx(Pw), U_OCC, w, dt)

    def tick(self, dt=1.0):
        """时间只在"没有新证据"时起作用：L *= exp(-dt/τ)。τ 逐体素。"""
        if self.mode == "accum":
            return
        tau = TAU_MIN + (self.tau_max - TAU_MIN) * np.exp(-self.contra)
        self.L *= np.exp(-dt / tau).astype(np.float32)

    def _apply(self, cells, u, w, dt=1.0):
        if len(cells) == 0:
            return
        if self.mode == "accum":                      # 对照组：只累加，永不遗忘
            L = self.L[cells[:, 0], cells[:, 1], cells[:, 2]]
            self.L[cells[:, 0], cells[:, 1], cells[:, 2]] = np.clip(L + u * w, -CLAMP, CLAMP)
            self.n_obs[cells[:, 0], cells[:, 1], cells[:, 2]] += 1
            return
        L = self.L[cells[:, 0], cells[:, 1], cells[:, 2]]
        sur = (u * np.sign(L) < 0).astype(np.float32) * np.minimum(np.abs(L), 1.0)
        self.L[cells[:, 0], cells[:, 1], cells[:, 2]] = np.clip(L + u * w, -CLAMP, CLAMP)
        self.n_obs[cells[:, 0], cells[:, 1], cells[:, 2]] += 1
        self.contra[cells[:, 0], cells[:, 1], cells[:, 2]] = np.clip(
            0.7 * self.contra[cells[:, 0], cells[:, 1], cells[:, 2]] + 0.3 * sur, 0, 3)

    def occupied(self):
        return self.L > OCC_TH


def ghost_test(world, tex, steps=6, ghost_on=2, ghost_off=4, forget=True, tau_max=None, weight='equal'):
    """固定站位、连续 6 步：幽灵方块在第 2 步出现、第 4 步消失。
    每步都换一个基线（左右交替侧移），所以每步都是有效观测。"""
    m = Map(tau_max=(tau_max or TAU_MAX), mode=("cfc" if forget else "accum"), weight=weight)
    hist = []
    for k in range(steps):
        if k == ghost_on:
            world[GHOST[0], GHOST[1], GHOST[2]] = M.MID["cobblestone"]
            world[GHOST_TOP[0], GHOST_TOP[1], GHOST_TOP[2]] = M.MID["cobblestone"]
        if k == ghost_off:
            world[GHOST[0], GHOST[1], GHOST[2]] = 0
            world[GHOST_TOP[0], GHOST_TOP[1], GHOST_TOP[2]] = 0

        cam_a = np.array([14.0 + (k % 2), M.CAM_Y, 26.0])
        cam_b = np.array([14.0 + ((k + 1) % 2), M.CAM_Y, 26.0])
        _, _, _, lum_a = M.render(world, tex, cam_a)
        _, _, _, lum_b = M.render(world, tex, cam_b)
        u, v, Za, cc, rr = F_pair(lum_a, lum_b, cam_b - cam_a)
        X = np.stack([u * Za, -v * Za, -Za], 1)
        m.tick(dt=1.0)                     # 先让时间流逝
        m.update(cam_a, X, w=1.0, dt=1.0)

        g = m.L[GHOST[0], GHOST[1], GHOST[2]]
        gt_on = world[GHOST[0], GHOST[1], GHOST[2]] > 0
        hist.append(dict(k=k, pts=len(Za), ghost=float(g), gt=gt_on,
                         says_occ=bool(g > OCC_TH), Lmax=float(m.L.max()),
                         n_occ=int((m.L > OCC_TH).sum())))
    return m, hist


def F_pair(lum_a, lum_b, tvec):
    import parallax_depth as P
    P.W, P.H, P.FX, P.FY, P.CX, P.CY = M.R_W, M.R_H, M.FX, M.FY, M.CX, M.CY
    pa, Za, _, cA, _, oa = P.parallax_depth(lum_a, lum_b, tvec, stride=8, patch=7)
    _, Zb, _, _, _, _ = P.parallax_depth(lum_b, lum_a, -np.asarray(tvec, float), stride=8, patch=7)
    cc, rr = pa[:, 0].astype(int), pa[:, 1].astype(int)
    u = (cc + 0.5 - M.CX) / M.FX
    v = (rr + 0.5 - M.CY) / M.FY
    r0, st = 4, 8
    nr, nc = len(np.arange(r0, M.R_H, st)), len(np.arange(r0, M.R_W, st))
    g2 = Zb.reshape(nr, nc)
    zb = Za + tvec[2]
    with np.errstate(divide="ignore", invalid="ignore"):
        pu = M.FX * (u * Za - tvec[0]) / zb + M.CX
        pv = -M.FY * (-v * Za - tvec[1]) / zb + M.CY
    kr = np.clip(np.rint((pv - r0) / st).astype(int), 0, nr - 1)
    kc = np.clip(np.rint((pu - r0) / st).astype(int), 0, nc - 1)
    Zlr = g2[kr, kc]
    lr = np.isfinite(Zlr) & (np.abs(Zlr - zb) / np.maximum(zb, 1e-6) < 0.15)
    ok = oa & np.isfinite(Za) & (cA > 1.05) & lr & (Za > 1.5) & (Za < 30)
    return u[ok], v[ok], Za[ok], cc[ok], rr[ok]


def corridor_scene():
    """把前方那堵墙挪远（否则走到 z=18 就贴脸），并清出走道。"""
    w = M.build_scene()
    w[:, 2:8, 18] = 0
    w[:, 2:8, 8] = M.MID["stone_bricks"]
    for cx in range(12, 18):
        for cz in range(18, 28):
            w[cx, 3:7, cz] = 0
    return w


def main():
    tex = M.load_textures()
    print("信息滤波 A/B：观测权重 等权 vs 1/σ²（σ = Z²σ_d/(f·B)）")
    print("幽灵方块第 2 步出现、第 4 步消失；τ 固定 2.0。\n")
    print(f"{'权重':>10}{'看到幽灵':>10}{'消失后L':>10}{'6步后':>8}{'占据格':>8}{'Lmax':>7}")
    for label, wt in [("等权", "equal"), ("1/σ²", "info")]:
        world = M.build_scene()
        m, h = ghost_test(world, tex, forget=True, tau_max=2.0, weight=wt)
        seen = sum(1 for x in h[2:4] if x['says_occ'])
        print(f"{label:>10}{seen:>9}/2{h[5]['ghost']:>10.2f}"
              f"{('有' if h[5]['says_occ'] else '已清'):>8}{h[5].get('n_occ', 0):>8}{h[5]['Lmax']:>7.2f}")
    print("\n注：幽灵格 2 步内的证据量很少，权重差异主要体现在'远处的点该不该算数'上。")


if __name__ == "__main__":
    main()
