#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
zipdepth_stereo_train.py — 把 ZipDepth 的单目 encoder 改造成**双目视差网络**。

## 改造方式（为什么这样切）

```
左图 ─┐                      ┌─ cost volume ─┐
      ├─ ZipDepth encoder ───┤  （冻结）      ├─ 轻量 decoder ─→ 视差
右图 ─┘  （ONNX 提 1/4 特征）  └───────────────┘   （训练）
```

**encoder 一个权重都不改**，直接把 ONNX 的中间层当特征提取器用 ——
ZipDepth 的 283 个张量要靠 key 名反推重建，stride/padding/激活/连接顺序全得试，
重建对了没有保证；而 ONNX 保留了完整模块路径，直接加中间输出即可（已验证：
`stage1.1` 48ch@1/4、`stage2.3` 96ch@1/8、`stage3.7` 192ch@1/16）。

真正要学的只有 **cost volume 之后的聚合 + 上采样**，参数量 1~2 M。

## 训练数据：真值深度合成右图

Replica 是单目轨迹，但有真值深度 ⇒ 可以把任意一帧 warp 成"右相机看到的画面"，
基线 b 还能随便选。这样：
  · 不需要整流（平行基线，标准立体几何）；
  · 视差标签精确（`d = f·b/Z`，Z 是真值）；
  · 基线可随机（0.1~0.3 m），让网络见过各种视差范围。

🔴 代价是**域差距**：合成右图有遮挡空洞（实测 b=0.2 m 时覆盖 87%），
推理时是真实相邻帧。这个差距要靠"空洞标成无效、不算损失"来缓解，
真机效果必须另测。

## 用法

  # 冒烟：50 对 2 轮，只看损失降不降（几分钟）
  python tools/zipdepth_stereo_train.py --smoke
  # 真训
  python tools/zipdepth_stereo_train.py --epochs 20 --pairs 800
"""
import argparse
import json
import os
import random
import time
import zlib

import numpy as np

ROOT = r"D:\deepseek\3-Life\dsh-play-now"
DATA = os.path.join(ROOT, "space3d", "data-real")
MODEL = r"D:\Datasets\zipdepth\zipdepth_feat.onnx"


# ───────────────────────── 数据 ─────────────────────────
def read_gray(scene, fid):
    return np.frombuffer(zlib.decompress(open(os.path.join(scene, "gray", fid + ".u8.z"), "rb").read()),
                         dtype=np.uint8)


def read_depth(scene, fid):
    u = zlib.decompress(open(os.path.join(scene, "depth", fid + ".u16.z"), "rb").read())
    mm = np.frombuffer(u, dtype=np.uint16).astype(np.float32)
    d = mm / 1000.0
    d[mm == 0] = np.nan
    return d


def read_rgb(scene, fid):
    """真彩色（ZipDepth 是在彩色图上训的，灰度会掉精度 —— 这个坑踩过）。"""
    import cv2
    p = os.path.join(scene, "rgb", fid + ".png")
    if not os.path.exists(p):
        return None
    return cv2.cvtColor(cv2.imread(p, cv2.IMREAD_COLOR), cv2.COLOR_BGR2RGB)


def half_rgb(rgb):
    import cv2
    h, w = rgb.shape[:2]
    return cv2.resize(rgb, (w // 2, h // 2), interpolation=cv2.INTER_AREA)


def half_depth(d):
    h, w = d.shape
    o = np.full((h // 2, w // 2), np.nan, np.float32)
    d4 = d[: h // 2 * 2, : w // 2 * 2].reshape(h // 2, 2, w // 2, 2)
    with np.errstate(all="ignore"):
        o = np.nanmean(d4, axis=(1, 3))
    return o


def synth_right(rgbL, depthL, f, cx, b):
    """
    把左图 warp 成"右相机（沿 +x 平移 b 米）看到的画面"，并给出视差标签。

    `d = u_left - u_right = f·b/Z`（标准视差，正值）。
    右图里被遮挡的像素标成无效（`mask=0`），**不算损失** ——
    那些位置在真实数据里也不该有正确答案。
    """
    h, w = depthL.shape
    uu = np.arange(w, dtype=np.float32)[None, :].repeat(h, 0)
    Z = depthL
    ok = np.isfinite(Z) & (Z > 0.3)
    X = (uu - cx) / f * Z
    # 右相机在 +x ⇒ 同一世界点在右图里的 u 更小
    ur = (X - b) / Z * f + cx
    uri = np.rint(ur).astype(np.int32)
    valid = ok & (uri >= 0) & (uri < w)
    R = np.zeros_like(rgbL)
    m = np.zeros((h, w), np.float32)
    disp = np.full((h, w), np.nan, np.float32)
    # 用 z-buffer：离得近的优先（这里近似用"先到先得"，够用）
    ys, xs = np.nonzero(valid)
    tgt = uri[ys, xs]
    R[ys, tgt] = rgbL[ys, xs]
    m[ys, tgt] = 1.0
    disp[ys, tgt] = (uu[ys, xs] - tgt)          # 整数视差；训练用浮点版本更准
    # 用浮点视差（亚像素）覆盖
    disp_f = np.full((h, w), np.nan, np.float32)
    disp_f[ys, tgt] = f * b / Z[ys, xs]
    return R, m, disp_f


# ───────────────────────── 网络 ─────────────────────────
def build_net(dmax=24, cin=48):
    import torch
    import torch.nn as nn
    import torch.nn.functional as F

    class CostAgg(nn.Module):
        """cost volume 聚合：把 (B,D,H,W) 压成视差。3D 卷积做 hourglass 式聚合。"""

        def __init__(self, c=32):
            super().__init__()
            self.pre = nn.Sequential(
                nn.Conv3d(1, c, 3, 1, 1, bias=False), nn.BatchNorm3d(c), nn.ReLU(True),
            )
            self.d1 = nn.Sequential(
                nn.Conv3d(c, c, 3, 2, 1, bias=False), nn.BatchNorm3d(c), nn.ReLU(True),
                nn.Conv3d(c, c, 3, 1, 1, bias=False), nn.BatchNorm3d(c), nn.ReLU(True),
            )
            self.d2 = nn.Sequential(
                nn.Conv3d(c, c, 3, 2, 1, bias=False), nn.BatchNorm3d(c), nn.ReLU(True),
                nn.Conv3d(c, c, 3, 1, 1, bias=False), nn.BatchNorm3d(c), nn.ReLU(True),
            )
            self.u1 = nn.Sequential(
                nn.ConvTranspose3d(c, c, 3, 2, 1, output_padding=1, bias=False),
                nn.BatchNorm3d(c), nn.ReLU(True),
            )
            self.u2 = nn.Sequential(
                nn.ConvTranspose3d(c, c, 3, 2, 1, output_padding=1, bias=False),
                nn.BatchNorm3d(c), nn.ReLU(True),
            )
            self.out = nn.Conv3d(c, 1, 3, 1, 1)

        def forward(self, cost):
            x0 = self.pre(cost)                 # (B,c,D,H,W)
            x1 = self.d1(x0)                    # 1/2
            x2 = self.d2(x1)                    # 1/4
            x = self.u2(x2) + x1                # 回 1/2，与 x1 相加
            x = self.u1(x) + x0                 # 🔴 回 1，**与 x0 相加**（不是与 x 自己）
            return self.out(x).squeeze(1)       # (B,D,H,W)

    class StereoHead(nn.Module):
        def __init__(self, dmax=24, cin=48):
            super().__init__()
            self.dmax = dmax
            self.agg = CostAgg(32)
            self.ctx = nn.Sequential(
                nn.Conv2d(cin, 32, 3, 1, 1, bias=False), nn.BatchNorm2d(32), nn.ReLU(True),
                nn.Conv2d(32, 32, 3, 1, 1, bias=False), nn.BatchNorm2d(32), nn.ReLU(True),
            )
            # 融合上下文做最后 refine（纯 2D）
            self.refine = nn.Sequential(
                nn.Conv2d(1 + 32, 32, 3, 1, 1, bias=False), nn.BatchNorm2d(32), nn.ReLU(True),
                nn.Conv2d(32, 1, 3, 1, 1),
            )

        def forward(self, fL, fR, return_conf=False):
            """
            fL/fR: (B,C,H,W) —— 1/4 分辨率特征。

            `return_conf=True` 时额外返回**置信度**（soft argmin 分布的峰值概率）。
            🔴 这个开关是为了"让网络在不确定处闭嘴"：
            低纹理/暗区网络给不出可靠视差，但它仍然会输出一个数（soft argmin 总会给值），
            硬撑出来的值误差能到 8 px（P90），投进 TSDF 就是幽灵。
            有了置信度就能按阈值把"网络不确定"的像素标成无效，交给 SGBM 或留空。
            默认关闭 ⇒ 现有 train/eval/real 的调用一个都不用改。
            """
            B, C, H, W = fL.shape
            D = self.dmax
            # cost volume：左特征与右特征在每个视差档上逐通道相关（sum over C）
            cost = torch.zeros(B, D, H, W, device=fL.device, dtype=fL.dtype)
            for d in range(D):
                if d == 0:
                    cost[:, d] = (fL * fR).sum(1)
                else:
                    cost[:, d, :, d:] = (fL[:, :, :, d:] * fR[:, :, :, :-d]).sum(1)
            cost = cost / (C ** 0.5)
            cost = cost.unsqueeze(1)                       # (B,1,D,H,W)
            logits = self.agg(cost)                        # (B,D,H,W)
            prob = F.softmax(logits, dim=1)
            # soft argmin（亚像素）
            dval = torch.arange(D, device=fL.device, dtype=prob.dtype).view(1, D, 1, 1)
            disp0 = (prob * dval).sum(1, keepdim=True)    # (B,1,H,W)
            ctx = self.ctx(fL)
            disp = disp0 + self.refine(torch.cat([disp0, ctx], 1))
            if return_conf:
                # 分布越尖（峰值概率高）越可信；平坦分布（低纹理）峰值低
                conf = prob.max(1, keepdim=True).values
                return disp, conf
            return disp

    return StereoHead(dmax, cin)


# ───────────────────────── 主流程 ─────────────────────────
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--epochs", type=int, default=20)
    ap.add_argument("--pairs", type=int, default=800)
    ap.add_argument("--batch", type=int, default=4)
    ap.add_argument("--lr", type=float, default=2e-3)
    ap.add_argument("--dmax", type=int, default=24, help="1/4 分辨率下的视差档数（24 档 = 全分辨率 96px）")
    ap.add_argument("--size", type=int, default=320, help="ZipDepth 输入边长（32 的倍数）")
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--smoke", action="store_true", help="50 对 2 轮，只看损失降不降")
    ap.add_argument("--out", default=r"D:\Datasets\zipdepth\stereo_head.pt")
    a = ap.parse_args()

    import cv2
    import onnxruntime as ort
    import torch
    import torch.nn.functional as F

    if a.smoke:
        a.pairs, a.epochs = 50, 2

    dev = "cuda" if torch.cuda.is_available() else "cpu"
    so = ort.SessionOptions()
    so.intra_op_num_threads = a.threads
    sess = ort.InferenceSession(MODEL, so, providers=["CPUExecutionProvider"])
    iname = sess.get_inputs()[0].name
    tap_names = [o.name for o in sess.get_outputs() if o.name != "predicted_depth"]
    print(f"设备 {dev}  ZipDepth taps {len(tap_names)}  1/4 特征 {tap_names[0].split('/')[-3]}")

    scenes = sorted(d for d in os.listdir(DATA) if os.path.isdir(os.path.join(DATA, d)))
    samples = []
    for sc in scenes:
        meta = json.load(open(os.path.join(DATA, sc, "meta.json"), encoding="utf-8"))
        for fr in meta["frames"]:
            samples.append((os.path.join(DATA, sc), fr["id"], meta))
    random.Random(7).shuffle(samples)
    samples = samples[: a.pairs]
    print(f"样本 {len(samples)} 对，来自 {len(scenes)} 个场景")

    S = a.size

    def feats(rgb):
        """(H,W,3) uint8 → 1/4 特征 (48,H/4,W/4) float32"""
        x = cv2.resize(rgb, (S, S), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
        x = np.transpose(x, (2, 0, 1))[None]
        outs = sess.run([tap_names[0]], {iname: x})[0]        # (1,48,S/4,S/4)
        return outs[0]

    net = build_net(a.dmax, 48).to(dev)
    nparam = sum(p.numel() for p in net.parameters())
    print(f"StereoHead 参数 {nparam / 1e6:.2f} M")
    opt = torch.optim.AdamW(net.parameters(), lr=a.lr, weight_decay=1e-4)

    t_all = time.time()
    step = 0
    for ep in range(a.epochs):
        random.shuffle(samples)
        losses, t_ep = [], time.time()
        for i in range(0, len(samples), a.batch):
            batch = samples[i: i + a.batch]
            fLs, fRs, disps = [], [], []
            for sc, fid, meta in batch:
                rgb = read_rgb(sc, fid)
                if rgb is None:
                    continue
                rgb = half_rgb(rgb)                       # 600×340
                d = half_depth(read_depth(sc, fid).reshape(meta["h"], meta["w"]))
                if not np.isfinite(d).any():
                    continue
                f_ = meta["f"] / 2.0
                cx = rgb.shape[1] / 2 - 0.5
                b = random.uniform(0.10, 0.30)
                R, m, disp = synth_right(rgb, d, f_, cx, b)
                if m.sum() < 2000:
                    continue
                # 🔴 视差要跟着**两个缩放**走，漏一个就对不上：
                #   ① 图像 600 宽 → ZipDepth 输入 S 宽：视差 ∝ 宽度，缩放 S/600
                #   ② 特征是 1/4 分辨率：再除 4
                # 第一版只写了 `/4`，忘了 ①，于是标签（150×85）与特征（80×80）
                # 尺寸不匹配、视差也系统性偏大 1.9 倍。
                q = S // 4
                sc = (S / rgb.shape[1]) / 4.0
                dq = cv2.resize(disp, (q, q), interpolation=cv2.INTER_NEAREST) * sc
                mq = cv2.resize(m, (q, q), interpolation=cv2.INTER_NEAREST)
                # 超量程的样本标成无效（标签在档外学不到），不整张丢
                dq = np.where(dq >= a.dmax, np.nan, dq)
                fLs.append(feats(rgb))
                fRs.append(feats(R))
                disps.append((np.nan_to_num(dq, nan=0.0), mq * np.isfinite(dq)))
            if not fLs:
                continue
            FL = torch.from_numpy(np.stack(fLs)).to(dev)
            FR = torch.from_numpy(np.stack(fRs)).to(dev)
            DT = torch.from_numpy(np.stack([d for d, _ in disps])).float().to(dev).unsqueeze(1)
            MK = torch.from_numpy(np.stack([m for _, m in disps])).float().to(dev).unsqueeze(1)
            pred = net(FL, FR)
            # 只在有效处算 L1
            loss = (torch.abs(pred - DT) * MK).sum() / MK.sum().clamp(min=1)
            opt.zero_grad()
            loss.backward()
            opt.step()
            losses.append(float(loss))
            step += 1
        print(f"  epoch {ep + 1}/{a.epochs}  L1 {np.mean(losses):.4f}  "
              f"({time.time() - t_ep:.0f}s)")
        if a.smoke and ep + 1 >= 2:
            break

    torch.save({"state": net.state_dict(), "dmax": a.dmax, "size": S}, a.out)
    print(f"\n→ {a.out}   总 {time.time() - t_all:.0f}s")
    print("判读：L1（1/4 分辨率下的视差档数）应显著下降。")
    print("      若 2 轮后还在 8~10 档原地不动 ⇒ 特征对匹配无信息，得换方案（解冻 encoder 端到端）。")


if __name__ == "__main__":
    main()
