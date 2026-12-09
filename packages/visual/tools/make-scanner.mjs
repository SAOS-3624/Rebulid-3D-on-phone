#!/usr/bin/env node
/**
 * make-scanner.mjs — 把三个地图打进一个「可以走进去扫」的单文件 HTML。
 *
 *   node tools/make-scanner.mjs
 *
 * 和 make-viewer.mjs 的区别：那个是**回放**（数据是提前算好的），这个是**现场算**——
 * 浏览器里头跑一遍完整的 TSDF 融合 + Surface Nets，深度图由 CPU 光线求交实时生成。
 * 所以它是"像游戏一样走进去，地图跟着长出来"。
 *
 * 输出：space3d/out/scanner.html
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(HERE, '..', 'data');
const OUT = path.resolve(HERE, '..', 'out');

/** 出生点：站在空地上、朝向最能看出层次的方向 */
const SPAWN = {
  room: { pos: [4.0, 1.62, 1.0], yaw: 0 },
  street: { pos: [2.0, 1.62, 0.0], yaw: 0 },
  changing: { pos: [1.6, 1.62, 1.2], yaw: 0 },
};

// changing 场景的两个方块是"可拆可放"的主角，world.json 里只有最后一个视角的状态，
// 这里手动补上，让用户进去就能拆
const CHANGE_EXTRA = [
  [0.2, 0, 3.0, 1.2, 1.0, 4.0, "oak_planks"],
  [2.0, 0, 8.0, 3.0, 1.0, 9.0, "brick"],
];

const NAMES = { room: "房间 + 走廊", street: "街道", changing: "可变走廊" };

/** 演示巡航路点（auto=1 时按它走）：尽量覆盖原文那条采集轨迹 */
const AUTO = {
  room: [[4, 1], [4, 3], [4, 5.2], [3.7, 7.4], [3.7, 9.2], [3.7, 7.4], [4, 4], [4, 1.2]],
  street: [[2, 0], [2, 8], [2, 18], [2, 26], [2, 18], [2, 6], [2, -1]],
  changing: [[1.6, 1.2], [1.6, 6], [1.6, 12], [1.6, 6], [1.6, 1.5]],
};

const worlds = {};
for (const key of ["room", "street", "changing"]) {
  const boxes = JSON.parse(fs.readFileSync(path.join(DATA, key, "world.json"), "utf8"));
  let list = boxes.map((b) => [...b.c, b.t]);
  if (key === "changing") list = list.concat(CHANGE_EXTRA);
  const sp = SPAWN[key] || { pos: [0, 1.62, 0], yaw: 0 };
  worlds[key] = {
    name: NAMES[key] || key,
    boxes: list,
    spawn: sp.pos,
    spawnYaw: sp.yaw,
    auto: AUTO[key] || null,
  };
  console.log(`  ${key.padEnd(9)} ${list.length} 个方块  出生点 ${sp.pos.join(", ")}`);
}

const tpl = fs.readFileSync(path.join(HERE, "scanner-template.html"), "utf8");
const html = tpl.replace("/*__WORLDS__*/", JSON.stringify(worlds));
const file = path.join(OUT, "scanner.html");
fs.writeFileSync(file, html);
console.log(`\n${file}  ${(html.length / 1024).toFixed(0)} KB`);
