/**
 * bench.mjs — 管线各段到底花多少时间。数字在**你自己的机器上**量，别看别人的。
 *
 *   node scripts/bench.mjs [--frames 600]
 *
 * 量四段：
 *   1. scorer（64×36 降采样 + HSV + 打分）—— 每帧都跑
 *   2. novelty（逐格差分 + 连通域）—— 每帧都跑，零模型
 *   3. pipeline.push 全链路（含候选帧拷贝）
 *   4. 1MB 拷贝的两种写法（`Buffer.from` vs 预分配 `set`）
 *
 * 为什么第 4 项值得单独量：留一帧就要拷 1MB，而 memcpy 的成本和"算一帧"是**同一个数量级**。
 * 如果拷贝占大头，该优化的是"少留帧 / 用缓冲池"，不是改算法。
 */

import { createScorer } from '../packages/core/rules/score.js';
import { createNovelty } from '../packages/core/novelty.js';
import { createPlayPipeline } from '../packages/core/pipeline.js';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : def;
};

const [W, H] = String(process.env.BENCH_SIZE ?? '800x450').split('x').map(Number);
const FRAMES = arg('frames', 600);

function makeFrame(i) {
  const buf = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const j = (y * W + x) * 3;
      const v = 30 + ((x * 2 + y + i * 5) % 90);
      buf[j] = v;
      buf[j + 1] = (v + 20) % 255;
      buf[j + 2] = (v + 40) % 255;
    }
  }
  return buf;
}

const frames = Array.from({ length: 30 }, (_, i) => makeFrame(i));
const pool = new Uint8Array(W * H * 3);

function timeIt(label, fn, n = FRAMES) {
  for (let i = 0; i < 30; i += 1) fn(i);          // 预热：JIT + 首次分配，不计入
  /**
   * **三轮交替取最小**：笔电会升降频，同一条命令相邻两轮能差一倍多
   * （see-now 的 `bench-capture.mjs` 就踩过，结论写在它的注释里）。
   * 所以这里跑三轮，每轮单独统计，最后取**最快的那个 p50** —— 比较的是"这台机器能做到多快"，
   * 不是"这一刻有多忙"。
   */
  const ROUNDS = 3;
  let best = null;
  for (let r = 0; r < ROUNDS; r += 1) {
    const samples = [];
    for (let i = 0; i < n; i += 1) {
      const a = process.hrtime.bigint();
      fn(i);
      samples.push(Number(process.hrtime.bigint() - a) / 1000);
    }
    samples.sort((a, b) => a - b);
    const p = (q) => samples[Math.min(samples.length - 1, Math.round(q * (samples.length - 1)))];
    const cand = { p50: p(0.5), p95: p(0.95) };
    if (!best || cand.p50 < best.p50) best = cand;
  }
  const corePct = (best.p50 * 12) / 10000;
  console.log(
    `${label.padEnd(24)} p50 ${best.p50.toFixed(0).padStart(5)}µs  p95 ${best.p95.toFixed(0).padStart(5)}µs  `
    + `→ 12fps 占单核 ${corePct.toFixed(2)}%`,
  );
  return best;
}

console.log(`\n${W}×${H} · ${FRAMES} 帧 · node ${process.version}\n`);

const scorer = createScorer({ width: W, height: H });
timeIt('scorer（每帧都跑）', (i) => scorer(frames[i % frames.length]));

// 先把 hsv 算好，只量 novelty 本体（不然把 scorer 也算进去了）
const hsvs = frames.map((f) => Float32Array.from(scorer(f).hsv));
const nov = createNovelty({});
timeIt('novelty（每帧都跑）', (i) => nov.push(hsvs[i % hsvs.length], i * 83));

const p1 = createPlayPipeline({ width: W, height: H });
timeIt('pipeline.push 全链路', (i) => p1.push({ t: i / 12, wall: i * 83, buf: frames[i % frames.length] }));

const src = frames[0];
timeIt('Buffer.from 1MB', () => Buffer.from(src), 300);
timeIt('pool.set 1MB（复用）', () => pool.set(src), 300);

console.log('\n读法：');
console.log('  · scorer 是每帧的固定成本，novelty 是"新东西门"的固定成本 —— 两者加起来才是常驻开销。');
console.log('  · pipeline 比前两者之和高出来的部分，就是留帧时的 1MB 拷贝。');
console.log('  · 如果 Buffer.from 和 pool.set 差得多，说明该上缓冲池（少一次分配/GC）。\n');
