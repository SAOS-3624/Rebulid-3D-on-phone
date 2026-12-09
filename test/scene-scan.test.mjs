import test from 'node:test';
import assert from 'node:assert/strict';

import { createScan } from '../packages/visual/scene/scan.js';
import { createRadar } from '../packages/visual/scene/radar.js';

/** 方块状纹理（周期 3 像素的随机块）。 */
function blocks(w, h, seed = 1) {
  let s = seed >>> 0;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const bw = 3;
  const gw = Math.ceil(w / bw), gh = Math.ceil(h / bw);
  const cells = new Uint8Array(gw * gh);
  for (let i = 0; i < cells.length; i++) cells[i] = 20 + Math.floor(rnd() * 210);
  const img = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) img[y * w + x] = cells[Math.floor(y / bw) * gw + Math.floor(x / bw)];
  }
  return img;
}

function shift(img, w, h, d) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const fx = x + d;
      const x0 = Math.floor(fx);
      const a = fx - x0;
      const v0 = img[y * w + Math.min(w - 1, Math.max(0, x0))];
      const v1 = img[y * w + Math.min(w - 1, Math.max(0, x0 + 1))];
      out[y * w + x] = Math.round(v0 * (1 - a) + v1 * a);
    }
  }
  return out;
}

const toRgb = (g) => {
  const out = new Uint8Array(g.length * 3);
  for (let i = 0; i < g.length; i++) {
    out[i * 3] = g[i]; out[i * 3 + 1] = g[i]; out[i * 3 + 2] = g[i];
  }
  return out;
};

/**
 * 假世界：一面纹理墙，d=8（换算成 Z = f·b/8）。
 * 挪一次之后 `grab` 改给"错开 8 像素"的那一帧 —— 和真客户端的时序一致。
 */
function makeWorld({ w = 160, h = 90, d = 8, speed = 0.8, blocked = false } = {}) {
  const left = blocks(w, h, 5);
  const right = shift(left, w, h, d);
  const st = { x: 0, y: 1.62, z: 0, yaw: 180, pitch: 0 };
  let moved = false;
  const frames = [];
  return {
    st,
    frames,
    grab: async () => {
      const g = moved ? right : left;
      frames.push(moved ? 'B' : 'A');
      return { buf: toRgb(g), width: w, height: h };
    },
    probe: async () => ({ ...st }),
    move: async (m) => {
      if (!blocked) { st.x += m * speed; moved = true; }
      return { ok: true };
    },
  };
}

const OPTS = { settleMs: 0, tier: 'fast', fov: 70 };

test('scan：必须把 radar 暴露出来（session 要靠它拼【周边】）', () => {
  const radar = createRadar();
  const scan = createScan({ ...makeWorld(), radar, opts: OPTS });
  assert.equal(scan.radar, radar, 'scan.radar 就是传进去的那个实例');
});

test('scan：跑完给出八方向报告，点数对得上地图', async () => {
  const w = makeWorld();
  const radar = createRadar();
  const scan = createScan({ ...w, radar, opts: OPTS });
  const r = await scan.run();

  assert.equal(r.ok, true, r.detail);
  assert.ok(Math.abs(r.baseline - 0.8) < 1e-6, `基线应是实测的 0.8，实得 ${r.baseline}`);
  assert.ok(r.points > 50, `点太少：${r.points}`);
  assert.equal(radar.size, r.points, '全部点都进了地图');
  assert.match(r.text, /【周边】/);
  assert.deepEqual(w.frames, ['A', 'B'], '先抓挪之前，再抓挪之后');

  // d=8、f=(90/2)/tan35、b=0.8 → 墙在 6.4 格
  const f = 45 / Math.tan((35 * Math.PI) / 180);
  const want = (f * 0.8) / 8;
  const dist = radar.query({ ...w.st }).dist[0];
  assert.ok(Math.abs(dist - want) < 0.35, `前 应约 ${want.toFixed(1)}，实得 ${dist}`);
});

test('scan：两边都挪不动就报 blocked，不再瞎测', async () => {
  const w = makeWorld({ blocked: true });
  const radar = createRadar();
  const scan = createScan({ ...w, radar, opts: OPTS });
  const r = await scan.run();
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'blocked');
  assert.equal(radar.size, 0, '什么都没测到就不许往地图里写');
  assert.equal(w.frames.length, 8, '四个方向各抓一对（位置没变，所以都是 A）');
  assert.ok(w.frames.every((f) => f === 'A'));
});

test('scan：朝向为 null 就当没有位姿（不能让 null 变 0 度）', async () => {
  const w = makeWorld();
  const bad = { ...w, probe: async () => ({ ...w.st, yaw: null }) };
  const scan = createScan({ ...bad, radar: createRadar(), opts: OPTS });
  const r = await scan.run();
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_pose');
});

test('scan：挪的时候转头了，这一对帧不算', async () => {
  const w = makeWorld();
  // 挪的同时把朝向改了 30°（模拟被击退/镜头还在滑）
  const turner = {
    ...w,
    move: async (m) => { w.st.x += m * 0.8; w.st.yaw = (w.st.yaw + 30) % 360; return { ok: true }; },
  };
  const scan = createScan({ ...turner, radar: createRadar(), opts: OPTS });
  const r = await scan.run();
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'blocked');
  assert.match(r.detail, /转了/);
});

test('scan：读不到位姿 / 抓不到画面都直接说清楚', async () => {
  const w = makeWorld();
  const noPose = createScan({ ...w, probe: async () => null, radar: createRadar(), opts: OPTS });
  const a = await noPose.run();
  assert.equal(a.ok, false);
  assert.equal(a.reason, 'no_pose');

  const noFrame = createScan({ ...w, grab: async () => null, radar: createRadar(), opts: OPTS });
  const b = await noFrame.run();
  assert.equal(b.ok, false);
  assert.equal(b.reason, 'no_frame');
});

test('scan：两帧尺寸不一样（窗口被改大小）就放弃', async () => {
  const w = makeWorld();
  let n = 0;
  const grab = async () => {
    const g = blocks(160, 90, 5);
    n += 1;
    return { buf: toRgb(g), width: n === 1 ? 160 : 320, height: 90 };
  };
  const scan = createScan({ ...w, grab, radar: createRadar(), opts: OPTS });
  const r = await scan.run();
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'resized');
});

test('scan：忘恩负义的老点会被这次扫描挤掉（先忘后进）', async () => {
  const w = makeWorld();
  const radar = createRadar();
  // 先塞一堆老点，让它衰减到快过期
  radar.addScan(Float32Array.from([0, 1.62, -3]), Float32Array.from([0.3]));
  radar.tick(2);                              // ×exp(−1) = 0.11 < 0.18 —— 应该已经被丢掉
  const scan = createScan({ ...w, radar, opts: OPTS });
  const r = await scan.run();
  assert.equal(r.ok, true, r.detail);
  assert.equal(radar.size, r.points, '地图里只剩这一次扫到的点');
});
