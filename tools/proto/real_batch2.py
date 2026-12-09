"""真实素材：位姿细化前 vs 后。"""
import numpy as np
import real_test as R

REAL = "C:/Users/10437/Desktop/conference/"
GAME = "D:/Record Vedio/"
CLIPS = [
    ("真实·白天步道", REAL + "DSC_1289.MOV", 60),
    ("真实·室内讲座", REAL + "DSC_1282.MOV", 60),
    ("真实·夜间道路", REAL + "DSC_1274.MOV", 60),
    ("真实·白天岩石", REAL + "DSC_1252.MOV", 60),
    ("真实·白天步道2", REAL + "DSC_1305.MOV", 60),
    ("游戏·开放世界FPS", GAME + "2024-05-21 21-50-47.mp4", 90),
    ("游戏·第三人称街道", GAME + "2026-08-10 06-59-44.mp4", 80),
    ("游戏·白天远景", GAME + "2024-06-28 11-23-50.mp4", 90),
]
print(f"{'素材':<16}{'gap':>4}{'内点':>6}{'旋转°':>7} | {'无细化':>9}{'存活':>6} | {'细化Δyaw':>9}{'Δpitch':>7}{'增益':>9}{'存活':>6}")
rows = []
for name, path, fov in CLIPS:
    for gap in (8, 16):
        a = R.run(path, gap=gap, fov=fov, at=0.3, z_lo=1.5, z_hi=300, tag=name, refine=False)
        b = R.run(path, gap=gap, fov=fov, at=0.3, z_lo=1.5, z_hi=300, tag=name, refine=True)
        if a and b:
            print(f"{name:<16}{gap:>4}{a['pose']['n_in']:>6}{a['rot']:>7.2f} | "
                  f"{100*a['gain']:>8.1f}%{a['keep']:>6} | "
                  f"{b.get('dyaw',0):>9.2f}{b.get('dpitch',0):>7.2f}"
                  f"{100*b['gain']:>8.1f}%{b['keep']:>6}")
            rows.append((name, gap, a['gain'], b['gain'], a['keep'], b['keep']))
np.save("batch2.npy", np.array(rows, dtype=object), allow_pickle=True)
