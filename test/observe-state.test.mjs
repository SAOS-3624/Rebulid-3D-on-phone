import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AIM_STEPS, REACH_M, countItem, crosshairScan, fmt, onlinePlayers, snapshot, testPassed,
} from '../apps/mc-now/observe/state.mjs';

/**
 * 假 RCON：按命令前缀回话。
 * 之所以不用真服务端：这一层要验的是"回包 → 字段"的翻译，和游戏无关；
 * 而且真机回包已经抓在 `apps/mc-now/tools/ai-state.mjs` 的注释里了。
 */
function fakeRc(table, fallback = '') {
  const calls = [];
  const fn = async (cmd) => {
    calls.push(cmd);
    for (const [re, val] of table) {
      if (re.test(cmd)) return typeof val === 'function' ? val(cmd) : val;
    }
    return fallback;
  };
  fn.calls = calls;
  return fn;
}

const POS = 'ai has the following entity data: [0.5d, 100.0d, 2.5d]';
const ROT = 'ai has the following entity data: [180.0f, 12.5f]';
const HP = 'ai has the following entity data: 20.0f';

test('state：判定用正向 `Test passed`（1.21.11 条件不成立回空串）', () => {
  assert.equal(testPassed('Test passed'), true);
  assert.equal(testPassed(''), false, '空串 = 条件不成立；老代码把它当"成立"，于是准星永远报空');
  assert.equal(testPassed('Test failed'), false);
});

test('state：准星扫描在 3 m 处遇到原木 —— aim=3、够得着、识别成 log', async () => {
  // 协议（真机 1.21.11）：空气 → `if block ... minecraft:air` 回 Test passed；
  // 有方块 → 它回**空串**，要靠 `unless block ... minecraft:air` 回 Test passed 才认得出
  const rc = fakeRc([
    [/\^ \^ \^1 if block .* minecraft:air/, 'Test passed'],
    [/\^ \^ \^2 if block .* minecraft:air/, 'Test passed'],
    [/\^ \^ \^3 if block .* minecraft:air/, ''],
    [/\^ \^ \^3 unless block .* minecraft:air/, 'Test passed'],
    [/\^ \^ \^3 if block .* #minecraft:logs/, 'Test passed'],
  ]);
  const r = await crosshairScan(rc, 'ai');
  assert.equal(r.dist, 3);
  assert.equal(r.kind, 'log');
  assert.equal(r.reachable, true);
});

test('state：8 m 外的树 —— aim=8 且 reachable=false（看得见挖不着就靠这一位）', async () => {
  const rc = fakeRc([
    [/if block .* minecraft:air$/, (cmd) => {
      const d = Number(/\^ \^ \^(\d+) if block/.exec(cmd)[1]);
      return d <= 6 ? 'Test passed' : '';
    }],
    [/unless block .* minecraft:air$/, 'Test passed'],
    [/#minecraft:logs/, 'Test passed'],
  ]);
  const r = await crosshairScan(rc, 'ai');
  assert.equal(r.dist, 8);
  assert.equal(r.reachable, false);
  assert.ok(r.dist > REACH_M);
});

test('state：全是空气 → aim=null（对着天空），不是 0', async () => {
  const rc = fakeRc([[/if block .* air$/, 'Test passed']]);
  const r = await crosshairScan(rc, 'ai');
  assert.equal(r.dist, null);
  assert.equal(r.reachable, false, 'null 不算够得着 —— 0 和"没东西"是两件事');
});

test('state：两边都问不出来（超时）→ unknown，不许当成有方块也不许当空', async () => {
  const rc = fakeRc([], '');
  const r = await crosshairScan(rc, 'ai');
  assert.equal(r.dist, null);
  assert.equal(r.unknown, true);
  assert.equal(r.kind, 'unknown');
});

test('state：准星扫描档位在 4.5 m 两侧各有一档（不然分不清够不够得着）', () => {
  assert.ok(AIM_STEPS.some((d) => d <= REACH_M), '要有 ≤4.5 的档');
  assert.ok(AIM_STEPS.some((d) => d > REACH_M), '要有 >4.5 的档');
  assert.ok(AIM_STEPS.includes(4) && AIM_STEPS.includes(5), '4 和 5 必须都在：4.5 是分界');
});

test('state：背包计数认三种回包，读不到返回 null（不是 0）', async () => {
  assert.equal(await countItem(async () => 'Found 3 matching item(s) on player ai', 'ai', 'oak_log'), 3);
  assert.equal(await countItem(async () => 'No items were found on player ai', 'ai', 'oak_log'), 0);
  assert.equal(await countItem(async () => 'Removed 2 items from player ai', 'ai', 'oak_log'), 2);
  assert.equal(await countItem(async () => '', 'ai', 'oak_log'), null, '空串 = 人不在，不能当 0');
});

test('state：在线名单从 `list` 里抠出来（用来确认名字对不对）', async () => {
  const r = await onlinePlayers(async () => 'There are 2 of a max of 20 players online: ai, dsh');
  assert.deepEqual(r.names, ['ai', 'dsh']);
  const e = await onlinePlayers(async () => 'There are 0 of a max of 20 players online: ');
  assert.deepEqual(e.names, []);
});

test('state：快照把位置/朝向/准星/背包一次拿全', async () => {
  const rc = fakeRc([
    [/data get entity ai Pos/, POS],
    [/data get entity ai Rotation/, ROT],
    [/data get entity ai Health/, HP],
    [/data get entity ai foodLevel/, 'ai has the following entity data: 18'],
    [/data get entity ai SelectedItem/, 'ai has the following entity data: {count: 1b, id: "minecraft:iron_axe"}'],
    [/positioned \^ \^ \^1 if block .* minecraft:air/, 'Test passed'],
    [/positioned \^ \^ \^2 if block .* minecraft:air/, ''],
    [/positioned \^ \^ \^2 unless block .* minecraft:air/, 'Test passed'],
    [/#minecraft:logs/, 'Test passed'],
    [/clear ai minecraft:oak_log 0/, 'Found 2 matching item(s) on player ai'],
  ]);
  const s = await snapshot({ rc, user: 'ai' });
  assert.equal(s.ok, true);
  assert.deepEqual(s.pos, [0.5, 100, 2.5]);
  assert.equal(s.yaw, 180);
  assert.equal(s.pitch, 12.5);
  assert.equal(s.hp, 20);
  assert.equal(s.hand, 'iron_axe');
  assert.equal(s.aim, 2);
  assert.equal(s.aimKind, 'log');
  assert.equal(s.aimReachable, true);
  assert.equal(s.inv.oak_log, 2);
  assert.equal(s.stuck, undefined, '第一拍没有 prev，不该凭空给个 0');
});

test('state：实体不存在时只回 no_player，不给一个空壳（否则会被当成"没动"）', async () => {
  const s = await snapshot({ rc: async () => 'No entity was found', user: 'ai' });
  assert.equal(s.ok, false);
  assert.equal(s.reason, 'no_player');
  assert.equal(s.pos, undefined);
});

test('state：连续没动没转才算卡住，走一步就清零', async () => {
  const mk = (pos, yaw) => fakeRc([
    [/data get entity ai Pos/, `ai has the following entity data: [${pos[0]}d, 100.0d, ${pos[2]}d]`],
    [/data get entity ai Rotation/, `ai has the following entity data: [${yaw}f, 0.0f]`],
    [/data get entity ai Health/, HP],
    [/positioned .* if block .* air/, 'Test passed'],
    [/clear .*/, 'No items were found on player ai'],
  ]);
  let prev = await snapshot({ rc: mk([0.5, 0, 2.5], 0), user: 'ai' });
  let s = await snapshot({ rc: mk([0.5, 0, 2.5], 0), user: 'ai', prev });
  assert.equal(s.stuck, 1);
  prev = s;
  s = await snapshot({ rc: mk([0.5, 0, 2.5], 0), user: 'ai', prev });
  assert.equal(s.stuck, 2);
  prev = s;
  s = await snapshot({ rc: mk([0.5, 0, 3.5], 0), user: 'ai', prev });
  assert.equal(s.stuck, 0, '走了 1 米就不是卡住');
  assert.equal(s.moved, 1);
});

test('state：fmt 一行能看出"够不着"和"卡住"', async () => {
  const line = fmt({
    ok: true,
    pos: [0.5, 100, 2.5],
    yaw: 180,
    pitch: 0,
    hp: 20,
    food: 18,
    hand: null,
    aim: 8,
    aimKind: 'log',
    aimReachable: false,
    inv: { oak_log: 0 },
    moved: 0,
    turned: 0,
    stuck: 3,
  }, { ok: true });
  assert.match(line, /准星:8m\/log（够不着）/);
  assert.match(line, /卡住 3 拍/);
  assert.match(line, /木头 0/);
  assert.match(fmt({ ok: false, reason: 'no_player', detail: 'x' }), /no_player/);
});
