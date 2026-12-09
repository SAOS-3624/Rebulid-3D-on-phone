"""左右一致性检查：A->B 与 B->A 双向搜索，只保留互相印证的点。
这是消除重复贴图错配的最便宜手段（代价正好 2 倍）。"""
import numpy as np, parallax_depth as P


def lr_check(lum_a, lum_b, tvec, patch=15, stride=6, tol=0.15):
    pts, Z, _, conf, _, ok = P.parallax_depth(lum_a, lum_b, tvec, stride=stride, patch=patch)
    pts2, Z2, _, conf2, _, ok2 = P.parallax_depth(lum_b, lum_a, -np.asarray(tvec, float),
                                                 stride=stride, patch=patch)
    cc, rr = pts[:, 0].astype(int), pts[:, 1].astype(int)
    u = (cc + 0.5 - P.CX) / P.FX
    v = (rr + 0.5 - P.CY) / P.FY
    tx, ty, tz = float(tvec[0]), float(tvec[1]), float(tvec[2])
    Xb, Yb, Zb = u * Z - tx, -v * Z - ty, -Z - tz
    zb = -Zb
    pu = P.FX * Xb / zb + P.CX
    pv = -P.FY * Yb / zb + P.CY
    # B 侧的点是同一个规则栅格，按"最近的栅格点"查，而不是按像素坐标查
    r0 = stride // 2
    nr, nc = len(np.arange(r0, P.H, stride)), len(np.arange(r0, P.W, stride))
    grid = Z2.reshape(nr, nc)
    kr = np.clip(np.rint((pv - r0) / stride).astype(int), 0, nr - 1)
    kc = np.clip(np.rint((pu - r0) / stride).astype(int), 0, nc - 1)
    Zb_meas = grid[kr, kc]
    Zb_true = Z + tz                       # 同一 3D 点在 B 系的前向深度
    rel = np.abs(Zb_meas - Zb_true) / np.maximum(Zb_true, 1e-6)
    keep = ok & ok2 & np.isfinite(Z) & np.isfinite(Zb_meas) & (rel < tol)
    return pts, Z, keep, rel


world, tex = P.build_world(), P.tile_textures()
base = (12.0, P.CAM_Y, 20.0)
for name, cb in [("侧移1格", (13.0, P.CAM_Y, 20.0)), ("直走1格", (12.0, P.CAM_Y, 19.0))]:
    _, dep_a, blk_a, lum_a = P.render(world, tex, base)
    _, _, _, lum_b = P.render(world, tex, cb)
    tv = np.asarray(cb, float) - np.asarray(base, float)
    pts, Z, keep, rel = lr_check(lum_a, lum_b, tv)
    cc, rr = pts[:, 0].astype(int), pts[:, 1].astype(int)
    gt = dep_a[rr, cc]
    base_m = np.isfinite(Z) & (gt > 0.5) & (gt < 30)
    e_all = np.abs(Z - gt)[base_m]
    m = base_m & keep
    e = np.abs(Z - gt)[m]
    print(f"\n=== {name} (patch=15) ===")
    print(f"  检查前 n={base_m.sum():4d} 中位 {np.median(e_all):.3f} P90 {np.percentile(e_all,90):.3f}"
          f" <0.5格 {100*(e_all<0.5).mean():.1f}%")
    print(f"  检查后 n={m.sum():4d} 中位 {np.median(e):.3f} P90 {np.percentile(e,90):.3f}"
          f" <0.5格 {100*(e<0.5).mean():.1f}% <1格 {100*(e<1).mean():.1f}%"
          f"   （保留 {100*m.sum()/max(base_m.sum(),1):.0f}%）")
