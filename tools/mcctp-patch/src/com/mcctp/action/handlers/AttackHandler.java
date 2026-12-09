package com.mcctp.action.handlers;

import com.google.gson.JsonObject;

import com.mcctp.action.ActionHandler;
import com.mcctp.action.KeyReleaseScheduler;
import com.mcctp.mixin.KeyBindingAccessor;

import net.minecraft.class_304;
import net.minecraft.class_310;

/**
 * **补丁版 AttackHandler**：让 `attack` 支持「按住 / 松开」。
 *
 * ## 为什么非改不可
 *
 * 原版实现只有一句 `KeyReleaseScheduler.pressPulse(attackKey, 3)` —— 按下 **3 tick 就松**。
 * 而 MC 的规则是 **一松左键就 `cancelBlockBreaking()`、挖掘进度清零**，
 * 所以每 150 ms 重来一次，进度永远停在 10% 左右：木头/石头**永远挖不穿**。
 * （2026-12-04 实测：60 ms 补脉冲、10 ms 补脉冲、发 `{state:'start'}` 全都没用。）
 *
 * ## 改成什么
 *
 * - `{state:'start'}` → `setPressed(true)` 且**不安排松手**：进度一路累到挖穿
 * - `{state:'stop'}` → `setPressed(false)`：松手，MC 自己会取消挖掘
 * - **不带 `state`** → 原样 `pressPulse(key, 3)`：短按语义完全保留
 *
 * 保留短按是因为打怪（`attack {n}`、`attackPulse`）靠的就是「按一下」：
 * 全程按住会变成一直锄地，还会白耗耐久。**老行为是别的链路的合同，不能动。**
 *
 * ## 对齐注意
 *
 * class/field 名字是 **intermediary**（`class_310` / `field_1886`），和原 jar 一致 ——
 * 运行时由 Fabric 映射到真实名。`stubs/` 下那几个空类是给 javac 看的，**不进 jar**。
 *
 * @see com.mcctp.action.handlers.SneakHandler 同一个作者写的「按住型」动作，语义照抄
 */
public class AttackHandler implements ActionHandler {

    public AttackHandler() {
    }

    @Override
    public void handle(JsonObject params) {
        class_310 mc = class_310.method_1551();
        // 还没进世界：没有 player，按键也无处生效
        if (mc == null || mc.field_1724 == null) return;

        class_304 attackKey = mc.field_1690.field_1886;

        if (params != null && params.has("state")) {
            String state = params.get("state").getAsString();
            // 和 SneakHandler 同一套语义：只有 start 是"按下"，别的一律当松开
            ((KeyBindingAccessor) attackKey).setPressed("start".equals(state));
            return;
        }

        // 老路径：短按 3 tick（挥手 / 打怪）
        KeyReleaseScheduler.pressPulse(attackKey, 3);
    }
}
