/**
 * 验 P1：同一个 `skills.walkToward`，换成 mineflayer 驱动后自动走 pathfinder（goto）。
 * 不接模型、不接抓帧。跑完删。
 */
import { connectRcon, parsePos } from '../../rcon.js';
import { createDriver } from '../mineflayer/index.js';
import { createSkills } from '../../actions/skills.js';

const rc0 = await connectRcon({ port: 25575, password: 'dsh-play-now-2026' });
const rc = async (c) => String(await rc0.cmd(c)).trim();

const drv = createDriver({ host: '127.0.0.1', port: 25565, username: 'dshbot', auth: 'offline' });
const t0 = Date.now();
await drv.init();
console.log('bot 上线', Date.now() - t0, 'ms');

await rc('fill -12 99 -12 12 99 12 minecraft:stone');
await rc('fill -12 100 -12 12 108 12 minecraft:air');
await rc('tp dshbot 0.5 100 0.5 0 0');
await new Promise((r) => setTimeout(r, 600));

// 位置走 RCON —— 和 play-now 里一模一样（bot 也是同一个服里的真实玩家）
const getPos = async () => {
  const p = parsePos(await rc('data get entity dshbot Pos'));
  return p ? { x: p.x, y: p.y, z: p.z } : null;
};

const skills = createSkills({
  grab: async () => null,
  run: (a, args, ctx) => drv.run(a, args, ctx),
  getPos,
  log: (m) => console.log(m),
});

console.log('\n--- walkToward 到 (0.5, 100, 9.5)，停在 3 m 外 ---');
const r = await skills.walkToward({ toX: 0.5, toZ: 9.5, stopBefore: 3, maxMs: 20000 });
console.log('结果', JSON.stringify(r));
console.log('最终位置', JSON.stringify(await getPos()));
console.log('手账姿势', JSON.stringify(await drv.run('pose').catch((e) => ({ err: e.message }))));

await drv.dispose();
rc0.close();
process.exit(0);
