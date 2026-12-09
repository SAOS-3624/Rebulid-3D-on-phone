/**
 * drivers/index.js — driver 注册表 + **dry-run 默认**的那道闸。
 *
 * ## 为什么"默认 dry-run"要写在这里而不是配置里
 *
 * 配置可以写错、可以过期、可以被别人改。`resolveDriver()` 只看一个布尔：
 * **`live === true` 才可能拿到真 driver**；否则一律 dryrun，不管配置里写的是
 * keyboard 还是 mineflayer。这不是"默认值"，是**唯一的入口**。
 *
 * 现在能造出来的：`dryrun`（永远零注入）、`mcctp`（**现役**：真 MC 客户端 + 本地 WebSocket）、
 * `mineflayer`（协议级 bot，没有画面）、`keyboard`（真键鼠，必须给窗口白名单，会抢焦点）。
 * `http` 还没写 —— 名字留着是为了让错误信息有用，而不是让人以为注入生效了。
 */

import { createDriver as createDryrun } from './dryrun.js';
import { createDriver as createKeyboard } from './keyboard/index.js';
import { createDriver as createMineflayer } from './mineflayer/index.js';
import { createDriver as createMcctp } from './mcctp/index.js';

const FACTORIES = Object.freeze({
  dryrun: createDryrun,
  keyboard: createKeyboard,
  mineflayer: createMineflayer,
  mcctp: createMcctp,
});

/** 文档 §9 里的四个 driver；http 还没写。mcctp 是后来加的（第 5 个）。 */
export const KNOWN_DRIVERS = Object.freeze(['dryrun', 'keyboard', 'mineflayer', 'mcctp', 'http']);

/**
 * @param {string} name
 * @param {object} [opts]
 * @returns {object} §4.1 的 driver
 */
export function createDriverByName(name, opts = {}) {
  const f = FACTORIES[name];
  if (!f) {
    throw new Error(
      `driver "${name}" 还没实现（现役：dryrun / mcctp / mineflayer / keyboard；现实设备 http 还没写）`,
    );
  }
  return f(opts);
}

/**
 * 按配置选 driver，**没有 live 就一定是 dryrun**。
 *
 * 返回值上额外挂两个字段给日志/打印用：
 * `requested`（配置要的）和 `degraded`（是不是被降级了）。
 *
 * @param {object} [opts]
 * @param {string} [opts.name]   配置里写的 driver 名
 * @param {boolean} [opts.live]  严格 true 才可能真跑
 */
export function resolveDriver(opts = {}) {
  const requested = opts.name ?? 'dryrun';
  if (opts.live !== true) {
    const d = createDryrun(opts);
    d.requested = requested;
    d.degraded = requested !== 'dryrun';
    if (d.degraded) d.note = `配置要 ${requested}，但没有 live，降级为 dryrun（零注入）`;
    return d;
  }
  const d = createDriverByName(requested, opts);
  d.requested = requested;
  d.degraded = false;
  return d;
}
