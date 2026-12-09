#!/usr/bin/env node
/**
 * selftest.mjs — P2 的验收：**真的连一个 1.21.11 服务器**，跟一个"假玩家"走 30 秒。
 *
 * 这个脚本活在 sidecar 包里（不在主包），因为它要 `import mineflayer` 来造那个假玩家。
 * 主包仍然零运行时依赖 —— 它只通过 stdio 跟 sidecar 说话。
 *
 * 用法：
 *   node drivers/mineflayer/selftest.mjs --host 127.0.0.1 --port 25599 --user dsh
 *   node drivers/mineflayer/selftest.mjs --seconds 20 --radius 4
 *
 * 前提：本机有一个**离线模式**的服（server.properties 里 online-mode=false）。
 * 验收项：连上 / status / say / goto / follow 30 秒 / cancel 打断 / stop / dispose。
 */

import { createDriver } from '../mineflayer/index.js';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]);
  return acc;
}, []));

const HOST = args.host ?? '127.0.0.1';
const PORT = Number(args.port ?? 25599);
const USER = args.user ?? 'dsh';
const WALKER = args.walker ?? 'walker';
const SECONDS = Math.max(5, Number(args.seconds ?? 30));
const RADIUS = Math.max(2, Math.min(8, Number(args.radius ?? 4)));

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? `  ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const pct = (arr, p) => {
  if (!arr.length) return NaN;
  const s = arr.slice().sort((x, y) => x - y);
  return +s[Math.min(s.length - 1, Math.round((p / 100) * (s.length - 1)))].toFixed(2);
};

let mineflayer = null;
try {
  mineflayer = (await import('mineflayer')).default ?? (await import('mineflayer'));
} catch (e) {
  console.error('装不上 mineflayer，先跑：cd drivers/mineflayer && npm i');
  console.error(String(e.message).slice(0, 200));
  process.exit(2);
}

console.log(`P2 验收：${HOST}:${PORT}（离线）· 跟 ${WALKER} 走 ${SECONDS} 秒 · radius=${RADIUS}`);
console.log('');

// ── 假玩家：绕圈走，给 bot 一个"要跟的人" ──────────────────
const walker = mineflayer.createBot({ host: HOST, port: PORT, username: WALKER, auth: 'offline' });
let walkerChat = [];
walker.on('chat', (u, m) => { if (u !== WALKER) walkerChat.push(`${u}: ${m}`); });
walker.on('error', (e) => console.log(`  [walker] 错误：${e.message}`));
walker.on('kicked', (r) => console.log(`  [walker] 被踢：${JSON.stringify(r).slice(0, 120)}`));

const spawnP = new Promise((res) => walker.once('spawn', res));
const spawned = await Promise.race([spawnP.then(() => true), sleep(15000).then(() => false)]);
check('假玩家进服', spawned, spawned ? `名字 ${walker.username}` : '15 秒没进来');
if (!spawned) { try { walker.quit(); } catch { /* ignore */ } process.exit(1); }

let walking = false;
const turnTimer = setInterval(() => {
  if (!walking) return;
  try {
    const yaw = (walker.entity?.yaw ?? 0) + Math.PI / 2;
    walker.look(yaw, 0, true);
  } catch { /* ignore */ }
}, 3000);

const driver = createDriver({
  host: HOST,
  port: PORT,
  username: USER,
  auth: 'offline',
  readyTimeoutMs: 15000,
  reconnectMax: 2,
  onStderr: (line) => { if (/error|warn/i.test(line)) console.log(`  [sidecar] ${line}`); },
});

try {
  // ── 1. 连上 ──
  const t0 = Date.now();
  await driver.init({});
  check('sidecar 连上服务器', true, `${Date.now() - t0}ms`);
  const list = driver.list();
  check('动作清单是那五个', ['follow', 'come', 'say', 'goto', 'stop'].every((a) => list.includes(a)), list.join('/'));

  // ── 2. status ──
  const st = await driver.status();
  check('status 有位置/血/饱食度',
    st.ok && st.position && typeof st.health === 'number' && typeof st.food === 'number',
    st.ok ? `pos ${st.position.x.toFixed(1)},${st.position.y.toFixed(1)},${st.position.z.toFixed(1)} · 血 ${st.health} · 饿 ${st.food}` : JSON.stringify(st));

  // ── 3. say：假玩家真的收到了 ──
  const sayRes = await driver.run('say', { text: 'p2 hello' }, { timeoutMs: 5000 });
  await sleep(400);
  check('say 发出去且对方收到', sayRes.ok && walkerChat.some((m) => m.includes('p2 hello')),
    `${sayRes.ok ? 'ok' : sayRes.detail}｜对方收到 ${walkerChat.length} 条`);

  // ── 4. goto：真的走过去 ──
  const before = (await driver.status()).position;
  const target = { x: Math.round(before.x) + 10, y: Math.round(before.y), z: Math.round(before.z) };
  const tGoto = Date.now();
  const goRes = await driver.run('goto', target, { timeoutMs: 30000 });
  const after = (await driver.status()).position;
  const moved = dist(before, after);
  check('goto 走到了（不是"发完指令算成功"）', goRes.ok && moved >= 8,
    goRes.ok ? `${moved.toFixed(1)} 格 / ${Date.now() - tGoto}ms` : `${goRes.reason}: ${goRes.detail}`);

  // ── 5. follow：让它跟着绕圈的假玩家走 30 秒 ──
  walking = true;
  walker.setControlState('forward', true);
  const followP = driver.run('follow', { radius: RADIUS }, { timeoutMs: (SECONDS + 20) * 1000 });
  const samples = [];
  const tFollow = Date.now();
  while (Date.now() - tFollow < SECONDS * 1000) {
    await sleep(500);
    const s = await driver.status();
    if (!s.ok) continue;
    samples.push(dist(s.position, walker.entity.position));
  }
  const followMs = Date.now() - tFollow;
  const cancelAt = Date.now();
  driver.cancel();
  const followRes = await followP;
  const cancelMs = Date.now() - cancelAt;

  walking = false;
  try { walker.setControlState('forward', false); } catch { /* ignore */ }

  const near = samples.filter((d) => d <= RADIUS * 2).length;
  const ratio = samples.length ? near / samples.length : 0;
  check(`follow ${SECONDS} 秒跟住了`,
    ratio >= 0.7 && pct(samples, 95) <= RADIUS * 4,
    `${samples.length} 次采样 · p50 ${pct(samples, 50)} / p95 ${pct(samples, 95)} 格 · ${Math.round(ratio * 100)}% 在 ${RADIUS * 2} 格内`);
  check('follow 被 cancel 后立刻返回', followRes.ok === false && followRes.reason === 'cancelled' && cancelMs < 1500,
    `${cancelMs}ms / ${followRes.reason}`);

  // ── 6. stop / dispose ──
  const stopRes = await driver.run('stop', {}, { timeoutMs: 5000 });
  check('stop 能停', stopRes.ok === true);
  const pid = driver.child?.pid;
  await driver.dispose();
  await sleep(600);
  check('dispose 后子进程退出', !pid || !driver.child || driver.child.exitCode !== null || driver.child.killed === true,
    pid ? `pid ${pid}` : '没起子进程?');
} catch (e) {
  check('验收没跑完', false, e?.message ?? String(e));
} finally {
  clearInterval(turnTimer);
  try { walker.quit(); } catch { /* ignore */ }
}

console.log('');
const bad = results.filter((r) => !r.ok);
console.log(bad.length ? `✗ ${bad.length}/${results.length} 项没过` : `✓ ${results.length} 项全过`);
process.exit(bad.length ? 1 : 0);
