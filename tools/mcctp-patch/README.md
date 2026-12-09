# mcctp-patch —— 给 mcctp 补「按住左键」

上游 `mcctp 1.2.0` 的 `attack` 只会 `KeyReleaseScheduler.pressPulse(attackKey, 3)`：
**按下 3 tick 就松**。而 MC 的规则是 **一松左键就 `cancelBlockBreaking()`、挖掘进度清零**，
所以无论怎么在 JS 侧"每 60 ms 补一次脉冲"，木头/石头**永远挖不穿**（进度停在 10% 左右）。

这里做的事：把 `com/mcctp/action/handlers/AttackHandler.class` 换成一个支持
`{state:'start'|'stop'}` 的版本，**不带 `state` 时仍然走原来的短按**（打怪的语义不能动）。

```
node build.mjs                 # 编译 + 打包 + 自检 → ../vendor/mcctp-1.2.0-dsh.jar
node build.mjs --verify        # 只自检现有产物
node build.mjs --from <jar> --out <jar> --version <ver>
```

## 为什么能"只换一个 class"

mod 的 class 文件已经是 **intermediary 命名**（`net/minecraft/class_310`、`field_1886`），
运行时由 Fabric 映射到真实名。所以只要让 javac 看见几个**同名空壳类**就能编过：

```
stubs/net/minecraft/class_310.java   MinecraftClient（method_1551 + field_1690 + field_1724）
stubs/net/minecraft/class_315.java   GameOptions（field_1886 = attackKey）
stubs/net/minecraft/class_304.java   KeyBinding（不能是 final —— 要 cast 成 mixin 接口）
stubs/net/minecraft/class_746.java   ClientPlayerEntity（只用来判空）
```

🔴 **桩类绝对不能进 jar**：漏进去会和真的 `net.minecraft.class_310` 抢类名，启动即崩。
`build.mjs` 的自检里专门有一条在查这个。

## 为什么不用 Fabric Loom 重新 build

上游源码不在本地。从头搭要下 MC jar + mappings + gradle 插件，而 GitHub 直连不通。
换一个 class 的成本是 **5 个源文件 + 一次 javac**，而且产物只引用原 jar 已有的常量。

## 自检（缺一条就 exit 1）

1. 引到 `field_1886`（attackKey）
2. 调用了 `setPressed`
3. **保留了 `pressPulse`** —— 丢了它 `attack {n}` 打怪就废了
4. class 版本是 **65**（Java 21；用 JDK 17 编出来的 61 混进去会在类加载时报
   `UnsupportedClassVersionError`）
5. 没有 `net/minecraft/class_*.class` 泄漏进 jar

## 升级上游版本时

1. `javap -p -c -classpath <新jar> com.mcctp.action.handlers.AttackHandler`
   确认还只是 `pressPulse(key, 3)`。**如果上游自己加了 `state`，就不要这个补丁了**，
   直接改 `src/clients.js` 的 `MOD_SOURCES` 回去用官方包。
2. 确认 `class_315.field_1886` 还是 `attackKey`（对照 `SneakHandler` 的 `field_1832` 一起看）。
3. `node build.mjs --from <新jar> --out ../vendor/<新名字>.jar --version <新版本>-dsh`
4. 改 `src/clients.js` 里 `MOD_SOURCES` 的 `file` / `version`。

## 坑

- `jar` 的 `-C` **只在 create/update 下有效**，`--extract` 不认（会静静解到当前目录）。
  抽 `fabric.mod.json` 要用 `cwd`。
- Windows 上 `javac -classpath` 的分隔符是 `;`（脚本里用 `path.delimiter`，别写死）。
- 产物每次 build 的 sha256 都会变（jar 里有时间戳）。所以 `MOD_SOURCES` 里
  **`from:'vendor'` 这一条不校验 sha**，靠"仓库是唯一真源 + 每次覆盖"保证一致。
