#!/usr/bin/env python3
"""最小 Anvil 解析器：把真存档的方块数据读成 numpy 数组。零依赖。

只做三件事：读 region 头 -> 定位 chunk -> 解 zlib -> 解析 NBT -> 拆 block_states。
1.16+ 的位打包是「不跨 long 边界」，所以每个 long 装 64//bpe 个条目。

用法：
  python mc_anvil.py <world_dir>            # 探一下：有哪些 section、什么方块、地面多高
"""
from __future__ import annotations

import struct
import sys
import zlib
from pathlib import Path

import numpy as np

# ── NBT ─────────────────────────────────────────────────────────────────
class NBT:
    def __init__(self, buf: bytes):
        self.b = buf
        self.i = 0

    def u(self, fmt):
        n = struct.calcsize(fmt)
        v = struct.unpack_from(fmt, self.b, self.i)
        self.i += n
        return v

    def string(self):
        (n,) = self.u(">H")
        s = self.b[self.i:self.i + n].decode("utf-8", "replace")
        self.i += n
        return s

    def payload(self, t):
        if t == 1: return self.u(">b")[0]
        if t == 2: return self.u(">h")[0]
        if t == 3: return self.u(">i")[0]
        if t == 4: return self.u(">q")[0]
        if t == 5: return self.u(">f")[0]
        if t == 6: return self.u(">d")[0]
        if t == 7:
            (n,) = self.u(">i"); v = self.b[self.i:self.i + n]; self.i += n; return v
        if t == 8: return self.string()
        if t == 9:
            et = self.u(">b")[0]
            (n,) = self.u(">i")
            return [self.payload(et) for _ in range(n)]
        if t == 10:
            d = {}
            while True:
                tt = self.u(">b")[0]
                if tt == 0:
                    break
                k = self.string()
                d[k] = self.payload(tt)
            return d
        if t == 11:
            (n,) = self.u(">i")
            return [self.u(">i")[0] for _ in range(n)]
        if t == 12:
            (n,) = self.u(">i")
            return [self.u(">q")[0] for _ in range(n)]
        raise ValueError(f"unknown tag {t} at {self.i}")


def parse_nbt(buf: bytes):
    p = NBT(buf)
    t = p.u(">b")[0]
    if t != 10:
        raise ValueError("root is not compound")
    p.string()
    return p.payload(10)


# ── Anvil ───────────────────────────────────────────────────────────────
def read_chunk_nbt(region_path: Path, cx: int, cz: int):
    """cx/cz 是 chunk 坐标（全局），自动换算到 region 内偏移。"""
    rx, rz = cx >> 5, cz >> 5
    if region_path.name != f"r.{rx}.{rz}.mca":
        region_path = region_path.parent / f"r.{rx}.{rz}.mca"
    if not region_path.exists():
        return None
    size = region_path.stat().st_size
    with open(region_path, "rb") as f:
        f.seek(4 * ((cx & 31) + (cz & 31) * 32))
        hdr = f.read(4)
        if len(hdr) < 4:
            return None
        (off,) = struct.unpack(">I", hdr)
        off >>= 8                      # 高 3 字节是扇区偏移，低 1 字节是扇区数
        if off == 0 or off * 4096 + 8 > size:
            return None
        f.seek(off * 4096)
        hb = f.read(5)
        if len(hb) < 5:
            return None
        (length,) = struct.unpack(">I", hb[:4])
        comp = hb[4]
        data = f.read(max(length - 1, 0))
    if len(data) < length - 1:
        return None
    if comp == 2:
        raw = zlib.decompress(data)
    elif comp == 1:
        import gzip
        raw = gzip.decompress(data)
    elif comp == 3:
        raw = data
    else:
        return None                    # 4=LZ4，没装依赖就跳过
    return parse_nbt(raw)


def chunk_blocks(nbt) -> np.ndarray:
    """返回 (16, H, 16) 的字符串数组，名字带 namespace 去掉。"""
    secs = nbt.get("sections", [])
    ys = [s.get("Y", 0) for s in secs]
    if not ys:
        return np.zeros((16, 0, 16), dtype=object)
    y0, y1 = min(ys), max(ys)
    H = (y1 - y0 + 1) * 16
    out = np.full((16, H, 16), "", dtype=object)
    for s in secs:
        sy = s.get("Y", 0)
        bs = s.get("block_states")
        if not bs:
            continue
        palette = [p.get("Name", "") for p in bs.get("palette", [])]
        if not palette:
            continue
        base = (sy - y0) * 16
        if len(palette) == 1:
            out[:, base:base + 16, :] = palette[0]
            continue
        data = bs.get("data")
        if data is None:
            continue
        longs = np.array([v & 0xFFFFFFFFFFFFFFFF for v in data], dtype=np.uint64)
        bpe = max(4, (len(palette) - 1).bit_length())
        per = 64 // bpe
        mask = np.uint64((1 << bpe) - 1)
        idx = np.arange(4096, dtype=np.int64)
        li = idx // per
        off = (idx % per) * bpe
        vals = ((longs[li] >> off.astype(np.uint64)) & mask).astype(np.int64)
        vals = np.where(vals < len(palette), vals, 0)
        # 段内顺序是 YZX
        arr = np.array(palette, dtype=object)[vals].reshape(16, 16, 16)
        out[:, base:base + 16, :] = np.transpose(arr, (1, 0, 2))
    return out


SOLID_SKIP = ("air", "cave_air", "void_air")
FLUID = ("water", "lava")


def classify(names: np.ndarray) -> np.ndarray:
    """0=空 1=流体 2=实心。"""
    short = np.array([str(n).split(":")[-1] for n in names.ravel()], dtype=object).reshape(names.shape)
    out = np.full(names.shape, 2, np.int8)
    for k in SOLID_SKIP:
        out[short == k] = 0
    for k in FLUID:
        out[short == k] = 1
    out[short == "cave_air"] = 0
    return out


def load_area(world_dir: str, cx0: int, cz0: int, ncx: int, ncz: int, y_lo: int, y_hi: int):
    """读 ncx×ncz 个 chunk，裁到 [y_lo, y_hi)。返回 (cls, names) 形状 (16ncx, yhi-ylo, 16ncz)。"""
    region_dir = Path(world_dir) / "region"
    W = 16 * ncx
    D = 16 * ncz
    H = y_hi - y_lo
    cls = np.zeros((W, H, D), np.int8)
    names = np.full((W, H, D), "", dtype=object)
    for ix in range(ncx):
        for iz in range(ncz):
            nbt = read_chunk_nbt(region_dir / "r.0.0.mca", cx0 + ix, cz0 + iz)
            if nbt is None:
                continue
            blk = chunk_blocks(nbt)
            ys = nbt.get("sections", [])
            y0 = min(s.get("Y", 0) for s in ys) * 16 if ys else -64
            for y in range(y_lo, y_hi):
                sy = (y - y0)
                if 0 <= sy < blk.shape[1]:
                    names[ix * 16:(ix + 1) * 16, y - y_lo, iz * 16:(iz + 1) * 16] = blk[:, sy, :]
    cls = classify(names)
    return cls, names


def main():
    world = sys.argv[1] if len(sys.argv) > 1 else "D:/Minecraft/server/world"
    rd = Path(world) / "region"
    files = sorted(rd.glob("r.*.mca"))
    print(f"{world}: {len(files)} 个 region")
    nbt = None
    found = None
    for f in files:
        rx = int(f.name.split(".")[1]); rz = int(f.name.split(".")[2])
        for dx in range(0, 32, 4):
            for dz in range(0, 32, 4):
                nbt = read_chunk_nbt(f, rx * 32 + dx, rz * 32 + dz)
                if nbt:
                    found = (rx * 32 + dx, rz * 32 + dz)
                    break
            if nbt:
                break
        if nbt:
            print(f"  读到 chunk @ {found[0]},{found[1]}（region {rx},{rz}）")
            break
    if not nbt:
        print("  没读到")
        return
    secs = nbt.get("sections", [])
    ys = sorted(s.get("Y", 0) for s in secs)
    print(f"  sections y: {ys[0]}..{ys[-1]}  共 {len(secs)}")
    blk = chunk_blocks(nbt)
    cls = classify(blk)
    uniq, cnt = np.unique(blk, return_counts=True)
    order = np.argsort(-cnt)[:12]
    print("  方块 TOP12:", [(str(uniq[i]).split(':')[-1], int(cnt[i])) for i in order])
    print(f"  实心占比 {100*(cls==2).mean():.1f}%  流体 {100*(cls==1).mean():.2f}%")
    top = [(y, (cls[:, y, :] == 2).mean()) for y in range(cls.shape[1])]
    surf = [y for y, r in top if r > 0.05]
    print(f"  y 范围 {cls.shape[1]}，实心率>5% 的层: {surf[:3]}..{surf[-3:] if surf else []}")


if __name__ == "__main__":
    main()
