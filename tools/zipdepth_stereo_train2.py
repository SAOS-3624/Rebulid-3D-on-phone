#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
zipdepth_stereo_train2.py — 训练 `zipdepth_stereo_net2.StereoHead2`（adapter + 分组相关 + 更宽的 head）。

## 为什么必须缓存特征

encoder 是**冻结**的（ONNX 中间层，一个权重都不改）⇒ 同一张图永远得到同一个特征。
但 `make_pair` 一对要 0.23 s（PNG 解码 + 两次单应 warp + 真值深度重投影 + 两次 ONNX），
其中 ONNX 只占 0.06 s —— 也就是说**每轮重算一遍几何是纯浪费**。

所以分两步：
  1. `--prep`  把所有候选对的几何、标签、增强变体一次性算完，特征落盘成 memmap；
  2. 训练      只读 memmap ⇒ 一轮从"分钟级"变成"十几秒"，能训几十轮、能在多个结构之间做对比。

## 训练数据

  · 8 个场景 × 100 帧，帧间隔 step ∈ {1,2,3,4}，转角 ≤ `--max-rot`（默认 25°）
  · 每个几何对生成 `--nvar` 个增强变体：
      v0 原样 / v1 右图亮度扰动 / v2 上下翻转 / v3 上下翻转 + 亮度扰动
    **上下翻转对双目是合法的**（视差沿 x 轴，翻转 y 不改变它）—— 白捡一倍数据。
  · 🔴 **留出集**：官方评估 `zipdepth_stereo_real.py --steps 2,3 --n 6` 取的是每场景
    `i=0` 的那一对。这里把 `step∈{2,3}` 且 `i∈{0,33,66}` 的对**全部从训练里剔除**，
    训练/验证不重叠。（旧 head 的训练脚本没有留出集，评估对就在训练集里 ——
    所以旧 ckpt 的 1.39 px 是**偏乐观**的，新网络是在更严的条件下比。）

## 用法

  # ① 预处理（几分钟，落盘到 D:/Datasets/zipdepth/net2_cache/）
  python tools/zipdepth_stereo_train2.py --prep
  # ② 训练
  python tools/zipdepth_stereo_train2.py --epochs 40 --cfg agg=48,n_hg=2 \
      --out D:/Datasets/zipdepth/stereo_net2_a.pt
"""
import argparse
import json
import math
import os
import random
import sys
import time
import zlib

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from zipdepth_stereo_train import DATA, MODEL  # noqa: E402
from zipdepth_stereo_train_real import make_pair  # noqa: E402
from zipdepth_stereo_net2 import build_net2, nparams  # noqa: E402

CACHE = r"D:\Datasets\zipdepth\net2_cache"
HOLDOUT_I = (0, 33, 66)          # 官方评估用 i=0；再留两个位置做更宽的验证
HOLDOUT_STEPS = (2, 3)


# ───────────────────────── 预处理 ─────────────────────────
def enumerate_pairs(steps, max_rot):
    """所有候选 (场景, i, step)。只按转角粗筛，真正能不能用在 worker 里再判。"""
    from zipdepth_stereo_real import M_of
    out = []
    for sc in sorted(d for d in os.listdir(DATA) if os.path.isdir(os.path.join(DATA, d))):
        meta = json.load(open(os.path.join(DATA, sc, "meta.json"), encoding="utf-8"))
        fr = meta["frames"]
        for st in steps:
            for i in range(len(fr) - st):
                M_A, M_B = M_of(fr[i]), M_of(fr[i + st])
                rot = math.degrees(math.acos(float(np.clip(np.dot(M_A[:, 2], M_B[:, 2]), -1, 1))))
                if rot > max_rot:
                    continue
                out.append((sc, i, st))
    return out


def _worker_init(threads):
    global _SESS, _IN, _TAP, _S
    import onnxruntime as ort
    so = ort.SessionOptions()
    so.intra_op_num_threads = threads
    _SESS = ort.InferenceSession(MODEL, so, providers=["CPUExecutionProvider"])
    _IN = _SESS.get_inputs()[0].name
    _TAP = [o.name for o in _SESS.get_outputs() if o.name != "predicted_depth"][0]
    _S = 320


def _feats(rgb):
    import cv2
    x = cv2.resize(rgb, (_S, _S), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
    return _SESS.run([_TAP], {_IN: np.transpose(x, (2, 0, 1))[None]})[0][0]


def _prep_one(job):
    """一个几何对 → nvar 个变体。返回 (fL, fR, gt, mk, meta) 或 None。"""
    import cv2  # noqa: F401
    sc, i, st, nvar, dmax = job
    scdir = os.path.join(DATA, sc)
    meta = json.load(open(os.path.join(scdir, "meta.json"), encoding="utf-8"))
    fLs, fRs, gts, mks, ms = [], [], [], [], []
    for v in range(nvar):
        # 🔴 不能用 `hash()`：Python 对 str 的 hash 每个进程都加了随机盐，
        #    多进程 worker 里同一个 (sc,i,st,v) 会拿到不同的增强 ⇒ 缓存不可复现。
        seed = zlib.crc32(f"{sc}|{i}|{st}|{v}".encode()) & 0xFFFFFFFF
        rng = random.Random(seed)
        aug = v in (1, 3)
        p = make_pair(scdir, meta, i, st, rng, _S, dmax, 99.0, aug=aug)
        if p is None:
            continue
        L, R, gt, mk, b, rot, val = p
        if v >= 2:                      # 上下翻转：视差沿 x，不受影响
            L, R, gt, mk = L[::-1].copy(), R[::-1].copy(), gt[::-1].copy(), mk[::-1].copy()
        fLs.append(_feats(L))
        fRs.append(_feats(R))
        gts.append(gt)
        mks.append(mk)
        ms.append(dict(scene=sc, i=i, step=st, var=v, b=b, rot=rot, valid=val))
    if not fLs:
        return None
    return (np.stack(fLs).astype(np.float16), np.stack(fRs).astype(np.float16),
            np.stack(gts).astype(np.float32), np.stack(mks).astype(np.uint8), ms)


def prep(a):
    import multiprocessing as mp
    os.makedirs(CACHE, exist_ok=True)
    steps = [int(x) for x in a.steps.split(",")]
    cands = enumerate_pairs(steps, a.max_rot)
    random.Random(5).shuffle(cands)
    print(f"候选对 {len(cands)}（step {steps}，转角 ≤{a.max_rot}°）  每对 {a.nvar} 个变体")
    jobs = [(sc, i, st, a.nvar, a.dmax) for sc, i, st in cands]
    q = a.size // 4
    n = len(jobs) * a.nvar
    # 🔴 用**裸 memmap**（无 .npy 头）而不是 open_memmap：后者写完没法截断，
    #    而"实际条数 < 预估条数"是常态（整流有效率不够的对会被丢掉）。
    #    裸 memmap 的形状记在 meta.json 里，读的时候按 k 重新 open 即可。
    #    （用 np.save 收尾会把 11 GB 全读进内存 —— 这台机器只有 15.7 GB。）
    fL = np.memmap(os.path.join(CACHE, "fL.raw"), dtype=np.float16, mode="w+", shape=(n, 48, q, q))
    fR = np.memmap(os.path.join(CACHE, "fR.raw"), dtype=np.float16, mode="w+", shape=(n, 48, q, q))
    gt = np.memmap(os.path.join(CACHE, "gt.raw"), dtype=np.float32, mode="w+", shape=(n, q, q))
    mk = np.memmap(os.path.join(CACHE, "mk.raw"), dtype=np.uint8, mode="w+", shape=(n, q, q))
    metas, k, t0 = [], 0, time.time()
    with mp.Pool(a.workers, initializer=_worker_init, initargs=(a.threads,)) as pool:
        for r in pool.imap(_prep_one, jobs, chunksize=2):
            if r is None:
                continue
            a_, b_, g_, m_, ms = r
            t = len(a_)
            fL[k:k + t], fR[k:k + t], gt[k:k + t], mk[k:k + t] = a_, b_, g_, m_
            metas += ms
            k += t
            if k % 400 < t:
                print(f"  {k}/{n}  {time.time() - t0:.0f}s", flush=True)
    for arr in (fL, fR, gt, mk):
        arr.flush()
    del fL, fR, gt, mk
    json.dump(dict(n=k, size=a.size, dmax=a.dmax, q=q, metas=metas),
              open(os.path.join(CACHE, "meta.json"), "w"))
    print(f"→ {CACHE}  共 {k} 条  {time.time() - t0:.0f}s")


# ───────────────────────── 训练 ─────────────────────────
def load_cache():
    meta = json.load(open(os.path.join(CACHE, "meta.json")))
    n, q = meta["n"], meta["q"]
    fL = np.memmap(os.path.join(CACHE, "fL.raw"), dtype=np.float16, mode="r", shape=(n, 48, q, q))
    fR = np.memmap(os.path.join(CACHE, "fR.raw"), dtype=np.float16, mode="r", shape=(n, 48, q, q))
    gt = np.memmap(os.path.join(CACHE, "gt.raw"), dtype=np.float32, mode="r", shape=(n, q, q))
    mk = np.memmap(os.path.join(CACHE, "mk.raw"), dtype=np.uint8, mode="r", shape=(n, q, q))
    return fL, fR, gt, mk, meta


def split(meta):
    """留出集：官方评估会碰到的那些对。"""
    tr, va = [], []
    for k, m in enumerate(meta["metas"]):
        if m["step"] in HOLDOUT_STEPS and m["i"] in HOLDOUT_I:
            va.append(k)
        else:
            tr.append(k)
    return tr, va


def evaluate(net, fL, fR, gt, mk, idx, S, dmax, dev, batch=16):
    """留出集上的视差误差（换算回 600 宽的像素）与各置信度门限下的有效率。"""
    import torch
    net.eval()
    sc_f = (S / 600.0) / 4.0
    thr = [0.0, 0.4, 0.6, 0.8]
    errs = {t: [] for t in thr}
    cov = {t: [] for t in thr}
    with torch.no_grad():
        for s in range(0, len(idx), batch):
            b = idx[s:s + batch]
            FL = torch.from_numpy(np.asarray(fL[b])).float().to(dev)
            FR = torch.from_numpy(np.asarray(fR[b])).float().to(dev)
            DT = np.asarray(gt[b])
            MK = np.asarray(mk[b]) > 0
            d, c = net(FL, FR, return_conf=True)
            d = d[:, 0].float().cpu().numpy()
            c = c[:, 0].float().cpu().numpy()
            for j in range(len(b)):
                ok = MK[j] & (DT[j] > 0) & (DT[j] < dmax)
                if ok.sum() < 100:
                    continue
                e = np.abs(d[j] - DT[j]) / sc_f
                for t in thr:
                    m = ok & (c[j] > t)
                    if m.sum() < 50:
                        continue
                    errs[t].append(np.median(e[m]))
                    cov[t].append(m.sum() / max(1, ok.sum()))
    net.train()
    out = {}
    for t in thr:
        if errs[t]:
            out[t] = (float(np.median(errs[t])), float(np.percentile(errs[t], 90)),
                      float(np.median(cov[t])))
    return out


def parse_cfg(s):
    cfg = dict(cad=64, groups=8, agg=48, n_hg=2, ctx=32)
    for kv in s.split(","):
        if not kv.strip():
            continue
        k, v = kv.split("=")
        cfg[k.strip()] = int(v)
    return cfg


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--prep", action="store_true")
    ap.add_argument("--steps", default="1,2,3,4")
    ap.add_argument("--max-rot", type=float, default=25.0)
    ap.add_argument("--nvar", type=int, default=4)
    ap.add_argument("--size", type=int, default=320)
    ap.add_argument("--dmax", type=int, default=24)
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--epochs", type=int, default=40)
    ap.add_argument("--batch", type=int, default=16)
    ap.add_argument("--pairs-per-epoch", type=int, default=0,
                    help="每轮随机抽多少条（0 = 全量 8480）。缓存里 4 个变体共享同一几何对，"
                         "全量一轮要 4 分钟；抽 4000 条一轮约 100 s，够跑几十轮。")
    ap.add_argument("--lr", type=float, default=2e-3)
    ap.add_argument("--cfg", default="", help="cad=64,groups=8,agg=48,n_hg=2,ctx=32")
    ap.add_argument("--init", default=None)
    ap.add_argument("--eval-ckpt", default=None,
                    help="只评估：把这个 ckpt（net2 或老 StereoHead）放到同一套留出集上打分，"
                         "用来跟新网络做公平对比。给了这个参数就不训练。")
    ap.add_argument("--out", default=r"D:\Datasets\zipdepth\stereo_net2.pt")
    a = ap.parse_args()

    if a.prep:
        return prep(a)

    import torch
    dev = "cuda" if torch.cuda.is_available() else "cpu"
    fL, fR, gt, mk, meta = load_cache()
    S, dmax = meta["size"], meta["dmax"]
    tr, va = split(meta)
    print(f"设备 {dev}  训练 {len(tr)}  留出 {len(va)}  size={S} dmax={dmax}  "
          f"每轮 {min(a.pairs_per_epoch, len(tr)) if a.pairs_per_epoch > 0 else len(tr)} 条")

    if a.eval_ckpt:
        from zipdepth_stereo_net2 import build_from_ckpt
        ck = torch.load(a.eval_ckpt, map_location="cpu", weights_only=False)
        net = build_from_ckpt(ck).to(dev)
        net.load_state_dict(ck["state"])
        res = evaluate(net, fL, fR, gt, mk, va, S, dmax, dev)
        print(f"\n{a.eval_ckpt}（{ck.get('arch', 'StereoHead')}）  留出集 {len(va)} 条")
        for t, (e, p90, cov) in sorted(res.items()):
            print(f"  置信度 >{t:.1f}：视差误差中位 {e:.3f} px  P90 {p90:.2f} px  有效率 {cov * 100:.0f}%")
        return

    cfg = parse_cfg(a.cfg)
    net = build_net2(dmax, 48, **cfg).to(dev)
    print(f"StereoHead2 {cfg}  参数 {nparams(net) / 1e6:.3f} M")
    if a.init and os.path.exists(a.init):
        net.load_state_dict(torch.load(a.init, map_location="cpu", weights_only=False)["state"])
        print(f"  从 {os.path.basename(a.init)} 接着训")

    opt = torch.optim.AdamW(net.parameters(), lr=a.lr, weight_decay=1e-4)
    n_ep = a.pairs_per_epoch if 0 < a.pairs_per_epoch < len(tr) else len(tr)
    steps_per_ep = max(1, n_ep // a.batch)
    sched = torch.optim.lr_scheduler.OneCycleLR(
        opt, max_lr=a.lr, total_steps=a.epochs * steps_per_ep, pct_start=0.15)
    amp = dev == "cuda"

    best = (1e9, None)
    t_all = time.time()
    for ep in range(a.epochs):
        random.shuffle(tr)
        tr_ep = tr[:n_ep]
        losses, t_ep = [], time.time()
        for s in range(steps_per_ep):
            b = tr_ep[s * a.batch:(s + 1) * a.batch]
            FL = torch.from_numpy(np.asarray(fL[b])).float().to(dev)
            FR = torch.from_numpy(np.asarray(fR[b])).float().to(dev)
            DT = torch.from_numpy(np.asarray(gt[b])).float().to(dev).unsqueeze(1)
            MK = torch.from_numpy(np.asarray(mk[b])).float().to(dev).unsqueeze(1)
            with torch.autocast("cuda", dtype=torch.bfloat16, enabled=amp):
                pred, conf, aux = net(FL, FR, return_aux=True)
                loss = (torch.abs(pred.float() - DT) * MK).sum() / MK.sum().clamp(min=1)
                for d0 in aux:                      # 深监督：中间 hourglass 也学视差
                    loss = loss + 0.5 * (torch.abs(d0.float() - DT) * MK).sum() / MK.sum().clamp(min=1)
            opt.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(net.parameters(), 5.0)
            opt.step()
            sched.step()
            losses.append(float(loss.detach()))
            if (s + 1) % 100 == 0:
                print(f"    step {s + 1}/{steps_per_ep}  L1 {np.mean(losses[-100:]):.4f}  "
                      f"({time.time() - t_ep:.0f}s)", flush=True)
        res = evaluate(net, fL, fR, gt, mk, va, S, dmax, dev)
        line = f"  epoch {ep + 1}/{a.epochs}  L1 {np.mean(losses):.4f}  ({time.time() - t_ep:.0f}s)"
        if res:
            e0 = res.get(0.0)
            e6 = res.get(0.6)
            if e0:
                line += f"  | 留出 误差 {e0[0]:.2f}px P90 {e0[1]:.2f} 有效 {e0[2] * 100:.0f}%"
            if e6:
                line += f"  | conf0.6 误差 {e6[0]:.2f}px 有效 {e6[2] * 100:.0f}%"
            key = e0[0] if e0 else 1e9
            if key < best[0]:
                best = (key, {k: v.cpu().clone() for k, v in net.state_dict().items()})
                # 🔴 **每轮一有提升就落盘**。第一版只把 best 存在内存里、跑完才 save，
                #    结果一次 40 轮的训练跑了一个半小时被中断，全部白丢。
                torch.save({"state": best[1], "dmax": dmax, "size": S, "arch": "net2",
                            "cfg": cfg, "epoch": ep + 1, "holdoutPx": key}, a.out)
                line += "  ★已存"
        print(line, flush=True)

    torch.save({"state": best[1] or net.state_dict(), "dmax": dmax, "size": S,
                "arch": "net2", "cfg": cfg}, a.out)
    print(f"\n→ {a.out}   总 {time.time() - t_all:.0f}s   最佳留出误差 {best[0]:.2f} px")


if __name__ == "__main__":
    main()
