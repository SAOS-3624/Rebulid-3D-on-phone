package net.minecraft;

/**
 * **编译桩**：只为了让 javac 认得 `MinecraftClient` 的 intermediary 名字。
 *
 * 这个文件编出来的 class **绝对不许进 jar** —— 运行时由 Fabric 提供真的类。
 * 只有字段名 + 描述符必须和真的一模一样（我们只用到这三个）。
 *
 * 实测来源：`javap -c com/mcctp/action/handlers/*.class` 里的常量池引用。
 */
public class class_310 {
    public class_315 field_1690; // gameOptions
    public class_746 field_1724; // player

    public static class_310 method_1551() { return null; } // getInstance()
}
