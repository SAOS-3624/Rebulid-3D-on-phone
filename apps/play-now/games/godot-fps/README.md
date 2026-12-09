# godot-fps —— 第三款第一人称：Godot 4.7 真 3D

> 前两款都是我自己写的软渲染（yaw-only、无光照、无贴图）。
> 这一款换**真引擎**：真透视、真光照、真 3D 几何。这才是"能不能迁移"的证据。

## 怎么跑

```bash
# 端到端（会起 Godot 进程，约 15 秒）
DSH_GODOT_E2E=1 node --test test/games-godot-fps.test.mjs

# 单独看一眼
node apps/play-now/main.mjs --game godot-fps
```

Godot 路径默认 `D:/deepseek/2-GAME/Godot_v4.7.2-stable_win64.exe/Godot_v4.7.2-stable_win64.exe`，
换机器用 `DSH_GODOT` 环境变量覆盖。

## 它怎么和外面说话：**只有两个文件**

```
游戏 → frame.png   每个渲染帧写一张 PNG（这就是"交画面"）
游戏 ← cmd.json    {turn, fwd, interact}（这是"输入"，不是状态）
```

没有 socket、没有 RPC、没有"读一下我在哪"。适配器能拿到的只有 `frame.png` 的像素。

**窗口摆到 `--position 3000,3000`（屏幕外），而且全程不注入键鼠** ——
输入走文件，所以不抢焦点、不占键盘。

## 画面里的两件事

| 事实 | 画面表现 |
|---|---|
| 按下开关 | 正面那个方块 **红 → 绿** |
| 出口通电 | 北墙上的面板 **灰 → 青** |

测试里有一条专门钉因果：**走到开关跟前不算，按下去才算**。

## 🔴 踩过的两个坑（都值得记）

1. **Godot 下载包解压后是个和 exe 同名的目录**，exe 在目录里面。
   只判 `existsSync` 会"检查通过、启动 ENOENT"。必须 `statSync().isFile()`。
2. **Godot 里绕 +Y 旋转是逆时针**。`turn: +1`（右转）要**减** yaw。
   第一版写成加，"右转"实际在往左转，出口永远看不见（青像素一直 0，查了好几轮）。
3. 顺带：**平躺的地台在 1.6 米眼高下几乎零像素**。出口本来做成地台，判据永远不可能过；
   改成竖立面板才对。
