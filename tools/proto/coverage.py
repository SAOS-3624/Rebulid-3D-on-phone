"""可信点的空间覆盖：直走时画面中心到底还剩多少可信点？"""
import numpy as np, parallax_depth as P
from ablation import one

world, tex = P.build_world(), P.tile_textures()
base_cam = (12.0, P.CAM_Y, 20.0)
r0 = 3
for name, cb, epi_center in [("侧移1格（极点在图外）", (13.0, P.CAM_Y, 20.0), False),
                             ("直走1格（极点=画面中心）", (12.0, P.CAM_Y, 19.0), True)]:
    Za, gt, ca, lr, b = one(base_cam, cb, 7)
    keep = b & (ca > 1.05) & lr
    cc = (np.arange(3, P.W, 6))[None, :].repeat(len(np.arange(3, P.H, 6)), 0).ravel()
    rr = (np.arange(3, P.H, 6))[:, None].repeat(len(np.arange(3, P.W, 6)), 1).ravel()
    d = np.hypot(cc + 0.5 - P.CX, rr + 0.5 - P.CY)
    print(f"\n=== {name} ===  可信点 {keep.sum()}")
    for lo, hi, tag in [(0, 30, "中心 r<30px"), (30, 70, "r 30~70"), (70, 1e9, "r>70px")]:
        s = keep & (d >= lo) & (d < hi)
        tot = ((d >= lo) & (d < hi) & b).sum()
        e = np.abs(Za - gt)[s]
        rate = 100 * s.sum() / max(tot, 1)
        extra = f" 中位 {np.median(e):.3f} 格" if len(e) > 5 else " 无可信点"
        print(f"  {tag:12s}: 点位 {tot:4d} → 可信 {s.sum():4d} ({rate:4.1f}%){extra}")
