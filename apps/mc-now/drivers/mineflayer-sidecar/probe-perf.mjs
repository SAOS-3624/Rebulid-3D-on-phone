/**
 * 临时探针：量 mineflayer 在这台服务器上"每秒能拿到多少、延迟多少"。
 * 跑完就删。放在 drivers/mineflayer/ 下是为了能 import 到它自己的 node_modules。
 */
import mineflayer from 'mineflayer';
import { Vec3 } from 'vec3';

const t0 = Date.now();
const counts = Object.create(null);
let packets = 0;

const bot = mineflayer.createBot({
  host: '127.0.0.1', port: 25565, username: 'probe', auth: 'offline', version: '1.21.11',
});

// 🔴 原始包事件在 _client 上，不在 bot 上（bot 只代理一部分）
bot._client.on('packet', (data, meta) => {
  packets += 1;
  counts[meta.name] = (counts[meta.name] || 0) + 1;
});

bot.once('spawn', () => {
  console.log(`spawn 用时 ${Date.now() - t0}ms · 位置 ${bot.entity.position}`);

  let ticks = 0;
  let moves = 0;
  let last = bot.entity.position.clone();
  const tSpawn = Date.now();

  bot.on('physicsTick', () => {
    ticks += 1;
    const d = bot.entity.position.distanceTo(last);
    if (d > 1e-4) { moves += 1; last = bot.entity.position.clone(); }
  });

  setTimeout(async () => {
    const secs = (Date.now() - tSpawn) / 1000;
    console.log(`\n=== ${secs.toFixed(1)} 秒内 ===`);
    console.log(`包 ${packets} 个（${(packets / secs).toFixed(0)}/s）`);
    console.log(`physicsTick ${ticks}（${(ticks / secs).toFixed(1)}/s）· 位置真的变了 ${moves} 次`);
    const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 8);
    console.log('最多的包：', top.map(([k, v]) => `${k}:${v}`).join('  '));

    // ① 读方块：本地缓存（不发请求）
    const pos = bot.entity.position.floored();
    let tA = process.hrtime.bigint();
    let n = 0;
    for (let x = -8; x <= 8; x += 1) {
      for (let z = -8; z <= 8; z += 1) if (bot.blockAt(new Vec3(pos.x + x, pos.y + 4, pos.z + z))) n += 1;
    }
    console.log(`\n读 289 格方块：${(Number(process.hrtime.bigint() - tA) / 1000).toFixed(0)}µs，拿到 ${n} 格`);
    console.log('脚下：', bot.blockAt(pos.offset(0, -1, 0))?.name);

    // ② 动作 → 真的动起来，延迟多少（一个 tick = 50ms）
    const before = bot.entity.position.clone();
    const tPress = Date.now();
    let firstMoveMs = null;
    bot.setControlState('forward', true);
    await new Promise((res) => {
      const iv = setInterval(() => {
        if (firstMoveMs == null && bot.entity.position.distanceTo(before) > 0.02) firstMoveMs = Date.now() - tPress;
        if (Date.now() - tPress > 800) { clearInterval(iv); res(); }
      }, 10);
    });
    bot.setControlState('forward', false);
    const movedM = bot.entity.position.distanceTo(before);
    console.log(`按键 → 位置变化：${firstMoveMs ?? '>800'}ms；0.8 秒走了 ${movedM.toFixed(2)} m（≈${(movedM / 0.8).toFixed(2)} m/s）`);

    // ③ 停手之后还会滑多远（惯性的代价）
    const stopAt = bot.entity.position.clone();
    await new Promise((r) => setTimeout(r, 300));
    console.log(`松手后 0.3 秒又滑了 ${bot.entity.position.distanceTo(stopAt).toFixed(2)} m`);

    bot.quit();
    process.exit(0);
  }, 4000);
});

bot.on('error', (e) => { console.log('error', e.message); process.exit(1); });
