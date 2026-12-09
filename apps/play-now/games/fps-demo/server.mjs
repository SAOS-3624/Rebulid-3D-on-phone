#!/usr/bin/env node
/**
 * games/fps-demo/server.mjs — 起一个本地服务，**人可以在浏览器里玩这个游戏**，
 * 同时对外提供 `GET /frame.png`（交接 §4.2 要求的那条）。
 *
 * ```
 * node games/fps-demo/server.mjs           # 然后打开 http://127.0.0.1:8099
 * ```
 *
 * ## 为什么做成"服务端跑游戏、浏览器当显示器"
 *
 * 两条路都能交画面：
 *
 * | 做法 | 好处 | 坏处 |
 * |---|---|---|
 * | 游戏在服务端跑，浏览器显示 PNG | **一份状态**，AI 和人看的是同一帧；不需要开窗抓屏 | 多一次 PNG 编码 |
 * | 游戏在浏览器跑，服务端截画布 | 没有 | 要浏览器截图，机器上还得有浏览器 |
 *
 * 选前者：状态只有一份，AI 走的路径和人走的路径**完全一样**（都是 `game.step` + `game.frame`）。
 * 这正好符合"游戏可以交画面" —— 交的是一块 RGB，不是变量。
 *
 * 🔴 端口默认 8099（避开 9090 那个已知冲突的 MCP 端口）。
 */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

import { createGame } from './game.mjs';
import { encodePng } from '../../../../packages/core/frames/png.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 8099);

const game = createGame();
const keys = { w: false, s: false, a: false, d: false, q: false, e: false };
let last = Date.now();
let pendingInteract = false;

/** 把"按住了哪些键"翻译成 step() 吃的输入 */
function input() {
  const r = {
    forward: (keys.w ? 1 : 0) + (keys.s ? -1 : 0),
    strafe: (keys.d ? 1 : 0) + (keys.a ? -1 : 0),
    turn: (keys.e ? 1 : 0) + (keys.q ? -1 : 0),
    interact: pendingInteract,
  };
  pendingInteract = false;
  return r;
}

/** 每来一帧就把游戏推进到"现在"，这样速度和人按的感受对得上 */
function advance() {
  const now = Date.now();
  const dt = Math.min(0.1, (now - last) / 1000);   // 卡顿时封顶 100 ms，免得瞬移穿墙
  last = now;
  game.step(input(), dt);
}

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/' || url.pathname === '/index.html') {
    const html = readFileSync(join(HERE, 'index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  if (url.pathname === '/frame.png') {
    advance();
    const f = game.frame();
    const png = encodePng(f.buf, f.width, f.height, { level: 3 });
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
    return res.end(png);
  }

  if (url.pathname === '/keys' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try {
        const m = JSON.parse(body || '{}');
        for (const k of Object.keys(keys)) if (k in m) keys[k] = Boolean(m[k]);
        if (m.interact) pendingInteract = true;
      } catch { /* 收了坏包就当没按 */ }
      res.writeHead(204).end();
    });
    return;
  }

  res.writeHead(404).end('not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`fps-demo 跑在 http://127.0.0.1:${PORT}`);
  console.log('WASD 移动 · Q/E 转身 · F 开关 · 画布下面有调试信息');
  console.log('AI 取帧：GET /frame.png（和人在看的完全是同一帧）');
});
