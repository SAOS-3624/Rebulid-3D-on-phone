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
  const bad = { ...tCam, yaw: tCam.yaw + drift };
  for (const [name, fn] of [
    ['单次', () => photometricIcp({ ...base, cam: bad, maxIter: 12, minUsed: 300 })],
    ['多起点', () => photometricIcpMultiStart({ ...base, cam: bad, maxIter: 12, minUsed: 300,
      maxInit: 16, stepInit: 8, coarseIters: 4 })],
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
