/**
 * steps/shots.mjs — **出图**：一眼看出几何对不对的那些图。
 *
 * | 文件 | 看什么 |
 * |---|---|
 * | `orbit.png` | 从场景外一个"从没拍过"的视角看重建结果（陶土渲染） |
 * | `frame.png` | 从原视角看重建结果（和真彩色帧同一视角，可直接对照） |
 * | `err.png` | 顶点按"到真值表面的误差"上色 |
 * | `miss.png` | GT 可见采样点：绿 = 重建出来了，红 = 没重建出来 |
 * | `plan.png` | 走行图（可走区域按地面高度上色）+ A* 路径 |
 * | `spin/*.png` + `spin.mp4` | 转台。**肉眼验收几何最省事的一招** —— 单张静帧看不出"墙是直的还是扭的"，转起来一眼就露 |
 *
 * 全部是验收产物：`--eval 0` 时整层跳过。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { renderMesh, renderPoints, errorColors, upscale } from '../render.mjs';
import { encodePNG } from '../png.mjs';

/** 让相机看向某点（MC 约定）。 */
export function lookAt(eye, target) {
  const d = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]];
  const L = Math.hypot(...d);
  const fwd = [d[0] / L, d[1] / L, d[2] / L];
  const yaw = Math.atan2(-fwd[0], fwd[2]) * 180 / Math.PI;
  const pitch = -Math.asin(Math.max(-1, Math.min(1, fwd[1]))) * 180 / Math.PI;
  return { pos: eye, yaw, pitch };
}

function png(file, rgb, w, h) {
  fs.writeFileSync(file, encodePNG(rgb, w, h, 'rgb'));
}

/**
 * @param {object} o
 * @param {string} o.out      输出目录
 * @param {object} o.scene
 * @param {object} o.tn       网格
 * @param {object} o.evalRes  `evaluate()` 的结果（可能为 null）
 * @param {object} o.plan     `walkPlan()` 的结果（可能为 null）
 * @param {object} o.midCam   中间视角的相机（前端已经算过，直接复用）
 * @param {object} o.opts
 */
export function shoot({ out, scene, tn, evalRes, plan, midCam, opts }) {
  // 出图用的外部视角：从场景包围盒斜上方看
  const b = scene.gt.bounds();
  const center = [(b.lo[0] + b.hi[0]) / 2, (b.lo[1] + b.hi[1]) / 2, (b.lo[2] + b.hi[2]) / 2];
  const rad = Math.hypot(b.hi[0] - b.lo[0], b.hi[1] - b.lo[1], b.hi[2] - b.lo[2]) / 2;
  const orbitDir = [0.62, 0.55, 0.56];
  const od = Math.hypot(...orbitDir);
  const eye = [center[0] + orbitDir[0] / od * rad * 1.15,
    center[1] + orbitDir[1] / od * rad * 1.15,
    center[2] + orbitDir[2] / od * rad * 1.15];
  const camO = { ...lookAt(eye, center), f: scene.f, cx: scene.cx, cy: scene.cy };
  png(path.join(out, 'orbit.png'), renderMesh(tn, camO, scene.w, scene.h), scene.w, scene.h);

  if (midCam) {
    const fw = Math.round(midCam.cx * 2 + 1), fh = Math.round(midCam.cy * 2 + 1);
    png(path.join(out, 'frame.png'), renderMesh(tn, midCam, fw, fh), fw, fh);
  }

  const errs = new Float32Array(tn.nv);
  for (let i = 0; i < tn.nv; i++) {
    errs[i] = scene.gt.distance(tn.pos[i * 3], tn.pos[i * 3 + 1], tn.pos[i * 3 + 2]).d;
  }
  png(path.join(out, 'err.png'),
    renderMesh(tn, camO, scene.w, scene.h, { vertexColor: errorColors(errs, 0.05), sky: false }),
    scene.w, scene.h);

  if (plan) {
    // 走行图通常扁平，等比放大到看得清的尺寸
    const scale = Math.max(1, Math.floor(900 / Math.max(plan.img.w, plan.img.h)));
    const up = upscale(plan.img.rgb, plan.img.w, plan.img.h, scale);
    png(path.join(out, 'plan.png'), up.rgb, up.w, up.h);
  }

  // 覆盖率诊断：GT 可见采样点，绿=重建出来了，红=没重建出来
  if (evalRes) {
    const { samples, visInfo } = evalRes;
    const vis = visInfo.vis;
    const list = [];
    const cols = [];
    for (let i = 0; i < samples.n; i++) {
      if (!vis[i]) continue;
      const s = evalRes.tsdf.sdfWorld(samples.pos[i * 3], samples.pos[i * 3 + 1], samples.pos[i * 3 + 2]);
      const ok = !Number.isNaN(s) && Math.abs(s) < 0.05;
      list.push(samples.pos[i * 3], samples.pos[i * 3 + 1], samples.pos[i * 3 + 2]);
      cols.push(ok ? 70 : 255, ok ? 220 : 40, ok ? 90 : 40);
    }
    png(path.join(out, 'miss.png'),
      renderPoints(Float32Array.from(list), Uint8Array.from(cols), camO, scene.w, scene.h, { size: 1 }),
      scene.w, scene.h);
  }

  // 转台：绕场景一圈出图 + 拼 mp4
  if (opts.spin) {
    const n = opts.spin === true ? 48 : Number(opts.spin);
    const sdir = path.join(out, 'spin');
    fs.mkdirSync(sdir, { recursive: true });
    const r = rad * 1.05;
    for (let i = 0; i < n; i++) {
      const a = (2 * Math.PI * i) / n;
      const e = [center[0] + Math.cos(a) * r, center[1] + rad * 0.52, center[2] + Math.sin(a) * r];
      const cam = { ...lookAt(e, center), f: scene.f, cx: scene.cx, cy: scene.cy };
      fs.writeFileSync(path.join(sdir, `${String(i).padStart(3, '0')}.png`),
        encodePNG(renderMesh(tn, cam, scene.w, scene.h), scene.w, scene.h, 'rgb'));
    }
    const mp4 = path.join(out, 'spin.mp4');
    const ff = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', '24',
      '-i', path.join(sdir, '%03d.png'), '-vf', 'scale=640:360',
      '-pix_fmt', 'yuv420p', '-crf', '20', mp4], { encoding: 'utf8' });
    console.log(ff.status === 0 ? `  转台 ${n} 帧 → ${mp4}` : `  ! ffmpeg 失败：${ff.stderr?.slice(0, 200)}`);
  }
}
