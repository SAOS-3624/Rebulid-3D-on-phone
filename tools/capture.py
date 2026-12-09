"""capture.py - 抓那个渲染客户端的画面。两条通道，同一个进程（也可以常驻）。

## 通道 A：`native` —— 游戏**自己**交出来的像素（首选）

做法：给窗口 PostMessage 一个 F2。原版 MC 的 `ScreenshotRecorder.takeScreenshot()`
会在**渲染线程**上对 framebuffer 做一次读回，然后把 PNG 写到 `<gameDir>/screenshots/`。
我们把这个新文件搬走、转成 PPM、删掉。

拿到的是**游戏自己渲染出来的那张图**：

- 没有窗口边框/标题栏 —— 它压根不是"窗口"
- 没有 DPI 虚拟化 —— 尺寸就是 framebuffer 尺寸（实测 1280×720）
- 窗口被遮住、被挪到屏幕外都不影响
- 不经过 DWM 的重定向表面，所以 PrintWindow 抓不到黑屏的游戏它也能抓
- 代价：要等下一帧（cam 5fps → 最多 200ms）+ PNG 编码，实测 250~400ms
- 前提：没有 GUI 挡着（开着菜单时 F2 不触发）→ 失败会补一个 ESC 再试一次

## 通道 B：`window` —— PrintWindow 抓**客户区**

- `PW_CLIENTONLY | PW_RENDERFULLCONTENT`：只要客户区，**标题栏和边框根本不会进来**。
  旧实现只给了 `PW_RENDERFULLCONTENT`，PrintWindow 会把整窗（含非客户区）画进一张
  客户区大小的位图 → 标题栏占顶部、真画面往下错、底部被切。用户看到的"带标题栏"就是它。
- 必须先声明 **Per-Monitor V2 DPI 感知**：否则 150% 缩放下 `GetClientRect` 返回逻辑像素，
  1280×720 会变成 853×480（实测），再被放大回 1280 → 糊。
- 代价：PrintWindow 本身会让目标进程的 DWM 表面同步一次（实测 30~60ms），
  并且**最小化拿不到**（客户区 0×0，GPU 不渲染）—— 这是物理限制，不是参数问题。

## 为什么常驻（`serve`）

每次 `python capture.py` 都要付一次解释器启动 + `import PIL`，本机实测 350~450ms，
比真正抓一帧还贵。`serve` 模式从 stdin 读一行 JSON、往 stdout 回一行 JSON，
解释器和 PIL 只付一次。

## 输出为什么是 PPM

拼图（`sheet.js`）要的是 RGB24 原始像素。PPM(P6) 自带宽高，node 侧读出来直接喂
`composeSheet`，不用 PNG 解码器（主包零运行时依赖）。
"""

import argparse
import ctypes
import json
import os
import sys
import time
from ctypes import wintypes

from PIL import Image

user32 = ctypes.windll.user32
gdi32 = ctypes.windll.gdi32

PW_CLIENTONLY = 0x00000001
PW_RENDERFULLCONTENT = 0x00000002
SWP_NOACTIVATE = 0x0010
SWP_NOZORDER = 0x0004
VK = {
    "esc": 0x1B, "space": 0x20, "enter": 0x0D, "e": 0x45, "tab": 0x09,
    "f1": 0x70, "f2": 0x71, "f5": 0x74,
    "w": 0x57, "a": 0x41, "s": 0x53, "d": 0x44, "shift": 0x10,
}
EnumProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ("biSize", wintypes.DWORD), ("biWidth", wintypes.LONG), ("biHeight", wintypes.LONG),
        ("biPlanes", wintypes.WORD), ("biBitCount", wintypes.WORD), ("biCompression", wintypes.DWORD),
        ("biSizeImage", wintypes.DWORD), ("biXPelsPerMeter", wintypes.LONG),
        ("biYPelsPerMeter", wintypes.LONG), ("biClrUsed", wintypes.DWORD),
        ("biClrImportant", wintypes.DWORD),
    ]


# ---------------------------------------------------------------- 进程级设置

_DPI = None


def set_dpi_aware():
    """Per-Monitor V2。**必须在任何 GetClientRect 之前**，否则拿到的是逻辑像素。

    进程级设置只能成功一次，第二次调用必然失败 —— 所以结果缓存起来，
    不然诊断信息会从 `per-monitor-v2` 变成 `system`（看着像没生效）。
    """
    global _DPI
    if _DPI is not None:
        return _DPI
    _DPI = _apply_dpi_awareness()
    return _DPI


def _apply_dpi_awareness():
    try:
        # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
        if user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)):
            return "per-monitor-v2"
    except Exception:
        pass
    try:
        shcore = ctypes.windll.shcore
        if shcore.SetProcessDpiAwareness(2) == 0:  # PROCESS_PER_MONITOR_DPI_AWARE
            return "per-monitor"
    except Exception:
        pass
    try:
        if user32.SetProcessDPIAware():
            return "system"
    except Exception:
        pass
    return "none"


# ---------------------------------------------------------------- 窗口枚举

def _title(hwnd):
    n = user32.GetWindowTextLengthW(hwnd)
    if n == 0:
        return ""
    buf = ctypes.create_unicode_buffer(n + 1)
    user32.GetWindowTextW(hwnd, buf, n + 1)
    return buf.value


def _pid_of(hwnd):
    p = wintypes.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(p))
    return p.value


def _client_size(hwnd):
    cr = wintypes.RECT()
    user32.GetClientRect(hwnd, ctypes.byref(cr))
    return cr.right, cr.bottom


class dpi_context_of:
    """临时把**当前线程**的 DPI 上下文切成目标窗口的（OBS 的 `window-capture.c` 就这么干）。

    进程级 Per-Monitor V2 只能保证"不被虚拟化"，但如果窗口在另一块不同缩放的屏上，
    还得按那块屏的上下文去取矩形，否则 WindowRect / ClientRect 之间会差几个像素 ——
    裁出来的客户区就会偏一条边。
    """

    def __init__(self, hwnd):
        self.hwnd = hwnd
        self.prev = None

    def __enter__(self):
        try:
            self.prev = user32.SetThreadDpiAwarenessContext(
                user32.GetWindowDpiAwarenessContext(self.hwnd))
        except Exception:
            self.prev = None
        return self

    def __exit__(self, *exc):
        if self.prev:
            try:
                user32.SetThreadDpiAwarenessContext(self.prev)
            except Exception:
                pass
        return False


def list_windows(match=None, pid=None):
    out = []

    def cb(hwnd, _):
        if not user32.IsWindowVisible(hwnd):
            return True
        if pid is not None and _pid_of(hwnd) != pid:
            return True
        title = _title(hwnd)
        if not title:
            return True
        if match and match.lower() not in title.lower():
            return True
        cw, ch = _client_size(hwnd)
        r = wintypes.RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(r))
        out.append({
            "hwnd": hwnd, "title": title, "pid": _pid_of(hwnd),
            "width": r.right - r.left, "height": r.bottom - r.top,
            "clientWidth": cw, "clientHeight": ch,
        })
        return True

    user32.EnumWindows(EnumProc(cb), 0)
    return out


def pick_window(pid=None, match=None):
    """同一进程可能有多个窗口（启动画面 / 游戏窗口），挑**客户区最大**的那个。"""
    wins = list_windows(match, pid)
    best = None
    for w in wins:
        area = w["clientWidth"] * w["clientHeight"]
        if best is None or area > best[0]:
            best = (area, w)
    return best[1] if best else None


def fix_window(win, x=-6000, y=-6000, want_w=1280, want_h=720, unpark=False):
    """把窗口弄成"在屏幕外、但他妈的在渲染"。

    ## 为什么不能直接用当前尺寸

    2026-11-29 踩过：窗口被什么东西压成了 158x37（客户区 143x0），
    而 park 用 `SetWindowPos(..., win["width"], win["height"])` 去"还原" ——
    拿的正是那个坏尺寸，于是越弄越小，**永远救不回来**，表现是窗口抓帧一直报
    "客户区 0x0"，而进程活着、WS 也通。

    所以尺寸要有**下限**：客户区小于目标值就按目标值来（默认 1280x720）。
    外框差值（标题栏/边框）从当前窗口推导，不写死 8/29 这种平台相关的数。
    """
    hwnd = win["hwnd"]
    restored = False
    if not unpark and (user32.IsIconic(hwnd) or (win.get("clientWidth", 0) <= 0)
                       or (win.get("clientHeight", 0) <= 0)):
        user32.ShowWindow(hwnd, 9)   # SW_RESTORE：最小化/隐藏的窗口不渲染
        time.sleep(0.25)
        restored = True
    cw = max(int(win.get("clientWidth") or 0), int(want_w))
    ch = max(int(win.get("clientHeight") or 0), int(want_h))
    extra_w = max(0, int(win.get("width") or 0) - int(win.get("clientWidth") or 0))
    extra_h = max(0, int(win.get("height") or 0) - int(win.get("clientHeight") or 0))
    ok = user32.SetWindowPos(hwnd, 0, int(x), int(y), cw + extra_w, ch + extra_h,
                             SWP_NOACTIVATE | SWP_NOZORDER)
    return {"ok": bool(ok), "to": [int(x), int(y)], "restored": restored,
            "client": [cw, ch], "outer": [cw + extra_w, ch + extra_h]}


# ---------------------------------------------------------------- 通道 B：窗口

def grab_window(hwnd, mode="crop"):
    """抓一帧**客户区**，返回 (ok, w, h, rgb_bytes, note)。

    `mode`：

    - `crop`（默认）：按**整窗**尺寸抓，再按「窗口原点 → 客户区原点」的偏移裁掉边框。
      **不依赖** `PW_CLIENTONLY` 的语义 —— 实测 MC 的 `PrintWindow(RENDERFULLCONTENT)`
      交出来的就是带非客户区的整窗，而旧代码把整窗画进一张**客户区大小**的位图里，
      于是标题栏占了顶部、真画面整体下移、底部被切。用户看到的"带标题栏"就是这个。
    - `clientonly`：`PW_CLIENTONLY | PW_RENDERFULLCONTENT`，让系统只画客户区。
      不是所有窗口都老实（Tk 直接给一张白图），所以只当 A/B 用。
    - `full`：旧行为，保留下来做对照。
    """
    with dpi_context_of(hwnd):
        cw, ch = _client_size(hwnd)
        if cw <= 0 or ch <= 0:
            return False, 0, 0, None, "客户区 0x0（最小化的窗口不渲染，抓不到）"

        if mode == "clientonly":
            flags, bw, bh, crop = PW_CLIENTONLY | PW_RENDERFULLCONTENT, cw, ch, (0, 0, cw, ch)
        elif mode == "full":
            flags, bw, bh, crop = PW_RENDERFULLCONTENT, cw, ch, (0, 0, cw, ch)
        else:
            wr = wintypes.RECT()
            user32.GetWindowRect(hwnd, ctypes.byref(wr))
            pt = wintypes.POINT(0, 0)
            user32.ClientToScreen(hwnd, ctypes.byref(pt))
            bw, bh = wr.right - wr.left, wr.bottom - wr.top
            dx, dy = pt.x - wr.left, pt.y - wr.top
            # 两个矩形都必须是**物理像素**才对得上 —— 这就是必须先声明 DPI 感知的原因：
            # 150% 缩放下 GetClientRect 给 853×480，而位图是 1280×720 的物理像素。
            if bw <= 0 or bh <= 0 or dx < 0 or dy < 0 or dx + cw > bw + 1 or dy + ch > bh + 1:
                # 尺寸对不上（少见：某些驱动/无边框窗口）→ 退回让系统只画客户区
                flags, bw, bh, crop = PW_CLIENTONLY | PW_RENDERFULLCONTENT, cw, ch, (0, 0, cw, ch)
                mode = "clientonly"
            else:
                flags, crop = PW_RENDERFULLCONTENT, (dx, dy, dx + cw, dy + ch)

    hdc = user32.GetDC(hwnd)
    memdc = gdi32.CreateCompatibleDC(hdc)
    bmp = gdi32.CreateCompatibleBitmap(hdc, bw, bh)
    old = gdi32.SelectObject(memdc, bmp)
    try:
        ok = user32.PrintWindow(hwnd, memdc, flags)
        bi = BITMAPINFOHEADER()
        bi.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bi.biWidth = bw
        bi.biHeight = -bh  # 负 = top-down
        bi.biPlanes = 1
        bi.biBitCount = 32
        bi.biCompression = 0
        buf = ctypes.create_string_buffer(bw * bh * 4)
        if gdi32.GetDIBits(memdc, bmp, 0, bh, buf, ctypes.byref(bi), 0) == 0:
            return False, bw, bh, None, "GetDIBits 失败"
        img = Image.frombuffer("RGBA", (bw, bh), buf, "raw", "BGRA", 0, 1).convert("RGB")
    finally:
        gdi32.SelectObject(memdc, old)
        gdi32.DeleteObject(bmp)
        gdi32.DeleteDC(memdc)
        user32.ReleaseDC(hwnd, hdc)

    if mode == "crop":
        img = img.crop(crop)
    w, h = img.size
    lo, hi = img.convert("L").getextrema()
    note = "全黑（PrintWindow 没拿到内容）" if hi < 8 else f"ok（亮度 {lo}~{hi}，{mode}）"
    return bool(ok), w, h, img.tobytes(), note


# ---------------------------------------------------------------- 通道 A：原生

def _shot_files(shots_dir):
    try:
        names = os.listdir(shots_dir)
    except OSError:
        return {}
    out = {}
    for n in names:
        if not n.lower().endswith(".png"):
            continue
        p = os.path.join(shots_dir, n)
        try:
            out[n] = os.stat(p).st_mtime_ns
        except OSError:
            pass
    return out


def post_key(hwnd, name, hold=0.14):
    """往窗口消息队列里塞一次按键。**不需要前台，也不抢焦点。**

    ⚠️ 两个坑，都是实测出来的（`.tmp/f2probe.py` 四种发法对比）：

    1. **down 和 up 不能连发**。两条消息会在同一批 `glfwPollEvents` 里被处理掉，
       MC 的 `wasPressed()` 就永远看不到那一次按下 —— 表现为"按了没反应"。
       中间必须隔一帧（这里 hold=140ms，cam 是 5fps，够跑过一帧）。
    2. **每次先补一个 KEYUP**。GLFW 的 `_glfwInputKey` 开头是
       `if (window->keys[key] == action) return;` —— 只要上一次只发了 down 没发 up，
       键就被记成"一直按着"，之后**所有** down 都会被这句去重掉，永久失效。
       先松一下，等于自愈。
    """
    vk = VK.get(str(name).lower())
    if vk is None:
        raise ValueError(f"不认识的键：{name}")
    scancode = user32.MapVirtualKeyW(vk, 0)
    down = 1 | (scancode << 16)          # repeat=1, scancode
    up = down | 0xC0000000               # 加上 transition / previous state 位
    user32.PostMessageW(hwnd, 0x0101, vk, up)   # WM_KEYUP：先把可能残留的"按着"松开
    time.sleep(0.02)
    user32.PostMessageW(hwnd, 0x0100, vk, down)  # WM_KEYDOWN
    time.sleep(hold)
    user32.PostMessageW(hwnd, 0x0101, vk, up)   # WM_KEYUP


def _wait_new_png(shots_dir, before, deadline):
    """等一个**这次才出现**的 PNG，并且等到它大小不再变（IO 线程可能还在写）。"""
    last_size = -1
    stable = 0
    while time.time() < deadline:
        now = _shot_files(shots_dir)
        fresh = [n for n, mt in now.items() if before.get(n) != mt]
        if fresh:
            fresh.sort(key=lambda n: now[n], reverse=True)
            p = os.path.join(shots_dir, fresh[0])
            try:
                size = os.path.getsize(p)
            except OSError:
                size = -1
            if size > 0 and size == last_size:
                stable += 1
                if stable >= 2:
                    return p
            else:
                stable = 0
                last_size = size
        time.sleep(0.02)
    return None


def grab_native(pid, shots_dir, timeout_ms=2500, keep=False, retry_esc=True):
    """让游戏自己交一帧。返回 (ok, w, h, rgb, note, meta)。"""
    w0 = pick_window(pid)
    if not w0:
        return False, 0, 0, None, "没找到窗口（客户端没开？）", {}
    hwnd = w0["hwnd"]
    if not os.path.isdir(shots_dir):
        return False, 0, 0, None, f"截图目录不存在：{shots_dir}", {}

    before = _shot_files(shots_dir)
    t0 = time.time()
    post_key(hwnd, "f2")
    p = _wait_new_png(shots_dir, before, time.time() + timeout_ms / 1000.0)

    if p is None and retry_esc:
        # 开着菜单时 F2 会被那个屏幕吃掉。补一个 ESC 关掉，再按一次。
        post_key(hwnd, "esc")
        time.sleep(0.25)
        before = _shot_files(shots_dir)
        post_key(hwnd, "f2")
        p = _wait_new_png(shots_dir, before, time.time() + timeout_ms / 1000.0)
        if p is None:
            # 还是不行 → 刚才那个 ESC 多半不是"关掉菜单"，而是**打开了暂停菜单**。
            # 再按一次还原，别把客户端留在菜单里（下一次调用就会被自己坑死）。
            post_key(hwnd, "esc")
            time.sleep(0.2)

    if p is None:
        return False, 0, 0, None, "等不到新截图（F2 没生效：GUI 挡着 / 键位被改过 / 游戏没在跑）", {}

    try:
        img = Image.open(p)
        img.load()
        if img.mode != "RGB":
            img = img.convert("RGB")
    except Exception as e:  # noqa: BLE001 - 半张图比没有更糟，直接当失败
        return False, 0, 0, None, f"截图读不出来：{e}", {}

    w, h = img.size
    rgb = img.tobytes()
    ms = int((time.time() - t0) * 1000)
    if not keep:
        try:
            os.remove(p)
        except OSError:
            pass
    return True, w, h, rgb, f"ok（{ms}ms，游戏自己的 framebuffer）", {"file": os.path.basename(p), "ms": ms}


# ---------------------------------------------------------------- 输出

def write_ppm(path, w, h, rgb):
    # P6：magic / 宽 高 / 最大值 / 紧跟一个换行，然后才是 RGB 数据
    with open(path, "wb") as f:
        f.write(f"P6\n{w} {h}\n255\n".encode("ascii"))
        f.write(rgb)


def do_grab(req):
    backend = req.get("backend") or "window"
    pid = req.get("pid")
    out = req.get("out")
    if backend == "native":
        ok, w, h, rgb, note, meta = grab_native(
            pid, req.get("shotsDir") or "", timeout_ms=int(req.get("timeoutMs") or 2500),
            keep=bool(req.get("keep")),
        )
    else:
        mode = req.get("mode") or ("full" if req.get("full") else "crop")
        win = pick_window(pid if pid else None, req.get("match"))
        if not win:
            ok, w, h, rgb, note, meta = False, 0, 0, None, "没找到窗口（客户端没开？）", {}
        else:
            t0 = time.time()
            ok, w, h, rgb, note = grab_window(win["hwnd"], mode)
            meta = {"ms": int((time.time() - t0) * 1000), "title": win["title"], "hwnd": win["hwnd"]}
    if ok and rgb is not None and out:
        write_ppm(out, w, h, rgb)
    return {"ok": bool(ok and rgb is not None), "w": w, "h": h, "backend": backend,
            "note": note, **meta}


# ---------------------------------------------------------------- 入口

def serve():
    dpi = set_dpi_aware()
    sys.stdout.write(json.dumps({"event": "ready", "dpi": dpi, "pid": os.getpid()}) + "\n")
    sys.stdout.flush()
    while True:
        line = sys.stdin.readline()
        if not line:
            return 0
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:  # noqa: BLE001
            sys.stdout.write(json.dumps({"ok": False, "note": f"坏 JSON：{e}"}) + "\n")
            sys.stdout.flush()
            continue
        op = req.get("op") or "grab"
        try:
            if op == "quit":
                sys.stdout.write(json.dumps({"id": req.get("id"), "ok": True}) + "\n")
                sys.stdout.flush()
                return 0
            if op == "grab":
                res = do_grab(req)
            elif op == "list":
                res = {"ok": True, "windows": list_windows(req.get("match"), req.get("pid"))}
            elif op == "key":
                win = pick_window(req.get("pid"), req.get("match"))
                if not win:
                    res = {"ok": False, "note": "没找到窗口"}
                else:
                    post_key(win["hwnd"], req.get("key"))
                    res = {"ok": True}
            elif op == "park":
                win = pick_window(req.get("pid"), req.get("match"))
                if not win:
                    res = {"ok": False, "note": "没找到窗口"}
                else:
                    x, y = int(req.get("x", -6000)), int(req.get("y", -6000))
                    res = fix_window(win, x, y,
                                     want_w=int(req.get("width", 1280)),
                                     want_h=int(req.get("height", 720)))
            else:
                res = {"ok": False, "note": f"不认识的 op：{op}"}
        except Exception as e:  # noqa: BLE001 - 常驻进程绝不能因为一次请求死掉
            res = {"ok": False, "note": f"{type(e).__name__}: {e}"}
        res["id"] = req.get("id")
        sys.stdout.write(json.dumps(res) + "\n")
        sys.stdout.flush()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", nargs="?", default="serve",
                    choices=["serve", "grab", "list", "key", "park", "selftest"])
    ap.add_argument("--pid", type=int)
    ap.add_argument("--match")
    ap.add_argument("--out", default="frame.ppm")
    ap.add_argument("--backend", default="window", choices=["window", "native"])
    ap.add_argument("--shots-dir")
    ap.add_argument("--timeout", type=int, default=2500)
    ap.add_argument("--full", action="store_true", help="旧行为：连非客户区一起画（A/B 用）")
    ap.add_argument("--keep", action="store_true", help="原生通道：截图文件留着不删")
    ap.add_argument("--key", default="esc")
    ap.add_argument("--hold", type=float, default=0.14, help="按住多久（秒）——走路用 1.0 以上")
    # park 的目标客户区尺寸。**必须有下限**：窗口被压小过就按这个救回来（见 fix_window）。
    ap.add_argument("--width", type=int, default=1280, help="park 的目标客户区宽")
    ap.add_argument("--height", type=int, default=720, help="park 的目标客户区高")
    ap.add_argument("--unpark", action="store_true")
    a = ap.parse_args()

    dpi = set_dpi_aware()

    if a.cmd == "serve":
        return serve()

    if a.cmd == "list":
        for w in list_windows(a.match, a.pid):
            print(f"{w['hwnd']:>10}  pid={w['pid']:<7} {w['width']:>5}x{w['height']:<5} "
                  f"客户区 {w['clientWidth']:>5}x{w['clientHeight']:<5} {w['title']}")
        print(f"DPI 感知：{dpi}", file=sys.stderr)
        return 0

    if a.cmd == "key":
        win = pick_window(a.pid, a.match)
        if not win:
            print("没找到窗口", file=sys.stderr)
            return 2
        post_key(win["hwnd"], a.key, hold=float(a.hold))
        print(f"{win['title']} ← {a.key}（按住 {a.hold}s）")
        return 0

    if a.cmd == "park":
        win = pick_window(a.pid, a.match)
        if not win:
            print("没找到窗口", file=sys.stderr)
            return 2
        x, y = (40, 40) if a.unpark else (-6000, -6000)
        r = fix_window(win, x, y,
                       want_w=int(getattr(a, "width", 1280) or 1280),
                       want_h=int(getattr(a, "height", 720) or 720),
                       unpark=bool(a.unpark))
        print(f"{win['title']} → ({x},{y}) ok={r['ok']} 客户区={r['client']} 外框={r['outer']}")
        return 0 if r["ok"] else 3

    if a.cmd == "selftest":
        if not a.pid:
            print("--selftest 需要 --pid", file=sys.stderr)
            return 2
        win = pick_window(a.pid)
        if not win:
            print("没找到窗口", file=sys.stderr)
            return 2
        print(f"窗口 {win['title']}  整窗 {win['width']}x{win['height']}  客户区 {win['clientWidth']}x{win['clientHeight']}")
        base = a.out[:-4] if a.out.lower().endswith(".ppm") else a.out
        for mode in ("crop", "clientonly", "full"):
            t0 = time.time()
            ok, w, h, rgb, note = grab_window(win["hwnd"], mode)
            ms = int((time.time() - t0) * 1000)
            if rgb:
                write_ppm(f"{base}-{mode}.ppm", w, h, rgb)
            print(f"{mode:<12} {w}x{h}  {ms}ms  PrintWindow={ok}  {note}")
        print(f"DPI 感知：{dpi}")
        return 0

    res = do_grab({"pid": a.pid, "match": a.match, "out": a.out, "backend": a.backend,
                   "shotsDir": a.shots_dir, "timeoutMs": a.timeout, "full": a.full, "keep": a.keep})
    print(json.dumps(res, ensure_ascii=False))
    return 0 if res["ok"] else 3


if __name__ == "__main__":
    sys.exit(main())
