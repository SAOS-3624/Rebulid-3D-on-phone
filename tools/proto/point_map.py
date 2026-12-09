#!/usr/bin/env python3
"""点式地图：带精度和时间的点，替代体素格。

上一轮的结论是"0.085 格的精度被 1 格体素量化扔掉了"。这一版把容器换掉：

  · 存的是**连续坐标的点**（哈希格子 0.25 格，只用来合并重复观测，不量化位置）
  · 每个点存 **(位置, 精度 p, 最后见到的时间)**
  · 信息滤波按我之前说的正确形式做在"位置精度"上，而不是乘在 log-odds 上：
        p' = p + w
        pos' = (p·pos + w·x) / p'          ← 精度加权平均
        p *= exp(-dt/τ)                    ← 忘的是精度，不是结论
        丢掉 p < P_MIN 的点                 ← 变回"不知道"，不是变回"空"
  · 查询用管道（沿方向取半径 0.9 的管），不是体素射线

用法：python point_map.py
"""
from __future__ import annotations

import numpy as np

CELL = 0.25          # 哈希格（只为合并重复观测，不量化坐标）
P_MIN = 0.18         # 精度低于这个就遗忘
TAU = 2.0            # 时间常数（站位）


class PointMap:
    def __init__(self, cell=CELL, tau=TAU, p_min=P_MIN, weight="info", merge=True):
        self.merge = merge
        self.cell = cell
        self.tau = tau
        self.p_min = p_min
        self.weight = weight
        self.d = {}                  # key -> [pos(3), p, t]
        self.lst = []                # merge=False 时用：原始点，不去重
        self.now = 0

    # ── 观测权重：σ_Z = Z²σ_d/(f·B) ────────────────────────────────
    @staticmethod
    def obs_weight(Z, f, sigma_d=0.4, B=1.0):
        sig = np.maximum(Z, 0.5) ** 2 * sigma_d / (f * B)
        w = 1.0 / (sig ** 2 + 0.02)
        return w / max(float(np.median(w)), 1e-9)

    def tick(self, dt=1.0):
        self.now += dt
        dec = np.exp(-dt / self.tau)
        if not self.merge:
            keep = []
            for v in self.lst:
                v[1] *= dec
                if v[1] >= self.p_min:
                    keep.append(v)
            self.lst = keep
            return
        dead = []
        for k, v in self.d.items():
            v[1] *= dec
            if v[1] < self.p_min:
                dead.append(k)
        for k in dead:
            del self.d[k]

    def update(self, pts_world, w):
        if not self.merge:
            for x, wi in zip(pts_world, w):
                self.lst.append([x.astype(np.float64), float(wi), self.now])
            return
        for x, wi in zip(pts_world, w):
            key = tuple(np.floor(x / self.cell).astype(int))
            v = self.d.get(key)
            if v is None:
                self.d[key] = [x.astype(np.float64), float(wi), self.now]
            else:
                p = v[1] + wi
                v[0] = (v[0] * v[1] + x * wi) / p
                v[1] = p
                v[2] = self.now

    # ── 查询 ───────────────────────────────────────────────────────
    def points(self):
        if not self.merge:
            if not self.lst:
                return np.zeros((0, 3)), np.zeros(0)
            return (np.array([v[0] for v in self.lst]),
                    np.array([v[1] for v in self.lst]))
        if not self.d:
            return np.zeros((0, 3)), np.zeros(0)
        return (np.array([v[0] for v in self.d.values()]),
                np.array([v[1] for v in self.d.values()]))

    def radar(self, dirs, cam, rmax=16.0, perp=0.9, need=3, band=0.35):
        """管道雷达：沿方向取半径 perp 的管子，找第一个精度加权支持够的深度簇。"""
        P, WP = self.points()
        out = []
        if len(P) == 0:
            return np.full(len(dirs), np.inf)
        P = P - np.asarray(cam, float)          # 世界点 -> 相机相对（之前漏了这一步）
        for dx, dz in dirs:
            d = np.array([dx, 0.0, dz], float)
            d /= np.linalg.norm(d)
            t = P @ d
            off = np.linalg.norm(P - np.outer(t, d), axis=1)
            sel = (off < perp) & (t > 1.5) & (t < rmax)
            if not sel.any():
                out.append(np.inf)
                continue
            ts = np.sort(t[sel])
            hit = np.inf
            for tt in ts:
                m = (ts >= tt - band) & (ts <= tt + band)
                if m.sum() >= need:          # 按点数判，不按权重——权重会随时间衰减
                    hit = float(np.median(ts[m]))
                    break
            out.append(hit)
        return np.array(out)


def build_from_scan(base, u, v, Z, f, weight="info"):
    """一次扫描（相机系稀疏点）-> 世界点 + 权重。"""
    X = np.stack([u * Z, -v * Z, -Z], 1)
    Pw = np.asarray(base, float) + X
    w = PointMap.obs_weight(Z, f) if weight == "info" else np.ones(len(Z))
    return Pw, w
