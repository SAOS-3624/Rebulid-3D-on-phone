import test from 'node:test';
import assert from 'node:assert/strict';

import { createRadar, DIR_NAMES } from '../packages/visual/scene/radar.js';

/** 一面墙：法线朝 +Z 的平面，放在 z=z0、覆盖 |x|<=half、|y-eye|<=2。 */
function wall(z0, half = 6, eye = 0) {
  const pos = [];
  const wt = [];
  for (let x = -half; x <= half; x += 0.25) {
    for (let y = -2; y <= 2; y += 0.25) {
      pos.push(x, eye + y, z0);
      wt.push(1);
    }
  }
  return { pos: Float32Array.from(pos), wt: Float32Array.from(wt) };
}

/** 地面：y = −1.62 的一片。 */
function ground(eye = 1.62, half = 8) {
  const pos = [];
  const wt = [];
  for (let x = -half; x <= half; x += 0.5) {
    for (let z = -half; z <= half; z += 0.5) {
      pos.push(x, eye - 1.62, z);
      wt.push(1);
    }
  }
  return { pos: Float32Array.from(pos), wt: Float32Array.from(wt) };
}

// yaw 180 → 前 = −Z
const FACE_NEG_Z = { x: 0, y: 1.62, z: 0, yaw: 180, pitch: 0 };

test('雷达：正前方的墙量得准（前 5.0 格）', () => {
  const r = createRadar();
  const w = wall(-5);
  r.addScan(w.pos, w.wt, { yaw: 180, hfovDeg: 64 });
  const { dist } = r.query(FACE_NEG_Z);
  assert.ok(Math.abs(dist[0] - 5) < 0.2, `前 应约 5，实得 ${dist[0]}`);
  assert.equal(dist[4], Infinity, '身后没有点 -> Infinity');
});

test('雷达：地面不算障碍（靠管道的高度容差剔掉）', () => {
  const r = createRadar();
  const g = ground();
  r.addScan(g.pos, g.wt, { yaw: 180, hfovDeg: 180 });
  const { dist } = r.query(FACE_NEG_Z);
  for (let i = 0; i < 8; i++) {
    assert.equal(dist[i], Infinity, `${DIR_NAMES[i]} 被地面误判成障碍：${dist[i]}`);
  }
});

test('雷达：`?` = 没看过，`--` = 看过但 16 格内没东西', () => {
  const r = createRadar();
  const w = wall(-5, 1);          // 窄墙：只挡正前方
  // 视场 64°：只有"前"在画面里
  r.addScan(w.pos, w.wt, { yaw: 180, hfovDeg: 64 });
  const a = r.report(FACE_NEG_Z);
  assert.match(a.text, /前 5\.0/);
  assert.match(a.text, /前右 \? /, '64° 视场看不到前右');
  assert.match(a.text, /后 \? /);
  assert.equal(a.unknown, 7);

  // 转个身再扫一次：身后就变成"看过"了 —— 世界角是对的，索引不是
  const r2 = createRadar();
  r2.addScan(w.pos, w.wt, { yaw: 180, hfovDeg: 64 });   // 朝 −Z 看
  r2.addScan(w.pos, w.wt, { yaw: 0, hfovDeg: 64 });     // 朝 +Z 看
  const b = r2.report(FACE_NEG_Z);
  assert.match(b.text, /后 --/, '转身看过之后，身后是 `--` 而不是 `?`');
  assert.match(b.text, /右 \? /, '但右/左还是没看过');
  assert.equal(b.unknown, 6, "64° 视场一次只看得到「前」（或「后」）一个方向");
});

test('雷达：遗忘 —— 4 站之后点全没了（τ=2，阈值 0.18）', () => {
  const r = createRadar();
  const w = wall(-5);
  r.addScan(w.pos, w.wt);
  const n0 = r.size;
  assert.ok(n0 > 0);

  r.tick(1);                       // ×exp(−0.5)=0.607
  assert.equal(r.size, n0, '一站还在');
  r.tick(2);                       // ×exp(−1)=0.368
  assert.equal(r.size, n0);
  r.tick(1);                       // 累计 ×exp(−2)=0.135 < 0.18
  assert.equal(r.size, 0, '该忘了');
  assert.equal(r.line(FACE_NEG_Z), '', '地图空了就不说话');
});

test('雷达：新扫描会重新记上（遗忘之后还能恢复）', () => {
  const r = createRadar();
  const w = wall(-5);
  r.addScan(w.pos, w.wt);
  r.tick(5);
  assert.equal(r.size, 0);
  r.addScan(w.pos, w.wt, { yaw: 180, hfovDeg: 64 });
  assert.ok(r.size > 0);
  assert.ok(Math.abs(r.query(FACE_NEG_Z).dist[0] - 5) < 0.2);
});

test('雷达：3 点成簇，2 点不成簇（不拿两个点编一个障碍）', () => {
  const at = (pts) => {
    const r = createRadar();
    r.addScan(Float32Array.from(pts), Float32Array.from(pts.map(() => 1)), { yaw: 180, hfovDeg: 64 });
    return r.query(FACE_NEG_Z).dist[0];
  };
  const p = (dx, dy, t) => [dx, 1.62 + dy, -t];
  assert.ok(Math.abs(at([...p(0, 0, 5), ...p(0.2, 0.1, 5), ...p(-0.2, -0.1, 5)]) - 5) < 0.2, '同深度 3 点 = 一簇');
  assert.equal(at([...p(0, 0, 5), ...p(0.2, 0.1, 5)]), Infinity, '只有 2 点不算');
});

test('雷达：跨深度的散点不会被连成一个障碍', () => {
  const r = createRadar();
  const pos = [];
  const wt = [];
  for (let t = 4; t <= 12; t += 1) { pos.push(0, 1.62, -t); wt.push(1); }   // 每格一个，共 9 个
  r.addScan(Float32Array.from(pos), Float32Array.from(wt), { yaw: 180, hfovDeg: 64 });
  // 带宽 0.35 → 窗口宽 0.7，装不下 3 个相隔 1 格的点
  assert.equal(r.query(FACE_NEG_Z).dist[0], Infinity);
});
