#!/usr/bin/env node
/**
 * launch-cam.mjs — **已退役**，只为老命令不报错而留。
 *
 * 以前的架构是"两个身体"：`cam` 客户端当眼睛（只渲染、没人给它按键），
 * `mineflayer` bot 当手（协议级、没有画面）。两个身体的结果是 AI 会对着自己说
 * 「正前方有个叫 dsh 的玩家」，站的地方和画面差 10 格。
 *
 * 现在眼睛和手在**同一个客户端**里（档案 `ai`，装 MCCTP）：见 `apps/mc-now/tools/launch-ai.mjs`。
 * 这个文件把参数原样转发过去，`--user cam` 之类的老写法也还能跑（那就是纯渲染模式）。
 */

import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);

process.stderr.write(
  '⚠️  launch-cam.mjs 已退役：眼睛和手现在是同一个客户端（apps/mc-now/tools/launch-ai.mjs）。\n'
  + '   这次会按 ai 档案启动。要旧的"只渲染"客户端就加 --client cam。\n\n',
);

const hasClient = argv.some((a) => a === '--client');
const args = [
  fileURLToPath(new URL('./launch-ai.mjs', import.meta.url)),
  ...(hasClient ? [] : ['--client', 'ai']),
  ...argv,
];

const r = spawnSync(process.execPath, args, { stdio: 'inherit' });
process.exit(r.status ?? 0);
