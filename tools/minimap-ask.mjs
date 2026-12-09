#!/usr/bin/env node
/**
 * minimap-ask.mjs — **先证明"这张图会被读"，再谈接动作**（交接 §5.1）。
 *
 * ```
 * node tools/minimap-ask.mjs --map runs/minimap/mcroom5/walkmap.json --pose 2.45,0.10,90
 * ```
 *
 * 只给模型**一张小地图**（不给主画面），问四个问题：
 *   1. 我现在在哪一格？朝哪？
 *   2. 我左前方 2 米有没有障碍？
 *   3. 这张图里（能站的）最高的地方在哪一块？
 *   4. 哪一块是没数据的区域？
 *
 * **四个都答对才算这张图合格；答错了改图，不是改提示词。**
 * 这是从判据那边学来的纪律：判据必须会翻，图必须会被读，否则都是自我安慰。
 *
 * ## 为什么这个文件不在 `packages/visual/` 里
 *
 * 它要调 `packages/core/brain`（模型客户端）。边界门规定**视觉内核不许依赖通用栈**
 * （`test/boundaries.test.mjs` 第一条），所以"问模型"这件事必须住在上面一层。
 * 图怎么画归 vision，问谁归这里。
 *
 * ## 真值怎么来（不靠人眼判）
 *
 * 四个答案全部从**同一张走行图**算出来（`truthFor()`），所以"模型答错"和
 * "图没画对"能分开：真值来自数据，不来自渲染结果。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createChatClient } from '../packages/core/brain/client.js';
import { encodePNG } from '../packages/visual/png.mjs';
import {
  renderMinimap, makeView, describeMinimap, compassOf, cellLabel, standCellFor, MINIMAP_DEFAULTS,
} from '../packages/plan/minimap.mjs';
import { loadWalkmap } from '../packages/plan/minimap.mjs';

function arg(name, def) {
  const a = process.argv;
  const i = a.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = a[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}
const num = (n, d) => { const v = arg(n, null); return v === null ? d : Number(v); };

const mapPath = arg('map', null);
if (!mapPath || mapPath === true) {
  console.error('用法：--map <walkmap.json> --pose x,z,yaw [--out dir] [--fov 66] [--range 5] [--keep]');
  process.exit(2);
}
const wm = loadWalkmap(JSON.parse(fs.readFileSync(String(mapPath), 'utf8')));
const pv = String(arg('pose', '') || '').split(',').map(Number);
if (!Number.isFinite(pv[0]) || !Number.isFinite(pv[1])) {
  console.error('必须给 --pose x,z[,yaw]（问的就是"我在哪、朝哪"，位姿不能猜）');
  process.exit(2);
}
const pose = { x: pv[0], z: pv[1], yaw: Number.isFinite(pv[2]) ? pv[2] : 0 };
const fovDeg = num('fov', MINIMAP_DEFAULTS.fovDeg);
const rangeM = num('range', MINIMAP_DEFAULTS.rangeM);

// 脚下地面高度（地图上会写出来，模型答"多高"时也能对上）
{
  const col = Math.round((pose.x - wm.x0) / wm.cell), row = Math.round((pose.z - wm.z0) / wm.cell);
  const i = row * wm.nx + col;
  if (col >= 0 && row >= 0 && col < wm.nx && row < wm.nz && wm.walk[i]) pose.y = wm.floor[i];
}

const view = makeView(wm, {});
const shot = renderMinimap(wm, { pose, view, fovDeg, rangeM });
const outDir = String(arg('out', path.join('runs', 'minimap', 'ask')));
fs.mkdirSync(outDir, { recursive: true });
const png = path.join(outDir, 'ask.png');
fs.writeFileSync(png, encodePNG(shot.rgb, shot.w, shot.h, 'rgb'));

// ─────────────────────────────────────────────────────── 真值（从数据算，不从画面读）
const truth = truthFor(wm, view, pose, { fovDeg, rangeM });
console.log(`图 ${png}（${shot.w}×${shot.h}）`);
console.log(`真值：${JSON.stringify(truth)}`);

// ─────────────────────────────────────────────────────── 问模型
/**
 * 🔴 提示词里**不许出现位姿/标号**（那就等于把答案给它了）。
 * 图例用 `describeMinimap(view, {})` —— 传空对象，它就只说"图例怎么读"，不说"你在哪"。
 */
const legend = describeMinimap(view, {});
const system = `你在执行"读地图测试"。你会收到一张俯视小地图，**没有主画面**。
图的画法（这些是真的，不是提示）：
${legend}

请只依据图回答 5 个问题，输出**一行 JSON**，不要解释、不要 Markdown：
{"q1":{"label":"A1","dir":"南"},"q2":"有","q3":"A1","q4":"A1","q5":"有"}
- q1.label：我（品红箭头）在哪个标号块；q1.dir：我朝哪个方位（东/南/西/北/东南/东北/西南/西北 之一）
- q2：我**正前方**（视野锥中线）2 米处有没有障碍（墙/深灰/斜纹都算"有"）→ "有" 或 "没有"
- q3：能站的地方里**最高**的那一块的标号
- q4：**没数据**（斜纹）最多的一块标号
- q5：我**左前方**（锥子左边那条边那一侧）2 米处有没有障碍 → "有" 或 "没有"`;

const client = createChatClient({ timeoutMs: Number(arg('timeout', 45000)) });
if (!client.hasKey) {
  console.error('没有 api key（见 packages/core/brain/key.js 的顺序）');
  process.exit(1);
}
const dataUrl = `data:image/png;base64,${Buffer.from(fs.readFileSync(png)).toString('base64')}`;
const messages = [
  { role: 'system', content: system },
  {
    role: 'user',
    content: [
      { type: 'text', text: '这是小地图。按格式回答 4 个问题。' },
      { type: 'image_url', image_url: { url: dataUrl } },
    ],
  },
];
const t0 = Date.now();
const res = await client.chat(messages, { maxTokens: 260, timeoutMs: Number(arg('timeout', 45000)) });
if (!res.ok) {
  console.error(`问模型失败：${res.error}`);
  process.exit(1);
}
console.log(`\n模型（${res.elapsedMs} ms，${res.usage?.total_tokens ?? '?'} token）：\n${res.text.trim()}`);

// ─────────────────────────────────────────────────────── 判分
const ans = parseJson(res.text);
if (!ans) {
  console.error('\n❌ 输出不是 JSON，判 0 分（这也是"图没被读"的一种）');
  process.exit(1);
}
const grade = gradeOf(ans, truth);
console.log('\n判分：');
for (const g of grade.items) {
  const tag = g.skip ? '⏭' : g.ok ? '✅' : '❌';
  console.log(`  ${tag} ${g.name}：答 ${JSON.stringify(g.got)} / 对 ${JSON.stringify(g.want)}${g.skip ? ` —— ${g.skip}` : ''}`);
}
const judged = grade.items.filter((g) => !g.skip);
const wrong = judged.filter((g) => !g.ok);
const okAll = wrong.length === 0;
console.log(`\n${okAll
  ? `✅ 判了 ${judged.length} 题全对（跳过 ${grade.items.length - judged.length} 题）—— 这张图合格`
  : `❌ ${wrong.length}/${judged.length} 答错 —— **改图，不是改提示词**`}`);

const report = {
  map: mapPath, pose, fovDeg, rangeM, png,
  truth, answer: ans, grade: grade.items, pass: okAll,
  elapsedMs: res.elapsedMs, tokens: res.usage ?? null,
};
fs.writeFileSync(path.join(outDir, 'ask.json'), JSON.stringify(report, null, 1));
if (!arg('keep', false)) { /* 图留着，人要看；--keep 只是显式声明，不删任何东西 */ }
process.exit(okAll ? 0 : 1);

// ─────────────────────────────────────────────────────── 实现
function truthFor(wm, view, pose, o) {
  const label = view.labelAt(pose.x, pose.z);
  const dir = compassOf(pose.yaw).replace(/（.*$/, '');

  /** 沿某个 yaw 走 d 米到哪儿、那格能不能站 */
  const probe = (yawDeg, d) => {
    const a = (yawDeg * Math.PI) / 180;
    const x = pose.x - Math.sin(a) * d, z = pose.z + Math.cos(a) * d;
    const i = cellIndex(wm, x, z);
    return { x, z, blocked: i < 0 || !wm.walk[i], i };
  };
  // 正前方 2 m（对标量），左前方 2 m（yaw − 45°，因为 dir(yaw)=(−sin,cos)、左转 = yaw − 90）
  const fwd = probe(pose.yaw, 2.0);
  const lf = probe(pose.yaw - 45, 2.0);
  const px = lf.x, pz = lf.z;
  const blocked = lf.blocked;

  // 最高的可走块（按块内最高地面取中位，避免单格噪声）
  const best = new Map();
  for (let row = 0; row < wm.nz; row++) {
    for (let col = 0; col < wm.nx; col++) {
      const i = row * wm.nx + col;
      if (!wm.walk[i]) continue;
      const f = wm.floor[i];
      if (!(f === f)) continue;
      const k = cellLabel(col, row, view.labelStep);
      const cur = best.get(k);
      if (!cur || f > cur.top) best.set(k, { top: f, n: (cur?.n ?? 0) + 1 });
      else cur.n++;
    }
  }
  let highest = null;
  for (const [k, v] of best) if (!highest || v.top > highest.top) highest = { label: k, top: v.top };

  // 没数据最多的块
  const noData = new Map();
  for (let row = 0; row < wm.nz; row++) {
    for (let col = 0; col < wm.nx; col++) {
      const i = row * wm.nx + col;
      const f = wm.floor[i];
      if (f === f) continue;
      const k = cellLabel(col, row, view.labelStep);
      noData.set(k, (noData.get(k) ?? 0) + 1);
    }
  }
  let most = null;
  for (const [k, n] of noData) if (!most || n > most.n) most = { label: k, n };

  /**
   * 🔴 这道题必须**自己会翻**：样本点离"能走/不能走"的分界太近时，
   *    "有障碍/没障碍"取决于 5 cm 的差 —— 那不是模型读不懂图，是题出得坏。
   *    所以算出"离最近不可走格有多远"，< 1.2 m 就标 ambiguous，判分时跳过（模型的距离读数精度大约半个身位）。
   */
  /**
   * 🔴 扫描半径原来写的 12 格 = 1.2 m，结果 1.4 m 外的南墙被算成"完全开阔"（Infinity），
   *    于是这道"题不成立"的样本被当成"模型答错"。半径必须大于判歧义的阈值。
   */
  const clear = nearestBlocked(wm, px, pz);

  // 高度分了几档：全都一档的时候"哪块最高"是伪命题（数据太平），这题不该判
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < wm.nx * wm.nz; i++) {
    if (!wm.walk[i]) continue;
    const f = wm.floor[i];
    if (!(f === f)) continue;
    if (f < lo) lo = f; if (f > hi) hi = f;
  }
  const spread = hi - lo;

  /**
   * 离标号块的边界有多远。贴着边界时"我在 D3 还是 E3"是个 50/50 的题
   * —— 那也不是模型读不懂，是题不成立（块本身 2.3 m 宽，标记压在线上）。
   */
  const bc = (pose.x - wm.x0) / wm.cell, br = (pose.z - wm.z0) / wm.cell;
  const mCol = bc - Math.floor(bc / view.labelStep) * view.labelStep;
  const mRow = br - Math.floor(br / view.labelStep) * view.labelStep;
  const edgeCells = Math.min(mCol, view.labelStep - mCol, mRow, view.labelStep - mRow);

  return {
    label, dir,
    labelMarginM: +(edgeCells * wm.cell).toFixed(2),
    ahead: blocked ? '有' : '没有',
    aheadAt: [+px.toFixed(2), +pz.toFixed(2)],
    aheadClearM: +clear.toFixed(2),
    forward: fwd.blocked ? '有' : '没有',
    forwardClearM: +(nearestBlocked(wm, fwd.x, fwd.z) * wm.cell).toFixed(2),
    highest: highest?.label ?? null,
    highestTop: highest ? +highest.top.toFixed(2) : null,
    heightSpreadM: +spread.toFixed(2),
    noData: most?.label ?? null,
    note: `左前方 2m = (${px.toFixed(2)}, ${pz.toFixed(2)})，那格 walk=${blocked ? 0 : 1}，离边界 ${clear.toFixed(2)} m`,
  };
}

/** 离最近"不可走格"多少**格**（含出界）；扫到 3 m 为止。 */
function nearestBlocked(wm, x, z, scanR = 30) {
  const c0 = Math.round((x - wm.x0) / wm.cell), r0 = Math.round((z - wm.z0) / wm.cell);
  for (let r = 1; r <= scanR; r++) {
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.abs(dx) !== r && Math.abs(dz) !== r) continue;
        const c = c0 + dx, rr = r0 + dz;
        if (c < 0 || rr < 0 || c >= wm.nx || rr >= wm.nz) return r;
        if (!wm.walk[rr * wm.nx + c]) return Math.hypot(dx, dz);
      }
    }
  }
  return scanR;
}

function cellIndex(wm, x, z) {
  const col = Math.round((x - wm.x0) / wm.cell), row = Math.round((z - wm.z0) / wm.cell);
  if (col < 0 || row < 0 || col >= wm.nx || row >= wm.nz) return -1;
  return row * wm.nx + col;
}

function parseJson(text) {
  const s = String(text).trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const i = s.indexOf('{'), j = s.lastIndexOf('}');
  if (i < 0 || j < 0) return null;
  try { return JSON.parse(s.slice(i, j + 1)); } catch { return null; }
}

function norm(v) { return String(v ?? '').trim().toUpperCase().replace(/\s+/g, ''); }
function sameBlock(a, b) { return Boolean(a && b && norm(a) === norm(b)); }

function gradeOf(ans, truth) {
  const q1 = ans.q1 ?? {};
  /**
   * 🔴 方位必须**八向精确**比。第一版用 `includes(truth.dir[0])`：
   *    真值"西南"、模型答"西北"也算对（都含"西"）—— 那就是一条永远会绿的假判据。
   *    （这是"判据必须会翻"的第四次踩坑，前三次见 memory。）
   */
  const DIRS8 = ['东', '东南', '南', '西南', '西', '西北', '北', '东北'];
  const dirOk = String(q1.dir ?? '').trim() === truth.dir;
  /** `skip` = 这道题在当前数据下**本来就没有唯一答案**，不算模型错 */
  const items = [
    {
      name: 'q1 我在哪一块', got: q1.label, want: truth.label, ok: sameBlock(q1.label, truth.label),
      skip: truth.labelMarginM < 0.6 ? `标记压在标号块边界上（离边 ${truth.labelMarginM} m，跳过）` : null,
    },
    { name: 'q1 朝哪个方位', got: q1.dir, want: truth.dir, ok: dirOk },
    {
      name: 'q2 正前方有障碍吗', got: ans.q2, want: truth.forward,
      ok: String(ans.q2 ?? '').trim() === truth.forward,
      skip: truth.forwardClearM < 1.0 ? `样本离边界只有 ${truth.forwardClearM} m（题不成立，跳过）` : null,
    },
    {
      name: 'q3 最高的一块', got: ans.q3, want: truth.highest,
      ok: sameBlock(ans.q3, truth.highest),
      skip: truth.heightSpreadM < 0.5 ? `整张图高度只差 ${truth.heightSpreadM} m（太平，跳过）` : null,
    },
    { name: 'q4 没数据最多的一块', got: ans.q4, want: truth.noData, ok: sameBlock(ans.q4, truth.noData) },
    {
      name: 'q5 左前方有障碍吗', got: ans.q5, want: truth.ahead,
      ok: String(ans.q5 ?? '').trim() === truth.ahead,
      /**
       * 🔴 斜向样本的容忍比正前方**大一倍**（1.6 m vs 1.0 m）。
       *    原因不是放水，是误差合成：斜前方 2 m = 距离 × 角度两件事，
       *    角度差 10° 就把落点挪了 0.35 m，再叠上距离读数误差。
       *    1.4 m 内有墙的时候，人看着也说不准"2 米处有没有"。
       */
      skip: truth.aheadClearM < 1.6 ? `样本离边界只有 ${truth.aheadClearM} m（斜向读数误差叠加，跳过）` : null,
    },
  ];
  return { items };
}
