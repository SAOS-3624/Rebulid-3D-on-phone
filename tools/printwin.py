"""printwin.py - 兼容壳。真正的实现搬到 `capture.py` 了（两条通道一个常驻进程）。

旧用法照旧能用：

    python printwin.py --list
    python printwin.py --pid 12345 -o shot.png
    python printwin.py --pid 12345 --raw shot.ppm
    python printwin.py --pid 12345 --park / --unpark
    python printwin.py --pid 12345 --key esc

新东西（原生通道 / 常驻模式）只在 `capture.py` 里：

    python capture.py grab --pid 12345 --backend native --shots-dir <cam>/screenshots --out f.ppm
    python capture.py serve
"""

import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TARGET = os.path.join(HERE, "capture.py")


def _flag(argv, name, default=None):
    if name in argv:
        i = argv.index(name)
        return argv[i + 1] if i + 1 < len(argv) else default
    return default


def main(argv):
    pid = _flag(argv, "--pid")
    match = _flag(argv, "--match")
    common = []
    if pid:
        common += ["--pid", pid]
    if match:
        common += ["--match", match]

    if "--list" in argv:
        return subprocess.run([sys.executable, TARGET, "list", *common]).returncode

    if "--park" in argv or "--unpark" in argv:
        cmd = [sys.executable, TARGET, "park", *common]
        if "--unpark" in argv:
            cmd.append("--unpark")
        return subprocess.run(cmd).returncode

    key = _flag(argv, "--key")
    if key:
        return subprocess.run([sys.executable, TARGET, "key", *common, "--key", key]).returncode

    # 抓一帧：先出 PPM（能直接喂 node），要 PNG 再转一次
    raw = _flag(argv, "--raw")
    png = _flag(argv, "-o") or _flag(argv, "--out")
    ppm = raw or (png.rsplit(".", 1)[0] + ".ppm" if png else "frame.ppm")
    rc = subprocess.run([sys.executable, TARGET, "grab", *common, "--out", ppm]).returncode
    if rc == 0 and png and png.lower() != ppm.lower():
        try:
            from PIL import Image
            Image.open(ppm).save(png)
        except Exception as e:  # noqa: BLE001
            sys.stderr.write(f"转 PNG 失败：{e}\n")
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
