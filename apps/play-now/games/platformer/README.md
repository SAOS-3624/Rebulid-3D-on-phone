# platformer —— 第四款：横版跳跃（侧视）

> 前三款都是第一人称。这一款把那些假设**全部推翻**，用来验"真的能迁移"。

| | 前三款（FPS） | 这一款 |
|---|---|---|
| 视角 | 第一人称，靠转身看四周 | 侧视，**没有转身这个动作** |
| 移动 | 直接平移 | 重力 + 跳跃 + 落地 |
| 画面 | 整屏一次画完 | 相机横向滚动 |
| 难点 | 找路、对准 | **什么时候起跳** |

动作集变成 `right / left / jump / run-jump`，而 `loop.mjs` 和 `llm.mjs` **一行都没改**。

## 怎么跑

```bash
node apps/play-now/main.mjs --game platformer                    # 契约 + 当前判据
node apps/play-now/main.mjs --game platformer --play --policy llm --max-steps 14
node --test test/games-platformer.test.mjs                       # 5 条
```

## 判据

| 任务 | 怎么判 |
|---|---|
| `coins-2` | 左上 HUD `COIN n/2` 的数字认成 `2`（共用 `packages/core/text/digits.js` 的迷你 OCR） |
| `level-clear` | 中央出现 LEVEL CLEAR 白字 |
| `not-black` | 常驻检查 |

## 踩过的两个坑

1. **HUD 缺字形会静默退化成空格。** 我的点阵字体一开始只放了 `LEVEL CLEAR` 用得到的字母，
   可 HUD 写的是 `COIN n/2` —— 于是 O、I、N、斜杠全变成空白，画面上显示成 `C    2/2`。
   字体缺字**不报错**，只是不画。
2. **`run-jump` 必须是一个动作，不能指望模型自己掐时机。** 只给"跳"和"走"两个独立动作，
   模型会站在平台边沿一直原地跳（跳不到对面）。把"边走边跳"暴露成一个动作之后立刻通。
   —— 和第一人称那款加 `turn-deg` 是同一条教训：**动作要按模型能推理的方式给**。

## 真机结果

模型 8 步打通。它自己的话：

> "HUD 显示 COIN 1/2，右侧远处平台上有一枚金币，需要跳上去拿"
> "右侧远处能看到紫旗，中间有平台挡路"
> "只差走过去碰旗"
