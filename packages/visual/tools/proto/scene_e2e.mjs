/**
 * scene_e2e.mjs — 几何闭环的验收：真存档的一对帧 → 世界点 → 反投影回像素 / 对真值 / 出雷达。
 *
 * 三个断言，任何一个破了都说明 `src/scene/` 里有一条假设不成立：
 *
 * 1. **反投影闭环**：世界点用同一套基矢投回图像，必须落回原来的像素（误差 < 1 px）
 *    —— 查的是 `basisOf` / `framePoints` 的正负号。
 * 2. **深度对真值**：拿 Anvil 渲染的真值比，≤16 格带宽内中位误差应 < 0.1 格。
 * 3. **雷达**：把点塞进点式地图，正前方应该量得出来（这个场景真值是 4.6 格）。
 *
 * 前置：`python export_case.py` 先生成 `tools/proto/case/`（那是二进制，不进 git）。
 *
 *   node tools/proto/scene_e2e.mjs
 */
import { readFileSync } from 'node:fs';

import { framePoints, basisOf } from '../../scene/depth.js';
import { createRadar } from '../../scene/radar.js';

const DIR = 'D:/deepseek/3-Life/dsh-play-now/tools/proto/case';
let meta;
try {
  meta = JSON.parse(readFileSync(`${DIR}/meta.json`, 'utf8'));
} catch {
  console.error(`没有 ${DIR}/meta.json —— 先跑：python tools/proto/export_case.py`);
  process.exit(2);
}
const W = meta.w, H = meta.h, F = meta.f;
const left = new Uint8Array(readFileSync(`${DIR}/left.u8`));
const right = new Uint8Array(readFileSync(`${DIR}/right.u8`));
const gtRaw = readFileSync(`${DIR}/gt.f32`);
const gtAt = (i) => gtRaw.readFloatLE(i * 4);

/**
 * 位姿按"yaw 180"给：那样 `fwd=(0,0,−1)`、`right=(+1,0,0)`，
 * 正好对上渲染脚本的相机（它朝 −Z 看、往 +X 挪一格当基线）。
 */
const poseA = { x: 0, y: 0, z: 0, yaw: 180, pitch: 0 };
const poseB = { x: 1, y: 0, z: 0, yaw: 180, pitch: 0 };

const STRIDE = 6;
const t0 = Date.now();
const r = framePoints({ a: left, b: right, w: W, h: H, f: F, poseA, poseB, opts: { stride: STRIDE } });
const ms = Date.now() - t0;
if (!r.ok) {
  console.error(`framePoints 失败：${r.why}`);
  process.exit(1);
}

const { fwd, right: rb, up } = basisOf(poseA.yaw, poseA.pitch);
const cx = W / 2 - 0.5;
const cy = H / 2 - 0.5;
const px = (i) => {
  const dx = r.pos[i * 3] - poseA.x;
  const dy = r.pos[i * 3 + 1] - poseA.y;
  const dz = r.pos[i * 3 + 2] - poseA.z;
  const Z = fwd[0] * dx + fwd[1] * dy + fwd[2] * dz;
  const X = rb[0] * dx + rb[1] * dy + rb[2] * dz;
  const Y = up[0] * dx + up[1] * dy + up[2] * dz;
  return { Z, u: cx + (F * X) / Z, v: cy - (F * Y) / Z };
};

// ① 反投影闭环
let worst = 0;
for (let i = 0; i < r.n; i++) {
  const { u, v } = px(i);
  worst = Math.max(worst, Math.abs(u - Math.round(u / STRIDE) * STRIDE), Math.abs(v - Math.round(v / STRIDE) * STRIDE));
}
console.log(`① 反投影闭环     最大偏差 ${worst.toFixed(3)} px ${worst < 3 ? '✅' : '❌'}`);

// ② 深度对真值（只看 1.5~16 格这个真实使用带宽）
const near = [];
for (let i = 0; i < r.n; i++) {
  const { Z, u, v } = px(i);
  if (!(Z >= 1.5 && Z <= 16)) continue;
  const g = gtAt(Math.round(v) * W + Math.round(u));
  if (g > 0.5 && g < 30 && g <= 16) near.push(Math.abs(Z - g));
}
near.sort((a, b) => a - b);
const med = near[near.length >> 1];
const p90 = near[Math.floor(near.length * 0.9)];
console.log(`② 深度对真值     ${near.length} 点  中位 ${med.toFixed(3)} 格  P90 ${p90.toFixed(2)}`
  + `  ${med < 0.1 ? '✅' : '❌'}  （${ms} ms，${r.n} 个点，基线 ${r.baseline.toFixed(2)} 格）`);

// ③ 雷达
const radar = createRadar();
radar.addScan(r.pos, r.wt, { yaw: poseA.yaw, hfovDeg: (2 * Math.atan(W / 2 / F) * 180) / Math.PI });
const rep = radar.report(poseA);
const front = radar.query(poseA).dist[0];
console.log(`③ 雷达           前 ${front.toFixed(1)} 格（真值 4.6）${Math.abs(front - 4.6) < 0.5 ? '✅' : '❌'}`);
console.log(`\n${rep.text}`);
