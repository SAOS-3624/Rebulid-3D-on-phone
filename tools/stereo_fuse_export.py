#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
stereo_fuse_export.py — 把运动基线立体的深度导出成本仓库数据集格式，然后用
`step1.mjs --real-dir` 跑建图 —— 这条路线的**最终验证**。

## 🔴 几何换过了：整流到**大画布**，深度**回投到原帧**

第一版在 600×340 上做同内参整流，深度属**整流相机**（位姿要换成 `M_c` 的）。
实测那套几何的整流重叠只有 **40%**，于是"有效率 40%"根本不是 SGBM 参数的问题 ——
扫 54 组参数，融合有效率全卡在 38.4%（见 `sgbm_tune.py --geom export`）。

原因：本项目是**前向运动**（基线 93% 沿光轴），标准整流（x = 基线方向）必须把图
转 70~99°，600×340 画布只装得下转出去内容的一半。

所以现在：

  1. 整流到 `--canvas`（默认 1200×900，主点 = 画布中心）
  2. SGBM 出视差 → `Z_r = f·b/d`
  3. **回投到 A 的原帧**：`Z_A(p) = Z_r(H_A(p)) / z'(p)`（`H_A` 纯旋转，与深度无关）
  4. 导出 600×340 的深度图，**位姿直接用 meta 里的原帧 yaw/pitch/roll**

回投带来的三个好处：
  · 有效率不再被画布卡死（实测 40% → 53%）
  · **位姿不用换算**了（深度就在原帧相机系里）—— 原来那套 `ypr_of_basis` 可以删
  · `i±step` 两个搭档的深度落在**同一像素系**下 ⇒ 可以取中值（53% → 64%，P90 还降）

## 🔴 大画布下网络是负收益，默认关掉

纯 SGBM 55.2% / P90 16.7cm；开网络（门限 0.6）只涨到 58.1%，P90 却炸到 34.4cm。
`--min-conf` 默认 `1.01`（=不用网络），想试网络再显式给值。

## 筛帧（`--min-quality`）

"观测不是越多越好"（53 帧比 44 帧更差）。每帧算个质量分，低于阈值的帧直接不导出。
质量分只用**不需要真值**的量（导出时本来就没有真值）：
  · `valid`   回投后原帧的有效率
  · `agree`   两个搭档都有效且深度差 < 10cm 的像素占**并集**的比例 —— 直接量"两个独立
              观测互相印证了多少"，是最强的无监督质量信号
  · `sgbm`    画布内 SGBM 有效占比
  · `rot`     转角（越大整流越勉强）

`--min-quality 0.31` 是 office0 上的拐点（89 帧 → 29 帧）：

| 阈值 | 帧数 | 精度中位 | P90 | 覆盖 | 幽灵 | 空地格 | 起点块 |
|---|---|---|---|---|---|---|---|
| 0（不筛） | 89 | 1.8 cm | 10.6 cm | 52.3% | 642 | 1063 | 816 |
| 0.20 | 65 | 1.5 cm | 10.2 cm | 54.3% | 620 | 969 | 792 |
| 0.25 | 47 | 1.1 cm | 8.7 cm | 57.9% | 401 | 880 | 767 |
| **0.31** | **29** | **1.0 cm** | **7.5 cm** | **63.2%** | **290** | **841** | **783** |
| 0.34 | 21 | 1.4 cm | 7.7 cm | 66.7% | 291 | 549 | 515 |

（覆盖率一列用**固定的全量 89 帧 GT** 算，否则筛帧会让分母跟着缩、覆盖率虚高。）
0.34 起走行图退化（空地 841→549、A* 走不通），所以停在 0.31。

## 用法

  python tools/stereo_fuse_export.py --scene office0 --step 2 \
      --out space3d/data-fuse/office0
  node tools/step1.mjs --real --real-dir space3d/data-fuse/office0 --scene office0 --res 640 --eval 1
"""
import argparse
import json
import math
import os
import shutil
import sys
import time
import zlib

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from zipdepth_stereo_train import DATA, MODEL, read_rgb, read_depth, half_rgb, half_depth, build_net  # noqa: E402
from zipdepth_stereo_real import M_of, K_of, plan_rectify  # noqa: E402
from sgbm_tune import warp_to, back_to_src, sgbm_run, prep_gray  # noqa: E402


class Ctx:
    """一次立体需要的全部上下文（网络 / ONNX 会话 / 几何参数）。"""

    def __init__(self, ckpt, meta, threads, min_conf=0.0):
        import onnxruntime as ort
        import torch
        ck = torch.load(ckpt, map_location="cpu", weights_only=False)
        self.S, self.dmax = ck["size"], ck["dmax"]
        # 🔴 ckpt 里带 `arch`：net2 是新架构（adapter + 分组相关 + 更宽 head），
        #    用 `build_net` 加载会 shape 不匹配。留出集上 net2 3 轮就到 0.50 px（旧 head 1.39 px）。
        if ck.get("arch") == "net2":
            from zipdepth_stereo_net2 import build_net2
            self.net = build_net2(self.dmax, 48, **ck.get("cfg", {}))
        else:
            self.net = build_net(self.dmax, 48)
        self.net.load_state_dict(ck["state"])
        self.net.eval()
        self.dev = "cuda" if torch.cuda.is_available() else "cpu"
        self.net.to(self.dev)
        so = ort.SessionOptions()
        so.intra_op_num_threads = threads
        self.sess = ort.InferenceSession(MODEL, so, providers=["CPUExecutionProvider"])
        self.iname = self.sess.get_inputs()[0].name
        self.tap = [o.name for o in self.sess.get_outputs() if o.name != "predicted_depth"][0]
        self.meta = meta
        self.min_conf = min_conf

    def feats(self, rgb):
        import cv2
        x = cv2.resize(rgb, (self.S, self.S), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
        x = np.transpose(x, (2, 0, 1))[None]
        return self.sess.run([self.tap], {self.iname: x})[0][0]


# ───────────────────────── SGBM 参数（`sgbm_tune.py --geom back` 扫出来的）─────────────────────────
# 🔴 `mode="hh"` 是最大的一笔：3way → hh，深度中位 2.0 → 1.3 cm、P90 11.5 → 7.1 cm、
#    >10cm 11.5% → 7.2%，而有效率几乎不掉（69.5% → 69.1%）。代价是 1.18 s/对（3way 0.36）。
#    HH 走 8 个方向聚合，比 3way 的 3 个方向更能压住前向运动整流出来的斜向纹理误匹配。
SGBM = dict(bs=3, uniq=5, p1=8, p2=32, d12=2, sws=200, sr=1, mode="hh", pre="clahe")


def _partner_depth(ctx, scdir, meta, fA, fB, rgbA, W, H, p, max_rot):
    """A、B 一对：整流到大画布 → SGBM（+可选网络）→ **回投到 A 的原帧**。

    失败返回 None。返回 dict：ZA（回投深度）、sgbm 占比、基线、转角。
    """
    import cv2

    h0, w0 = rgbA.shape[:2]
    f_ = meta["f"] / 2.0
    cxs, cys = w0 / 2 - 0.5, h0 / 2 - 0.5
    cxt, cyt = W / 2 - 0.5, H / 2 - 0.5
    Ks, Kt = K_of(f_, cxs, cys), K_of(f_, cxt, cyt)
    M_A, M_B = M_of(fA), M_of(fB)
    rot = math.degrees(math.acos(float(np.clip(np.dot(M_A[:, 2], M_B[:, 2]), -1, 1))))
    if rot > max_rot:
        return None
    M_c, b = plan_rectify(M_A, M_B, fA["pos"], fB["pos"])
    # 🔴 搭档在左边 ⇒ 本帧是"右相机"。**不换** A/B（深度要归属 A 的原帧），
    #    而是记下 swap，SGBM 时把左右图对调 —— 深度归属的那台始终当左。
    dC = np.asarray(fB["pos"], float) - np.asarray(fA["pos"], float)
    swap = float(np.dot(dC, M_c[:, 0])) < 0
    HL = Kt @ M_c.T @ M_A @ np.linalg.inv(Ks)
    HR = Kt @ M_c.T @ M_B @ np.linalg.inv(Ks)
    L, vL = warp_to(rgbA, HL, W, H)
    R, vR = warp_to(half_rgb(read_rgb(scdir, fB["id"])), HR, W, H)
    valid = cv2.erode((vL & vR).astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)
    if valid.mean() < 0.02:
        return None

    dcap = min(256, f_ * b / 0.35)
    gL, gR = prep_gray(cv2.cvtColor(L, cv2.COLOR_RGB2GRAY), cv2.cvtColor(R, cv2.COLOR_RGB2GRAY),
                       p["pre"])
    if swap:
        gL, gR = gR, gL
    sd, num = sgbm_run(gL, gR, dcap, p)
    sg_ok = (sd > 0.5) & (sd < num) & valid

    fused = sd
    if ctx is not None and ctx.min_conf <= 1.0:
        import torch
        with torch.no_grad():
            FL = torch.from_numpy(ctx.feats(L)[None]).to(ctx.dev)
            FR = torch.from_numpy(ctx.feats(R)[None]).to(ctx.dev)
            nd_q, cf_q = ctx.net(FL, FR, return_conf=True)
            nd_q = nd_q[0, 0].float().cpu().numpy()
            cf_q = cf_q[0, 0].float().cpu().numpy()
        sc_f = (ctx.S / W) / 4.0
        nd = cv2.resize(nd_q / sc_f, (W, H), interpolation=cv2.INTER_LINEAR)
        cf = cv2.resize(cf_q, (W, H), interpolation=cv2.INTER_LINEAR)
        nt_ok = valid & (nd > 0.5) & (nd < dcap) & (cf > ctx.min_conf)
        fused = np.where(sg_ok, sd, np.where(nt_ok, nd, np.nan))
    else:
        fused = np.where(sg_ok, sd, np.nan)

    Zr = np.where(np.isfinite(fused), f_ * b / np.maximum(fused, 1e-3), np.nan).astype(np.float32)
    Zr = np.where((Zr > 0.3) & (Zr < 16), Zr, np.nan)
    ZA = back_to_src(Zr, HL, M_A, M_c, f_, cxs, cys, w0, h0)
    return dict(ZA=ZA, sg=float(sg_ok.mean()), b=b, rot=rot)


def quality_of(zs, sgs, rots):
    """无监督帧质量分（**不用真值**）。返回 (score, 各项分量)。

    `agree` 是核心：两个搭档来自不同基线/转角，它们的深度互相印证的部分最可信。
    两个搭档时 `agree` = 深度差 < 10cm 的像素 / 并集；单搭档时没有交叉验证，
    给 0.5（既不奖励也不重罚，避免把序列两端的帧全砍掉）。
    """
    n = len(zs)
    val = float(np.isfinite(zs[0]).mean()) if n else 0.0
    if n >= 2:
        a, b_ = np.isfinite(zs[0]), np.isfinite(zs[1])
        uni = a | b_
        both = a & b_
        agree = float((both & (np.abs(zs[0] - zs[1]) < 0.10)).sum() / max(1, uni.sum()))
        val = float(uni.mean())
    else:
        agree = 0.5
    sg = float(np.median(sgs)) if sgs else 0.0
    rot = float(np.median(rots)) if rots else 0.0
    # 三个都要：有效率（有没有深度）、一致性（深度对不对）、SGBM 占比（是不是靠网络硬撑的）
    score = val * (0.4 + 0.6 * agree) * (0.5 + 0.5 * min(1.0, sg / 0.30))
    return score, dict(val=val, agree=agree, sg=sg, rot=rot, n=n)


def _combine(zs, how):
    """同一基线的两个方向（i+step / i-step）怎么合并。"""
    if len(zs) == 1 or how == "best":
        return max(zs, key=lambda z: np.isfinite(z).mean())
    if how == "union":
        Z = zs[0].copy()
        for z in zs[1:]:
            Z = np.where(np.isfinite(Z), Z, z)
        return Z
    with np.errstate(all="ignore"):
        return np.nanmedian(np.stack(zs), 0).astype(np.float32)


def _fuse_by_depth(per_step, zsplit):
    """
    🔴 **多基线按深度分段**（用户提的方向：远处要走得更远才能算准）。

    深度误差 `δZ = Z²/(f·b)·δd`：短基线在近处够用且不会超量程，长基线在远处误差小。
    所以：
      · Z < zsplit  → 用**最短**基线
      · Z >= zsplit → 用**较长**基线（能覆盖到就优先用长的）
      · 空洞        → 任何有值的基线都能补

    单基线时退化成"只有一个 step"，行为和旧版一致。
    """
    ks = sorted(per_step)                       # 短基线在前
    Z = np.full(per_step[ks[0]].shape, np.nan, np.float32)
    # 近处：最短基线
    z0 = per_step[ks[0]]
    near = np.isfinite(z0) & (z0 < zsplit)
    Z[near] = z0[near]
    # 远处：越长越优先（后面的覆盖前面的）
    for k in ks[1:]:
        z = per_step[k]
        far = np.isfinite(z) & (z >= zsplit)
        Z[far] = z[far]
    # 补洞：任一基线有值就用（先短后长，短基线在近处更可信）
    for k in ks:
        z = per_step[k]
        fill = np.isnan(Z) & np.isfinite(z)
        Z[fill] = z[fill]
    return Z


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scene", required=True)
    ap.add_argument("--step", type=int, default=2)
    ap.add_argument("--steps", default="",
                    help="多基线：逗号分隔的间隔列表（如 2,4）。近处用短基线、远处用长基线。"
                         "留空 = 只用 --step 单基线")
    ap.add_argument("--zsplit", type=float, default=3.0,
                    help="分段距离（米）：Z < zsplit 用最短基线，Z >= zsplit 用较长基线")
    ap.add_argument("--ckpt", default=r"D:\Datasets\zipdepth\stereo_head_fix.pt")
    ap.add_argument("--out", required=True)
    ap.add_argument("--frames", type=int, default=100)
    ap.add_argument("--max-rot", type=float, default=25.0)
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--canvas", default="1200x900")
    ap.add_argument("--min-conf", type=float, default=1.01,
                    help="网络置信度门限；>1 = 不用网络（大画布下网络是负收益）")
    ap.add_argument("--combine", default="median", choices=["best", "union", "median"])
    ap.add_argument("--min-quality", type=float, default=0.31,
                    help="帧质量分下限，低于它的帧不导出（0=不筛）。0.31 是 office0 实测拐点："
                         "0.34 开始走行图退化（空地 841→549 格、A* 走不通）")
    ap.add_argument("--max-frames", type=int, default=0, help="导出帧数上限（0=不限）")
    ap.add_argument("--report", default="", help="把逐帧质量分写成 json")
    a = ap.parse_args()
    W, H = [int(x) for x in a.canvas.split("x")]
    steps = sorted(int(x) for x in a.steps.split(",") if x.strip()) if a.steps else [a.step]

    scdir = os.path.join(DATA, a.scene)
    meta = json.load(open(os.path.join(scdir, "meta.json"), encoding="utf-8"))
    fr = meta["frames"][: a.frames]
    for sub in ("depth", "gray"):
        os.makedirs(os.path.join(a.out, sub), exist_ok=True)
    ctx = Ctx(a.ckpt, meta, a.threads, a.min_conf) if a.min_conf <= 1.0 else None
    print(f"{a.scene}  间隔 {a.step}  画布 {W}x{H} → 回投原帧  "
          f"网络{'门限 %.2f' % a.min_conf if ctx else '关'}  合并 {a.combine}  "
          f"质量下限 {a.min_quality}  → {a.out}")

    cands, t0 = [], time.time()
    for i in range(len(fr)):
        fA = fr[i]
        rgbA = half_rgb(read_rgb(scdir, fA["id"]))
        zs, sgs, rots = [], [], []
        per_step = {}
        for step in steps:
            zstep = []
            for pj in (i + step, i - step):
                if pj < 0 or pj >= len(fr):
                    continue
                r = _partner_depth(ctx, scdir, meta, fA, fr[pj], rgbA, W, H, SGBM, a.max_rot)
                if r is None:
                    continue
                zstep.append(r["ZA"])
                sgs.append(r["sg"])
                rots.append(r["rot"])
            if zstep:
                per_step[step] = _combine(zstep, a.combine)
                zs.extend(zstep)
        if not per_step:
            continue
        Z = _fuse_by_depth(per_step, a.zsplit)
        if np.isfinite(Z).mean() < 0.05:
            continue
        q, parts = quality_of(zs, sgs, rots)
        cands.append(dict(i=i, id=fA["id"], Z=Z, q=q, **parts))
        if len(cands) % 10 == 0:
            print(f"  算了 {len(cands)} 帧  {time.time() - t0:.0f}s")

    # 筛帧：按质量分降序取，低于 --min-quality 的丢掉
    n_all = len(cands)
    kept = [c for c in cands if c["q"] >= a.min_quality]
    if a.max_frames:
        kept = sorted(kept, key=lambda c: -c["q"])[: a.max_frames]
    kept.sort(key=lambda c: c["i"])                      # 导出顺序仍按帧序
    dropped = [c for c in cands if c not in kept]

    for c in kept:
        u = np.zeros(c["Z"].shape, np.uint16)
        good = np.isfinite(c["Z"])
        u[good] = np.clip(c["Z"][good] * 1000, 1, 65535).astype(np.uint16)
        open(os.path.join(a.out, "depth", c["id"] + ".u16.z"), "wb").write(zlib.compress(u.tobytes(), 6))
        # 🔴 **gray 必须跟着降采样到和深度同尺寸**。
        #    第一版直接 `shutil.copy` 复制的**原始 1200×680 灰度**，而 meta 写的是 600×340
        #    ⇒ 下游 `photometricIcp` 用 `gray[y*600+x]` 索引，只读到整幅图的**前 1/4 行、
        #    横向被 4 倍挤压**。表现是"光度 ICP 在融合深度上只有 118 内点、直接 fail"，
        #    被误判成"融合深度的噪声把 ICP 打废了"——其实是灰度读错了。
        import cv2
        _raw = zlib.decompress(open(os.path.join(scdir, "gray", c["id"] + ".u8.z"), "rb").read())
        _gw, _gh = meta["w"], meta["h"]
        _g = np.frombuffer(_raw, dtype=np.uint8).reshape(_gh, _gw)
        _g2 = cv2.resize(_g, (c["Z"].shape[1], c["Z"].shape[0]), interpolation=cv2.INTER_AREA)
        open(os.path.join(a.out, "gray", c["id"] + ".u8.z"), "wb").write(
            zlib.compress(_g2.tobytes(), 6))

    if not kept:
        print("没有任何帧可用")
        return

    # 🔴 深度回投到**原帧** ⇒ 位姿就是 meta 里的原帧位姿，不用换算成整流相机的
    by_id = {f["id"]: f for f in fr}
    m2 = dict(meta)
    m2["frames"] = [{"id": c["id"], "pos": by_id[c["id"]]["pos"], "yaw": by_id[c["id"]]["yaw"],
                     "pitch": by_id[c["id"]]["pitch"], "roll": by_id[c["id"]].get("roll", 0)}
                    for c in kept]
    m2["w"], m2["h"] = kept[0]["Z"].shape[1], kept[0]["Z"].shape[0]
    m2["f"] = meta["f"] / 2.0
    m2["cx"], m2["cy"] = m2["w"] / 2 - 0.5, m2["h"] / 2 - 0.5
    m2["source"] = (f"Replica + 运动基线立体（SGBM，大画布 {W}x{H} 整流后回投原帧），"
                    f"间隔 {a.step}")
    m2["fuse"] = {"step": a.step, "canvas": a.canvas, "combine": a.combine,
                  "min_conf": a.min_conf, "min_quality": a.min_quality, "sgbm": SGBM,
                  "note": "深度已回投到原帧，位姿就是原帧位姿（不是整流相机的）"}
    json.dump(m2, open(os.path.join(a.out, "meta.json"), "w", encoding="utf-8"), indent=1,
              ensure_ascii=False)

    A = np.array([[c["q"], c["val"], c["agree"], c["sg"], c["rot"]] for c in kept])
    print(f"\n导出 {len(kept)}/{n_all} 帧（筛掉 {n_all - len(kept)}）  {time.time() - t0:.0f}s")
    print(f"  质量分 中位 {np.median(A[:, 0]):.3f}   原帧有效率 中位 {np.median(A[:, 1]) * 100:.1f}%")
    print(f"  搭档一致率 中位 {np.median(A[:, 2]) * 100:.1f}%   画布 SGBM 占比 中位 {np.median(A[:, 3]) * 100:.1f}%")
    print(f"  转角中位 {np.median(A[:, 4]):.1f}°")
    if dropped:
        D = np.array([[c["q"], c["val"], c["agree"], c["sg"]] for c in dropped])
        print(f"  筛掉的帧：质量分 中位 {np.median(D[:, 0]):.3f}  有效率 {np.median(D[:, 1]) * 100:.1f}%  "
              f"一致率 {np.median(D[:, 2]) * 100:.1f}%  SGBM {np.median(D[:, 3]) * 100:.1f}%")
    if a.report:
        json.dump({"kept": [{k: c[k] for k in ("id", "q", "val", "agree", "sg", "rot", "n")}
                            for c in kept],
                   "dropped": [{k: c[k] for k in ("id", "q", "val", "agree", "sg", "rot", "n")}
                               for c in dropped]},
                  open(a.report, "w", encoding="utf-8"), indent=1)
        print(f"  逐帧质量分 → {a.report}")
    print(f"  → {a.out}")
    print(f"  跑：node tools/step1.mjs --real --real-dir {a.out} --scene {a.scene} --res 640 --eval 1")


if __name__ == "__main__":
    main()
