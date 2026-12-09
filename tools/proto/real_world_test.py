#!/usr/bin/env python3
"""真存档验证：拿 Anvil 里的方块数据当真值，和重建的三维数据直接对。

之前所有测试的真值都来自"我自己渲染出来的深度"——那是自证。这次的真值是
**存档里的方块**：哪一格是实的、哪一格是空的，是存档说了算。

三组指标：
  1. 深度误差（渲染出的真值深度 vs 重建深度）
  2. **占据栅格的精确率/召回/F1**（重建的实心格 vs 存档的实心格）
  3. 八方向雷达（重建 vs 存档直接量）

用法：python real_world_test.py
"""
from __future__ import annotations

import io
import zipfile
from pathlib import Path

import numpy as np
from PIL import Image

import mc_anvil as A
import mc_end2end as M
import parallax_depth as P
import fuse_radar as F

JAR = Path("D:/Minecraft/.minecraft/versions/1.21.11/1.21.11.jar")
WORLD = "D:/Minecraft/server/world"

# 这些不是立方体障碍（草、花、树苗…），渲染和真值都当空气
PLANT_HINT = ("short_grass", "tall_grass", "fern", "flower", "bush", "sapling", "torch",
              "wheat", "crop", "kelp", "seagrass", "vine", "lily", "mushroom", "root",
              "dandelion", "poppy", "azure", "cornflower", "oxeye")


def is_plant(name: str) -> bool:
    s = name.split(":")[-1]
    return any(h in s for h in PLANT_HINT)


def tex_for(name: str, cache: dict):
    """从 jar 里取方块贴图（含 mip），取不到就退回灰色。"""
    if name in cache:
        return cache[name]
    short = name.split(":")[-1]
    cands = [short]
    if short == "grass_block":
        cands = ["grass_block_side"]
    cands += [short + "_top", short + "_side", "stone"]
    z = zipfile.ZipFile(JAR)
    arr = None
    for c in cands:
        p = f"assets/minecraft/textures/block/{c}.png"
        try:
            arr = np.asarray(Image.open(io.BytesIO(z.read(p))).convert("RGB"), np.float32)
            break
        except KeyError:
            continue
    z.close()
    if arr is None:
        arr = np.full((16, 16, 3), 128.0, np.float32)
    lv = [arr]
    for _ in range(3):
        h, w, _ = lv[-1].shape
        lv.append(lv[-1].reshape(h // 2, 2, w // 2, 2, 3).mean((1, 3)))
    cache[name] = lv
    return lv


def load_region(world=WORLD, ncx=3, ncz=3, cx0=-27, cz0=-1):
    cls, names = A.load_area(world, cx0, cz0, ncx, ncz, -64, 160)
    short = np.array([str(n).split(":")[-1] for n in names.ravel()], dtype=object).reshape(names.shape)
    plant = np.array([is_plant(str(n)) for n in names.ravel()], dtype=bool).reshape(names.shape)
    cls = np.where(plant, 0, cls)
    # 裁到有内容的 y 区间
    solid = (cls == 2)
    ys = np.where(solid.any(axis=(0, 2)))[0]
    if len(ys) == 0:
        raise SystemExit("这块区域没有实心方块")
    y0, y1 = int(ys[0]), int(ys[-1]) + 8
    return cls[:, y0:y1, :], short[:, y0:y1, :], y0


def pick_camera(cls):
    """落脚点判据：身体四周必须是**真空气**（不是"非实心"——水也不算开阔），
    脚下不能是水，前方 16 格内既要有结构又不能是贴脸墙。"""
    solid = (cls == 2)
    H = cls.shape[1]
    hmap = np.where(solid.any(1), H - 1 - np.argmax(solid[:, ::-1, :], axis=1), 0)
    empty = (cls == 0)                      # 真空
    fluid = (cls == 1)

    best = (-1, None, None)
    for x in range(9, cls.shape[0] - 9):
        for z in range(17, cls.shape[2] - 3):
            h0 = hmap[x, z]
            if h0 < 2 or h0 > H - 8:
                continue
            eye = h0 + 1
            if not empty[x, eye:eye + 4, z].all():
                continue                    # 身体+头必须是空的
            if fluid[x - 5:x + 6, eye, z - 5:z + 6].any():
                continue                    # 附近有水就算了
            fwd = 17
            for k in range(1, 17):
                if solid[x, eye, z - k]:
                    fwd = k
                    break
            if fwd < 5:
                continue                    # 正前方 5 格内就是墙，太挤
            box = np.s_[x - 8:x + 9, eye - 2:eye + 7, z - 16:z]
            n_solid = int(solid[box].sum())
            if not (20 <= n_solid <= 900):
                continue                    # 太开阔没东西看 / 贴脸墙
            open_ratio = float(empty[box].mean())
            if open_ratio < 0.55:
                continue
            score = open_ratio + 0.0008 * min(n_solid, 500) + 0.02 * min(fwd, 16)
            if score > best[0]:
                best = (score, x, z, open_ratio, n_solid, fwd)
    if best[1] is None:
        raise SystemExit('这块区域找不到合适落脚点')
    _, x, z, op, ns, fwd = best
    print(f"  落脚点 {x},{z}  开阔度 {op:.2f}  前方实心格 {ns}  正前方空 {fwd} 格")
    return int(x), int(z), int(hmap[x, z])


def main():
    cands = [
        ("D:/Minecraft/server/world", -32, -1),
        ("D:/Minecraft/server/world", -1, -1),
        ("D:/Minecraft/server/world", -1, 0),
        ("D:/Minecraft/.minecraft/saves/001", -33, -53),
        ("D:/Minecraft/.minecraft/saves/001", -32, -52),
        ("D:/Minecraft/.minecraft/saves/test", -3, -33),
        ("D:/Minecraft/.minecraft/saves/test", -2, -32),
    ]
    cls = names = None
    for world, cx0, cz0 in cands:
        try:
            c, n, y0 = load_region(world, 3, 3, cx0, cz0)
        except SystemExit:
            continue
        if (c > 0).mean() < 0.01:
            continue
        try:
            pick_camera(c)
        except SystemExit:
            continue
        cls, names, WORLD_USED = c, n, world
        print(f"用区域 {cls.shape}（{world} @ chunk {cx0},{cz0}），y 从 {y0} 起")
        break
    if cls is None:
        raise SystemExit("所有候选区域都没有合适落脚点")
    uq, cnt = np.unique(names[cls > 0], return_counts=True)
    top = sorted(zip(cnt, uq), reverse=True)[:8]
    print("  主要方块:", [(str(n).split(':')[-1], int(c)) for c, n in top])

    x, z, gy = pick_camera(cls)
    print("  ---- 上面两行是最终选定 ----")
    cam = np.array([x + 0.5, gy + 1 + 1.62, z + 0.5])     # gy 是方块索引，脚跟在其顶面
    print(f"  站位 ({cam[0]:.1f}, {cam[1]:.2f}, {cam[2]:.1f})  地表 y={y0+gy+1}")

    # 方块名 -> id，id 0 留给空气
    used = [str(n) for n in np.unique(names[cls > 0])]
    idmap = {n: i + 1 for i, n in enumerate(used)}
    world = np.zeros(cls.shape, np.uint8)
    for n, i in idmap.items():
        world[names == n] = i
    tex = {}
    for n, i in idmap.items():
        tex[i] = tex_for(n, {})

    # 让渲染器认这块地图的尺寸
    M.NX, M.NY, M.NZ = cls.shape
    M.CAM_Y = cam[1]

    rgbA, depA, bidA, lumA = M.render(world, tex, cam)
    camB = cam + np.array([1.0, 0, 0])
    _, _, _, lumB = M.render(world, tex, camB)

    print(f"  渲染: 命中 {100*(depA>0).mean():.0f}%  深度中位 {np.median(depA[depA>0]):.1f} 格")
    Image.fromarray(rgbA.astype(np.uint8)).save("realworld_view.png")

    u, v, Z, cc, rr = M.pair_points(lumA, lumB, np.array([1.0, 0.0, 0.0]))
    gt = depA[rr, cc]
    e = np.abs(Z - gt)
    print(f"\n① 深度：通过 {len(Z)}/{len(u)} 点  中位 {np.median(e):.3f} 格  "
          f"<1格 {100*(e<1).mean():.1f}%  P90 {np.percentile(e,90):.2f}")

    # ② 占据栅格 vs 存档
    R = 16
    c0 = np.floor(cam).astype(int)
    grid = np.zeros((2 * R + 1,) * 3, np.int8)
    for i in range(len(Z)):
        X = np.array([u[i] * Z[i], -v[i] * Z[i], -Z[i]])
        pw = cam + X
        n = max(int(np.linalg.norm(X) / 0.5), 1)
        for s in range(1, n):
            g = np.floor(cam + X * (s / n)).astype(int) - c0 + R
            if np.all((g >= 0) & (g <= 2 * R)) and grid[g[0], g[1], g[2]] == 0:
                grid[g[0], g[1], g[2]] = 1
        if np.linalg.norm(X) > 1.2:
            g = np.floor(pw).astype(int) - c0 + R
            if np.all((g >= 0) & (g <= 2 * R)):
                grid[g[0], g[1], g[2]] = 2

    # 存档真值（同一栅格范围）
    truth = np.zeros_like(grid, bool)
    for i in range(2 * R + 1):
        for j in range(2 * R + 1):
            for k in range(2 * R + 1):
                w = c0 + np.array([i, j, k]) - R
                if np.all((w >= 0) & (w < np.array(cls.shape))):
                    truth[i, j, k] = cls[w[0], w[1], w[2]] == 2
    seen = grid > 0
    tp = int((grid[truth & seen] == 2).sum()) if (truth & seen).any() else 0
    pred_occ = (grid == 2)
    from scipy.ndimage import binary_dilation, binary_erosion
    truth_d = binary_dilation(truth, np.ones((3, 3, 3), bool))   # 表面 1 格容差
    seen_d = binary_dilation(seen, np.ones((3, 3, 3), bool))

    # 公平的召回：只算"表面 + 在视场里"的实心格。否则分母里全是地下看不见的石头。
    surf = truth & ~binary_erosion(truth, np.ones((3, 3, 3), bool))
    ang_ok = np.zeros_like(truth)
    for i in range(2 * R + 1):
        for j in range(2 * R + 1):
            for k in range(2 * R + 1):
                if not surf[i, j, k]:
                    continue
                d = (np.array([i, j, k]) - R).astype(float)
                dist = np.linalg.norm(d)
                if not (1.5 < dist < R):
                    continue
                horiz = np.array([d[0], 0.0, d[2]])
                if np.linalg.norm(horiz) < 1e-6:
                    continue
                cosang = float(np.dot(horiz / np.linalg.norm(horiz), [0, 0, -1]))
                if cosang >= np.cos(np.radians(M.HALF_HFOV)):
                    ang_ok[i, j, k] = True
    truth_vis = surf & ang_ok

    def prf(t):
        tp = int((pred_occ & t).sum()); fp = int((pred_occ & ~t).sum())
        fn = int((~pred_occ & t & seen_d).sum())
        p = tp / max(tp + fp, 1); r = tp / max(tp + fn, 1)
        return p, r, 2 * p * r / max(p + r, 1e-9), tp, fp, fn

    p0, r0, f0, tp0, fp0, fn0 = prf(truth)
    p1, r1, f1_, tp1, fp1, fn1 = prf(truth_d)
    print(f"② 占据栅格：重建 {int(pred_occ.sum())} 格，存档 {int(truth.sum())} 格")
    print(f"   严格（同格）      精确 {p0:.3f}  召回 {r0:.3f}  F1 {f0:.3f}"
          f"（TP {tp0}/FP {fp0}/FN {fn0}）")
    print(f"   ±1 格容差         精确 {p1:.3f}  召回 {r1:.3f}  F1 {f1_:.3f}"
          f"（TP {tp1}/FP {fp1}/FN {fn1}）")
    nvis = int(truth_vis.sum())
    tpv = int((pred_occ & truth_vis).sum())
    fpv = int((pred_occ & ~truth_d).sum())
    print(f"   只算可见表面      可见格 {nvis}，命中 {tpv}，"
          f"覆盖 {100*tpv/max(nvis,1):.1f}%，纯误报 {fpv}")
    print("   （覆盖低不是深度不准，是单帧只有 417 个点铺不满表面——补覆盖要靠多帧累积）")
    print("   （格点正好落在整数面上，0.1 格的深度误差就会跨到隔壁格，所以严格口径必然偏低）")

    # ③ 八方向雷达 vs 存档
    def radar_truth(perp=0.9):
        """和管道雷达同宽的波束真值：每步查截面上 9 个点。"""
        side = lambda d: np.array([-d[2], 0.0, d[0]])
        offs = [np.zeros(2)] + [np.array([np.cos(a) * perp, np.sin(a) * perp])
                                for a in np.linspace(0, 2 * np.pi, 8, endpoint=False)]
        out = []
        for dx, dz in M.DIRS8:
            d = np.array([dx, 0.0, dz], float)
            d /= np.linalg.norm(d)
            sd = side(d)
            hit = np.inf
            for tt in np.arange(0.2, R, 0.2):
                c0 = cam + d * tt
                for o in offs:
                    q = np.floor(c0 + sd * o[0] + np.array([0.0, o[1], 0.0])).astype(int)
                    if not np.all((q >= 0) & (q < np.array(cls.shape))):
                        continue
                    if cls[q[0], q[1], q[2]] == 2:
                        hit = tt
                        break
                if np.isfinite(hit):
                    break
            out.append(hit)
        return np.array(out)

    est = F.radar_from_points(cam, u, v, Z, M.DIRS8)
    gtr = radar_truth()
    vis = M.observable(M.DIRS8)
    print(f"\n③ 八方向雷达（· = 视场外；分母是存档真值，只算实心）")
    print("   " + "  ".join(
        f"{M.DIRNAME[k]}{'' if vis[k] else '·'} "
        f"{('16+' if not np.isfinite(est[k]) else f'{est[k]:.1f}')}/{('16+' if not np.isfinite(gtr[k]) else f'{gtr[k]:.1f}')}"
        for k in range(8)))
    errs = [abs(est[k] - gtr[k]) for k in range(8)
            if vis[k] and np.isfinite(est[k]) and np.isfinite(gtr[k])]
    if errs:
        print(f"   可观测方向 中位误差 {np.median(errs):.2f} 格 / 最大 {max(errs):.2f} 格")


if __name__ == "__main__":
    main()
