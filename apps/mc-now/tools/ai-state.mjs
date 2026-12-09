#!/usr/bin/env node
/**
 * apps/mc-now/tools/ai-state.mjs — **AI 现在到底在干什么**：一次把能拿到的状态全拿下来。
 *
 * 这门手艺 2026-12-04 就有了，但当时逻辑是写在**这个文件里**的，`play-now` 用不到；
 * 于是"观测"和"跑起来"是两条线，事后想把两边对上只能靠时间戳猜。
 * 现在真实现在 `apps/mc-now/observe/state.mjs`：`play-now` 定时调它写 `state.jsonl`，
 * 这里只是**同一个实现的命令行壳子** —— 一份逻辑，两个入口。
 *
 * ## 为什么需要它（当时的教训）
 *
 * 调砍树那几轮，判断依据是模型自己说的话：
 *
 * ```
 * 👁 正前方一棵橡树，距离约3.6米      ← 模型编的（真相是 8 m）
 * 🧠 llm → chop
 * · 挖 0.0% · 挖 0.0% · 挖 0.0%
 * ```
 *
 * 三行加起来回答不了「对准了什么、距离多少、够不够得着、是不是卡住了」。
 *
 * ## 用法
 *
 * ```
 * node apps/mc-now/tools/ai-state.mjs                    # 打一次
 * node apps/mc-now/tools/ai-state.mjs --watch 500        # 每 500 ms 一行（肉眼就能看出卡住）
 * node apps/mc-now/tools/ai-state.mjs --json             # 机器可读（给自动判据用）
 * node apps/mc-now/tools/ai-state.mjs --raw              # 附带完整 NBT（字段不确定时看这个）
 * node apps/mc-now/tools/ai-state.mjs --user dsh         # 看别人
 * ```
 *
 * ⚠️ 它**只读**：一条 `/tp` `/setblock` 都不发。
 */

import process from 'node:process';

import { connectRcon } from '../rcon.js';
import { createStateProbe, fmt } from '../observe/state.mjs';

const arg = (n, d = null) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const flag = (n) => process.argv.includes(`--${n}`);

const user = String(arg('user', 'ai'));
const port = Number(arg('port', 25575));
const pass = String(arg('pass', 'dsh-play-now-2026'));
const watch = arg('watch', null);
const json = flag('json');
const raw = flag('raw');
const items = String(arg('items', 'oak_log')).split(',').map((s) => s.trim()).filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

const probe = createStateProbe({ user, port, password: pass, items });

/** `--raw`：把完整 NBT 打一段（背包/状态效果/abilities 全在里面） */
async function printRaw() {
  let rcon;
  try {
    rcon = await connectRcon({ port, password: pass });
    const nbt = String(await rcon.cmd(`data get entity ${user}`));
    console.log(`\n# 完整 NBT（前 1500 字）\n${nbt.slice(0, 1500)}`);
  } catch (e) {
    console.log(`# 读不到 NBT：${e?.message ?? e}`);
  } finally {
    try { rcon?.close(); } catch { /* 已经断了 */ }
  }
}

if (!watch) {
  const s = await probe.sample();
  if (json) console.log(JSON.stringify(s, null, 2));
  else console.log(fmt(s));
  if (raw) await printRaw();
  probe.close();
  process.exit(s.ok ? 0 : 2);
}

const every = Number(watch) || 500;
console.log(`# 每 ${every} ms 一行（Ctrl-C 停）· 只读，不动世界 · 看的是 ${user}  @127.0.0.1:${port}`);
let prev = null;
for (;;) {
  const s = await probe.sample();
  if (json) console.log(JSON.stringify(s));
  else {
    const ts = new Date(s.t).toLocaleTimeString();
    console.log(`${ts}  ${fmt(s, prev)}`);
    /**
     * 卡住 3 拍就**喊一句**。人盯日志是盯不过来的 ——
     * "撞树不会砍"那次，如果当时有这一行，一眼就能看出来。
     */
    if (s.ok && s.stuck === 3) console.log(`${' '.repeat(10)}  ⚠️⚠️ 连续 3 拍没动没转 —— 撞墙/卡死/发呆`);
  }
  if (s.ok) prev = s;
  await sleep(every);
}
