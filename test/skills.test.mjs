/**
 * skills.test.mjs — **闭环动作**的判据（合成帧，不连服）。
 *
 * 这两条 skill 的价值全在"什么时候停"：
 * - `walkUntilBlocked`：画面不再变 ⇒ 撞墙了 ⇒ 松手（而不是按完 2.3 秒才算）
 * - `digThrough`：准星那块不再变 ⇒ 别挖了（而不是再按 3.2 秒）
 *
 * 判错了的后果：走路撞墙还往前顶（掉坑/卡死）、挖一个挖不动的方块挖 8 秒。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createSkills, WALK_BAND } from '../apps/mc-now/actions/skills.js';

const W = 160;
const H = 120;

/** 一帧：`seed` 变了整片像素就变（模拟"相机在动"） */
function frame(seed) {
  const data = new Uint8Array(W * H * 3);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 31 + seed * 97) & 255;
  return { w: W, h: H, data, channels: 3 };
}

function fakeRun() {
  const calls = [];
  return {
    calls,
    async run(action, args) {
      calls.push({ action, args });
      return { ok: true };
    },
  };
}

test('walkUntilBlocked：画面不再变 ⇒ 判定被挡住、立刻松手', async () => {
  let n = 0;
  /** 前 4 帧在变（在走路），之后完全不变（撞墙） */
  const grab = async () => frame(n < 4 ? n++ : 99);
  const drv = fakeRun();
  const s = createSkills({ grab, run: drv.run });
  const r = await s.walkUntilBlocked({ maxM: 2, sprint: false, stepMs: 5, atLeastMs: 0, stillFrames: 3 });

  assert.equal(r.ok, true);
  assert.equal(r.blocked, true, `应该判"被挡住"，实际 lastFrac=${r.lastFrac}`);
  const off = drv.calls.filter((c) => c.action === 'moveHold' && c.args.on === false);
  assert.ok(off.length >= 1, '撞墙之后必须松手');
  assert.equal(off.at(-1).args.dir, 'forward');
});

test('walkUntilBlocked：一路都在变 ⇒ 不判卡住，走到时间上限自己停', async () => {
  let n = 0;
  const grab = async () => frame(n++);
  const drv = fakeRun();
  const s = createSkills({ grab, run: drv.run });
  const r = await s.walkUntilBlocked({ maxM: 0.02, sprint: false, stepMs: 5, atLeastMs: 0, stillFrames: 3 });
  assert.equal(r.blocked, false, '一直在动就不该判卡住');
  assert.ok(r.samples >= 1);
  const off = drv.calls.filter((c) => c.action === 'moveHold' && c.args.on === false);
  assert.equal(off.length, 1, '结束必须松手');
});

test('walkUntilBlocked：疾跑要单独开/关（否则下一次走路一直是跑的）', async () => {
  const grab = async () => frame(1);
  const drv = fakeRun();
  const s = createSkills({ grab, run: drv.run });
  await s.walkUntilBlocked({ maxM: 0.01, sprint: true, stepMs: 5, atLeastMs: 0, stillFrames: 1 });
  const sp = drv.calls.filter((c) => c.action === 'sprint');
  assert.deepEqual(sp.map((c) => c.args.state), ['start', 'stop']);
});

test('digThrough：准星处**一直不变** ⇒ 判"挖不动"，别耗到超时', async () => {
  /** 画面完全静止（对着基岩挖的现场：方块不动，只有手在晃 —— 手在准星框外） */
  const grab = async () => frame(7);
  const drv = fakeRun();
  const s = createSkills({ grab, run: drv.run });
  const r = await s.digThrough({
    maxMs: 5000, chunkMs: 0.02, boxFrac: 0.2, noEffectMs: 300,
  });
  assert.equal(r.stopped, 'no-effect', `应该判"没效果"，实际 ${r.stopped}`);
  assert.ok(r.chunks >= 3, `至少要挖几下才判，实际 ${r.chunks}`);
  assert.ok(drv.calls.some((c) => c.action === 'digHold' && c.args.on === true), '要真的按住');
});

/**
 * 🔴 这条是 2026-12-04 的核心：**必须按一次、一直按着，不能反复松手**。
 *
 * 旧实现每 300 ms 发一次 `dig`（= 按一下就松），MC 一松手进度清零，
 * 所以"挖了 8 秒还是那根原木"。这里用调用序列把行为钉死：
 * 整个 digThrough 期间只能有一个 `on:true` 和一个 `on:false`，且顺序不能反。
 */
test('digThrough：整段只按一次、一直按住，结束才松手', async () => {
  let n = 0;
  const grab = async () => frame(n++);
  const drv = fakeRun();
  const s = createSkills({ grab, run: drv.run });
  await s.digThrough({ maxMs: 60, chunkMs: 0.02, noEffectMs: 1e9 });

  const holds = drv.calls.filter((c) => c.action === 'digHold');
  assert.deepEqual(holds.map((c) => c.args.on), [true, false], `按下/松开必须各一次，实际 ${JSON.stringify(holds.map((c) => c.args.on))}`);
  assert.equal(drv.calls.filter((c) => c.action === 'dig').length, 0, '不许退回"脉冲补丁"那条老路');
});

/** 把中心那块涂成同一颜色（模拟"准星那一格被换掉"） */
function fillCenter(f, v) {
  for (let y = H / 2 - 20; y < H / 2 + 20; y += 1) {
    for (let x = W / 2 - 20; x < W / 2 + 20; x += 1) {
      const i = (y * W + x) * 3;
      f.data[i] = v; f.data[i + 1] = v; f.data[i + 2] = v;
    }
  }
  return f;
}

test('digThrough：挖穿了也要松手（否则角色永远举着镐）', async () => {
  let bright = false;
  const grab = async () => fillCenter(frame(1), bright ? 250 : 0);
  const drv = fakeRun();
  const run = async (action, args) => {
    if (action === 'digHold' && args.on) bright = true;
    return drv.run(action, args);
  };
  const s = createSkills({ grab, run });
  const r = await s.digThrough({ maxMs: 2000, chunkMs: 0.02, boxFrac: 0.2 });
  assert.equal(r.stopped, 'broke', `应该判挖穿，实际 ${r.stopped}`);
  const last = drv.calls.filter((c) => c.action === 'digHold').at(-1);
  assert.equal(last?.args.on, false, '挖穿的路径也必须松手');
});

test('digThrough：驱动不支持按住 ⇒ 明说，别假装挖了', async () => {
  const drv = {
    async run(action) {
      if (action === 'digHold') return { ok: false, reason: 'unknown_action' };
      return { ok: true };
    },
  };
  const s = createSkills({ grab: async () => frame(1), run: drv.run });
  const r = await s.digThrough({ maxMs: 100, chunkMs: 0.01 });
  assert.equal(r.ok, false);
  assert.equal(r.stopped, 'no-hold');
});

test('digThrough：准星那块被挖掉（整片换掉）⇒ 判"挖穿了"，立刻停', async () => {
  let n = 0;
  const grab = async () => {
    n += 1;
    const f = frame(1);
    /** 第 3 帧之后，中心一大块彻底换成另一个颜色（= 方块没了，露出后面的东西） */
    if (n >= 3) {
      for (let y = H / 2 - 20; y < H / 2 + 20; y += 1) {
        for (let x = W / 2 - 20; x < W / 2 + 20; x += 1) {
          const i = (y * W + x) * 3;
          f.data[i] = 250; f.data[i + 1] = 250; f.data[i + 2] = 250;
        }
      }
    }
    return f;
  };
  const s = createSkills({ grab, run: async () => ({ ok: true }) });
  const r = await s.digThrough({ maxMs: 5000, chunkMs: 0.02, boxFrac: 0.2 });
  assert.equal(r.stopped, 'broke', `应该判"挖穿了"，实际 ${r.stopped}`);
  assert.ok(r.ms < 2000, `应该在 2 秒内停，实际 ${r.ms}ms`);
});

test('digThrough：抓不到帧就明说，不许假装挖了', async () => {
  const s = createSkills({ grab: async () => null, run: async () => ({ ok: true }) });
  const r = await s.digThrough({ maxMs: 100, chunkMs: 0.01 });
  assert.equal(r.ok, false);
  assert.equal(r.stopped, 'no-frame');
});

test('走路只看上半带：屏幕底部（手/剑）在变不算"还在走"', async () => {
  /** 上半带恒定，下半带一直在变 */
  const grab = async () => {
    const f = frame(0);
    // 从裁剪带**外面**开始改（`yBotFrac*H` 那一行还在带内）
    const y0 = Math.round(H * WALK_BAND.yBotFrac) + 2;
    for (let y = y0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const i = (y * W + x) * 3;
        f.data[i] = (Date.now() * 7) & 255;
      }
    }
    return f;
  };
  const s = createSkills({ grab, run: async () => ({ ok: true }) });
  const r = await s.walkUntilBlocked({ maxM: 0.01, sprint: false, stepMs: 5, atLeastMs: 0, stillFrames: 2 });
  assert.equal(r.blocked, true, '手在晃不该被当成"相机在动"');
});

/**
 * chop：**一棵树是"挖穿 → 抬头 → 再挖穿"的序列**，不是连按左键。
 *
 * 模拟现场：`digHold on` 之后准星那块立刻整片换掉（= 这一格挖穿了），
 * 松手后又回到"没被挖的树干"。这样每轮 digThrough 都该判 broke。
 */
function chopHarness({ strikeOnRound = 1 } = {}) {
  const calls = [];
  let bright = false;
  let digRounds = 0;
  const fill = (f, v) => {
    for (let y = H / 2 - 20; y < H / 2 + 20; y += 1) {
      for (let x = W / 2 - 20; x < W / 2 + 20; x += 1) {
        const i = (y * W + x) * 3;
        f.data[i] = v; f.data[i + 1] = v; f.data[i + 2] = v;
      }
    }
    return f;
  };
  return {
    calls,
    grab: async () => fill(frame(1), bright ? 250 : 0),
    run: async (action, args) => {
      calls.push({ action, args });
      if (action === 'digHold' && args.on) { digRounds += 1; bright = digRounds >= strikeOnRound; }
      if (action === 'digHold' && !args.on) bright = false;
      return { ok: true };
    },
  };
}

test('chop：砍 4 格 = 4 次挖穿 + 3 次抬头，每格之间都要松手', async () => {
  const h = chopHarness();
  const s = createSkills({ grab: h.grab, run: h.run });
  const r = await s.chop({ blocks: 4, collect: false, maxMsPer: 3000 });

  assert.equal(r.ok, true);
  assert.equal(r.broke, 4, `应该砍下 4 格，实际 ${r.broke}（steps=${r.steps}）`);
  const looks = h.calls.filter((c) => c.action === 'look');
  assert.equal(looks.length, 3, '4 格只需 3 次抬头（第一格已经在准星上）');
  assert.ok(looks.every((c) => c.args.deg > 0), '抬头是正度数');
  const holds = h.calls.filter((c) => c.action === 'digHold').map((c) => c.args.on);
  assert.deepEqual(holds, [true, false, true, false, true, false, true, false], '按住/松开必须成对');
});

test('chop：第一格就挖不动 ⇒ 立刻收手，不许一路往上瞎挖', async () => {
  const h = chopHarness({ strikeOnRound: 1e9 }); // 永远挖不穿
  const s = createSkills({ grab: h.grab, run: h.run });
  const r = await s.chop({ blocks: 4, collect: false, maxMsPer: 400, noEffectMs: 50 });
  assert.equal(r.ok, false);
  assert.equal(r.broke, 0);
  assert.equal(r.tries, 1, '第一格没挖动就该停，不该继续抬头');
  assert.equal(h.calls.filter((c) => c.action === 'look').length, 0);
});

/**
 * chop 的「走近再试一次」：真机上**最常见的失败不是没对准，是太远**
 * （模型没有深度，说"3 米"实际 5.7 米，而交互距离只有 4.5 米）。
 * 所以第一格挖不动时必须自己往前走一段再试，而不是把"再试"甩给模型。
 */
test('chop：第一格挖不动 ⇒ 先走近再试，试成了照样算砍下', async () => {
  const h = chopHarness({ strikeOnRound: 2 }); // 第一次挖不动，走近之后才挖穿
  const s = createSkills({ grab: h.grab, run: h.run });
  const r = await s.chop({ blocks: 1, collect: false, maxMsPer: 400, noEffectMs: 50, approachMs: 10 });

  assert.equal(r.broke, 1, `走近之后应该挖穿，实际 ${r.broke} / steps=${r.steps}`);
  assert.equal(r.steps[0], 'broke(走近后)', '结果里要看得出"是靠走近救回来的"');
  const fwd = h.calls.filter((c) => c.action === 'moveHold' && c.args.dir === 'forward');
  assert.deepEqual(fwd.map((c) => c.args.on), [true, false], '必须按住再松开，不能一直走');
});
