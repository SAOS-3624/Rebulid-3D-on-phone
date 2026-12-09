"""真实贴图下：不同匹配信号 / 块大小 的表现（侧移 1 格）。"""
import numpy as np
from scipy.ndimage import uniform_filter, sobel
import mc_end2end as M, parallax_depth as P


def hp(x, k):
    return x - uniform_filter(x, k, mode="nearest")

def gm(x):
    return np.hypot(sobel(x, 0), sobel(x, 1))

tex = M.load_textures(); w = M.build_scene()
ca = np.array([14.0, M.CAM_Y, 24.0]); cb = np.array([15.0, M.CAM_Y, 24.0])
_, dep, mid, lumA, _ = M.render(w, tex, ca)
_, _, _, lumB, _ = M.render(w, tex, cb)
tv = cb - ca
r0, st = 4, 8
nr, nc = len(np.arange(r0, M.R_H, st)), len(np.arange(r0, M.R_W, st))

VARIANTS = {
    "raw 亮度": (lambda x: x, lambda x: x),
    "高通 k=5": (lambda x: hp(x, 5), lambda x: hp(x, 5)),
    "高通 k=9": (lambda x: hp(x, 9), lambda x: hp(x, 9)),
    "高通 k=15": (lambda x: hp(x, 15), lambda x: hp(x, 15)),
    "梯度幅值": (gm, gm),
}
print(f"{'信号':<12}{'patch':>6}{'pts':>7}{'conf>1.05':>10}{'中位(err)':>10}{'<1格':>7}{'P90':>7}")
for vname, (fa, fb) in VARIANTS.items():
    A, B = fa(lumA), fb(lumB)
    for patch in (7, 13):
        pa, Za, _, cA, _, oa = P.parallax_depth(A, B, tv, stride=st, patch=patch)
        pb, Zb, _, cB, _, ob = P.parallax_depth(B, A, -tv, stride=st, patch=patch)
        cc, rr = pa[:, 0].astype(int), pa[:, 1].astype(int)
        gt = dep[rr, cc]
        u = (cc + 0.5 - M.CX) / M.FX; v = (rr + 0.5 - M.CY) / M.FY
        zb = Za + tv[2]
        with np.errstate(divide="ignore", invalid="ignore"):
            pu = M.FX * (u*Za - tv[0]) / zb + M.CX
            pv = -M.FY * (-v*Za - tv[1]) / zb + M.CY
        g2 = Zb.reshape(nr, nc)
        kr = np.clip(np.rint((pv-r0)/st).astype(int), 0, nr-1)
        kc = np.clip(np.rint((pu-r0)/st).astype(int), 0, nc-1)
        Zlr = g2[kr, kc]
        lr = np.isfinite(Zlr) & (np.abs(Zlr-zb)/np.maximum(zb,1e-6) < 0.15)
        base = oa & np.isfinite(Za) & (gt > 0.5) & (gt < 30)
        k1 = base & (cA > 1.05)
        k2 = base & (cA > 1.05) & lr
        for tag, kk in (("conf", k1), ("conf+LR", k2)):
            if kk.sum() < 10:
                print(f"{vname:<12}{patch:>6}{kk.sum():>7}{kk.sum():>10}{'--':>10}{'--':>7}{'--':>7}  {tag}")
                continue
            e = np.abs(Za-gt)[kk]
            print(f"{vname:<12}{patch:>6}{kk.sum():>7}{kk.sum():>10}{np.median(e):>10.3f}"
                  f"{100*(e<1).mean():>6.1f}%{np.percentile(e,90):>7.2f}  {tag}")
