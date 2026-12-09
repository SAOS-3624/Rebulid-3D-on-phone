#!/usr/bin/env node
/**
 * tools/probes/focus-probe.mjs — **静止差分探针**：站着不动，量"每对帧有多少像素在变"。
 *
 * 为什么需要它：窄通道里 `detect()` 报「画面整体在动 63%~76%」，把每一帧都丢掉，
 * 于是 3 轮之后判 `target-gone`。但那个 63% 到底是
 *   ① 我还没停稳（走路惯性），还是
 *   ② 这个场景本身就"看起来在动"（墙面占满视野 + 手部动画），
 * 光看日志分不出来 —— 而修法完全不同。这个探针只回答这一个问题。
 *
 * ```
 * node apps/mc-now/tools/probes/focus-probe.mjs --focus-probe --focus-n 4
 * node apps/mc-now/tools/probes/focus-probe.mjs --focus-probe --focus-at 0,100,100 --focus-walk 1.2
 * ```
 *
 * `--focus-at x,y,z` 可以把 AI 先丢到指定位置（窄通道里）；
 * `--focus-walk m` 走 m 米之后**每 150 ms 测一次**，看"走完多久画面才静"
 * （`goto` 只等 220 ms，而 MC 松手之后还有惯性滑行 —— 实测 398 ms 才静）。
 */

import { asFrame, diffChanged } from '../../../../packages/visual/semantic/detect.mjs';
import { parseArgs, openProbeEnv, isMain, closeProbe } from './_cli.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * @param {object} o
 * @param {object} o.env
 * @param {object} o.cli
 */
export async function run({ env, cli }) {
  const {
    rc, posOf, user, grab, drv, yawBook, frame,
  } = env;
  const N = Number(cli.arg('focus-n', 4));
  const at = cli.arg('focus-at', null);
  if (typeof at === 'string') {
    const [fx0, fy0, fz0] = at.split(',').map(Number);
    await rc(`tp ${user} ${fx0} ${fy0} ${fz0} 0 0`);
    yawBook.yaw = 0;
    await sleep(900);
  }
  console.log('\n静止差分探针：站着不动，测每对帧有多少像素在变（detect 的阈值是 12%）');
  for (let i = 0; i < N; i++) {
    const f1 = asFrame(await grab());
    await sleep(280);
    const f2 = asFrame(await grab());
    if (!f1 || !f2) { console.log('  抓帧失败，停'); break; }
    const y0 = Math.round(f2.h * 0.10);
    const y1 = Math.round(f2.h * 0.70);
    const d = diffChanged(f2, f1, { thr: 40, y0, y1 });
    // 再算一个"更严阈值"的：真目标（僵尸）变化幅度远大于压缩噪声/微抖动
    const d2 = diffChanged(f2, f1, { thr: 90, y0, y1 });
    console.log(`  第 ${i + 1} 对：thr40 ${(100 * d.nChanged / d.area).toFixed(1)}%`
      + ` · thr90 ${(100 * d2.nChanged / d2.area).toFixed(1)}%`);
    await sleep(600);
  }

  /**
   * `--focus-walk m`：走 m 米之后**每 150 ms 测一次**，看"走完多久画面才静"。
   *
   * 这是 `detect()` 报「整体在动」的唯一可疑来源：`goto` 走完只等 220 ms，
   * 而 MC 的角色松手之后还有惯性滑行。滑多少、滑多久，得量出来才知道该等多久。
   */
  const walkM = Number(cli.arg('focus-walk', 0));
  if (walkM) {
    const y0 = Math.round(frame.h * 0.10);
    const y1 = Math.round(frame.h * 0.70);
    const before = await posOf(user);
    await drv.run('walk', { m: walkM }, { timeoutMs: 12000 });
    const t0 = Date.now();
    console.log(`\n走 ${walkM} m，之后每 150 ms 量一次差分：`);
    for (let k = 0; k < 14; k++) {
      const f1 = asFrame(await grab());
      await sleep(120);
      const f2 = asFrame(await grab());
      if (!f1 || !f2) break;
      const d = diffChanged(f2, f1, { thr: 40, y0, y1 });
      const pct = (100 * d.nChanged) / d.area;
      console.log(`  +${String(Date.now() - t0).padStart(4)}ms  ${pct.toFixed(1)}%${pct < 1 ? '  ← 静了' : ''}`);
      if (pct < 1) break;
      await sleep(Math.max(0, 150 - 120));
    }
    const after = await posOf(user);
    if (before && after) {
      console.log(`  实际位移 ${Math.hypot(after.x - before.x, after.z - before.z).toFixed(2)} m`
        + `（命令 ${walkM} m）`);
    }
  }
  const me = await posOf(user);
  console.log(`  位置 ${me ? `${me.x.toFixed(2)}, ${me.y.toFixed(2)}, ${me.z.toFixed(2)}` : '?'}`);
  return 0;
}

// ── 独立入口（`node probes/focus-probe.mjs --focus-probe --focus-walk 1.2`）
if (isMain(import.meta.url)) {
  const cli = parseArgs();
  const { env, vision, mobdet } = await openProbeEnv({ cli });
  const code = await run({ env, cli, vision });
  await closeProbe({ env, mobdet }, code);
}
