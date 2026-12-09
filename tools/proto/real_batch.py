"""批量：不同素材 × 不同帧间隔，看光度增益与存活率。"""
import sys
import numpy as np
import real_test as R

REAL = "/c/Users/10437/Desktop/conference/"
GAME = "/d/Record Vedio/"

CLIPS = [
    ("真实·白天步道", REAL + "DSC_1289.MOV", 60),
    ("真实·室内讲座", REAL + "DSC_1282.MOV", 60),
    ("真实·夜间道路", REAL + "DSC_1274.MOV", 60),
    ("真实·白天岩石", REAL + "DSC_1252.MOV", 60),
    ("游戏·开放世界FPS", GAME + "2024-05-21 21-50-47.mp4", 90),
    ("游戏·第三人称街道", GAME + "2026-08-10 06-59-44.mp4", 80),
    ("游戏·暗场景", GAME + "2024-06-26 21-12-54.mp4", 90),
    ("游戏·白天远景", GAME + "2024-06-28 11-23-50.mp4", 90),
]

print(f"{'素材':<18}{'gap':>5}{'帧数':>7}{'特征内点':>9}{'旋转°':>7}{'存活':>7}{'光度增益':>9}")
rows = []
for name, path, fov in CLIPS:
    for gap in (4, 8, 16, 32):
        try:
            r = R.run(path, gap=gap, fov=fov, at=0.3, z_lo=1.5, z_hi=300, tag=name)
        except Exception as e:
            print(f"  [{name}] gap={gap} 异常 {type(e).__name__}: {e}")
            continue
        if r:
            print(f"{'':18}{gap:>5}{'':7}{r['pose']['n_in']:>9}{r['rot']:>7.2f}"
                  f"{r['keep']:>7}{100*r['gain']:>8.1f}%")
            rows.append((name, gap, r['keep'], r['gain'], r['rot'], r['pose']['n_in']))
    print()
np.save("batch_rows.npy", np.array(rows, dtype=object), allow_pickle=True)
