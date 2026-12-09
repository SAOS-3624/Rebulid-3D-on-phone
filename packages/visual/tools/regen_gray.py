#!/usr/bin/env python3
"""
regen_gray.py — 用**修好之后**的公式，从已有的 `rgb/*.png` 重算 `gray/*.u8.z`。

## 为什么单独一个脚本，而不是重跑 gen_scenes.py

`gen_scenes.py` 会连彩色图、深度图、动态掩膜、world.json 一起重渲（3.5 分钟），
而这次的 bug **只影响灰度**（`150 * uint8` 在 NumPy 里回绕，见 gen_scenes.py 里的注释）。
彩色图和深度图完全没问题，重渲只会引入新的不确定性。所以只补灰度。

## 不毁证据

旧的（错的）灰度会**改名**成 `gray.overflow/` 留着，不删 —— 否则
"改之前是多少、改之后是多少"就没法复核，而这种静默 bug 最怕的就是
"改完之后新旧数字对不上却不知道哪个是对的"。

用法：
    python space3d/tools/regen_gray.py            # 全部场景
    python space3d/tools/regen_gray.py room street
"""

import sys
import zlib
from pathlib import Path

import numpy as np
from PIL import Image

DATA = Path(__file__).resolve().parent.parent / "data"


def luma(rgb: np.ndarray) -> np.ndarray:
    """Rec.601 整数版，和 TSDF 链子里的口径一致：`(77R + 150G + 29B) >> 8`。"""
    c = rgb[..., :3].astype(np.int32)          # ← 必须是 int32，见文件头
    return ((77 * c[..., 0] + 150 * c[..., 1] + 29 * c[..., 2]) >> 8).astype(np.uint8)


def regen(scene_dir: Path) -> dict:
    rgb_dir = scene_dir / "rgb"
    gray_dir = scene_dir / "gray"
    if not rgb_dir.is_dir():
        return {"scene": scene_dir.name, "skipped": "没有 rgb/"}

    files = sorted(rgb_dir.glob("*.png"))
    if not files:
        return {"scene": scene_dir.name, "skipped": "rgb/ 是空的"}

    # 旧的错灰度改名留证（只改一次）
    old = scene_dir / "gray.overflow"
    if gray_dir.is_dir() and not old.exists():
        gray_dir.rename(old)
    gray_dir.mkdir(exist_ok=True)

    changed = 0
    maxdiff = 0
    for f in files:
        rgb = np.array(Image.open(f))
        g = luma(rgb)
        flat = g.reshape(-1)
        out = gray_dir / f"{f.stem}.u8.z"
        # 有旧的就比一下，统计"这一修改掉了多少"
        prev = old / f"{f.stem}.u8.z"
        if prev.exists():
            pg = np.frombuffer(zlib.decompress(prev.read_bytes()), np.uint8)
            if pg.size == flat.size:
                d = np.abs(pg.astype(np.int32) - flat.astype(np.int32))
                if d.max() > 0:
                    changed += 1
                maxdiff = max(maxdiff, int(d.max()))
        out.write_bytes(zlib.compress(flat.tobytes("C"), 6))

    return {"scene": scene_dir.name, "frames": len(files), "changed": changed, "maxdiff": maxdiff}


def main():
    want = sys.argv[1:]
    dirs = [DATA / w for w in want] if want else sorted(
        d for d in DATA.iterdir() if d.is_dir() and (d / "meta.json").exists()
    )
    for d in dirs:
        print(regen(d))


if __name__ == "__main__":
    main()
