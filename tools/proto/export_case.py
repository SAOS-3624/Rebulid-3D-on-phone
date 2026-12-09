"""把一对真存档帧导成裸数据，给 JS 那边评。"""
import json, struct
from pathlib import Path
import numpy as np
import mc_end2end as M, real_world_test as R

OUT = Path("D:/deepseek/3-Life/dsh-play-now/tools/proto/case")
OUT.mkdir(exist_ok=True)

cands = [("D:/Minecraft/.minecraft/saves/001", -33, -53),
         ("D:/Minecraft/server/world", -32, -1)]
for world, cx0, cz0 in cands:
    try:
        cls, names, y0 = R.load_region(world, 3, 3, cx0, cz0)
        x, z, gy = R.pick_camera(cls); break
    except SystemExit: continue
used = [str(n) for n in np.unique(names[cls > 0])]
idmap = {n: i + 1 for i, n in enumerate(used)}
w_arr = np.zeros(cls.shape, np.uint8)
for n, i in idmap.items(): w_arr[names == n] = i
tex = {i: R.tex_for(n, {}) for n, i in idmap.items()}
M.NX, M.NY, M.NZ = cls.shape
cam = np.array([x + 0.5, gy + 1 + 1.62, z + 0.5])
rgbA, depA, _, lumA = M.render(w_arr, tex, cam)
_, _, _, lumB = M.render(w_arr, tex, cam + np.array([1.0, 0, 0]))

def u8(a):
    lo, hi = float(a.min()), float(np.ptp(a))
    return np.clip((a - lo) / max(hi, 1e-6) * 255, 0, 255).astype(np.uint8)

u8(lumA).tofile(OUT / "left.u8")
u8(lumB).tofile(OUT / "right.u8")
depA.astype(np.float32).tofile(OUT / "gt.f32")
(OUT / "meta.json").write_text(json.dumps(
    {"w": M.R_W, "h": M.R_H, "f": float(M.FX), "B": 1.0,
     "src": world, "cam": cam.tolist()}), encoding="utf-8")
print(f"导出 {OUT}  w={M.R_W} h={M.R_H} f={M.FX:.2f}")
