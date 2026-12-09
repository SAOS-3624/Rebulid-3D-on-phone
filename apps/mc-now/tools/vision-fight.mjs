#!/usr/bin/env node
/**
 * vision-fight.mjs — **纯视觉定方位**：不打实体列表，只靠两张画面。
 *
 * ```
 * 关掉所有僵尸 → 拍 A（空场）→ 召唤僵尸 → 拍 B
 *    ↓
 * |A−B| 逐像素差分 → 最大连通块 = "新出现的东西"
 *    ↓
 * 它落在画面的第几列 → 方位角 = atan2(u−cx, fx)
 *    ↓
 * 和真值（僵尸在正前方 3 格 ⇒ 方位≈玩家朝向）比误差
 * ```
 *
 * ## 为什么用差分，而不是"看到绿色像素"
 *
 * 差分 = "这一帧出现了上一帧没有的东西"，和 `mc/vision.mjs` 的"地图解释不了的点"
 * 是同一个原理（只是这里是**时间**上的差分，那里是**空间**上的）。好处是完全不依赖
 * 僵尸长什么样 —— 换成骷髅、动物、玩家都一样。
 *
 * ## 为什么不做测距
 *
 * 距离要靠双目（横移基线 + 视差）。这个脚本只回答"**方位对不对**"——那是打怪
 * 最先要的那个数（先转向，再走近）。测距下一步用 `grabPair` 接 SGM。
 *
 * ⚠️ 真值只用于**评分**，不参与决策：脚本里没有任何 `bot.entities` / `@e` 的位置。
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { grabFrame, camInfo } from '../../../packages/core/shot.js';
import { connectRcon } from '../rcon.js';
import { encodePNG } from '../../../packages/visual/png.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, 'out', 'vision-fight');

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const USER = String(arg('user', 'ai'));
const AHEAD = Number(arg('ahead', 3));
const DIFF = Number(arg('diff', 40));        // 逐通道差阈值（0~255）

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rcon = await connectRcon({ port: 25575, password: 'dsh-play-now-2026' });
const rc = async (c) => (await rcon.cmd(c)).trim();

const num = (s) => {
  const m = String(s).match(/\[([-\d.eEdDfF, ]+)\]/);
  return m ? m[1].split(',').map((v) => Number(v.replace(/[dDfF]/g, '').trim())) : null;
};

// ── 0. 机位（只读 Pos/Rotation 用于**评分**和算内参，不参与检测）
const pos = num(await rc(`data get entity ${USER} Pos`));
const rot = num(await rc(`data get entity ${USER} Rotation`));
if (!pos || !rot) { console.error('读不到 ai 的位姿'); process.exit(2); }
console.log(`机位 ${pos.map((v) => v.toFixed(1)).join(', ')}  朝向 yaw=${rot[0]} pitch=${rot[1]}`);

// 把视角摆平（pitch=0）：方位只该由 yaw 决定，低头抬头会把怪挤出画面
await rc(`tp ${USER} ${pos[0]} ${pos[1]} ${pos[2]} ${rot[0]} 0`);
await sleep(400);

// ── 1. 清场 → 拍 A
await rc('kill @e[type=minecraft:zombie]');
await sleep(400);
const A = await grabFrame();
await sleep(200);

// ── 2. 召唤到正前方 → 拍 B
// `^ ^ ^N` 沿**实体自己的朝向**走（含 pitch）。上面已经把 pitch 摆平，
// 所以这里就是水平前方 —— 别自己按 yaw 算，符号很容易搞反（我第一版就反了，
// MC 的 forward 是 (−sin yaw, +cos yaw)，不是 −cos）。
const sum = await rc(`execute at ${USER} run summon minecraft:zombie ^ ^ ^${AHEAD} {PersistenceRequired:1b}`);
console.log(`召唤：${sum}`);
await sleep(700);                                  // 等模型加载/动画第一帧
const B = await grabFrame();

// `grabFrame` 给的是 `{buf: rgb(3 通道), width, height}` —— 统一成 `{w,h,data,channels}`
const f = (x) => (x?.buf ? { w: x.width, h: x.height, data: x.buf, channels: 3 } : null);
const a = f(A), b = f(B);
if (!a?.data || !b?.data) { console.error('截帧失败', Object.keys(A ?? {}), Object.keys(B ?? {})); rcon.close(); process.exit(3); }
if (a.w !== b.w || a.h !== b.h) { console.error('两张图尺寸不一致'); rcon.close(); process.exit(3); }
console.log(`画面 ${a.w}×${a.h}  通道 ${a.channels}`);

// ── 3. 差分 → 最大连通块
const { w, h } = a;
/**
 * 差分只看**视野中部**。
 * 🔴 上下各切一条：上面是天空（云在飘，1 秒就变），下面是 HUD
 *    （聊天里的 "Saved screenshot as …"、血条动画、字幕 "Zombie dies"）——
 *    不切的话最大连通块永远是那行聊天，而不是目标。
 */
const yTop = Math.round(h * 0.18);
const yBot = Math.round(h * 0.80);
const changed = new Uint8Array(w * h);
let nChanged = 0;
for (let y = yTop; y < yBot; y++) for (let i = y * w; i < (y + 1) * w; i++) {
  const o = i * a.channels;
  const d = Math.abs(a.data[o] - b.data[o]) + Math.abs(a.data[o + 1] - b.data[o + 1]) + Math.abs(a.data[o + 2] - b.data[o + 2]);
  if (d > DIFF) { changed[i] = 1; nChanged++; }
}
if (!nChanged) { console.error('两张图完全一样：僵尸没进画面？'); rcon.close(); process.exit(4); }

// 连通块（4 邻域，BFS），取最大的
const seen = new Uint8Array(w * h);
let best = null;
for (let i0 = 0; i0 < w * h; i0++) {
  if (!changed[i0] || seen[i0]) continue;
  const q = [i0]; seen[i0] = 1;
  let n = 0, sx = 0, sy = 0, x0 = w, x1 = -1, y0 = h, y1 = -1;
  while (q.length) {
    const i = q.pop();
    const x = i % w, y = (i / w) | 0;
    n++; sx += x; sy += y;
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const ni = ny * w + nx;
      if (changed[ni] && !seen[ni]) { seen[ni] = 1; q.push(ni); }
    }
  }
  if (!best || n > best.n) best = { n, cx: sx / n, cy: sy / n, x0, x1, y0, y1 };
}
if (!best) { console.error('差分有像素但没连成块'); rcon.close(); process.exit(4); }

// ── 4. 像素列 → 方位角。内参：MC 的 fov 是**竖直**视场，正方形像素 ⇒ fx = fy
const info = camInfo();
const fovV = Number(info?.fov ?? arg('fov', 70));
const fy = (h / 2) / Math.tan((fovV * Math.PI) / 360);
const fx = fy;
const dxPix = best.cx - w / 2;
const dYaw = (Math.atan2(dxPix, fx) * 180) / Math.PI;   // >0 = 目标在右边 = yaw 更大
const estYaw = rot[0] + dYaw;

// 真值（只用于评分）：僵尸在正前方 ⇒ 方位 = 玩家 yaw
const truthYaw = rot[0];
const errDeg = Math.abs(dYaw);

mkdirSync(OUT, { recursive: true });
writeFileSync(path.join(OUT, 'A.png'), encodePNG(a.data, w, h, 'rgb'));
writeFileSync(path.join(OUT, 'B.png'), encodePNG(b.data, w, h, 'rgb'));
// 差分图（白 = 变化）
{
  const rgb = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const v = changed[i] ? 255 : 20;
    rgb[i * 3] = v; rgb[i * 3 + 1] = v; rgb[i * 3 + 2] = v;
  }
  writeFileSync(path.join(OUT, 'diff.png'), encodePNG(rgb, w, h, 'rgb'));
}

console.log('');
console.log('════ 纯视觉定方位 ════');
console.log(`  变化像素 ${nChanged}（${(100 * nChanged / (w * (yBot - yTop))).toFixed(2)}% of 视野中部）`);
console.log(`  最大团块 ${best.n} px · 像素范围 x[${best.x0},${best.x1}] y[${best.y0},${best.y1}] · 质心 (${best.cx.toFixed(0)}, ${best.cy.toFixed(0)})`);
console.log(`  画面尺寸 ${w}×${h} · 竖直 fov ${fovV}° ⇒ fx ${fx.toFixed(1)}`);
console.log(`  估计方位偏移 ${dYaw.toFixed(1)}°  ⇒ 应该转向 yaw ${estYaw.toFixed(1)}°`);
console.log(`  真值 yaw ${truthYaw}°（僵尸就在正前方 ${AHEAD} 格）⇒ 方位误差 ${errDeg.toFixed(1)}°`);
console.log(`  ${errDeg < 8 ? '✓ 方位判对了' : '✗ 方位偏了'}`);
console.log(`  图 → ${path.relative(ROOT, OUT)}`);

rcon.close();
process.exit(errDeg < 8 ? 0 : 1);
