#!/usr/bin/env node
/**
 * probe-multistart.mjs — 多起点光度 ICP 的收敛域测试。
 * 注入已知旋转漂移，对比「单次」和「多起点」的残余误差。
 */
import { loadRealScene, camOfFrame } from '../dataset-real.mjs';
import { photometricIcp, photometricIcpMultiStart } from '../photometric-icp.mjs';

const sc = process.argv[2] || 'office2';
const useGT = !process.argv.includes('--fuse');
const dir = useGT ? `space3d/data-gt600/${sc}` : `space3d/data-n2b/${sc}`;
const s = loadRealScene(dir, { gtStride: 8 });
const w = s.w, h = s.h, f = s.f, cx = s.cx, cy = s.cy;
console.log(`${sc}  ${dir.includes('gt600') ? '真值' : '融合'}  ${w}x${h}  ${s.frames.length} 帧`);

// 找一对共视的远距离帧（参考第 0 帧，当前第 26 帧）
const ref = s.frames[0];
const curIdx = Math.min(26, s.frames.length - 1);
const cur = s.frames[curIdx];
const refCam = camOfFrame(ref, s.meta); refCam.f = f; refCam.cx = cx; refCam.cy = cy;
const tCam = camOfFrame(cur, s.meta);
console.log(`参考 #${ref.id} ↔ 当前 #${cur.id}`);

const base = { depth: s.depth(cur.id), gray: s.gray(cur.id), w, h,
  refDepth: s.depth(ref.id), refGray: s.gray(ref.id), refCam, f, cx, cy,
  stride: 4, depthTol: 0.5, maxPhotErr: 50 };

const geod = (a, b) => {
  // 用 yaw/pitch 差近似（本项目 basis 是左手系，够用）
  return Math.hypot(a.yaw - b.yaw, a.pitch - b.pitch, (a.roll ?? 0) - (b.roll ?? 0));
};

console.log('\n漂移   方式        残余误差  修正率   内点    耗时');
for (const drift of [5, 10, 20]) {
  // 🔴🔴 **必须用 camOfFrame 重算 basis**。
  //    第一版写 `{...tCam, yaw: tCam.yaw + drift}` —— 只改了 `yaw` 字段，
  //    但 `photometricIcp` 内部用的是 `cam.basis`（`poseOf()` 直接读 basis），
  //    所以**漂移根本没被注入**，ICP 一直在"从真值出发"，于是"修 90%"是假的。
  //    用 camOfFrame 重算 basis 后，漂移才真正生效。（`probe-pgo.mjs` 就是这么写的，
  //    所以它给出的"修不动"才是真实情况。）
  const bad = camOfFrame(
    { id: cur.id, pos: tCam.pos, yaw: tCam.yaw + drift, pitch: tCam.pitch, roll: tCam.roll ?? 0 },
    s.meta);
  bad.f = f; bad.cx = cx; bad.cy = cy;
  for (const [name, fn] of [
    ['单次', () => photometricIcp({ ...base, cam: bad, maxIter: 12, minUsed: 300 })],
    // 🔴 步长必须 ≤ 收敛域（实测 2~3°）。8° 步长等于跳过所有能收敛的起点，
    //    所以第一版"多起点无效"是步长的锅，不是方法不行。
    ['多起点2°', () => photometricIcpMultiStart({ ...base, cam: bad, maxIter: 12, minUsed: 300,
      maxInit: 24, stepInit: 2, coarseIters: 3, axisYaw: true, axisPitch: false })],
  ]) {
    const t0 = Date.now();
    const r = fn();
    const ms = Date.now() - t0;
    if (!r.ok) { console.log(`  ${String(drift).padStart(2)}°  ${name.padEnd(10)} FAIL: ${r.why}`); continue; }
    const e = geod(r.cam, tCam);
    console.log(`  ${String(drift).padStart(2)}°  ${name.padEnd(10)} ${e.toFixed(2).padStart(7)}°  `
      + `${((drift - e) / drift * 100).toFixed(0).padStart(5)}%  ${String(r.used).padStart(6)}  ${String(ms).padStart(6)}ms`
      + (r.nTry ? `  (试${r.nTry}个)` : ''));
  }
}
