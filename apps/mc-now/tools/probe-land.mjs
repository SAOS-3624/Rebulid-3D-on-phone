#!/usr/bin/env node
/**
 * probe-land.mjs — 地形普查：这片世界里"站得住的地面"占多少。
 *
 * 为什么值得单独一个工具：
 * 侧移凑双目要求脚下是平的、左右两侧高差都是 0。如果整片世界 37% 是水、
 * 剩下的一半是山脊，那"随机找位点"这条路本身就不成立 —— 得先知道地貌分布，
 * 再决定是换种子、造测试场，还是把"找位点"写进流程。
 *
 * ## 判据
 * - 水面：最高实心块（海底/湖底）上面那一格是 water/lava
 * - 陆地：最高实心块上面两格都是空（能站）
 * - 其它：树冠、只有一格宽的窄脊等（最高块上面被占）
 *
 * ## 用法
 *   node tools/probe-land.mjs --ox -654 --oz 154 --radius 120 --step 8
 *   node tools/probe-land.mjs --ox 0 --oz 0 --radius 400 --step 16   # 更大范围、更粗
 */

import mineflayer from '../drivers/mineflayer-sidecar/node_modules/mineflayer/index.js';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]);
  return acc;
}, []));

const HOST = args.host ?? '127.0.0.1';
const PORT = Number(args.port ?? 25565);
const USER = args.user ?? 'dsh';
const OX = Number(args.ox ?? 0);
const OZ = Number(args.oz ?? 0);
const RADIUS = Math.max(8, Number(args.radius ?? 120));
const STEP = Math.max(2, Number(args.step ?? 8));
const TOP = Number(args.top ?? 150);        // 从多高往下找最高实心块
const BOTTOM = Number(args.bottom ?? -40);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const bot = mineflayer.createBot({ host: HOST, port: PORT, username: USER, auth: 'offline' });
const spawned = await Promise.race([
  new Promise((res) => bot.once('spawn', () => res(true))),
  sleep(20000).then(() => false),
]);
if (!spawned) {
  console.error('进不了服（服务端没起？online-mode 不是 false？）');
  try { bot.quit(); } catch { /* ignore */ }
  process.exit(1);
}

const Vec3 = bot.entity.position.constructor;
const at = (x, y, z) => bot.blockAt(new Vec3(x, y, z), false);

/** 最高实心块（y），找不到返回 null。chunk 没加载时各层都是 null，靠调用方重试。 */
function topSolid(x, z) {
  for (let y = TOP; y >= BOTTOM; y--) {
    const b = at(x, y, z);
    if (b && b.boundingBox === 'block') return y;
  }
  return null;
}

const side = Math.floor((RADIUS * 2) / STEP) + 1;
console.log(`地形普查：原点 ${OX},${OZ} 半径 ${RADIUS} 步长 ${STEP}（${side}×${side} = ${side * side} 列）`);

const t0 = Date.now();
let n = 0, land = 0, water = 0, other = 0;
let ymin = Infinity, ymax = -Infinity;
const hist = {};
const bump = (k) => { hist[k] = (hist[k] ?? 0) + 1; };
let lastReport = Date.now();

for (let dx = -RADIUS; dx <= RADIUS; dx += STEP) {
  for (let dz = -RADIUS; dz <= RADIUS; dz += STEP) {
    const x = OX + dx, z = OZ + dz;
    // 把人丢到这个坐标上空：chunk 才会加载，blockAt 才有数据
    bot.chat(`/tp ${USER} ${x} ${TOP} ${z}`);
    await sleep(45);
    let y0 = topSolid(x, z);
    if (y0 === null) {            // 可能是 chunk 还没到
      await sleep(180);
      y0 = topSolid(x, z);
    }
    n++;
    if (y0 === null) { other++; bump('(unloaded)'); continue; }
    const g = at(x, y0, z);
    const f1 = at(x, y0 + 1, z);
    const f2 = at(x, y0 + 2, z);
    if (!g || !f1 || !f2) { other++; bump('(unloaded)'); continue; }

    if (/water|lava/.test(f1.name)) {
      water++; bump(`水面:${f1.name}`); continue;
    }
    if (f1.boundingBox === 'empty' && f2.boundingBox === 'empty') {
      land++; bump(g.name); ymin = Math.min(ymin, y0); ymax = Math.max(ymax, y0);
    } else {
      other++; bump(`头顶被占:${g.name}`);
    }
  }
  if (Date.now() - lastReport > 15000) { process.stdout.write(`  … ${n} 列\n`); lastReport = Date.now(); }
}

const topK = Object.entries(hist).sort((a, b) => b[1] - a[1]).slice(0, 8);
console.log('');
console.log(`共 ${n} 列 · 陆地 ${land}（${(land / n * 100).toFixed(1)}%）· 水面 ${water}（${(water / n * 100).toFixed(1)}%）· 其它 ${other}`);
console.log(`陆地地表高度 ${ymin}~${ymax}`);
console.log('地表材质 top8：');
for (const [k, v] of topK) console.log(`  ${k}  ${v}`);
console.log(`耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);

try { bot.quit(); } catch { /* ignore */ }
await sleep(200);
process.exit(0);
