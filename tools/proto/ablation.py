"""消融：唯一性检验(conf) / 左右一致(LR) / 匹配块大小，各贡献多少。"""
import numpy as np, parallax_depth as P


def one(cam_a, cam_b, patch, stride=6):
    _, dep_a, _, lum_a = P.render(world, tex, cam_a)
    _, _, _, lum_b = P.render(world, tex, cam_b)
    tv = np.asarray(cam_b, float) - np.asarray(cam_a, float)
    pa, Za, _, ca, _, oa = P.parallax_depth(lum_a, lum_b, tv, stride=stride, patch=patch)
    pb, Zb, _, cb, _, ob = P.parallax_depth(lum_b, lum_a, -tv, stride=stride, patch=patch)

    cc, rr = pa[:, 0].astype(int), pa[:, 1].astype(int)
    gt = dep_a[rr, cc]
    u = (cc + 0.5 - P.CX) / P.FX
    v = (rr + 0.5 - P.CY) / P.FY
    tx, ty, tz = tv
    zb = Za + tz
    with np.errstate(divide="ignore", invalid="ignore"):
        pu = P.FX * (u * Za - tx) / zb + P.CX
        pv = -P.FY * (-v * Za - ty) / zb + P.CY
    r0 = stride // 2
    nr, nc = len(np.arange(r0, P.H, stride)), len(np.arange(r0, P.W, stride))
    grid = Zb.reshape(nr, nc)
    kr = np.clip(np.rint((pv - r0) / stride).astype(int), 0, nr - 1)
    kc = np.clip(np.rint((pu - r0) / stride).astype(int), 0, nc - 1)
    Zlr = grid[kr, kc]
    lr_ok = np.isfinite(Zlr) & (np.abs(Zlr - zb) / np.maximum(zb, 1e-6) < 0.15)

    base = oa & np.isfinite(Za) & (gt > 0.5) & (gt < 30)
    return Za, gt, ca, lr_ok, base


def show(tag, Za, gt, mask):
    e = np.abs(Za - gt)[mask]
    if len(e) < 10:
        print(f"  {tag:22s}  n={len(e):4d}  --")
        return
    print(f"  {tag:22s}  n={len(e):4d}  中位 {np.median(e):6.3f}  P90 {np.percentile(e,90):7.3f}"
          f"  <0.5格 {100*(e<0.5).mean():5.1f}%  <1格 {100*(e<1).mean():5.1f}%")


world, tex = P.build_world(), P.tile_textures()
base_cam = (12.0, P.CAM_Y, 20.0)
for name, cb in [("侧移1格", (13.0, P.CAM_Y, 20.0)), ("直走1格", (12.0, P.CAM_Y, 19.0))]:
    for patch in (7, 15):
        Za, gt, ca, lr, base = one(base_cam, cb, patch)
        print(f"\n=== {name}  patch={patch} ===")
        show("① 裸匹配", Za, gt, base)
        show("② +唯一性 conf>1.05", Za, gt, base & (ca > 1.05))
        show("③ +左右一致", Za, gt, base & lr)
        show("④ conf + LR", Za, gt, base & (ca > 1.05) & lr)
