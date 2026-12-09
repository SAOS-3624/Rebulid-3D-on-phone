#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
train_ground.py — 训练一个**单目语义分割**小模型，只认一个类：`ground`。

## 为什么是单目 + 语义（而不是几何）

`docs/地面平面先验-20261202.md` 的结论：水平面先验本身没问题（水位读数毫米级），
死在没有"哪些像素是地面"这个标签上 —— 而且**任何几何判据都不独立于那个坏掉的深度**。
所以这个标签只能来自**图像本身**（颜色/纹理/上下文），也就是语义。

## 数据从哪来（这不是人工标注）

`tools/make-ground-labels.mjs` 用**真值深度 + 位姿**自动生成三态标签
（1 地面 / 0 非地面 / 255 不知道）。训练时用真值深度是可以的 —— 那是仿真器给的监督；
**推理时只给 RGB**，这正是要跨过去的那道坎。

## 为什么这么小的网

目标是**跑在手机/浏览器上的一颗小模型**，不是刷榜。320×160 输入、~40 万参数，
CPU 上前向 ~10 ms。MC 的"地面"有很强的纹理和上下文特征（草/土/石/沙 vs 树叶/水/天空），
不需要大模型。

## 用法

```bash
D:/asr-local/.venv/Scripts/python.exe space3d/tools/train_ground.py \
  --train natopen,natforest,mcroom5,mcroom6,mcstairs,mcyard,trajopen \
  --val nathill --epochs 12 --out space3d/models/groundseg.onnx
```
"""

import argparse
import json
import os
import random
import sys
import time
import zlib

import cv2
import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)          # space3d/
DATA = os.path.join(ROOT, 'data')

W, H = 320, 160                        # 训练分辨率（保持 2:1，和 640×320 帧同比例）


# ── 数据 ────────────────────────────────────────────────────────────────
def list_frames(scenes):
    items = []
    for sc in scenes:
        d = os.path.join(DATA, sc)
        m = os.path.join(d, 'meta.json')
        if not os.path.exists(m):
            print(f'  跳过 {sc}（没数据集）')
            continue
        meta = json.load(open(m, encoding='utf-8'))
        for fr in meta['frames']:
            fid = fr['id']
            rgb = os.path.join(d, 'rgb', f'{fid}.png')
            lab = os.path.join(d, 'ground', f'{fid}.u8.z')
            if os.path.exists(rgb) and os.path.exists(lab):
                items.append((rgb, lab, meta['w'], meta['h']))
    return items


def load_one(item, flip=False):
    rgbp, labp, mw, mh = item
    bgr = cv2.imread(rgbp, cv2.IMREAD_COLOR)
    if bgr is None:
        return None
    img = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    lab = np.frombuffer(zlib.decompress(open(labp, 'rb').read()), dtype=np.uint8).reshape(mh, mw)
    img = cv2.resize(img, (W, H), interpolation=cv2.INTER_AREA)
    # 标签：最近邻（不要插值，会造出不存在的 255/1 混合）
    lab = cv2.resize(lab, (W, H), interpolation=cv2.INTER_NEAREST)
    if flip:
        img = img[:, ::-1]
        lab = lab[:, ::-1]
    x = torch.from_numpy(np.ascontiguousarray(img.transpose(2, 0, 1))).float().div_(255.0)
    y = torch.from_numpy(np.ascontiguousarray(lab)).long()
    return x, y


# ── 模型 ────────────────────────────────────────────────────────────────
def cbr(i, o):
    return nn.Sequential(nn.Conv2d(i, o, 3, padding=1, bias=False), nn.BatchNorm2d(o), nn.ReLU(inplace=True))


class SmallUNet(nn.Module):
    def __init__(self, ch=(16, 32, 64, 96), ncls=2):
        super().__init__()
        c1, c2, c3, c4 = ch
        self.e1 = nn.Sequential(cbr(3, c1), cbr(c1, c1))
        self.e2 = nn.Sequential(cbr(c1, c2), cbr(c2, c2))
        self.e3 = nn.Sequential(cbr(c2, c3), cbr(c3, c3))
        self.b = nn.Sequential(cbr(c3, c4), cbr(c4, c4))
        self.d3 = nn.Sequential(cbr(c4 + c3, c3), cbr(c3, c3))
        self.d2 = nn.Sequential(cbr(c3 + c2, c2), cbr(c2, c2))
        self.d1 = nn.Sequential(cbr(c2 + c1, c1), cbr(c1, c1))
        self.head = nn.Conv2d(c1, ncls, 1)

    def forward(self, x):
        e1 = self.e1(x)
        e2 = self.e2(F.max_pool2d(e1, 2))
        e3 = self.e3(F.max_pool2d(e2, 2))
        b = self.b(F.max_pool2d(e3, 2))
        d3 = self.d3(torch.cat([F.interpolate(b, scale_factor=2, mode='bilinear', align_corners=False), e3], 1))
        d2 = self.d2(torch.cat([F.interpolate(d3, scale_factor=2, mode='bilinear', align_corners=False), e2], 1))
        d1 = self.d1(torch.cat([F.interpolate(d2, scale_factor=2, mode='bilinear', align_corners=False), e1], 1))
        return self.head(d1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--train', default='natopen,natforest,mcroom5,mcroom6,mcstairs,mcyard')
    ap.add_argument('--val', default='nathill')
    ap.add_argument('--epochs', type=int, default=12)
    ap.add_argument('--bs', type=int, default=8)
    ap.add_argument('--lr', type=float, default=2e-3)
    ap.add_argument('--out', default=os.path.join(ROOT, 'models', 'groundseg.onnx'))
    ap.add_argument('--limit', type=int, default=0, help='每个场景最多用多少帧（调试）')
    a = ap.parse_args()

    torch.manual_seed(1234)
    random.seed(1234)
    torch.set_num_threads(max(1, (os.cpu_count() or 4) - 2))

    tr = list_frames([s for s in a.train.split(',') if s])
    va = list_frames([s for s in a.val.split(',') if s])
    if a.limit:
        tr, va = tr[:a.limit], va[:a.limit]
    print(f'训练帧 {len(tr)}  验证帧 {len(va)}')
    if len(tr) < 20 or len(va) < 10:
        print('数据太少'); sys.exit(2)

    net = SmallUNet()
    nparam = sum(p.numel() for p in net.parameters())
    print(f'参数 {nparam/1e3:.0f}k')

    # 类别权重：地面是少数类（8~25%），不加权会学成"全不是地面"
    cnt = np.zeros(2, dtype=np.int64)
    for it in tr[:min(200, len(tr))]:
        r = load_one(it)
        if r is None:
            continue
        y = r[1].numpy()
        cnt[0] += int(((y == 0)).sum()); cnt[1] += int((y == 1).sum())
    w = torch.tensor((cnt.sum() / (2 * np.maximum(cnt, 1))).clip(0.2, 8), dtype=torch.float32)
    print(f'类别像素 {cnt.tolist()}  权重 {w.tolist()}')

    opt = torch.optim.AdamW(net.parameters(), lr=a.lr, weight_decay=1e-4)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=a.epochs * max(1, len(tr) // a.bs))
    best = -1.0
    t0 = time.time()
    for ep in range(a.epochs):
        net.train()
        random.shuffle(tr)
        tot, nb = 0.0, 0
        for i in range(0, len(tr) - a.bs + 1, a.bs):
            xs, ys = [], []
            for it in tr[i:i + a.bs]:
                r = load_one(it, flip=random.random() < 0.5)
                if r is None:
                    continue
                x, y = r
                # 亮度/对比度抖动：手机自动曝光会让整体亮度漂（census 免疫，但语义分割吃这个）
                g = 0.8 + 0.4 * random.random()
                x = (x * g).clamp(0, 1)
                xs.append(x); ys.append(y)
            if not xs:
                continue
            xb = torch.stack(xs); yb = torch.stack(ys)
            logits = net(xb)
            loss = F.cross_entropy(logits, yb, weight=w, ignore_index=255)
            opt.zero_grad(); loss.backward(); opt.step(); sched.step()
            tot += float(loss); nb += 1
        # 验证：ground 的 IoU（只算非 ignore 像素）
        net.eval()
        inter = union = tot_px = 0
        with torch.no_grad():
            for i in range(0, len(va), a.bs):
                xs, ys = [], []
                for it in va[i:i + a.bs]:
                    r = load_one(it)
                    if r is None:
                        continue
                    xs.append(r[0]); ys.append(r[1])
                if not xs:
                    continue
                xb = torch.stack(xs); yb = torch.stack(ys)
                pred = net(xb).argmax(1)
                m = (yb != 255)
                inter += int(((pred == 1) & (yb == 1)).sum())
                union += int((((pred == 1) | (yb == 1)) & m).sum())
                tot_px += int(m.sum())
        iou = inter / max(1, union)
        print(f'  ep {ep+1:2d}/{a.epochs}  loss {tot/max(1,nb):.4f}  val ground IoU {iou*100:.1f}%  {(time.time()-t0):.0f}s')
        if iou > best:
            best = iou
            os.makedirs(os.path.dirname(a.out) or '.', exist_ok=True)
            net.eval()
            # 权重先落盘（.pt）—— 这是**主产物**，ONNX 只是给 onnxruntime 用的方便格式
            ptPath = os.path.splitext(a.out)[0] + '.pt'
            torch.save({'state': net.state_dict(), 'w': W, 'h': H, 'ch': [16, 32, 64, 96]}, ptPath)
            print(f'    ↑ 权重存到 {ptPath}')
            # ONNX 尽力而为：这个 venv 里 `onnx` / `onnxscript` 可能都没装
            # （装了 onnxruntime 不等于装了 onnx）。缺依赖就不导出，别让训练白跑。
            try:
                dummy = torch.zeros(1, 3, H, W)
                torch.onnx.export(net, dummy, a.out, input_names=['rgb'], output_names=['logits'],
                                  opset_version=13, do_constant_folding=True, dynamo=False)
                print(f'    ↑ ONNX 存到 {a.out}')
            except Exception as e:  # noqa: BLE001
                print(f'    ⚠️ ONNX 导出跳过（{type(e).__name__}: {str(e)[:80]}）—— .pt 已经能用')

    print(f'最好 val IoU {best*100:.1f}%  → {a.out}')
    # 顺手写一份用法说明，省得以后忘了输入输出
    with open(a.out + '.json', 'w', encoding='utf-8') as f:
        json.dump({'input': f'rgb uint8 [1,3,{H},{W}] /255', 'output': f'logits [1,2,{H},{W}]',
                   'classes': ['not_ground', 'ground'], 'ignore': 255,
                   'valIoU': round(best, 4), 'train': a.train, 'val': a.val}, f, ensure_ascii=False, indent=1)


if __name__ == '__main__':
    main()
