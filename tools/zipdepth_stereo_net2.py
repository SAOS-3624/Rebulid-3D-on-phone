#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
zipdepth_stereo_net2.py — 在 `zipdepth_stereo_train.build_net` 之上做三处改动，
目标是**真实相邻帧上的视差误差**（旧 head 1.39 px @600，目标 <1.0 px）。

## 改动 ① 特征 adapter（最实用的一条）

ZipDepth 的 `stage1.1` 是**单目深度特征**，而且是 ReLU 输出 —— 48 通道**全是非负数**
（实测 min=0.0、mean=0.029）。两个非负向量的内积恒 ≥ 0，
`cost = Σ_c fL·fR` 只能表达"两处都有响应"，表达不了"这两处**不**匹配"。
低纹理/暗区两边的响应都接近 0，cost 在所有视差档上几乎一样 ⇒ soft argmin 给出平均视差，
误差能到 8 px 以上。

adapter 做三件事：
  1. `1×1 → BN → ReLU → 3×3 → BN → ReLU` 把通道重排成"匹配友好"的表示；
  2. **最后一层不加激活** —— 输出有正有负，cosine 相关才能表达"不匹配"；
  3. **L2 归一化** —— 真实相邻帧两帧亮度能差 70%，未归一化的内积会被整体增益带跑。

左右两路**共享** adapter 权重（匹配任务里左右是对称的，不共享会学出偏置）。

## 改动 ② 分组相关（group-wise correlation）

旧 head 把 48 通道相关后**求和成 1 个标量**再喂 3D 卷积 —— 信息瓶颈。
这里把 adapter 输出分成 G 组，每组各自求和 ⇒ cost volume 有 G 个通道
（GwcNet 的做法），3D 卷积能区分"哪一组特征在哪个视差档上对上了"。
参数量只多 `G·c·27`（第一层 pre conv）。

## 改动 ③ head 容量

3D 卷积通道 32 → 可配（默认 48），hourglass 可叠 n 层（默认 2，带深监督）。
**参数预算 <1.5 M**（要上手机）—— 启动时会打印实际参数量。

## 兼容性

`build_net2(...)` 与旧 `build_net(...)` 的**调用签名完全一致**：
`net(fL, fR)` → (B,1,H,W) 视差，`net(fL, fR, return_conf=True)` → (视差, 置信度)。
`zipdepth_stereo_real.py` / `stereo_fuse_export.py` 不用改调用方式，
只是加载 ckpt 时按 `ckpt["arch"]` 分派（见 `build_from_ckpt`）。
"""
import torch
import torch.nn as nn
import torch.nn.functional as F


def _c3(cin, cout, stride=1):
    return nn.Sequential(
        nn.Conv3d(cin, cout, 3, stride, 1, bias=False), nn.BatchNorm3d(cout), nn.ReLU(True),
    )


def _ct3(cin, cout):
    return nn.Sequential(
        nn.ConvTranspose3d(cin, cout, 3, 2, 1, output_padding=1, bias=False),
        nn.BatchNorm3d(cout), nn.ReLU(True),
    )


class Adapter(nn.Module):
    """把冻结的 ZipDepth 单目特征映射成匹配特征。

    `emb` 是**无激活 + L2 归一化**的输出（进 cost volume），
    `mid` 是 ReLU 后的中间特征（给 refine 当上下文，它带空间细节）。
    """

    def __init__(self, cin=48, cad=64, k=3):
        super().__init__()
        self.body = nn.Sequential(
            nn.Conv2d(cin, cad, 1, bias=False), nn.BatchNorm2d(cad), nn.ReLU(True),
            nn.Conv2d(cad, cad, k, 1, k // 2, bias=False), nn.BatchNorm2d(cad), nn.ReLU(True),
        )
        # 🔴 最后一层**不加 BN/ReLU**：BN 会把分布拉回零均值单位方差，
        #    但 ReLU 会砍掉负半轴 —— 负值恰恰是"这里不匹配"的唯一表达。
        self.out = nn.Conv2d(cad, cad, 1)

    def forward(self, x):
        mid = self.body(x)
        emb = F.normalize(self.out(mid), dim=1, eps=1e-6)
        return mid, emb


class Hourglass(nn.Module):
    """3D hourglass：下采样两次、上采样两次、每一级都与同分辨率的旁路相加。"""

    def __init__(self, c):
        super().__init__()
        self.d1 = nn.Sequential(_c3(c, c, 2), _c3(c, c))
        self.d2 = nn.Sequential(_c3(c, c, 2), _c3(c, c))
        self.u2 = _ct3(c, c)
        self.u1 = _ct3(c, c)

    def forward(self, x0):
        x1 = self.d1(x0)
        x2 = self.d2(x1)
        x = self.u2(x2) + x1
        return self.u1(x) + x0


class StereoHead2(nn.Module):
    def __init__(self, dmax=24, cin=48, cad=64, groups=8, agg=48, n_hg=2, ctx=32):
        super().__init__()
        assert cad % groups == 0, f"cad={cad} 必须能被 groups={groups} 整除"
        self.dmax, self.cad, self.groups, self.n_hg = dmax, cad, groups, n_hg
        self.adapter = Adapter(cin, cad)
        self.pre = _c3(groups, agg)
        self.hgs = nn.ModuleList(Hourglass(agg) for _ in range(n_hg))
        # 🔴 每个 hourglass 都有自己的输出头：训练时做深监督（中间层也学视差），
        #    推理只用最后一个。少这个头的话堆叠 hourglass 几乎不涨点。
        self.outs = nn.ModuleList(nn.Conv3d(agg, 1, 3, 1, 1) for _ in range(n_hg))
        self.ctx = nn.Sequential(
            nn.Conv2d(cad, ctx, 3, 1, 1, bias=False), nn.BatchNorm2d(ctx), nn.ReLU(True),
            nn.Conv2d(ctx, ctx, 3, 1, 1, bias=False), nn.BatchNorm2d(ctx), nn.ReLU(True),
        )
        self.refine = nn.Sequential(
            nn.Conv2d(1 + ctx, ctx, 3, 1, 1, bias=False), nn.BatchNorm2d(ctx), nn.ReLU(True),
            nn.Conv2d(ctx, ctx, 3, 1, 1, bias=False), nn.BatchNorm2d(ctx), nn.ReLU(True),
            nn.Conv2d(ctx, 1, 3, 1, 1),
        )

    def cost_volume(self, eL, eR):
        """分组相关。eL/eR 已 L2 归一化 ⇒ 每组内积 ∈ [-1, 1]。

        返回 (B, G, D, H, W)。视差方向与旧 head 一致：`d = u_left - u_right`。
        """
        B, C, H, W = eL.shape
        D, G = self.dmax, self.groups
        a = eL.view(B, G, C // G, H, W)
        b = eR.view(B, G, C // G, H, W)
        cost = eL.new_zeros(B, G, D, H, W)
        cost[:, :, 0] = (a * b).sum(2)
        for d in range(1, D):
            cost[:, :, d, :, d:] = (a[:, :, :, :, d:] * b[:, :, :, :, :-d]).sum(2)
        return cost

    def _soft_argmin(self, logits):
        """logits: (B,D,H,W) → (视差 (B,1,H,W), 概率 (B,D,H,W))"""
        prob = F.softmax(logits, dim=1)
        dval = torch.arange(logits.shape[1], device=logits.device,
                            dtype=prob.dtype).view(1, -1, 1, 1)
        return (prob * dval).sum(1, keepdim=True), prob

    def forward(self, fL, fR, return_conf=False, return_aux=False):
        """fL/fR: (B,48,H,W) ZipDepth 1/4 特征（encoder 冻结，一个权重都不改）。"""
        mL, eL = self.adapter(fL)
        _, eR = self.adapter(fR)
        x = self.pre(self.cost_volume(eL, eR))
        aux, disp0, conf = [], None, None
        for i, (hg, out) in enumerate(zip(self.hgs, self.outs)):
            x = hg(x)
            if return_aux or i == self.n_hg - 1:
                # 🔴 `.squeeze(1)`：out 是 Conv3d(agg,1) ⇒ (B,1,D,H,W)，
                #    不 squeeze 的话 softmax 会沿"通道维"而不是"视差维"归一化，
                #    视差直接退化成常数（不报错，只是永远输出 ~D/2）。
                d0, prob = self._soft_argmin(out(x).squeeze(1))
                if i < self.n_hg - 1:
                    aux.append(d0)
                else:
                    disp0, conf = d0, prob.max(1, keepdim=True).values
        ctx = self.ctx(mL)
        disp = disp0 + self.refine(torch.cat([disp0, ctx], 1))
        if return_aux:
            return disp, conf, aux
        if return_conf:
            return disp, conf
        return disp


def build_net2(dmax=24, cin=48, cad=64, groups=8, agg=48, n_hg=2, ctx=32):
    return StereoHead2(dmax, cin, cad, groups, agg, n_hg, ctx)


def nparams(net):
    return sum(p.numel() for p in net.parameters())


def build_from_ckpt(ck):
    """按 ckpt 里的 `arch` 字段分派，老 ckpt（没有 `arch`）走旧 `build_net`。"""
    if ck.get("arch") == "net2":
        a = ck.get("cfg", {})
        return build_net2(ck["dmax"], a.get("cin", 48), a.get("cad", 64), a.get("groups", 8),
                          a.get("agg", 48), a.get("n_hg", 2), a.get("ctx", 32))
    from zipdepth_stereo_train import build_net
    return build_net(ck["dmax"], 48)


if __name__ == "__main__":
    for cfg in [dict(), dict(agg=64), dict(agg=64, n_hg=1), dict(cad=96, groups=8, agg=48)]:
        n = build_net2(**cfg)
        print(f"{cfg}  →  {nparams(n) / 1e6:.3f} M")
