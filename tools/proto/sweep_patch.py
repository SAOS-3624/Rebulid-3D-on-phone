"""匹配块大小扫描：检验 16x16 重复贴图造成的错配能否靠"跨 tile 的大块"消除。"""
import numpy as np, parallax_depth as P

PATCHES = [5, 7, 11, 15, 21, 31]

def eval_patch(world, tex, cam_a, cam_b, patch, stride=6):
    _, dep_a, blk_a, lum_a = P.render(world, tex, cam_a)
    _, _, _, lum_b = P.render(world, tex, cam_b)
    tvec = np.asarray(cam_b, float) - np.asarray(cam_a, float)
    pts, Z, Zc, conf, epi, okalg = P.parallax_depth(lum_a, lum_b, tvec, stride=stride,
                                                   patch=patch, n_coarse=97, n_fine=15)
    cc, rr = pts[:, 0].astype(int), pts[:, 1].astype(int)
    gt = dep_a[rr, cc]
    m = okalg & np.isfinite(Z) & (gt > 0.5) & (gt < 30) & (conf > 1.05)
    if m.sum() < 20:
        return None
    e = np.abs(Z - gt)[m]
    # 剔除离群后的"内点"中位（模拟左右一致性检查的效果）
    inl = e < np.percentile(e, 70)
    return dict(n=int(m.sum()), med=float(np.median(e)), p90=float(np.percentile(e, 90)),
                ok05=float((e < 0.5).mean()), ok1=float((e < 1).mean()),
                med_in=float(np.median(e[inl])))

world, tex = P.build_world(), P.tile_textures()
base = (12.0, P.CAM_Y, 20.0)
cases = {"侧移1格": (13.0, P.CAM_Y, 20.0), "直走1格": (12.0, P.CAM_Y, 19.0)}
for cname, cb in cases.items():
    print(f"\n=== {cname} ===")
    print(f"{'patch':>5} {'有效点':>6} {'中位':>7} {'P90':>7} {'<0.5格':>7} {'<1格':>6} {'内点中位':>8}")
    for pt in PATCHES:
        r = eval_patch(world, tex, base, cb, pt)
        if r is None:
            print(f"{pt:5d}  --"); continue
        print(f"{pt:5d} {r['n']:6d} {r['med']:7.3f} {r['p90']:7.3f} "
              f"{100*r['ok05']:6.1f}% {100*r['ok1']:5.1f}% {r['med_in']:8.3f}")
