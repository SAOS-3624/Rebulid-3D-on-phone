#!/usr/bin/env python3
"""
replica_to_dsh.py — Replica 子集 → `dataset.mjs` 认识的格式。

## 为什么要转

`packages/visual/dataset.mjs:24` 的 `loadScene()` 只认一种形状：

```
{ w, h, f, cx, cy, gt, frames, depth(id)→Float32Array, gray(id)→Uint8Array, views() }
```

而 Replica 给的是 `.npy`（depth / valid_mask / extrinsics / intrinsics）+ `images/*.jpg`。
形状对不上，硬接会让下游凭空多出一堆分支。**转成同一种格式，下游一行不改** ——
这是整个方案的原则（`手机端原生三维重建-执行方案` §3.2 也是这么定的）。

## ## 🔴 坐标口径的转换（最容易静默错的地方）

Replica 用 **OpenCV 惯例**：`x=右, y=下, z=前`，`extrinsics` 是 **world→camera (w2c)**。
本项目用 **MC 惯例**（`dataset.mjs` 的 `meta.json.convention`）：
`y 向上`、`yaw 0 → +z`、`fwd=(-sin y·cos p, -sin p, cos y·cos p)`、`right=(-cos y, 0, -sin y)`、`up=right×fwd`。

两步转换，顺序不能反：

1. **OpenCV 相机系 → MC 相机系**：`y` 轴取反（下→上）。用 `S = diag(1, -1, 1)`，
   `R_mc = R_cv · S`（右乘，因为 S 作用在相机系内）。
2. **MC 相机系 → 世界**：由 `R_mc` 的列取 `[right up fwd]`，再解成 `(yaw, pitch, roll)`。
   `roll` 不能丢 —— 真实相机的 w2c 几乎总带一点滚转，丢掉就是
   `yawPitchOf` 那个坑（实测 (35°,20°,45°) 偏 19°，见 `test/scene-roll.test.mjs` ⑩）。

## 输出

每个场景一个目录（和 `space3d/data/*` 同构）：

```
<out>/<scene>/
  meta.json          { w,h,f,cx,cy,vfov, fovIsVertical, convention, source, frames:[...] }
  depth/<id>.u16.z   zlib 压缩的 uint16 毫米（0 = 无效，与 dataset.mjs:14-22 一致）
  gray/<id>.u8.z     zlib 压缩的 uint8 灰度（77/150/29 定点，与 regen_gray.py 一致）
  rgb/<id>.png       8-bit RGB PNG（给 P3 颜色用）
```

🔴 **深度单位**：Replica 的 depth 是**米、float32、z 向深度**（不是欧氏距离）——
正好对上 `depthsrc.mjs` 说的「深度图是**前向深度** Z」。转 uint16 毫米时 `round(d*1000)`，
**超过 65535 mm 的截断**（65.5 m，远超室内）。
"""

import argparse
import json
import os
import sys
import zlib

import numpy as np

try:
    import cv2
except ImportError:
    cv2 = None


def luma(rgb):
    """RGB uint8 → 灰度 uint8。和小队里 `regen_gray.py` 同一式子（77+150+29=256）。"""
    r = rgb[..., 0].astype(np.int32)
    g = rgb[..., 1].astype(np.int32)
    b = rgb[..., 2].astype(np.int32)
    return ((77 * r + 150 * g + 29 * b) >> 8).astype(np.uint8)


def basis_to_ypr(M):
    """
    3×3（列 = [right up fwd]，det = −1）→ (yaw, pitch, roll) 度。

    与 `packages/visual/scene/depth.js::yprOfBasis` **逐式对齐**（这里用 numpy 重写，
    是因为转换在 Python 侧跑、不想为它起一个 node 进程）。
    ⇒ 任何一边改了公式，另一边必须跟着改；`test/replica-format.test.mjs` 会验这一点。
    """
    right = M[:, 0]
    fwd = M[:, 2]
    lift = float(np.clip(fwd[1], -1.0, 1.0))
    pitch = float(-np.arcsin(lift) * 180 / np.pi)
    yaw = float(np.arctan2(-fwd[0], fwd[2]) * 180 / np.pi)

    k = -fwd
    r0 = np.cross(fwd, np.array([0.0, 1.0, 0.0]))
    n = np.linalg.norm(r0)
    if n < 1e-9:
        # 正上/正下看时退化：退回 right 的水平分量
        r0 = np.array([right[0], 0.0, right[2]])
        n = np.linalg.norm(r0) or 1.0
    r0 = r0 / n
    cos_r = float(np.dot(r0, right))
    sin_r = float(np.dot(np.cross(r0, right), k))
    roll = float(np.arctan2(sin_r, cos_r) * 180 / np.pi)
    return yaw, pitch, roll


def convert(scene_dir, out_dir, max_frames=None):
    name = os.path.basename(scene_dir.rstrip("/\\"))
    print(f"=== {name} ===")

    depth = np.load(os.path.join(scene_dir, "depth.npy"))          # (N,H,W) float32 米
    valid = np.load(os.path.join(scene_dir, "valid_mask.npy"))     # (N,H,W) bool
    w2c = np.load(os.path.join(scene_dir, "extrinsics.npy"))       # (N,4,4) world→camera
    K = np.load(os.path.join(scene_dir, "intrinsics.npy"))         # (N,3,3)
    meta_src = json.load(open(os.path.join(scene_dir, "meta.json")))

    N, H, W = depth.shape
    if max_frames:
        N = min(N, max_frames)

    fx, fy, cx, cy = float(K[0, 0, 0]), float(K[0, 1, 1]), float(K[0, 0, 2]), float(K[0, 1, 2])
    # 逐帧内参若真有差异要报警 —— 本项目全链只认一组内参（dataset.mjs:39）
    if not np.allclose(K[:, 0, 0], fx, atol=1e-6) or not np.allclose(K[:, 1, 1], fy, atol=1e-6):
        print("  ⚠ 逐帧内参不一致，只取第一帧的（下游不支持逐帧内参）")

    # Replica 的 images 是等高列表，按 meta 的 frame_ids 排序后与数组轴对齐
    img_dir = os.path.join(scene_dir, "images")
    imgs = sorted(os.listdir(img_dir)) if os.path.isdir(img_dir) else []
    if len(imgs) < N:
        print(f"  ⚠ 只有 {len(imgs)} 张图，少于 {N} 帧")

    od = os.path.join(out_dir, name)
    for sub in ("depth", "gray", "rgb"):
        os.makedirs(os.path.join(od, sub), exist_ok=True)

    S = np.diag([1.0, -1.0, 1.0])   # OpenCV(y 下) → MC(y 上)，右乘作用在相机系
    frames = []
    n_bad = 0
    for i in range(N):
        fid = f"{i:05d}"

        # ── 深度：米 float32 → uint16 毫米 ──
        d = depth[i].copy()
        v = valid[i]
        out = np.zeros_like(d, dtype=np.uint16)
        ok = v & np.isfinite(d) & (d > 0)
        dm = np.clip(d[ok] * 1000.0, 1, 65535).astype(np.uint16)
        out[ok] = dm
        n_bad += int((~ok).sum())
        with open(os.path.join(od, "depth", f"{fid}.u16.z"), "wb") as f:
            f.write(zlib.compress(out.tobytes(), 6))

        # ── 灰度 + RGB ──
        if i < len(imgs):
            if cv2 is None:
                sys.exit("缺 opencv：pip install opencv-python")
            bgr = cv2.imread(os.path.join(img_dir, imgs[i]), cv2.IMREAD_COLOR)
            if bgr is None:
                sys.exit(f"读不了图 {imgs[i]}")
            if bgr.shape[1] != W or bgr.shape[0] != H:
                bgr = cv2.resize(bgr, (W, H), interpolation=cv2.INTER_AREA)
            rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
            with open(os.path.join(od, "gray", f"{fid}.u8.z"), "wb") as f:
                f.write(zlib.compress(luma(rgb).tobytes(), 6))
            cv2.imwrite(os.path.join(od, "rgb", f"{fid}.png"), cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))
        else:
            with open(os.path.join(od, "gray", f"{fid}.u8.z"), "wb") as f:
                f.write(zlib.compress(np.zeros((H, W), np.uint8).tobytes(), 6))

        # ── 位姿：w2c → (pos, yaw, pitch, roll) ──
        E = w2c[i]
        Rwc, twc = E[:3, :3], E[:3, 3]
        # world→camera 求逆得 camera→world
        Rcw = Rwc.T
        t_cw = -Rcw @ twc
        R_mc = Rcw @ S                      # OpenCV 相机系 → MC 相机系
        # 🔴 这里**必须**用完整矩阵，不能只取 (yaw,pitch) —— 见文件头第 2 步
        yaw, pitch, roll = basis_to_ypr(R_mc)

        frames.append({
            "id": fid,
            "pos": [float(t_cw[0]), float(t_cw[1]), float(t_cw[2])],
            "yaw": yaw,
            "pitch": pitch,
            "roll": roll,
            # 内参逐帧可读，但本链只认全局一组（方便和 mc 数据集同构）
        })

    vfov = float(2 * np.degrees(np.arctan(H / (2 * fy))))
    meta = {
        "scene": name,
        "baseScene": name,
        "dynamic": False,
        "w": W, "h": H,
        "vfov": vfov,
        "f": fy,
        "cx": cx, "cy": cy,
        "fovIsVertical": True,
        "convention": (
            "MC: y up; yaw 0 -> +z, yaw +90 -> -x; pitch + = look down; "
            "fwd=(-sin y cos p, -sin p, cos y cos p), right=(-cos y,0,-sin y), up=right x fwd; "
            "roll = 绕 -fwd 转（basisOfYPR 的约定）"
        ),
        "source": "Replica (helioom/3dvlm-replica_subset)",
        "sourceConvention": "OpenCV x-right y-down z-forward, extrinsics = world→camera",
        "frames": frames,
    }
    with open(os.path.join(od, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=1, ensure_ascii=False)

    bad_pct = 100.0 * n_bad / (N * H * W)
    print(f"  {N} 帧 {W}×{H}  f={fy:.1f} cx={cx:.1f} cy={cy:.1f} vfov={vfov:.1f}°")
    print(f"  无效深度 {bad_pct:.1f}%   →  {od}")
    return od


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src", help="解压后的 replica 场景根目录（含 office0/ room0/ ...）")
    ap.add_argument("out", help="输出根目录（会被 loadScene 读）")
    ap.add_argument("--scenes", nargs="*", default=None)
    ap.add_argument("--max-frames", type=int, default=None, help="每场景最多取多少帧（调试用）")
    a = ap.parse_args()

    names = a.scenes or sorted(
        d for d in os.listdir(a.src)
        if os.path.isdir(os.path.join(a.src, d)) and os.path.exists(os.path.join(a.src, d, "depth.npy"))
    )
    if not names:
        sys.exit(f"{a.src} 下没有找到场景（应有 depth.npy / meta.json / images/）")

    os.makedirs(a.out, exist_ok=True)
    for n in names:
        convert(os.path.join(a.src, n), a.out, a.max_frames)


if __name__ == "__main__":
    main()
