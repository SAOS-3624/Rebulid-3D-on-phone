#!/usr/bin/env node
/**
 * metrics.mjs — **内环（伺服）指标**的生成器。
 *
 * 交接 §4.1 的验收目标里有一条是硬指标：**SERVO 周期 p95 < 50 ms**。
 * 这个命令就是量它的唯一来源。
 *
 * ## 为什么内环要单独一张表
 *
 * "单帧 ≤30 ms"这句话如果不说是哪个"帧"，就会被误读成"整条视觉链 30 ms" ——
 * 实测稠密双目前端是 **700 ms/视角**（见 `packages/visual/METRICS.md`），差 20 倍。
 * 真正的 30 ms 口径只能指**内环一拍**：`AgentState.update()` → `Servo.step()`，
 * 输入是已经抽好的目标（框、方位、距离），不含任何图像处理。
 *
 * ```
 * 感知（慢，180~230 ms，5 Hz） ──┐
 *                                ├─▶ AgentState ──▶ Servo.step() ──▶ Command  （快，本表）
 * 几何（慢，SGM 700 ms）      ──┘        ↑ 内环只信"单帧能拿到的量"
 * ```
 *
 * ## 用法
 *
 * ```bash
 * node packages/plan/servo/tools/metrics.mjs          # markdown
 * node packages/plan/servo/tools/metrics.mjs --json   # 机器可读
 * ```
 */
import os from 'node:os';
import process from 'node:process';

import { createState } from '../agent-state.mjs';
import { createServo } from '../servo.mjs';
import { createSafety } from '../safety.mjs';

const argv = process.argv.slice(2);
const N = (() => {
  const i = argv.indexOf('--ticks');
  return i >= 0 ? Number(argv[i + 1]) : 4000;
})();

/** 一拍 = 20 Hz。和 MC 的 physicsTick 一致，也是小车的控制周期。 */
const DT = 50;

/** 一个会动、会靠近的目标（不抖，避免零成本路径） */
function mobAt(t) {
  const ph = t / 1000;
  return {
    cls: 'zombie', conf: 0.82,
    box: [140 + Math.sin(ph) * 20, 110, 200 + Math.sin(ph) * 20, 300],
    offDeg: Math.sin(ph) * 12,          // 在视野里左右晃
    rangeM: 6.5 - Math.min(3, ph * 0.15), // 慢慢靠近
    hPx: 190, pitchDeg: 2,
  };
}

/**
 * 自体状态。**必须给**：`Safety.check()` 在没有新鲜 `self` 时会直接早退，
 * 那样量到的"安全闸 0 ms"是假的（它根本没跑）。这里让它真的走完每条闸。
 */
function selfAt(t) {
  const ph = t / 1000;
  return {
    at: t, x: Math.sin(ph) * 3, y: 100, z: Math.cos(ph) * 2,
    hp: 18, food: 17, yaw: (ph * 20) % 360, pitch: 3,
  };
}

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];

const st = createState({ now: () => 0 });
const servo = createServo();
const safety = createSafety?.({}) ?? null;
safety?.setOrigin?.({ y: 100 });   // 台面高度：不设的话"掉台"那条闸不参与

const upd = [];
const stp = [];
const saf = [];

// 预热：JIT 起来之前那几十拍不算数（否则 p50 会被首拍编译时间带偏）
for (let i = 0; i < 200; i++) {
  const t = i * DT;
  st.update({ t, mobs: [mobAt(t)], self: selfAt(t) }, t);
  servo.step(st.get(t), t);
}

for (let i = 0; i < N; i++) {
  const t = (200 + i) * DT;

  const t0 = performance.now();
  st.update({ t, mobs: [mobAt(t)], self: selfAt(t) }, t);
  const snap = st.get(t);
  const t1 = performance.now();
  const cmd = servo.step(snap, t);
  const t2 = performance.now();
  if (safety) safety.check?.(snap, cmd, t);
  const t3 = performance.now();

  upd.push(t1 - t0);
  stp.push(t2 - t1);
  saf.push(t3 - t2);
}

const sum = (a, b) => a.map((v, i) => v + b[i]);
const total = sum(sum(upd, stp), saf);
const srt = (a) => a.slice().sort((x, y) => x - y);

/**
 * 🔴 反向验证：量完之后确认安全闸**真的在判**。
 * 喂一个 `hp=0` 的状态，它必须否决。否不了就说明上面那列 0.00x ms 是早退，
 * 不是"很快" —— 那种数字贴进表里比没有还坏。
 */
let safetyProven = null;
if (safety) {
  const t = 999999;
  const snap = { ...st.get(t), self: { ...selfAt(t), hp: 0, at: t } };
  const out = safety.check(snap, { move: 1, turnDeg: 0, attack: false, pitchDeg: 0 }, t);
  safetyProven = Array.isArray(out?.veto) && out.veto.includes('dead');
}
const rows = [
  ['状态估计 `AgentState.update()`', srt(upd)],
  ['伺服 `Servo.step()`', srt(stp)],
  ['安全闸 `Safety.check()`', srt(saf)],
  ['**一拍合计**', srt(total)],
].map(([name, s]) => ({
  name,
  p50: +pct(s, 0.5).toFixed(3),
  p95: +pct(s, 0.95).toFixed(3),
  p99: +pct(s, 0.99).toFixed(3),
  max: +s[s.length - 1].toFixed(3),
  mean: +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(3),
}));

const machine = {
  cpu: (os.cpus()[0]?.model ?? '?').replace(/\s+/g, ' ').trim(),
  cores: os.cpus().length,
  os: `${os.platform()} ${os.release()}`,
  node: process.version,
};

const budget = 50; // ms，§4.1 的硬目标
const totalRow = rows[rows.length - 1];
const payload = {
  at: new Date().toISOString(),
  machine,
  ticks: N,
  dtMs: DT,
  rows,
  safetyProven,
  target: { p95Ms: budget, pass: totalRow.p95 < budget },
};

if (argv.includes('--json')) {
  console.log(JSON.stringify(payload, null, 1));
  process.exit(0);
}

const L = [];
L.push(`<!-- 由 \`node packages/plan/servo/tools/metrics.mjs\` 生成，别手改 -->`);
L.push('');
L.push(`测量于 ${payload.at} · ${machine.cpu} / ${machine.os} / node ${machine.node} · ${N} 拍 @ ${DT} ms`);
L.push('');
L.push('| 一段 | p50 | p95 | p99 | max | mean |');
L.push('|---|---|---|---|---|---|');
for (const r of rows) L.push(`| ${r.name} | ${r.p50} | ${r.p95} | ${r.p99} | ${r.max} | ${r.mean} |`);
L.push('');
L.push(
  safetyProven
    ? '✓ 安全闸确实在判（反向验证：`hp=0` 喂进去，被 `dead` 否决）'
    : (safety ? '⚠ 安全闸**没有**否决 `hp=0` —— 上面那一列可能是早退，别信' : '（没有加载安全闸）'),
);
L.push(
  totalRow.p95 < budget
    ? `✅ 内环 p95 = **${totalRow.p95} ms** < ${budget} ms（§4.1 目标达成）`
    : `❌ 内环 p95 = **${totalRow.p95} ms** ≥ ${budget} ms（§4.1 目标**未达成**）`,
);
console.log(L.join('\n'));
