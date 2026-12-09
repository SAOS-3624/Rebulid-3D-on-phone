#!/usr/bin/env python3
"""space3d 合成世界 —— 真值数据集生成器（第 1 步的地基）

造 5 个世界（room / street / forest / stairs / open），每个沿一条可走路径取 20 个
视角；每个视角再**向右侧移 1 米**取第二帧 —— 合成一个已校正的立体对
（直走测不出正前方，见 `docs/交接-三维重建与寻路-20261130.md` §1.2）。

真值是**解析式**的：世界本身就是一串轴对齐盒子（AABB），
  · 逐像素深度 = 光线与盒子的精确交点 → 免费且完美
  · 表面误差   = 重建点到所有盒子外表面的最小距离 → 精确，不受体素量化污染
  · 覆盖率     = GT 表面采样点中被"看得见 + 重建出来"的比例
所以这个世界既是渲染素材，也是标尺。**没有真值不要往下走。**

输出（每个场景一个目录）：
  rgb/<id>.png        彩色（640x360）
  depth/<id>.u16.z    逐像素深度真值，uint16 毫米，zlib 压缩（0 = 天空）
  meta.json           内参 / 位姿 / 配对 / 包围盒 / 相机约定
  world.json          世界图元（AABB + 材质），供评估器做解析式真值

用法：
  python space3d/tools/gen_scenes.py                  # 全部
  python space3d/tools/gen_scenes.py --only room      # 单个
  python space3d/tools/gen_scenes.py --preview room   # 只渲一帧看效果
"""
from __future__ import annotations

import argparse
import io
import json
import zipfile
import zlib
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]          # space3d/
DATA = ROOT / "data"
JAR = Path("D:/Minecraft/.minecraft/versions/1.21.11/1.21.11.jar")

W, H = 640, 360
VFOV = 70.0
F = (H / 2) / np.tan(np.radians(VFOV / 2))          # 257.05 px
CX, CY = W / 2 - 0.5, H / 2 - 0.5

EYE = 1.62          # 眼高（MC 玩家眼高）
SIDE = 1.0          # 长基线（米）：远处准
SIDE_SHORT = 0.31   # 短基线（米）：近处密，且不是 0.1 的整数倍（避免贴图周期混叠）

# 材质 → 贴图名（1.21.11.jar 里的 block/*.png）
MATS = [
    "stone", "stone_bricks", "cobblestone", "mossy_cobblestone",
    "oak_planks", "oak_log", "oak_leaves", "dirt",
    "grass_block_top", "grass_block_side", "sand", "gravel",
    "brick", "deepslate", "white_wool", "iron_block",
]
MID = {m: i + 1 for i, m in enumerate(MATS)}

# MC 风格的面亮度：顶面最亮，±z 中等，±x 最暗 —— 给 SGM 一点形状线索
FACE_SHADE = {"top": 1.00, "bottom": 0.45, "z": 0.80, "x": 0.62}


# ─────────────────────────────────────────────────────────────── 贴图
# MC 里这几张图是**灰度 + alpha + 生物群系染色**，直接 convert("RGB") 会变成黑块/灰块。
# 这里按平原群系上色，并把透明像素用不透明像素的均值填掉（我们不做 alpha test，
# 树叶当实心团更利于立体匹配）。
TINT = {
    "oak_leaves": (0.42, 0.66, 0.30),
    "grass_block_top": (0.56, 0.74, 0.35),
    "grass_block_side": (0.56, 0.74, 0.35),
}


def load_textures():
    """读 jar 里的方块贴图 → 4 级 mip（float32，[0,1]）。缺图用噪声兜底。"""
    out = {}
    rng = np.random.default_rng(0)
    zf = zipfile.ZipFile(JAR) if JAR.exists() else None
    for name in MATS:
        arr = None
        if zf is not None:
            try:
                img = Image.open(io.BytesIO(
                    zf.read(f"assets/minecraft/textures/block/{name}.png"))).convert("RGBA")
                a = np.asarray(img, dtype=np.float32) / 255.0
                rgb, al = a[..., :3], a[..., 3:4]
                if name in TINT:
                    self_lum = rgb.mean(-1, keepdims=True)
                    rgb = self_lum * np.array(TINT[name], np.float32)
                op = al[..., 0] > 0.5
                if op.any() and not op.all():                     # 透明像素填成不透明均值
                    rgb = np.where(op[..., None], rgb, rgb[op].mean(0))
                arr = np.clip(rgb, 0, 1)
            except KeyError:
                pass
        if arr is None:                                  # 兜底：程序化噪声
            base = rng.uniform(0.25, 0.75, 3).astype(np.float32)
            arr = np.clip(base + rng.normal(0, 0.10, (16, 16, 3)), 0, 1).astype(np.float32)
        lv = [arr]
        for _ in range(3):
            h, w, _ = lv[-1].shape
            lv.append(lv[-1].reshape(h // 2, 2, w // 2, 2, 3).mean((1, 3)))
        out[MID[name]] = lv
    return out


# ─────────────────────────────────────────────────────────────── 世界
class World:
    """一串轴对齐盒子。既是渲染素材，也是解析式真值。"""

    def __init__(self):
        self.lo, self.hi, self.mat = [], [], []

    def box(self, x0, y0, z0, x1, y1, z1, mat):
        assert x0 < x1 and y0 < y1 and z0 < z1, (x0, y0, z0, x1, y1, z1)
        self.lo.append((x0, y0, z0))
        self.hi.append((x1, y1, z1))
        self.mat.append(MID[mat])
        return self

    def arrays(self):
        return (np.array(self.lo, np.float64), np.array(self.hi, np.float64),
                np.array(self.mat, np.int32))

    def bounds(self):
        lo, hi, _ = self.arrays()
        return lo.min(0), hi.max(0)

    def occupied(self, p):
        """点是否在某个盒子里（解析，无网格）。p: (...,3)"""
        lo, hi, _ = self.arrays()
        p = np.asarray(p, np.float64)
        inside = np.all((p[..., None, :] >= lo) & (p[..., None, :] <= hi), axis=-1)
        return inside.any(-1)

    def to_json(self):
        lo, hi, mat = self.arrays()
        rev = {v: k for k, v in MID.items()}
        return [{"c": [*map(float, lo[i]), *map(float, hi[i])], "t": rev[int(mat[i])]}
                for i in range(len(lo))]


# ─────────────────────────────────────────────────────────────── 渲染
def clearance_ok(world, p, margin=0.35):
    """点周围 margin 米内没有实体？（只测 6 个轴向，够用且便宜）

    🔴 为什么"不在实体里"还不够：走廊只有 2.2 m 宽，侧移 1 m 之后相机离墙只剩 0.1 m，
    渲出来整屏一面墙、深度全在 zMin(0.3 m) 以内 —— 那一帧对重建零贡献，
    但对"人物在不在视野里"是灾难（人全被墙挡在画面外）。
    """
    for d in ((margin, 0, 0), (-margin, 0, 0), (0, 0, margin),
              (0, 0, -margin), (0, margin, 0), (0, -margin, 0)):
        if world.occupied(p + np.asarray(d, float))[()]:
            return False
    return True


def _jit(p, axis):
    """按 1 m 方块给纹理相位（0~1 世界单位）。同一个方块内恒定，不同方块不同。"""
    b = np.floor(p).astype(np.int64)
    h = (b[:, 0] * 73856093) ^ (b[:, 1] * 19349663) ^ (b[:, 2] * 83492791)
    h = (h ^ (axis * 2654435761)) & 0x7FFFFFFF
    return (h % 4096) / 4096.0


def _bright(p):
    """每个 1 m 方块一个亮度系数（0.82~1.18）。真实 MC 世界里相邻方块材质不同，
    这一项就是它的等价物 —— 只加相位抖动不够，周期性还在。"""
    b = np.floor(p).astype(np.int64)
    h = ((b[:, 0] * 1274126177) ^ (b[:, 1] * 2654435761) ^ (b[:, 2] * 40503)) & 0x7FFFFFFF
    return 0.82 + 0.36 * ((h % 4096) / 4096.0)


def render(world: World, tex, pos, yaw_deg, pitch_deg, w=W, h=H, f=F):
    """渲一帧。返回 (rgb uint8 HxWx3, depth float32 HxW)。

    射线用**未归一化**的方向 `d = u'·right + v'·up + fwd`（d·fwd = 1），
    所以命中参数 t 就**直接是前向深度 Z**，不需要再投影一次。
    """
    y, p = np.radians(yaw_deg), np.radians(pitch_deg)
    cy, sy, cp, sp = np.cos(y), np.sin(y), np.cos(p), np.sin(p)
    fwd = np.array([-sy * cp, -sp, cy * cp])
    right = np.array([-cy, 0.0, -sy])
    up = np.cross(right, fwd)

    uu = (np.arange(w) - (w / 2 - 0.5)) / f
    vv = ((h / 2 - 0.5) - np.arange(h)) / f
    U, V = np.meshgrid(uu, vv)
    d = (U[..., None] * right + V[..., None] * up + fwd).reshape(-1, 3)   # (P,3)
    o = np.asarray(pos, np.float64)

    lo, hi, mat = world.arrays()
    n = d.shape[0]
    with np.errstate(divide="ignore", invalid="ignore"):
        inv = 1.0 / d                                            # d==0 → ±inf
        t0 = (lo[None, :, :] - o) * inv[:, None, :]               # (P,B,3)
        t1 = (hi[None, :, :] - o) * inv[:, None, :]
        para = d[:, None, :] == 0                                 # 射线平行于该轴
        # 平行且起点在该轴板外 → 这盒子必然不命中；平行且板内 → 该轴不提供约束
        para_miss = para & ((o < lo) | (o > hi))[None, :, :]
        tn = np.where(para, -np.inf, np.minimum(t0, t1))
        tf = np.where(para, np.inf, np.maximum(t0, t1))
        tn = np.where(para_miss, np.inf, tn)
        tf = np.where(para_miss, -np.inf, tf)
        t_near = tn.max(-1)                                       # (P,B)
        t_far = tf.min(-1)
        hit = t_far > np.maximum(t_near, 1e-4)
        t_near = np.where(hit, np.maximum(t_near, 1e-4), np.inf)
        bid = t_near.argmin(-1)
        tb = t_near[np.arange(n), bid]

    fin = np.isfinite(tb)
    tb = np.where(fin, tb, 0.0)
    P = o[None, :] + d * tb[:, None]

    # 命中面：距哪个盒子面最近
    blo, bhi = lo[bid], hi[bid]
    dists = np.stack([np.abs(P - blo), np.abs(P - bhi)], -1)   # (P,3,2)
    flat = dists.reshape(n, 6)
    face = flat.argmin(-1)                                     # 0..2 = lo 面(x,y,z), 3..5 = hi 面
    axis = face % 3
    upper = face >= 3

    # UV（世界坐标直接平铺，和 MC 一样）+ 每个 1 m 方块一个随机相位
    #
    # 🔴 这个相位抖动**不是装饰**：MC 贴图周期正好 1 m，而侧移基线也常取 1 m，
    # 于是"贴图周期"和"视差"在整个深度范围内恒等 —— 每个深度假设的匹配代价都一样，
    # 立体匹配在数学上退化成猜。实测：加抖动之前 6 m 外有效像素率 ≈ 0，加了之后正常。
    uv = np.empty((n, 2), np.float64)
    for ax in range(3):
        m = axis == ax
        if not m.any():
            continue
        free = [k for k in range(3) if k != ax]
        uu = P[m, free[0]] + _jit(P[m], free[0])
        vv = P[m, free[1]] + _jit(P[m], free[1])
        uv[m, 0] = uu
        uv[m, 1] = vv

    # mip：按**纹理空间的解析导数**取（不是按距离猜）。
    # 平面上 t = (b_a − o_a)/d_a，沿像素走一步 s（= right/f 或 up/f）时
    #   dt = −t·s_a/d_a，  dP_k = dt·d_k + t·s_k
    # 掠射角下 |dP| 会爆掉，正是天花板/地面的摩尔纹来源。
    # 不做这一步，SGM 会把这些高频条纹当真纹理去匹配。
    fp = np.zeros(n)
    da = np.take_along_axis(d, axis[:, None], 1)[:, 0]
    with np.errstate(divide="ignore", invalid="ignore"):
        for s, sk in ((right / f, 1), (up / f, 2)):
            dt = -tb * s[axis] / da
            dP = dt[:, None] * d + tb[:, None] * s[None, :]
            fpk = np.abs(dP) * 16.0                                   # 每像素跨多少纹素
            fp = np.maximum(fp, fpk.max(-1))
    fp = np.where(fin & np.isfinite(fp), fp, 1.0)
    lvl = np.clip(np.floor(np.log2(np.maximum(fp, 1.0))), 0, 3).astype(np.int32)

    rgb = np.zeros((n, 3), np.float32)
    rgb[~fin] = np.array([0.62, 0.74, 0.90], np.float32)       # 天空
    for mid, levels in tex.items():
        m = fin & (mat[bid] == mid)
        if not m.any():
            continue
        u_, v_, lv_ = uv[m, 0], uv[m, 1], lvl[m]
        col = np.zeros((m.sum(), 3), np.float32)
        for L in range(4):
            sel = lv_ == L
            if not sel.any():
                continue
            s = 16 >> L
            px = np.mod(np.floor(u_[sel] * s), s).astype(np.int32)
            py = np.mod(np.floor(v_[sel] * s), s).astype(np.int32)
            col[sel] = levels[L][py, px]
        # 面亮度：顶面 / 侧面 / 底面
        shade = np.full(m.sum(), FACE_SHADE["top"], np.float32)
        sel_z = axis[m] == 2
        sel_x = axis[m] == 0
        shade[sel_z] = FACE_SHADE["z"]
        shade[sel_x] = FACE_SHADE["x"]
        shade[(axis[m] == 1) & ~upper[m]] = FACE_SHADE["bottom"]
        shade *= _bright(P[m])                                  # 逐方块亮度扰动
        rgb[m] = col * shade[:, None]

    depth = np.where(fin, tb, 0.0).astype(np.float32)
    return (np.clip(rgb, 0, 1).reshape(h, w, 3) * 255).astype(np.uint8), depth.reshape(h, w)


# ─────────────────────────────────────────────────────────────── 场景
def scene_room():
    """室内 8×6 + 一条走廊：门洞、桌子、货架、箱子。考验"墙在哪/门通不通"。"""
    w = World()
    w.box(0, -0.1, 0, 8, 0, 6, "oak_planks")                    # 地板
    w.box(0, 2.6, 0, 8, 2.7, 6, "oak_planks")                   # 天花板
    w.box(-0.2, 0, -0.2, 0, 2.6, 6.2, "stone_bricks")           # 左墙
    w.box(8, 0, -0.2, 8.2, 2.6, 6.2, "stone_bricks")            # 右墙
    w.box(-0.2, 0, -0.2, 8.2, 2.6, 0, "stone_bricks")           # 后墙
    w.box(-0.2, 0, 6, 3.4, 2.6, 6.2, "stone_bricks")            # 前墙（门洞 x∈[3.4,4.6]）
    w.box(4.6, 0, 6, 8.2, 2.6, 6.2, "stone_bricks")
    w.box(3.4, 2.1, 6, 4.6, 2.6, 6.2, "stone_bricks")           # 门楣
    # 走廊
    w.box(2.9, -0.1, 6, 5.1, 0, 10, "oak_planks")
    w.box(2.9, 2.35, 6, 5.1, 2.45, 10, "white_wool")
    w.box(2.7, 0, 6, 2.9, 2.6, 10.2, "stone_bricks")
    w.box(5.1, 0, 6, 5.3, 2.6, 10.2, "stone_bricks")
    w.box(2.7, 0, 10, 5.3, 2.6, 10.2, "stone_bricks")
    # 家具
    w.box(2.0, 0, 2.0, 3.4, 0.75, 3.0, "oak_planks")            # 桌
    w.box(4.6, 0, 2.4, 5.2, 0.5, 3.0, "oak_log")                # 凳
    w.box(0, 1.2, 4.0, 0.35, 2.0, 5.6, "oak_log")               # 壁架
    w.box(6.0, 0, 1.0, 6.8, 0.9, 1.8, "cobblestone")            # 箱
    w.box(5.0, 0, 4.4, 5.5, 2.6, 4.9, "stone_bricks")           # 柱
    w.box(1.2, 0.75, 2.2, 1.6, 1.05, 2.6, "iron_block")         # 桌上小物
    return w


def scene_street():
    """街道：4 米车道 + 两侧 6 米高的楼，有门洞和路灯。考验长条形空间的远端精度。"""
    w = World()
    w.box(-2, -0.1, -4, 6, 0, 30, "gravel")                     # 路面
    w.box(-4, -0.1, -4, -2, 0.15, 30, "stone_bricks")           # 左人行道
    w.box(6, -0.1, -4, 8, 0.15, 30, "stone_bricks")             # 右人行道
    # 左侧楼：沿 z 分三段，留两个门洞
    for z0, z1 in ((-4, 4), (6, 14), (16, 30)):
        w.box(-8, 0, z0, -4, 6, z1, "stone_bricks")
    w.box(-8, 2.4, 4, -4, 6, 6, "stone_bricks")                 # 门楣 1
    w.box(-8, 2.4, 14, -4, 6, 16, "stone_bricks")               # 门楣 2
    # 右侧楼
    for z0, z1 in ((-4, 8), (10, 20), (22, 30)):
        w.box(8, 0, z0, 12, 6, z1, "brick")
    w.box(8, 2.4, 8, 12, 6, 10, "brick")
    w.box(8, 2.4, 20, 12, 6, 22, "brick")
    # 路灯
    for z in (0, 8, 16, 24):
        w.box(0.2, 0.15, z, 0.35, 3.4, z + 0.15, "iron_block")
        w.box(-0.2, 3.4, z - 0.15, 0.6, 3.55, z + 0.3, "white_wool")
        w.box(3.8, 0.15, z + 3, 3.95, 3.4, z + 3.15, "iron_block")
    # 路上的东西
    w.box(1.0, 0, 11, 1.9, 0.9, 11.9, "oak_planks")
    w.box(2.4, 0, 12.2, 3.0, 0.6, 12.8, "cobblestone")
    w.box(0.6, 0.15, 21, 1.2, 1.9, 21.6, "oak_log")
    return w


def scene_forest():
    """树林：树干 + 树冠，地面平坦。考验遮挡与细长结构（树干只有 0.4 米宽）。"""
    rng = np.random.default_rng(7)
    w = World()
    w.box(-12, -0.1, -6, 12, 0, 26, "grass_block_top")
    placed = []
    while len(placed) < 22:
        x, z = rng.uniform(-10, 10), rng.uniform(-4, 24)
        if abs(x) < 2.2 and -2 < z < 22:                        # 留一条走道
            continue
        if any((x - a) ** 2 + (z - b) ** 2 < 9 for a, b in placed):
            continue
        placed.append((x, z))
        hgt = rng.uniform(3.6, 5.4)
        w.box(x - 0.2, 0, z - 0.2, x + 0.2, hgt, z + 0.2, "oak_log")
        r = rng.uniform(1.1, 1.7)
        w.box(x - r, hgt - 1.2, z - r, x + r, hgt + 0.9, z + r, "oak_leaves")
        w.box(x - r * 0.6, hgt + 0.9, z - r * 0.6, x + r * 0.6, hgt + 1.5, z + r * 0.6, "oak_leaves")
    for _ in range(8):                                          # 石头
        x, z = rng.uniform(-9, 9), rng.uniform(-3, 23)
        if abs(x) < 2.5:
            continue
        s = rng.uniform(0.3, 0.7)
        w.box(x - s, 0, z - s, x + s, s * 1.2, z + s, "mossy_cobblestone")
    return w


def scene_stairs():
    """楼梯：0.25 米一级往上 8 级 + 平台 + 栏杆。考验"地面平不平"这个已知短板。"""
    w = World()
    w.box(-1, -0.1, -6, 7, 0, 2, "stone_bricks")                # 下层地面
    for i in range(8):                                          # 台阶：每级 0.3 深、0.25 高
        z0 = 2 + i * 0.3
        w.box(-1, 0, z0, 7, 0.25 * (i + 1), z0 + 0.3, "stone_bricks")
    top = 0.25 * 8
    w.box(-1, -0.1, 2 + 8 * 0.3, 7, top, 12, "stone_bricks")    # 上层平台
    w.box(-1.2, 0, -6.2, -1, top + 1.0, 2, "stone_bricks")      # 侧墙（下层）
    w.box(7, 0, -6.2, 7.2, top + 1.0, 2, "stone_bricks")
    w.box(-1.2, 0, -6.2, 7.2, top + 1.0, -6, "stone_bricks")    # 远端墙
    # 台阶两侧矮墙（跟随台阶升高，形成扶手墙面）
    for i in range(8):
        z0 = 2 + i * 0.3
        w.box(-1.2, 0, z0, -1, 0.25 * (i + 1) + 0.9, z0 + 0.3, "cobblestone")
        w.box(7, 0, z0, 7.2, 0.25 * (i + 1) + 0.9, z0 + 0.3, "cobblestone")
    w.box(-1.2, 0, 4.4, -1, top + 0.9, 12, "cobblestone")
    w.box(7, 0, 4.4, 7.2, top + 0.9, 12, "cobblestone")
    w.box(2, top, 8, 3, top + 1.2, 9, "oak_planks")             # 平台上放个箱子
    w.box(0, top, 4, 5, top + 2.6, 4.2, "stone_bricks")         # 平台上一堵矮墙
    return w


def scene_open():
    """开阔地：只放远物（8~26 米）。考验远距离与"几乎没有纹理"的地面。"""
    w = World()
    w.box(-30, -0.1, -30, 30, 0, 30, "grass_block_top")
    for x, z, s in ((-9, 12, 1.1), (7, 16, 0.8), (-14, 22, 1.4), (16, 8, 0.9), (3, 24, 1.2)):
        w.box(x - s, 0, z - s, x + s, s * 1.3, z + s, "mossy_cobblestone")
    for x in range(-8, 9, 2):                                   # 一道木栅栏（12 米外）
        w.box(x - 0.1, 0, 11.9, x + 0.1, 1.1, 12.1, "oak_log")
    w.box(-8, 0.9, 11.9, 8, 1.05, 12.05, "oak_planks")
    for x in (-20, -12, 20, 24):                                # 远处树线
        w.box(x - 0.4, 0, 25, x + 0.4, 6, 25.8, "oak_log")
        w.box(x - 2.2, 4.4, 23, x + 2.2, 7.6, 27.6, "oak_leaves")
    w.box(-1.2, 0, 5, -1.0, 2.2, 5.2, "iron_block")             # 近处一根杆（参照）
    return w


# ─────────────────────────────────────────────────────────────── 动态物体（人）
#
# 动态物体在双目里天然是**坏深度**：两帧之间它自己动了，视差是假的。
# 它的价值不是"这是个人"，而是"这些像素别信"。所以这里只需要"贴上去 + 给真值掩膜"。
#
# 人形贴片是 `tools/make_cutouts.py` 从真实照片里用 YOLO 自己抠出来的 ——
# 合成世界里摆方块当人，YOLO 认不出来，那就没法验证"遮罩 → 融合"这条路。

CUTOUTS = []
CUTOUT_DIR = ROOT / "models" / "cutouts"


def load_cutouts():
    global CUTOUTS
    if CUTOUTS:
        return CUTOUTS
    for f in sorted(CUTOUT_DIR.glob("person-*.png")):
        a = np.asarray(Image.open(f).convert("RGBA"), dtype=np.float32) / 255.0
        CUTOUTS.append({"rgba": a, "h": a.shape[0], "w": a.shape[1]})
    return CUTOUTS


def poly_point(pts, s):
    """折线上按弧长取点，返回 (x, z, 单位切向)。"""
    P = np.asarray([(p[0], p[1]) for p in pts], np.float64)
    seg = np.linalg.norm(np.diff(P, axis=0), axis=1)
    cum = np.concatenate([[0], np.cumsum(seg)])
    total = cum[-1]
    s = float(np.clip(s, 0, total))
    k = int(np.clip(np.searchsorted(cum, s, side="right") - 1, 0, len(seg) - 1))
    u = 0.0 if seg[k] == 0 else (s - cum[k]) / seg[k]
    xy = P[k] * (1 - u) + P[k + 1] * u
    d = (P[k + 1] - P[k]) / (seg[k] if seg[k] > 0 else 1)
    return xy[0], xy[1], d


# 「跟拍」走法：(沿路径的提前量 m, 横向偏置 m, 摆动幅度 m, 摆动周期 s, 身高 m, 贴片)
#
# 🔴 为什么让人物跟着相机的路径参数走：**这不是人群模拟，是把测试条件控住**。
# 一开始按"自由行走"设计，20 个视角里只有 8 个拍到人 —— 相机走到走廊时人早落在身后了，
# 那样测出来的数字没有说服力。这里让每个人都待在相机前方 ~2.5 m 并小幅摆动：
# 视野内率接近 100%，而"摆动"保证成对两帧之间人真的挪了位置（视差仍然是假的）。
DYNAMIC_FOLLOW = {
    "room": [(3.2, 0.95, 0.55, 6.0, 1.72, 1),
             (4.6, -1.05, 0.65, 8.0, 1.66, 2),
             (2.2, -0.30, 0.35, 4.0, 1.75, 0)],
    "street": [(4.0, 1.0, 0.7, 7.0, 1.75, 0),
               (7.5, -1.3, 0.9, 10.0, 1.68, 2)],
    "open": [(3.6, 1.0, 0.7, 6.0, 1.74, 1),
             (6.2, -1.2, 0.9, 8.0, 1.70, 0)],
}

# 每个动态人物的走法：(脚底起点 xz, 终点 xz, 速度 m/s, 身高 m, 贴片序号)
DYNAMIC_PATHS = {
    "room": [((6.6, 1.2), (6.6, 4.6), 0.45, 1.72, 1),
             ((1.2, 8.6), (4.0, 9.2), 0.55, 1.66, 2)],
    "street": [((1.2, 2.0), (2.8, 24.0), 0.9, 1.75, 0),
               ((3.4, 26.0), (3.2, 6.0), 0.8, 1.68, 2)],
    "open": [((2.5, -3.0), (-3.0, 6.0), 0.7, 1.74, 1),
             ((-4.0, 9.0), (3.0, 4.0), 0.6, 1.70, 0)],
}


def person_view_pose(cam_pos, yaw, pitch, spec, t, y=0.0):
    """把人物放在**当前视线前方** dist 米、侧向 lat 米处，叠加横向摆动。

    为什么用"贴着视线"而不是"独立行走"：独立行走的 20 个视角里只有 8 个能拍到人
    （相机走到走廊时人早落在身后了），那样测出来的数字没有说服力。
    这里有意的取舍是：**牺牲拟真度，换一个受控的测试条件**——每个人都在视野里、
    且在成对两帧之间真的挪了位置（视差仍然是假的，这正是要遮的东西）。
    """
    dist, lat, amp, period, hgt, _ = spec
    cy, sy = np.cos(np.radians(yaw)), np.sin(np.radians(yaw))
    cp, sp = np.cos(np.radians(pitch)), np.sin(np.radians(pitch))
    fwd = np.array([-sy * cp, -sp, cy * cp])
    right = np.array([-cy, 0.0, -sy])
    f = fwd.copy()
    f[1] = 0.0
    f /= max(np.linalg.norm(f), 1e-6)                 # 水平前进方向
    l = lat + amp * np.sin(2 * np.pi * t / period)
    p = np.asarray(cam_pos, float) + f * dist + right * l
    return float(p[0]), y, float(p[2]), np.hypot(amp * 2 * np.pi / period, 0.0), hgt


def person_follow_pose(cam_path, spec, t, n_views, interval=2.0, y=0.0):
    """跟拍人物的位置：相机前方 s_off 处，叠加一个慢速横向摆动。"""
    s_off, lat, amp, period, hgt, _ = spec
    P = np.asarray([(p[0], p[1]) for p in cam_path], np.float64)
    seg = np.linalg.norm(np.diff(P, axis=0), axis=1)
    total = float(seg.sum())
    s_cam = total * min(1.0, t / (interval * (n_views - 1)))
    s = s_cam + s_off + amp * np.sin(2 * np.pi * t / period)
    x, z, d = poly_point(cam_path, s)
    nx, nz = -d[1], d[0]                      # 路径法向
    return x + nx * lat, y, z + nz * lat, np.hypot(amp * 2 * np.pi / period, 0.0), hgt


def person_pose(path, t, y=0.0):
    """折返走：在 a→b 之间来回。返回 (x, y, z)。"""
    (ax, az), (bx, bz), v, h, _ = path
    L = float(np.hypot(bx - ax, bz - az))
    if L < 1e-6:
        return ax, y, az, v, h
    u = (t * v) % (2 * L)
    s = u if u <= L else 2 * L - u
    k = s / L
    return ax + (bx - ax) * k, y, az + (bz - az) * k, v, h


def composite_person(rgb, dep, dyn, yaw, pitch, cam_pos, path, t, f, W, H, idx, pose=None):
    """把一个人按已知的 3D 位置贴进渲染帧（billboard，正对相机）。

    因为贴片平面由 `right`(相机右) 与 `up`(相机上) 张成，两者都垂直于 `fwd`，
    所以整块贴片深度相同 ⇒ 屏幕投影是**仿射**的 ⇒ 一次线性反解就能采样。
    深度比较用渲染出来的真值深度，所以遮挡天然正确。
    """
    c = load_cutouts()[idx % len(load_cutouts())]
    tex = c["rgba"]
    x, y, z, _, hgt = pose if pose is not None else person_pose(path, t)
    # 相机系
    cy_, sy_ = np.cos(np.radians(yaw)), np.sin(np.radians(yaw))
    cp, sp = np.cos(np.radians(pitch)), np.sin(np.radians(pitch))
    fwd = np.array([-sy_ * cp, -sp, cy_ * cp])
    right = np.array([-cy_, 0.0, -sy_])
    up = np.cross(right, fwd)
    C = np.array([x, y + hgt / 2, z])
    d = C - np.asarray(cam_pos)
    Zc = float(d @ fwd)
    if Zc < 0.5:
        return 0
    Xc, Yc = float(d @ right), float(d @ up)
    W2 = hgt * (c["w"] / c["h"]) / 2
    H2 = hgt / 2
    su = f * W2 / Zc                     # 半宽在屏幕上多少像素
    sv = f * H2 / Zc
    u0 = f * Xc / Zc + W / 2 - 0.5
    v0 = (H / 2 - 0.5) - f * Yc / Zc
    if su < 1.5 or sv < 1.5:
        return 0
    x0 = max(0, int(np.floor(u0 - su))); x1 = min(W - 1, int(np.ceil(u0 + su)))
    yy0 = max(0, int(np.floor(v0 - sv))); yy1 = min(H - 1, int(np.ceil(v0 + sv)))
    if x1 <= x0 or yy1 <= yy0:
        return 0
    uu = np.arange(x0, x1 + 1) + 0.5
    vv = np.arange(yy0, yy1 + 1) + 0.5
    a = (uu - u0) / su                                             # -1..1
    b = (vv - v0) / sv
    A, B = np.meshgrid(a, b)
    tx = np.clip(((A + 1) * 0.5 * c["w"]).astype(np.int32), 0, c["w"] - 1)
    ty = np.clip(((B + 1) * 0.5 * c["h"]).astype(np.int32), 0, c["h"] - 1)
    al = tex[ty, tx, 3]
    sub = dep[yy0:yy1 + 1, x0:x1 + 1]
    hit = (al > 0.5) & (Zc < sub)
    if not hit.any():
        return 0
    rgb[yy0:yy1 + 1, x0:x1 + 1][hit] = (tex[ty, tx, :3][hit] * 255).astype(np.uint8)
    sub[hit] = Zc
    if dyn is not None:
        dyn[yy0:yy1 + 1, x0:x1 + 1][hit] = 1
    return int(hit.sum())


def scene_changing():
    """会变的世界：一条走廊，中途**挖掉一个方块、再放上一个方块**。

    专门测"地图会不会跟着变"：TSDF 只在表面 ±μ 的壳子里更新，
    方块被挖掉之后那 1 m³ 体素离新表面太远，没有任何观测能改它 ——
    不做自由空间侵蚀就会留一堵幽灵墙，而且永远不会自己消失。
    """
    w = World()
    w.box(-0.2, -0.1, -1, 3.2, 0, 15, "stone_bricks")           # 地面
    w.box(-0.2, 2.6, -1, 3.2, 2.7, 15, "oak_planks")            # 天花板
    w.box(-0.4, 0, -1.2, 0, 2.6, 15.2, "stone_bricks")          # 左墙
    w.box(3.0, 0, -1.2, 3.4, 2.6, 15.2, "stone_bricks")         # 右墙
    w.box(-0.4, 0, -1.4, 3.4, 2.6, -1, "stone_bricks")          # 后墙
    w.box(-0.4, 0, 15, 3.4, 2.6, 15.4, "stone_bricks")          # 前墙
    return w


# 「变化」的两块：A 前一半有、后一半没有；B 反过来
CHANGE_BOXES = {
    "A": (0.2, 0, 3.0, 1.2, 1.0, 4.0, "oak_planks"),
    "B": (2.0, 0, 8.0, 3.0, 1.0, 9.0, "brick"),
}


SCENES = {
    # 场景 -> (构造函数, 走法)。走法 = [(x, z, 该点地面高度)]，相机高度 = 地面 + EYE。
    "room": (scene_room, [(4.0, 0.6, 0.0), (4.0, 3.4, 0.0), (4.0, 7.4, 0.0), (4.0, 9.1, 0.0)]),
    "street": (scene_street, [(2.0, -1.0, 0.0), (2.0, 12.0, 0.0), (2.0, 26.0, 0.0)]),
    "forest": (scene_forest, [(0.0, -2.0, 0.0), (0.0, 8.0, 0.0), (0.0, 22.0, 0.0)]),
    "stairs": (scene_stairs, [(3.0, -4.5, 0.0), (3.0, 0.6, 0.0), (3.0, 2.7, 0.5),
                              (3.0, 3.7, 1.25), (3.0, 4.7, 2.0), (3.0, 7.5, 2.0), (3.0, 10.5, 2.0)]),
    "open": (scene_open, [(0.0, -6.0, 0.0), (0.0, 1.0, 0.0), (0.0, 8.5, 0.0)]),
    # 走到头再走回来：每个区域都会在**变化前后各看一次** —— 这才是现实的用法
    "changing": (scene_changing, [(1.6, 0.5, 0.0), (1.6, 13.5, 0.0), (1.6, 0.5, 0.0)]),
}


def poses_for(path, n, yaw0=0.0, sway=140.0):
    """沿折线插值出 n 个位姿，朝向 = 行进方向 + 左右摆头 ±140°，俯仰 ±6°。

    摆头到 ±140° 是为了**把身后也看到**：只朝前走的话，走过的地方永远没被看过，
    覆盖率会卡在一半上不去（这不是算法问题，是没看）。侧移基线始终垂直于朝向，
    所以不管转到哪，立体对永远合法。
    """
    P = np.array(path, np.float64)                               # (m,3)
    seg = np.linalg.norm(np.diff(P[:, :2], axis=0), axis=1)
    cum = np.concatenate([[0], np.cumsum(seg)])
    total = cum[-1]
    out = []
    for i in range(n):
        s = total * i / (n - 1)
        k = int(np.clip(np.searchsorted(cum, s, side="right") - 1, 0, len(seg) - 1))
        u = 0.0 if seg[k] == 0 else (s - cum[k]) / seg[k]
        x, z, floor = P[k] * (1 - u) + P[k + 1] * u
        dx, dz = P[k + 1, 0] - P[k, 0], P[k + 1, 1] - P[k, 1]
        along = np.degrees(np.arctan2(-dx, dz))                  # MC: yaw 0 → +z，+90 → -x
        yaw = yaw0 + along + sway * np.sin(2 * np.pi * 1.5 * i / (n - 1))
        pitch = 6.0 * np.sin(2 * np.pi * 2.0 * i / (n - 1))
        out.append((float(x), float(floor) + EYE, float(z), float(yaw), float(pitch)))
    return out


def pose_basis(yaw_deg, pitch_deg):
    y, p = np.radians(yaw_deg), np.radians(pitch_deg)
    cy, sy, cp, sp = np.cos(y), np.sin(y), np.cos(p), np.sin(p)
    fwd = np.array([-sy * cp, -sp, cy * cp])
    right = np.array([-cy, 0.0, -sy])
    return fwd, right, np.cross(right, fwd)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default=None)
    ap.add_argument("--preview", default=None)
    ap.add_argument("--dynamic", action="store_true",
                    help="生成带动态人物的变体（写到 data/<scene>dyn/），并输出真值掩膜")
    ap.add_argument("--n", type=int, default=20)
    args = ap.parse_args()

    tex = load_textures()
    todo = [args.only] if args.only else list(SCENES)

    if args.preview:
        build, path = SCENES[args.preview]
        world = build()
        P = poses_for(path, args.n)
        rgb, dep = render(world, tex, P[0][:3], P[0][3], P[0][4])
        out = ROOT / f"preview-{args.preview}.png"
        Image.fromarray(rgb).save(out)
        print(f"{out}  depth {dep[dep>0].min():.2f}~{dep.max():.1f} m  "
              f"命中 {100*(dep>0).mean():.0f}%")
        return

    for name in todo:
        build, path = SCENES[name]
        world = build()
        dyn_on = bool(args.dynamic and name in DYNAMIC_FOLLOW)
        P = poses_for(path, args.n)
        out = DATA / (name + "dyn" if dyn_on else name)
        for sub in ("rgb", "depth", "gray") + (("dyn",) if dyn_on else ()):
            (out / sub).mkdir(parents=True, exist_ok=True)

        frames = []
        for i, (x, y, z, yaw, pitch) in enumerate(P):
            if name == "changing":
                # 前一半有 A、没 B；后一半反过来 —— 一次测"挖掉"和"放上"两个方向
                world = scene_changing()
                world.box(*CHANGE_BOXES["A" if i < args.n // 2 else "B"])
            fwd, right, up = pose_basis(yaw, pitch)
            base = np.array([x, y, z])
            # 侧移方向自动选（右优先），然后**两档基线都放这一侧**：
            #   长基线 1.0 m  → 远处准（σ_Z ∝ Z²/b）
            #   短基线 0.31 m → 近处密（1 m 基线在室内 1/3 像素被遮挡，短基线几乎没有）
            # 两档不是二选一，是都要：远处短基线噪，近处长基线缺。
            # 基线自动降级：1.0 → 0.7 → 0.31 m，取第一档"两侧都留够净空"的。
            # 走廊/家具边上会自动缩到 0.31 m —— 短基线在近处本来也更准。
            pick = None
            for bl in (SIDE, 0.7, SIDE_SHORT):
                for s in (1, -1):
                    if (clearance_ok(world, base + right * (bl * s))
                            and clearance_ok(world, base + right * (SIDE_SHORT * s))):
                        pick = (bl, s)
                        break
                if pick:
                    break
            if pick is None:
                for bl in (SIDE_SHORT, 0.25, 0.18):
                    for s in (1, -1):
                        if not world.occupied(base + right * (bl * s))[()]:
                            pick = (bl, s)
                            break
                    if pick:
                        break
            if pick is None:
                print(f"  ! {name} 视角 {i} 两侧都放不下基线，跳过")
                continue
            bl, sgn = pick
            if bl != SIDE:
                print(f"  · {name} 视角 {i} 净空不足，基线降到 {bl:.2f} m")
            offs = [("a", 0.0), ("b", bl * sgn), ("c", SIDE_SHORT * sgn)]
            for tag, off in offs:
                p = base + right * off
                if world.occupied(p)[()]:
                    print(f"  ! {name} 视角 {i}{tag} 相机在实体里 {p.round(2)}，跳过这一帧")
                    continue
                rgb, dep = render(world, tex, p, yaw, pitch)
                fid = f"{i:02d}{tag}"
                dyn = None
                if dyn_on:
                    # 时间模型：视角间隔 2 s；侧移 1 m/s ⇒ b 帧晚 1.0 s，c 帧晚 0.31 s。
                    # 人物在两帧之间真的挪了位置 —— 这正是双目里"视差是假的"的来源。
                    t_frame = i * 2.0 + abs(off) / 1.0
                    dyn = np.zeros((dep.shape[0], dep.shape[1]), np.uint8)
                    for spec in DYNAMIC_FOLLOW[name]:
                        pose = person_view_pose(p, yaw, pitch, spec, t_frame)
                        composite_person(rgb, dep, dyn, yaw, pitch, p, None, t_frame,
                                         F, dep.shape[1], dep.shape[0], spec[5], pose=pose)
                Image.fromarray(rgb).save(out / "rgb" / f"{fid}.png")
                (out / "depth" / f"{fid}.u16.z").write_bytes(
                    zlib.compress(np.rint(np.minimum(dep, 65.535) * 1000)
                                  .astype(np.uint16).tobytes("C"), 6))
                # 🔴 三项都必须先升到 int32 再乘。NumPy 里 `150 * uint8数组` 仍按 uint8 算
                # （值型提升），150*G 会在 256 处回绕 —— 灰度图会被搅成锯齿噪声，100% 像素错、
                # 平均错 59 灰阶。2026-12-01 才发现，之前的 SGM 数字都是在这张图上量的。
                _c = rgb[..., :3].astype(np.int32)
                gray = ((77 * _c[..., 0] + 150 * _c[..., 1] + 29 * _c[..., 2]) >> 8
                        ).astype(np.uint8)
                (out / "gray" / f"{fid}.u8.z").write_bytes(zlib.compress(gray.tobytes("C"), 6))
                if dyn is not None:
                    (out / "dyn" / f"{fid}.u8.z").write_bytes(zlib.compress(dyn.tobytes("C"), 6))
                frames.append({"id": fid, "view": i, "side": tag,
                               "pos": [round(float(v), 4) for v in p],
                               "yaw": round(yaw, 3), "pitch": round(pitch, 3),
                               "offset": round(float(off), 4)})

        lo, hi = world.bounds()
        meta = {
            "scene": name + ("dyn" if dyn_on else ""), "baseScene": name,
            "dynamic": dyn_on, "w": W, "h": H, "vfov": VFOV, "f": round(float(F), 4),
            "cx": CX, "cy": CY, "side": SIDE, "eye": EYE,
            "convention": "MC: y up; yaw 0 -> +z, yaw +90 -> -x; pitch + = look down; "
                          "fwd=(-sin y cos p, -sin p, cos y cos p), right=(-cos y,0,-sin y), up=right x fwd",
            "bounds": {"lo": [round(float(v), 3) for v in lo], "hi": [round(float(v), 3) for v in hi]},
            "views": args.n,
            "frames": frames,
        }
        (out / "meta.json").write_text(json.dumps(meta, indent=1), "utf-8")
        (out / "world.json").write_text(json.dumps(world.to_json(), indent=0), "utf-8")
        print(f"{name:8s} 盒子 {len(world.lo):3d}  帧 {len(frames):3d}  "
              f"包围盒 {lo.round(1)}~{hi.round(1)}")


if __name__ == "__main__":
    main()
