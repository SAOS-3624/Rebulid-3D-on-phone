#!/usr/bin/env python3
"""真实素材测试：位姿自己估，深度自己解，无真值也能评分。

和之前合成测试的区别：现实里既没有已知位移，也没有已知焦距。
所以：
  1. 用 ORB + 本质矩阵 + recoverPose 估相对位姿（旋转和平移方向，尺度不可知）
  2. 焦距按假定的水平 FOV 反推（扫描几档，看敏感度）
  3. 评分不靠真值，靠「光度增益」：
       按解出的深度把 B 重投影回 A，残差 e_depth
       假设整幅都是无穷远（纯旋转）重投影，残差 e_inf
       增益 = 1 - e_depth / e_inf
     深度若没信息量，增益 ≈ 0；若几何对了，增益明显大于 0。

用法：
  python real_test.py <video> [--gap 12] [--fov 60] [--at 0.3]
"""
from __future__ import annotations

import sys

import cv2
import numpy as np

import parallax_depth as P

W, H = 640, 360
STRIDE, PATCH = 8, 7


def norm_lum(g):
    g = g.astype(np.float32)
    return (g - g.mean()) / (g.std() + 1e-6)


def win_path(p):
    """cv2 在 Windows 上不认 /c/xxx 这种 git-bash 路径。"""
    if len(p) > 2 and p[0] == "/" and p[2] == "/":
        return p[1].upper() + ":" + p[2:]
    return p


def read_pair(path, gap, at=0.3):
    cap = cv2.VideoCapture(win_path(path))
    n = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    i0 = max(int(n * at), 0)
    frames = []
    for idx in (i0, i0 + gap):
        cap.set(cv2.CAP_PROP_POS_FRAMES, idx)
        ok, fr = cap.read()
        if not ok:
            cap.release()
            return None, None, n, i0
        frames.append(cv2.cvtColor(cv2.resize(fr, (W, H)), cv2.COLOR_BGR2GRAY))
    cap.release()
    return frames[0], frames[1], n, i0


def estimate_pose(g1, g2, K):
    orb = cv2.ORB_create(4000, scaleFactor=1.2, nlevels=8)
    k1, d1 = orb.detectAndCompute(g1, None)
    k2, d2 = orb.detectAndCompute(g2, None)
    if d1 is None or d2 is None or len(k1) < 40 or len(k2) < 40:
        return None
    bf = cv2.BFMatcher(cv2.NORM_HAMMING, crossCheck=True)
    ms = sorted(bf.match(d1, d2), key=lambda x: x.distance)[:2500]
    if len(ms) < 40:
        return None
    p1 = np.float32([k1[m.queryIdx].pt for m in ms])
    p2 = np.float32([k2[m.trainIdx].pt for m in ms])
    E, mask = cv2.findEssentialMat(p1, p2, K, cv2.RANSAC, 0.999, 1.2)
    if E is None or E.shape != (3, 3):
        return None
    nin, R, t, mask2 = cv2.recoverPose(E, p1, p2, K, mask=mask.copy())
    msk = (mask2.ravel() > 0)
    rot_deg = np.degrees(np.arccos(np.clip((np.trace(R) - 1) / 2, -1, 1)))
    return dict(R=R, t=t.ravel(), n_match=len(ms), n_in=int(msk.sum()),
                inlier_ratio=float(msk.mean()), rot_deg=float(rot_deg),
                p1=p1[msk], p2=p2[msk])


def sample(img, x, y):
    x = np.clip(x, 0, W - 1.001)
    y = np.clip(y, 0, H - 1.001)
    x0, y0 = np.floor(x).astype(int), np.floor(y).astype(int)
    ax, ay = x - x0, y - y0
    x1, y1 = np.minimum(x0 + 1, W - 1), np.minimum(y0 + 1, H - 1)
    return (img[y0, x0] * (1 - ax) * (1 - ay) + img[y0, x1] * ax * (1 - ay)
            + img[y1, x0] * (1 - ax) * ay + img[y1, x1] * ax * ay)


def project(u, v, Z, Rcv, tcv, f):
    """cv2 约定 X2 = R X1 + t。返回 B 帧像素坐标与有效性。"""
    XA = np.stack([u * Z, -v * Z, -Z])
    XB = Rcv @ XA + tcv[:, None]
    zb = -XB[2]
    ok = zb > 1e-6
    pu = np.where(ok, f * XB[0] / np.where(ok, zb, 1) + W / 2, -1e4)
    pv = np.where(ok, -f * XB[1] / np.where(ok, zb, 1) + H / 2, -1e4)
    ok &= (pu >= 1) & (pu < W - 2) & (pv >= 1) & (pv < H - 2)
    return pu, pv, ok


def photometric_gain(lA, lB, u, v, Z, Rcv, tcv, f, inf_z=1e5):
    pu, pv, ok = project(u, v, Z, Rcv, tcv, f)
    if ok.sum() < 20:
        return 0.0, 0.0, 0.0
    ed = np.abs(lA[np.clip((v * f + H / 2).astype(int), 0, H - 1),
                   np.clip((u * f + W / 2).astype(int), 0, W - 1)][ok]
                   - sample(lB, pu[ok], pv[ok])).mean()
    pu2, pv2, ok2 = project(u, v, np.full_like(Z, inf_z), Rcv, tcv, f)
    ok2 &= ok
    ei = np.abs(lA[np.clip((v * f + H / 2).astype(int), 0, H - 1),
                   np.clip((u * f + W / 2).astype(int), 0, W - 1)][ok2]
                   - sample(lB, pu2[ok2], pv2[ok2])).mean()
    return float(1.0 - ed / max(ei, 1e-6)), float(ed), float(ei)


def run(video, gap=12, fov=60.0, at=0.3, z_lo=1.5, z_hi=300.0, tag="", refine=True):
    g1, g2, nframes, i0 = read_pair(video, gap, at)
    if g1 is None:
        print(f"  [{tag}] 读帧失败")
        return None
    f = (W / 2) / np.tan(np.radians(fov / 2))
    K = np.array([[f, 0, W / 2], [0, f, H / 2], [0, 0, 1]], np.float64)

    pose = estimate_pose(g1, g2, K)
    if pose is None:
        print(f"  [{tag}] 位姿估计失败（特征不足）")
        return None

    Rcv, tcv = pose["R"], pose["t"]
    dyr, dpr = 0.0, 0.0
    if refine:
        dyr, dpr, _res = refine_rotation(g1, g2, K, Rcv)
        Ry = cv2.Rodrigues(np.array([0, np.radians(dyr), 0], float))[0]
        Rx = cv2.Rodrigues(np.array([np.radians(dpr), 0, 0], float))[0]
        Rcv = Ry @ Rx @ Rcv
    # cv2: X2 = R X1 + t  ->  我的匹配器要 Xb = Rcam^T (Xa - tvec)
    Rcam = Rcv.T
    tvec = -(Rcv.T @ tcv)

    la, lb = norm_lum(g1), norm_lum(g2)
    P.W, P.H, P.FX, P.FY, P.CX, P.CY = W, H, f, f, W / 2, H / 2

    pa, Za, _, cA, _, oa = P.parallax_depth(la, lb, tvec, stride=STRIDE, patch=PATCH,
                                            z_lo=z_lo, z_hi=z_hi, Rcam=Rcam)
    _, Zb, _, _, _, _ = P.parallax_depth(lb, la, -tvec, stride=STRIDE, patch=PATCH,
                                        z_lo=z_lo, z_hi=z_hi, Rcam=Rcam.T)
    cc, rr = pa[:, 0].astype(int), pa[:, 1].astype(int)
    u = (cc + 0.5 - W / 2) / f
    v = (rr + 0.5 - H / 2) / f

    # 左右一致：把 A 的点按 Za 投到 B，看 B 反解出来的深度是否相符
    pu, pv, vis = project(u, v, Za, Rcv, tcv, f)
    r0 = STRIDE // 2
    nr, nc = len(np.arange(r0, H, STRIDE)), len(np.arange(r0, W, STRIDE))
    gZ = Zb.reshape(nr, nc)
    kr = np.clip(np.rint((pv - r0) / STRIDE).astype(int), 0, nr - 1)
    kc = np.clip(np.rint((pu - r0) / STRIDE).astype(int), 0, nc - 1)
    Zlr = gZ[kr, kc]
    # B 帧里的前向深度 = Za 经过投影后的 zb
    XB = Rcv @ np.stack([u * Za, -v * Za, -Za]) + tcv[:, None]
    zb_true = -XB[2]
    lr = vis & np.isfinite(Zlr) & (np.abs(Zlr - zb_true) / np.maximum(zb_true, 1e-6) < 0.2)

    keep = oa & np.isfinite(Za) & (cA > 1.05) & lr & (Za > z_lo * 1.2)
    nall = len(Za)
    gain, ed, ei = photometric_gain(la, lb, u[keep], v[keep], Za[keep], Rcv, tcv, f)

    print(f"  [{tag}] {nframes} 帧 @{i0}+{gap}  f={f:.0f}px  "
          f"特征 {pose['n_match']} 内点 {pose['n_in']} ({100*pose['inlier_ratio']:.0f}%)  "
          f"旋转 {pose['rot_deg']:.2f}°")
    print(f"        细化 Δyaw={dyr:+.2f}° Δpitch={dpr:+.2f}°  "
          f"存活 {keep.sum()}/{nall} ({100*keep.sum()/max(nall,1):.0f}%)  "
          f"光度增益 {100*gain:+.1f}%  (残差 {ed:.3f} vs 无穷远 {ei:.3f})")
    return dict(gain=gain, keep=int(keep.sum()), n=nall, pose=pose, keep_mask=keep,
                dyaw=dyr, dpitch=dpr,
                u=u, v=v, Z=Za, g1=g1, g2=g2, f=f, Rcv=Rcv, tcv=tcv, rot=pose["rot_deg"])


def save_viz(res, path):
    from PIL import Image, ImageDraw
    img = Image.fromarray(res["g1"]).convert("RGB")
    px = img.load()
    Z = res["Z"][res["keep_mask"]]
    u = res["u"][res["keep_mask"]]
    v = res["v"][res["keep_mask"]]
    if len(Z) == 0:
        img.save(path)
        return
    order = np.argsort(-Z)                      # 远的先画，近的盖上去
    hi = np.percentile(Z, 95)
    for i in order:
        t = float(np.clip(Z[i] / max(hi, 1e-6), 0, 1))
        col = (int(60 + 195 * t), int(230 - 160 * t), int(255 - 200 * t))
        c = int(u[i] * res["f"] + W / 2)
        r = int(-v[i] * res["f"] + H / 2)
        for dc in (-1, 0, 1):
            for dr in (-1, 0, 1):
                if 0 <= c + dc < W and 0 <= r + dr < H:
                    px[c + dc, r + dr] = col
    d = ImageDraw.Draw(img)
    d.text((8, 8), f"pts {len(Z)}  gain {100*res['gain']:+.1f}%  rot {res['rot']:.2f}deg",
           fill=(255, 255, 0))
    img.save(path)


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return
    video = sys.argv[1]
    gap = int(next((sys.argv[i + 1] for i, a in enumerate(sys.argv) if a == "--gap"), 12))
    fov = float(next((sys.argv[i + 1] for i, a in enumerate(sys.argv) if a == "--fov"), 60))
    at = float(next((sys.argv[i + 1] for i, a in enumerate(sys.argv) if a == "--at"), 0.3))
    r = run(video, gap=gap, fov=fov, at=at, tag=video.split("/")[-1][:20])
    if r:
        out = video.split("/")[-1].rsplit(".", 1)[0][:20].replace(" ", "_")
        save_viz(r, f"real_{out}.png")
        print(f"        图 {out}.png")


if __name__ == "__main__":
    main()


def refine_rotation(g1, g2, K, R0, rng=4.0, step=0.5, small=(160, 90)):
    """用"无穷远对齐"修旋转：搜索 yaw/pitch 增量，使 A 与 warp(B) 的残差最小。

    原理：远场（天空/远处建筑）视差 ≈ 0，那里的位移纯粹由旋转产生。
    主视觉位姿的旋转误差是深度崩掉的唯一主因（实测 1° 就退化 9 倍），
    而平移尺度 5% 只掉到 0.17 格——所以只修旋转性价比最高。
    """
    sw, sh = small
    k = sw / W
    Ks = K.copy()
    Ks[0, 0] *= k; Ks[1, 1] *= k; Ks[0, 2] *= k; Ks[1, 2] *= k
    a = cv2.resize(g1, (sw, sh)).astype(np.float32)
    b = cv2.resize(g2, (sw, sh)).astype(np.float32)
    a = (a - a.mean()) / (a.std() + 1e-6)
    b = (b - b.mean()) / (b.std() + 1e-6)      # 两边都要归一化，否则残差被亮度差淹没
    Kinv = np.linalg.inv(Ks)

    best = (np.inf, 0.0, 0.0)
    for dy in np.arange(-rng, rng + 1e-9, step):
        for dp in np.arange(-rng, rng + 1e-9, step):
            Ry = cv2.Rodrigues(np.array([0, np.radians(dy), 0], float))[0]
            Rx = cv2.Rodrigues(np.array([np.radians(dp), 0, 0], float))[0]
            R = Ry @ Rx @ R0
            H = Ks @ R @ Kinv
            try:
                wb = cv2.warpPerspective(b, H, (sw, sh), flags=cv2.INTER_LINEAR,
                                         borderMode=cv2.BORDER_CONSTANT, borderValue=0)
            except cv2.error:
                continue
            m = wb != 0
            if m.sum() < sw * sh * 0.4:
                continue
            wv = wb[m]
            wv = (wv - wv.mean()) / (wv.std() + 1e-6)   # warp 后再按有效区归一
            r = float(np.abs(a[m] - wv).mean())
            if r < best[0]:
                best = (r, dy, dp)
    return best[1], best[2], best[0]
