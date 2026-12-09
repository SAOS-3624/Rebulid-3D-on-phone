# 游戏画面怎么抓 —— 调研 + 我们的实现（2026-11-28）

> 起因：用户问「它为什么抓的是**窗口**？不能原生抓游戏渲染的东西吗？抓出来还带标题栏。」
> 结论：**能，而且已经改成原生优先**。窗口抓取修好后留作兜底。

---

## 0. 结论先行

| | 改之前 | 改之后 |
|---|---|---|
| 像素来源 | `PrintWindow`（整窗，含非客户区）画进**客户区大小**的位图 | `native`：游戏自己的 `glReadPixels`（按 F2 走 MC 截图管线）<br>`window`：整窗抓 + **按客户区偏移裁切** |
| 标题栏 | 有（占了顶部，画面整体下移、底部被切） | 没有（native 压根不是窗口；window 是裁出来的） |
| 分辨率 | **853×480**（150% DPI 虚拟化把 1280×720 缩了），再放大回 1280 → 糊 | 1280×720 物理像素（两条通道都是） |
| 单帧耗时 | **548ms**（每次都要起一个 Python + `import PIL`） | 常驻进程：**window 34ms / native 245ms**（实测） |
| 最小化 | 抓不到（物理限制） | native 抓不到（游戏不渲染），window 抓不到 —— 两条都认这个限制 |

**2026-11-28 真机实测**（cam 客户端 1280×720，登录独立服 1.21.11）：

```
$ node apps/mc-now/act.mjs --capture-info
渲染客户端：pid 18996 在跑
  native ok 1280x720（游戏自己的 framebuffer）
  window ok 1280x720（PrintWindow 客户区）
```

`native` 连抓 3 次：3/3 成功，245 / 248 / 245 ms；`window` 连抓 3 次：34 / 34 / 37 ms。
同一场景两通道逐像素差异 <12 的占 91.4%（剩下的差值全是雨滴粒子在动）。

端到端：

```
$ node apps/mc-now/act.mjs --mc auto --state --shot
🔍 127.0.0.1:25565  1.21.11  「AI playground」  在线 1/8
🔗 dsh 进服 127.0.0.1:25565（1566ms）
🖼 act-1795845786812.png  1280×800  535KB  1 格  来自 native
```

代码：`tools/capture.py`（两条通道一个进程）、`src/shot.js`（通道链）、`tools/printwin.py`（旧接口兼容壳）。

---

## 1. 先把问题说清楚：四种"抓画面"，差在**像素从哪来**

| 通道 | 像素从哪来 | 有窗口边框吗 | 窗口在后台/屏幕外 | 最小化 | 谁在用 |
|---|---|---|---|---|---|
| GDI 全屏（`gdigrab`、`BitBlt` 桌面） | 屏幕像素 | 取决于窗口在不在屏幕上 | ❌ 只拍到盖住它的窗口 | ❌ | 早期录屏、我们最早的版本 |
| `PrintWindow(hwnd)` | **DWM 的窗口重定向表面** | 整窗时**有**；`PW_CLIENTONLY` 时没有 | ✅ | ❌ | OBS「窗口采集」的 BitBlt 模式、我们现在的兜底 |
| Windows.Graphics.Capture（WGC） | DWM 合成结果（GPU 侧） | 整窗有，客户区靠 `client_area` 裁 | ✅ | ❌ | OBS 的 WGC 模式、Win11 截图工具 |
| **进程内帧缓冲**（hook `SwapBuffers` / mod 读 framebuffer） | **游戏自己渲染完的那张图** | **不存在这个概念** | ✅ | ✅（只要还在渲染） | OBS「游戏采集」、MineRL、CraftGround |

前三行都是"从外面看一个窗口"，最后一行才是"从里面拿一张图"。用户要的是最后一行。

---

## 2. 市面上的标准答案：OBS 是两条完全不同的路

OBS 的 `win-capture` 插件里，**「窗口采集」和「游戏采集」是两个不同的源**，实现机制毫无关系：

### 2.1 游戏采集 = 注入 + hook 图形 API

`plugins/win-capture/graphics-hook/`，一个会被注入目标进程的 DLL：

- **OpenGL**（`gl-capture.c`）：挂 `opengl32.dll` 的四个导出 ——
  `SwapBuffers`、`wglSwapBuffers`、`wglSwapLayerBuffers`、`wglDeleteContext`。
  每次交换缓冲时，在**游戏自己的线程和 GL 上下文**里把后台缓冲拷出来。
- 拷出来两条路：
  1. **共享纹理（零拷贝）**：`wglDXOpenDeviceNV` / `wglDXRegisterObjectNV` 把一张
     `D3D11_RESOURCE_MISC_SHARED` 纹理映射成 GL 纹理，`glCopyBackbuffer` 直接 blit 进去，
     句柄交给 OBS 进程 —— GPU 到 GPU，不过 CPU 内存。
  2. **共享内存（回退）**：三缓冲 PBO 环。`glGetTexImage` 把像素写进 `GL_PIXEL_PACK_BUFFER`，
     **延迟两个缓冲**才 `glMapBuffer` 交给共享内存队列 —— 这样 CPU 读的是两帧前的数据，
     不会把渲染管线卡住。（注意它**不用 `glReadPixels`**，就是为了避开同步等待。）
- `gl_copy_backbuffer` 用的是 FBO + `glBlitFramebuffer` 从 `GL_BACK` 拷，不是读窗口 DC。

> 这条路对我们**不可取**：要往用户的游戏进程注入 DLL，杀软会叫，而且 MC 是 Java +
> LWJGL，注入点比原生 OpenGL 程序更绕。**但它的两个技巧值得抄**：共享纹理零拷贝、
> PBO 环形缓冲异步读回。

### 2.2 窗口采集 = 两个后端 + 一个"客户区"开关

`plugins/win-capture/window-capture.c`：

- `method`：`AUTO` / `BitBlt` / `WGC`。`AUTO` 按窗口类名挑 —— 浏览器（Chrome/Mozilla）
  和 Office 走 WGC，其余默认 BitBlt。
- **`client_area`（默认 true，仅 WGC）**：这正是用户要的"只抓游戏画面不要标题栏"，
  OBS 把它做成了一个设置项。
- **DPI 处理值得直接抄**：BitBlt 前后调
  `GetWindowDpiAwarenessContext(hwnd)` + `SetThreadDpiAwarenessContext()`，
  临时把**当前线程**的 DPI 上下文切成目标窗口的，抓完再换回来。
  比"进程级声明一次"更准 —— 窗口在另一块不同缩放的屏上时也不会差像素。
- 最小化：`IsIconic(hwnd)` 为真就直接 return，源码注释写明
  *"If HWND is invisible, WGC module can't be initialized successfully"*。
  **这是平台的硬限制，不是参数没调对。**
- WGC 只在 OBS 用 D3D11 后端时可用（`graphics_uses_d3d11`）；OBS 用 OpenGL 后端时
  一律退回 BitBlt。

> DXGI Desktop Duplication 不在这条路上 —— 它在「显示器采集」里，抓的是**整块屏**，
> 而且要求画面真的显示在那块屏上。对"后台跑、用户看不见"这个需求是死路。

### 2.3 一张表说清"为什么窗口采集永远差一口气"

| | 游戏采集（hook） | 窗口采集（PrintWindow/WGC） |
|---|---|---|
| 边框 | 无 | 要自己裁（裁不准就差一条边） |
| 遮挡 | 无关 | 无关（DWM 有独立表面） |
| 最小化 | 只要还在渲染就行 | 一定失败 |
| 分辨率 | 帧缓冲尺寸 | 窗口客户区尺寸（**受 DPI 影响**） |
| 权限 | 要注入进程 | 普通用户态 |
| 杀软 | 敏感 | 干净 |

---

## 3. AI Agent 圈子的做法：**就是读 framebuffer**

用户问「有没有论文/别的插件可以参考」，这块反而比录屏软件更统一 —— 做 Minecraft
agent 的项目**全部**在客户端进程内读帧：

- **MineRL**（`minerllabs/minerl`）：自带一个改过的 MC 客户端，observation 就是像素
  （v1.0 是 640×360），动作是人级别（键鼠 + GUI）。它证明了"**服务端没有帧**"这件事：
  协议级 bot（mineflayer）拿得到方块和坐标，拿不到图像。
- **CraftGround**（GPLv3，只可参考机制不可拷贝代码）：在**最终 framebuffer** 上
  `glReadPixels`，因此 HUD、聊天、物品栏、箱子界面**全都在图里** —— 这正是我们要的
  "AI 看到的就是玩家看到的"。
- **MineDojo / MineRL BASALT / OpenAI VPT**：同一个形态，视频帧 + 键鼠动作。
- 反例：`/tick freeze` + 假人（服务端方案）拿不到 GUI 画面 —— 画面是客户端渲染的。

> 对我们的意义：**"原生抓帧"不是歪门邪道，是这类系统的标准架构**。
> 差别只在于我们用不用 mod。MineRL/CraftGround 是自己维护一个客户端，
> 我们不想给用户的整合包塞 mod，所以退一步：**借用原版自带的截图管线**。

---

## 4. 我们现在的实现：两条通道，一个常驻进程

### 4.1 `native`：让游戏自己交出来（默认首选）

```
PostMessage(hwnd, WM_KEYDOWN, VK_F2)      ← 不抢焦点，窗口在屏幕外也行
   ↓  游戏渲染线程下一帧
ScreenshotRecorder.takeScreenshot()       ← 原版逻辑：glReadPixels(framebuffer) → NativeImage
   ↓  IO 线程
<gameDir>/screenshots/2026-11-28_13.41.26.png   ← 1280×720 RGBA，实测 652KB
   ↓  我们搬走 → PIL 解码 → PPM
node 读 PPM → composeSheet
```

- **为什么它一定没有标题栏**：这张图里根本没有"窗口"这个概念，它是 framebuffer。
- **为什么它一定是 1280×720**：framebuffer 尺寸 = 窗口客户区物理像素，跟 DPI 无关。
- **代价**：要等一帧（cam 5fps → 最多 200ms）+ PNG 编码，实测 **245ms**。
- **翻车点**：开着 GUI 时 F2 会被那个界面吃掉 → 脚本会补一个 `ESC` 再按一次；
  如果 ESC 反而**打开**了暂停菜单（说明本来就没有菜单），再补一个 ESC 还原。
- **🔴 最大的坑：`PostMessage` 的 down/up 不能连发。**
  实测四种发法（`.tmp/f2probe.py`）：

  | 发法 | 结果 |
  |---|---|
  | `WM_KEYDOWN` + `WM_KEYUP` 连发 | ❌ 按了没反应 |
  | `WM_KEYDOWN` → 140ms → `WM_KEYUP` | ✅ 151ms 出图 |
  | 只发 `WM_KEYDOWN` | ✅ 但**把键卡在"按下"状态**，之后所有按下都会被吞 |
  | `WM_SYSKEYDOWN` 一对 | ❌ |

  根因在 GLFW 的 `_glfwInputKey` 第一句：
  `if (window->keys[key] == action) return;` —— 连发会被同批 `glfwPollEvents` 合并，
  而"只按下不松开"会让键**永久**记成按着，后续 PRESS 全被这行去重掉。
  所以 `post_key()` 现在是：**先补一个 KEYUP 自愈 → 隔 20ms → KEYDOWN → 隔 140ms → KEYUP**。
- **副作用处理**：MC 截图后会往聊天栏写一行"截图已保存为 …"，10 秒内会被下一张图拍进去。
  所以 `launch-cam.mjs` 的 `CAM_OPTIONS` 里加了 `chatVisibility:2`（渲染客户端不需要聊天），
  这一行自然也进不了画面。顺带把首次进世界的教学吐司关了（`tutorialStep:none`）。

### 4.2 `window`：PrintWindow 抓客户区（兜底）

旧实现的两个 bug，都是"看一眼就知道"级别的：

1. **标题栏**：`PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT)` 交出来的是**整窗**
   （含非客户区），而位图是按 `GetClientRect` 的**客户区**尺寸建的 →
   标题栏占了顶部、画面整体下移、底部被切。用户看到的"带标题栏"就是它。
2. **853×480**：进程没声明 DPI 感知，150% 缩放下 `GetClientRect` 返回逻辑像素：
   `1280 / 1.5 = 853.3`、`720 / 1.5 = 480`。位图只有 853×480，再被放大到 1280 → 糊。

现在的做法（`grab_window`，`mode="crop"`）：

```
GetWindowRect        → 整窗 (W,H)
ClientToScreen(0,0)  → 客户区原点
偏移 = 客户区原点 - 整窗原点
按整窗尺寸建位图 → PrintWindow(RENDERFULLCONTENT) → 按偏移 crop
```

**不依赖 `PW_CLIENTONLY` 的语义** —— 实测 Tk 窗口在 `PW_CLIENTONLY` 下直接给一张白图，
说明"让系统只画客户区"并不是所有窗口都老实。裁切是几何上必然正确的。
尺寸对不上时（无边框窗口等）才退回 `PW_CLIENTONLY`。

另外照 OBS 抄了一条：抓之前 `SetThreadDpiAwarenessContext(GetWindowDpiAwarenessContext(hwnd))`，
抓完换回。

### 4.3 为什么必须常驻
`python capture.py` 每次启动 + `import PIL` 在本机要 **350~450ms**，比真正抓一帧还贵。
`capture.py serve` 从 stdin 读一行 JSON、往 stdout 回一行 JSON，解释器和 PIL 只付一次。
实测同一台机器：

| | 冷启动一次 | 常驻第 1 帧 | 常驻第 2 帧 |
|---|---|---|---|
| PrintWindow 2560×1600（桌面窗口） | 429ms | 70ms | **65ms** |
| PrintWindow 1280×720（游戏窗口） | — | — | **34ms** |

---

### 4.4 接进主循环：`--cam`

`apps/mc-now/main.mjs` 以前只有 `--file / --screen / --stdin` 三种源，`--screen` 是 ffmpeg 抓**桌面**
（`ddagrab`/`gdigrab`）—— 也就是说"抓帧改好了"只改了 `act --shot` 那条单发路径，**循环还在抓桌面**。

现在多了 `--cam`：帧直接来自渲染客户端，**不 spawn ffmpeg**。三处必要改动：

1. 帧率不能按帧号算。ffmpeg 是恒定帧率，`t = n / fps` 够用；cam 是"抓一帧 34ms → 睡一会儿 →
   再抓"，按帧号会越走越偏。所以 cam 模式的时间轴直接用墙钟（`Date.now() - t0`），
   门（novelty）和出图的时间必须跟真实时间对得上。
2. `tick()` 里原来直接 `child.kill()`（`--limit` 到了要停抓屏进程）。cam 模式没有 child，
   改成可替换的 `stopSource()`，否则一碰 `--limit` 就是 `ReferenceError`。
3. 尺寸以**真实帧**为准（1280×720），不用 `--size` 那个默认 800×450 —— 但门的扫描栅格是
   固定的 **64×36**（`rules/score.js::SCAN_W/H`），跟源分辨率无关，所以阈值不用重调。

实测（cam 登录独立服，`--watch`）：

```
$ node apps/mc-now/main.mjs --cam --watch --fps 5 --limit 25
124 帧 / 25.2 秒（渲染客户端直采），出图 7 张
每帧管线开销：p50 1002µs · p95 84632µs · max 116403µs
```

再挂上"脑子 + 手"（真模型，`deepseek-flash` 看图选动作）：

```
$ node apps/mc-now/main.mjs --cam --watch --brain auto --actions --live \
    --driver mineflayer --allow injectInput --mc 127.0.0.1:25565 --limit 45

🔔 001-watch-watch.png  1066×1004  3 格
👁 玩家站在草地上，面前是灌木丛，血和饥饿都满，左边有东西在动，暂时没威胁
🧠 llm → turn {"deg":-30}
▸ 002-macro-macro-turn.png  1066×331  2 格
👁 白天站在草坡上，面前是树丛和远处的石头山，没看到怪
🧠 llm → wait {"sec":1}
👁 玩家站在水边…右上角弹出了新配方解锁提示
🧠 llm → look {"deg":20}

209 帧 / 45.5 秒，出图 9 张
novelty：运动抑制 10 次（门把重复事件压掉了）
动作日志：处理 9 条事件 → 排队 5（跳过 4 = brain_busy）· ok 5 / 失败 0
🧠 llm：调用 5 次 · 成功 5 · p50 351ms / p95 444ms · token 入 7046（缓存命中 2944）/ 出 258
```

`👁` 那行是模型自己写的"我看到了什么"，**必须打出来**——不然没法判断它是真看了还是瞎猜。

**注意 7 张/25 秒不是误报**：那会儿在下雨 + 有僵尸在走，门看到的是真运动。
静场基线才是 docs/BASELINE.md 里那个 92 次/h。晴天的草地可以整段 0 事件（实测 186 帧、运动量 0.0%），
这时候要么等，要么让 cam 动一下（`capture.py key --pid <cam> --key w --hold 1.6`，见 §6 技巧表）。

---

## 5. 还能更好：下一步是 mod（不做注入）

`native` 现在是"求游戏帮我拍一张照"，还有三处损耗：等一帧、PNG 编码、写盘。真要做到
OBS 游戏采集那个水平，得在进程内直接读：

```java
// Fabric 客户端 mod，~150 行
ClientTickEvents.END_CLIENT_TICK / WorldRenderEvents.LAST
  → MinecraftClient.getInstance().getFramebuffer()
  → glReadPixels 到 PBO（环形 3 个，延迟 2 帧再 map，别卡渲染线程）
  → 127.0.0.1:<port> 发一帧（raw RGB 或 JPEG）
```

对 PlayNow 的接口就是一条**拉取式**协议，比推送更省：

```
→ {"op":"grab"}                    ← bot 说"我要看现在"
← <u32 len><rgb24 1280x720>        ← mod 回一帧
```

- 空闲时**零开销**（不像录屏软件要一直推流）—— 这一点比 OBS 更适合我们的用法。
- 窗口可以最小化（只要还在渲染），甚至可以不给窗口（离屏 framebuffer）。
- 顺带能拿到 `current_screen` / 物品栏槽位（MineRL/CraftGround 的观测格式），
  和 `docs/AI自己玩-执行方案-20261128.md` 里那个"结构化状态 + 画面"的框对得上。

**为什么这一版没做**：给用户的整合包塞 mod 要重编译（Fabric Loom 会拉 100MB+ 的
mappings 和 MC 依赖），而且得跟着整合包版本走。等 PlayNow 的动作层稳定了再上。

---

## 6. 可以直接抄走的技巧清单

| 技巧 | 出处 | 我们用了吗 |
|---|---|---|
| 抓之前切**线程** DPI 上下文到目标窗口 | OBS `window-capture.c` | ✅ `capture.py::dpi_context_of` |
| 「客户区」是一个**设置项**，不是隐式行为 | OBS `client_area` | ✅ `grab_window(mode=)` |
| 整窗抓 + 按客户区偏移裁 | OBS/常见做法 | ✅ 默认 |
| PBO 环形缓冲 + 延迟 N 帧 map（避开同步等待） | OBS `gl-capture.c` | ⬜ 等 mod |
| 共享纹理零拷贝（`wglDX*NV`） | OBS `gl-capture.c` | ⬜ 不做（要注入） |
| 最小化不渲染 = 物理限制，写进文档别硬刚 | OBS 源码注释 | ✅ |
| 最终 framebuffer 抓帧（HUD/GUI 一起进图） | MineRL / CraftGround | ✅ native 通道 |
| 抓帧失败要有"降级 + 说明"，不能静默返回黑图 | 我们自己踩的 | ✅ `grabFrame` 返回 `null` |
| 需要让画面动起来时，直接给 cam 灌键（W/A/S/D，`--hold` 控时长） | 我们自己踩的 | ✅ `capture.py key --key w --hold 1.6` |

---

## 7. 参考

- OBS `graphics-hook`（游戏采集）：`obsproject/obs-studio` → `plugins/win-capture/graphics-hook/`
  - `gl-capture.c`（OpenGL：`SwapBuffers`/`wglSwapBuffers`/`wglSwapLayerBuffers` 钩子、共享纹理、PBO 环）
  - `dxgi-capture.cpp`、`d3d9-capture.cpp`、`vulkan-capture.c`（其它图形 API 的同构实现）
- OBS 窗口采集：`plugins/win-capture/window-capture.c`（`METHOD_AUTO/BITBLT/WGC`、`client_area`、DPI 上下文切换、`IsIconic`）
- OBS 显示器采集：`plugins/win-capture/duplicator-monitor-capture.c`（DXGI Desktop Duplication）
- `PrintWindow`：Win32 API，`PW_CLIENTONLY(0x1)` / `PW_RENDERFULLCONTENT(0x2)`
- `Windows.Graphics.Capture`：`GraphicsCaptureItem.CreateFromWindowId` + `Direct3D11CaptureFramePool`
- MineRL：`minerllabs/minerl`（客户端像素观测 640×360）
- CraftGround（GPLv3，**只参考机制**）：最终 framebuffer `glReadPixels`、lock-step tick
