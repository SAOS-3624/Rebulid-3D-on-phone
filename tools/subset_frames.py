#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""subset_frames.py — 按逐帧质量分从已导出目录挑帧子集（**不重算深度**，扫阈值用）。

`stereo_fuse_export.py --report` 会写出逐帧质量分；这里按阈值挑出子集、
重建 meta.json，交给 `step1.mjs --real-dir` 跑建图。

🔴 **GT 缓存决定覆盖率的分母**（`dataset-real.mjs` 用 `gt-points-s2.f32` 当真值点云，
   而它是从**该目录自己的深度**建的）。筛帧后子集自建的 GT 变小，覆盖率会虚高。
   要可比就 `--gt-from <全量目录>` 把全量的缓存拷进来。

  python tools/subset_frames.py --src /tmp/fuse-all --report /tmp/q-all.json \
      --min-quality 0.31 --gt-from /tmp/fuse-all --out /tmp/fuse-q31
"""
import argparse
import json
import os
import shutil


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--report", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--min-quality", type=float, default=0.0)
    ap.add_argument("--max-frames", type=int, default=0)
    ap.add_argument("--top-frac", type=float, default=0.0, help="只留质量分最高的这一比例")
    ap.add_argument("--gt-from", default="",
                    help="把该目录的 gt-points-s2.f32 拷进来（固定覆盖率分母，跨子集可比）")
    a = ap.parse_args()

    meta = json.load(open(os.path.join(a.src, "meta.json"), encoding="utf-8"))
    rep = json.load(open(a.report, encoding="utf-8"))
    q = {x["id"]: x["q"] for x in rep["kept"]}
    fr = meta["frames"]
    for f in fr:
        f["q"] = q.get(f["id"], 0.0)

    keep = [f for f in fr if f["q"] >= a.min_quality]
    if a.top_frac > 0:
        k = max(1, int(round(len(fr) * a.top_frac)))
        keep = sorted(fr, key=lambda f: -f["q"])[:k]
    if a.max_frames:
        keep = sorted(keep, key=lambda f: -f["q"])[: a.max_frames]
    keep.sort(key=lambda f: f["id"])

    for sub in ("depth", "gray"):
        os.makedirs(os.path.join(a.out, sub), exist_ok=True)
    for f in keep:
        for sub, ext in (("depth", ".u16.z"), ("gray", ".u8.z")):
            shutil.copy(os.path.join(a.src, sub, f["id"] + ext),
                        os.path.join(a.out, sub, f["id"] + ext))
    m2 = dict(meta)
    m2["frames"] = [{k: v for k, v in f.items() if k != "q"} for f in keep]
    m2["fuse"] = dict(meta.get("fuse", {}), subset_min_quality=a.min_quality,
                      subset_top_frac=a.top_frac, subset_max_frames=a.max_frames)
    json.dump(m2, open(os.path.join(a.out, "meta.json"), "w", encoding="utf-8"), indent=1,
              ensure_ascii=False)
    if a.gt_from:
        src = os.path.join(a.gt_from, "gt-points-s2.f32")
        if os.path.exists(src):
            shutil.copy(src, os.path.join(a.out, "gt-points-s2.f32"))
            print(f"  GT 缓存用 {src}（分母固定）")
        else:
            print(f"  ⚠ {src} 不存在，子集会自建 GT（覆盖率分母跟着变小，别跨子集比）")
    print(f"{len(keep)}/{len(fr)} 帧  质量下限 {a.min_quality}  top_frac {a.top_frac}  → {a.out}")


if __name__ == "__main__":
    main()
