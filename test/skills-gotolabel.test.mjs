/**
 * skills-gotolabel.test.mjs — **"点标号就走过去"在应用层接得对不对**（交接 S4 的执行端）。
 *
 * 这条链路有三段，任何一段断了都要能单独看出来：
 *
 * ```
 * 标号 → (地图) → 能站的格 → (规划器) → 航点 → (执行层 followPath) → 真的走了
 * ```
 *
 * 所以这里用**桩**（stub）把执行层换成"记下你发了什么"，专测前面两段：
 * 地图有没有被正确使用、禁不禁止乱猜、失败会不会老实报。
 * 真走路那一段在 `drivers/mineflayer/minimap-live.mjs` 里用真 MC 验（那条是另外一码事）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createSkills, withSkills, describeSkillResult } from '../apps/mc-now/actions/skills.js';
import { makeView } from '../packages/plan/minimap.mjs';

/** 造一张走行图：中间一堵竖墙（col 10），只留 row 8..11 的门 */
function grid({ nx = 20, nz = 20, cell = 1, x0 = 0, z0 = 0 } = {}) {
  const floor = new Float32Array(nx * nz);
  const walk = new Uint8Array(nx * nz);
  for (let row = 0; row < nz; row++) {
    for (let col = 0; col < nx; col++) {
      const i = row * nx + col;
      floor[i] = 64;
      walk[i] = !(col === 10 && !(row >= 8 && row <= 11));
    }
  }
  return { cell, x0, z0, nx, nz, floor, ceil: new Float32Array(nx * nz).fill(NaN), walk, stats: {} };
}

/** 桩：记下每一次 run，按 id 给回包 */
function makeStub(calls = []) {
  return {
    calls,
    run: async (id, args) => {
      calls.push({ id, args });
      return { ok: true, at: args?.points?.length ?? 0, detail: '走了' };
    },
  };
}

const grabNothing = async () => null;

test('gotoLabel：按标号规划并**逐点**交给执行层，路线不穿墙', async () => {
  const wm = grid();
  const view = makeView(wm, { targetPx: 400, maxScale: 8, labels: 8 });
  const stub = makeStub();
  const skills = createSkills({
    grab: grabNothing,
    run: stub.run,
    getPos: async () => ({ x: 2.5, z: 10.5, y: 64 }),   // 墙西侧
    getMap: async () => ({ wm, view }),
  });

  const r = await skills.gotoLabel({ label: 'F3' });      // 墙东侧（C3 其实还在墙西侧）
  assert.equal(r.ok, true, r.detail);
  assert.equal(r.via, 'followPath');
  assert.equal(stub.calls.length, 1);
  const call = stub.calls[0];
  assert.equal(call.id, 'followPath');
  assert.ok(Array.isArray(call.args.points) && call.args.points.length >= 2, '航点至少两点');
  assert.ok(call.args.tol <= 0.6, '容差要小（0.5 左右），不然"到了"是假的');

  // 每个航点都必须落在能站的格上（这是"不穿墙"的最硬证据）
  for (const [x, y, z] of call.args.points) {
    const col = Math.round((x - wm.x0) / wm.cell), row = Math.round((z - wm.z0) / wm.cell);
    const i = row * wm.nx + col;
    assert.ok(wm.walk[i], `航点 (${x}, ${z}) 落在不可走的格子上 —— 路线穿墙了`);
    assert.equal(y, 64);
  }
  // 而且必须真的从门洞那一列过（不是"从墙上飞过去"）
  const throughDoorCol = call.args.points.some(([x, , z]) => {
    const col = Math.round((x - wm.x0) / wm.cell);
    const row = Math.round((z - wm.z0) / wm.cell);
    return col === 10 && row >= 8 && row <= 11;
  });
  assert.ok(throughDoorCol, '路线没从门洞（col 10 / row 8..11）过去 —— 那是穿墙过来的');
});

test('gotoLabel：没地图就老实说 no_map，**不许**瞎规划、更不许动', async () => {
  const stub = makeStub();
  const skills = createSkills({ grab: grabNothing, run: stub.run, getPos: async () => ({ x: 0, z: 0, y: 64 }) });
  const r = await skills.gotoLabel({ label: 'C3' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_map');
  assert.equal(stub.calls.length, 0, '没地图还去走路了 —— 那就是在按记忆走');
  assert.match(describeSkillResult('gotoLabel', r), /地图/);
});

test('gotoLabel：地图加载失败要说清是哪个文件、什么错', async () => {
  const skills = createSkills({
    grab: grabNothing, run: makeStub().run, getPos: async () => ({ x: 0, z: 0, y: 64 }),
    getMap: async () => ({ error: 'runs/x/walkmap.json: 不是走行图存档：undefined' }),
  });
  const r = await skills.gotoLabel({ label: 'C3' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_map');
  assert.match(r.detail, /walkmap\.json/);
});

test('gotoLabel：标号写歪了先拦住（别去猜用户想说哪块）', async () => {
  const wm = grid();
  const stub = makeStub();
  const skills = createSkills({
    grab: grabNothing, run: stub.run, getPos: async () => ({ x: 2.5, z: 10.5, y: 64 }),
    getMap: async () => ({ wm, view: makeView(wm, {}) }),
  });
  for (const bad of ['', '右上角', '123', 'D', 'ZZZ9']) {
    const r = await skills.gotoLabel({ label: bad });
    assert.equal(r.ok, false, `"${bad}" 不该通过`);
    assert.equal(r.reason, 'bad_label');
  }
  assert.equal(stub.calls.length, 0);
});

test('gotoLabel：走不到就不走，并把原因带回去', async () => {
  // 整堵墙封死（没有门）
  const nx = 20, nz = 20, cell = 1;
  const floor = new Float32Array(nx * nz).fill(64);
  const walk = new Uint8Array(nx * nz).fill(1);
  for (let row = 0; row < nz; row++) walk[row * nx + 10] = 0;
  const wm = { cell, x0: 0, z0: 0, nx, nz, floor, ceil: new Float32Array(nx * nz).fill(NaN), walk, stats: {} };
  const stub = makeStub();
  const skills = createSkills({
    grab: grabNothing, run: stub.run, getPos: async () => ({ x: 2.5, z: 10.5, y: 64 }),
    getMap: async () => ({ wm, view: makeView(wm, {}) }),
  });
  const r = await skills.gotoLabel({ label: 'F3' });        // 墙东侧，无门 ⇒ 到不了
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unreachable');
  assert.equal(stub.calls.length, 0, '走不到还去走路了');
});

test('gotoLabel：执行层报 stuck 时，ok=false 且带得回原因（不能吞掉）', async () => {
  const wm = grid();
  const skills = createSkills({
    grab: grabNothing,
    run: async () => ({ ok: false, reason: 'stuck', detail: '第 3/9 点走不到：卡住' }),
    getPos: async () => ({ x: 2.5, z: 10.5, y: 64 }),
    getMap: async () => ({ wm, view: makeView(wm, {}) }),
  });
  const r = await skills.gotoLabel({ label: 'F3' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'stuck');
  assert.match(describeSkillResult('gotoLabel', r), /挡住|卡/);
});

test('withSkills：gotoLabel 挂上 driver 之后，run 走的是 skill 而不是透传', async () => {
  const wm = grid();
  const passthrough = [];
  const driver = { run: async (id) => { passthrough.push(id); return { ok: true }; }, list: () => ['goto'] };
  const skills = createSkills({
    grab: grabNothing, run: async () => ({ ok: true }), getPos: async () => ({ x: 2.5, z: 10.5, y: 64 }),
    getMap: async () => ({ wm, view: makeView(wm, {}) }),
  });
  const wrapped = withSkills(driver, skills);
  assert.ok(wrapped.list().includes('gotoLabel'), '目录里要看得到，模型才选得到');
  const r = await wrapped.run('gotoLabel', { label: 'F3' });
  assert.equal(r.ok, true);
  assert.equal(passthrough.length, 0, 'gotoLabel 被透传下去了 —— skills 没接住');
  assert.match(r.detail, /走到 F3/);
});

test('gotoLabel：执行层报"大改道"时，原样交上去让上层决定（别自己走完）', async () => {
  const wm = grid();
  const skills = createSkills({
    grab: grabNothing,
    run: async () => ({
      ok: false, reason: 'detour',
      escalation: { why: 'detour-longer', ratio: 2.4, extraM: 31.5, turnDeg: 12, oldRemainingM: 22.5 },
    }),
    getPos: async () => ({ x: 2.5, z: 10.5, y: 64 }),
    getMap: async () => ({ wm, view: makeView(wm, {}) }),
  });
  const r = await skills.gotoLabel({ label: 'F3' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'detour', '大改道不能当成"到了"或"走不动"');
  assert.equal(r.escalation.ratio, 2.4, '改道幅度必须带回去（上层要靠它判断）');
  const said = describeSkillResult('gotoLabel', r);
  assert.match(said, /等你决定|停下来/, `要明确说"停下来等你决定"，实际：${said}`);
  assert.match(said, /31\.5|多绕|绕/, '要把多绕多少米说清楚');
});

test('gotoLabel：节奏参数会跟着 followPath 传下去（跑/跳跑不是自己说了算）', async () => {
  const wm = grid();
  const stub = makeStub();
  const skills = createSkills({
    grab: grabNothing, run: stub.run, getPos: async () => ({ x: 2.5, z: 10.5, y: 64 }),
    getMap: async () => ({ wm, view: makeView(wm, {}) }),
  });
  const r = await skills.gotoLabel({ label: 'F3', pace: 'run' });
  assert.equal(r.ok, true);
  assert.equal(stub.calls[0].args.pace, 'run', '节奏要传给执行层，它才按这个节奏按键');
  assert.equal(r.pace, 'run');
});
