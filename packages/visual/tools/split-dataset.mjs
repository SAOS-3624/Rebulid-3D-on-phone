#!/usr/bin/env node
/**
 * split-dataset.mjs — 按**场景**切训练/验证集，防止背景泄漏。
 *
 * 为什么要按场景切：同一场景里相邻两帧几乎一样（相机只挪了几度），
 * 随机切会让验证集里全是"训练时见过的那块地砖"，指标虚高。
 *
 *   node tools/split-dataset.mjs space3d/datasets/mobs-v1 --val-scenes 1
 *
 * 产出：`train.txt` / `val.txt`（绝对路径列表）+ 改写 `data.yaml` 的 train/val。
 */
import path from 'node:path';
import process from 'node:process';
import { readdirSync, writeFileSync, readFileSync } from 'node:fs';

const dir = path.resolve(process.argv[2] ?? 'space3d/datasets/mobs-v1');
const valScenes = Number(process.argv[4] ?? 1);
const imagesDir = path.join(dir, 'images');
const labelsDir = path.join(dir, 'labels');

const imgs = readdirSync(imagesDir).filter((n) => /\.(png|jpg|jpeg)$/i.test(n));
const sceneOf = (n) => (n.match(/^s(\d+)/) ?? [, '0'])[1];
const scenes = [...new Set(imgs.map(sceneOf))].sort((a, b) => Number(a) - Number(b));
const holdout = new Set(scenes.slice(-Math.max(1, valScenes)));

const train = [];
const val = [];
for (const n of imgs) {
  const p = path.join(imagesDir, n).replace(/\\/g, '/');
  (holdout.has(sceneOf(n)) ? val : train).push(p);
}

writeFileSync(path.join(dir, 'train.txt'), `${train.join('\n')}\n`);
writeFileSync(path.join(dir, 'val.txt'), `${val.join('\n')}\n`);

// 改写 data.yaml 的 train/val（保留 names）
const yp = path.join(dir, 'data.yaml');
if (readFileSync) {
  let y = readFileSync(yp, 'utf8');
  y = y.replace(/^train:.*$/m, 'train: train.txt').replace(/^val:.*$/m, 'val: val.txt');
  writeFileSync(yp, y);
}

// 顺带统计：标签数、空标签（背景图）数、每类目标数
let nLab = 0;
let nEmpty = 0;
const perCls = new Map();
for (const n of imgs) {
  const t = path.join(labelsDir, `${n.replace(/\.(png|jpg|jpeg)$/i, '')}.txt`);
  try {
    const s = readFileSync(t, 'utf8').trim();
    if (!s) { nEmpty += 1; continue; }
    for (const line of s.split('\n')) {
      nLab += 1;
      const c = line.split(' ')[0];
      perCls.set(c, (perCls.get(c) ?? 0) + 1);
    }
  } catch { nEmpty += 1; }
}

console.log(`图片 ${imgs.length}（train ${train.length} / val ${val.length}，留出场景 ${[...holdout].join(',')}）`);
console.log(`标签 ${nLab}  空标签 ${nEmpty}  类别覆盖 ${perCls.size}`);
const top = [...perCls.entries()].sort((a, b) => b[1] - a[1]);
console.log(`最多的 5 类：${top.slice(0, 5).map(([k, v]) => `${k}=${v}`).join(' ')}`);
console.log(`最少的 5 类：${top.slice(-5).map(([k, v]) => `${k}=${v}`).join(' ')}`);
const thin = top.filter(([, v]) => v < 20).length;
if (thin) console.log(`⚠ 有 ${thin} 类样本 < 20（训出来会很弱，建议补采）`);
