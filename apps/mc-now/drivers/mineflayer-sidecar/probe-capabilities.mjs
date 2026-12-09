/**
 * 临时探针：mineflayer 在"除了寻路/打怪之外"能干什么，逐项真机试。
 * 用 RCON 摆道具/方块/怪，用 bot 自己做，量耗时，逐项打 OK/FAIL。
 * 跑完删掉。
 */
import mineflayer from 'mineflayer';
import { connectRcon } from '../../rcon.js';

const rc0 = await connectRcon({ port: 25575, password: 'dsh-play-now-2026' });
const rc = async (c) => String(await rc0.cmd(c)).trim();

const bot = mineflayer.createBot({
  host: '127.0.0.1', port: 25565, username: 'probe3', auth: 'offline', version: '1.21.11',
});

const out = [];
const ok = (name, ms, note = '') => out.push(`  ✅ ${name.padEnd(16)} ${String(ms).padStart(5)}ms ${note}`);
const bad = (name, why) => out.push(`  ❌ ${name.padEnd(16)} ${why}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function tryIt(name, fn) {
  const t = Date.now();
  try { const note = await fn(); ok(name, Date.now() - t, note ?? ''); } catch (e) { bad(name, e.message.slice(0, 60)); }
}

bot.once('spawn', async () => {
  await wait(1500);
  // 清一块干净场地（远离考场，用 y=120 的空中平台）
  await rc('fill -3 119 46 3 119 54 minecraft:stone');
  await rc('fill -3 120 46 3 126 54 minecraft:air');
  await rc('tp probe3 0.5 120 50.5 0 0');
  await rc('clear probe3');
  await wait(800);

  // ① 挖方块（背包里给把斧子，前面放原木）
  await rc('setblock 0 120 48 minecraft:oak_log');
  await rc('item replace entity probe3 hotbar.0 with minecraft:iron_axe');
  await wait(300);
  await tryIt('挖方块 dig', async () => {
    const b = bot.blockAt(new (await import('vec3')).Vec3(0, 120, 48));
    if (!b || b.name !== 'oak_log') throw new Error('目标不是原木：' + (b && b.name));
    bot.setControlState('forward', false);
    await bot.dig(b);
    await wait(600);
    const after = bot.blockAt(new (await import('vec3')).Vec3(0, 120, 48));
    if (after.name !== 'air') throw new Error('还是' + after.name);
    return `方块没了，背包原木 ${bot.inventory.items().find((i) => i.name === 'oak_log')?.count ?? 0} 个`;
  });

  // ② 合成（放个工作台，木→木板→棍）
  await rc('setblock 1 120 50 minecraft:crafting_table');
  await rc('item replace entity probe3 hotbar.1 with minecraft:oak_log 4');
  await wait(300);
  await tryIt('合成 craft', async () => {
    const table = bot.blockAt(new (await import('vec3')).Vec3(1, 120, 50));
    const recipe = bot.recipesFor(bot.registry.itemsByName.oak_planks.id, null, 1, table)[0];
    if (!recipe) throw new Error('找不到木板配方');
    await bot.craft(recipe, 4, table);
    return `木板 ${bot.inventory.items().find((i) => i.name === 'oak_planks')?.count ?? 0} 个`;
  });

  // ③ 吃东西
  await rc('item replace entity probe3 hotbar.2 with minecraft:cooked_beef 3');
  await rc('effect give probe3 minecraft:hunger 30 6 true');
  await wait(4000);   // 让饥饿真的掉下来（mineflayer 饱食度满了会拒绝吃，这是对的）
  await wait(300);
  await tryIt('吃东西 consume', async () => {
    const food = bot.inventory.items().find((i) => i.name === 'cooked_beef');
    if (!food) throw new Error('背包里没有熟的牛肉');
    await bot.equip(food, 'hand');
    await bot.consume();
    return '吃完了';
  });

  // ④ 开箱子、存东西
  await rc('setblock 2 120 50 minecraft:chest');
  await wait(300);
  await tryIt('开箱子+存物', async () => {
    const chest = bot.blockAt(new (await import('vec3')).Vec3(2, 120, 50));
    if (!chest || chest.name !== 'chest') throw new Error('那不是箱子：' + (chest && chest.name));
    const win = await bot.openContainer(chest);
    const item = bot.inventory.items()[0];
    if (!item) throw new Error('背包空的，没东西可存');
    await win.deposit(item.type, null, 1);
    win.close();
    return `存了 1 个 ${item.name}`;
  });

  // ⑤ 打怪（召唤一只，看能不能打掉血）
  await rc('item replace entity probe3 hotbar.3 with minecraft:iron_sword');
  await rc('summon minecraft:zombie 0.5 120 52.5 {NoAI:1b,Silent:1b,CustomName:"\\"靶子\\""}');
  await wait(500);
  await tryIt('打怪 attack', async () => {
    const z = Object.values(bot.entities).find((e) => e.name === 'zombie');
    if (!z) throw new Error('附近没找到僵尸');
    const pos = z.position;
    const before = z.health ?? 20;
    await bot.equip(bot.inventory.items().find((i) => i.name === 'iron_sword'), 'hand');
    for (let i = 0; i < 12; i += 1) {
      bot.attack(z);
      await wait(620);
      if (!bot.entities[z.id]) return `打了 ${i + 1} 下，僵尸没了（原来 ${before} 血）`;
    }
    return `打了 12 下，还在（血 ${z.health ?? '?'}）`;
  });
  await rc('kill @e[type=zombie]');

  // ⑥ 放方块（铺路/搭桥用）
  await tryIt('放方块 place', async () => {
    const item = bot.inventory.items().find((i) => i.name === 'oak_planks');
    if (!item) throw new Error('没有木板');
    await bot.equip(item, 'hand');
    const ground = bot.blockAt(new (await import('vec3')).Vec3(1, 119, 49));
    await bot.placeBlock(ground, new (await import('vec3')).Vec3(0, 1, 0));
    await wait(300);
    const b = bot.blockAt(new (await import('vec3')).Vec3(1, 120, 49));
    if (b.name !== 'oak_planks') throw new Error('放上去的是' + b.name);
    return '放了一块';
  });

  // ⑦ 世界知识：站在这里能"看见"多少方块（对比我们读 region 的 0.8~2 s）
  await tryIt('读 21×21 方块', async () => {
    const { Vec3 } = await import('vec3');
    const p = bot.entity.position.floored();
    let n = 0;
    const t = process.hrtime.bigint();
    for (let x = -10; x <= 10; x += 1) {
      for (let y = 0; y <= 6; y += 1) {
        for (let z = -10; z <= 10; z += 1) if (bot.blockAt(new Vec3(p.x + x, p.y + y, p.z + z))) n += 1;
      }
    }
    const us = Number(process.hrtime.bigint() - t) / 1000;
    return `${n} 格 / ${us.toFixed(0)}µs`;
  });

  console.log(out.join('\n'));
  bot.quit();
  rc0.close();
  process.exit(0);
});

bot.on('error', (e) => { console.log('bot error:', e.message); process.exit(1); });
