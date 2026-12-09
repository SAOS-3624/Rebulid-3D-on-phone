/**
 * field_truth.mjs — 野外复测：把雷达的八个方向和 **RCON 射线真值** 对一遍。
 *
 * 场地校准（`docs/纯视觉空间感-管线.md` §2.1）用的是"人造四面墙"，距离是设计出来的。
 * 野外没有这个便宜：只能**自己射线**——沿着每个方向以 0.5 格为步长往前戳，
 * 问服务器那个方块是不是"又实心又不可替换"。
 *
 * ```
 * execute unless block <x y z> air unless block <x y z> #minecraft:replaceable run <哨兵>
 * ```
 *
 * 两个 `unless` 一起用：跳过空气，也跳过草/花/雪片这类"看着有、其实踩得过去"的东西。
 * 高度取三层（眼高 ±0.6），因为雷达的管道是半径 0.9 的**立体**管子 ——
 * 只戳眼高那一层会漏掉一格矮的墙。
 *
 * 前置：serve 在 :8931、eye 在 :8933、AI 在游戏里。
 *
 *   node tools/proto/field_truth.mjs            # 在当前站位扫一次并对真值
 *   node tools/proto/field_truth.mjs --n 3      # 连做三次
 *   node tools/proto/field_truth.mjs --ray      # 用细射线当真值（对照用）
 */
import process from 'node:process';

const SERVE = process.env.DSH_SERVE_URL || 'http://127.0.0.1:8931';
const EYE = process.env.DSH_EYE_URL || 'http://127.0.0.1:8933';
const DIR_NAMES = ['前', '前右', '右', '右后', '后', '左后', '左', '前左'];
const R_MAX = 16;
const STEP = 0.5;
const EYE_H = 1.62;
/**
 * 管半径。**必须和雷达的 `perp` 同口径**（`RADAR_DEFAULTS.perp = 0.9`）。
 *
 * 第一版用的是"眼高 ±0.6 三点射线"，结果在密林里全线报错（差 3~13 格）——
 * 射线从树缝里穿过去了，而雷达的管子（半径 0.9）把树干和树叶都收进来了。
 * **看图之后才明白：错的是尺子，不是雷达。** 这就是坑 7「真值必须同口径」的代价。
 */
const TUBE = 0.6;
const HEIGHTS = [-0.5, 0, 0.5];

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? Number(argv[i + 1]) : def;
};
const ROUNDS = opt('n', 1);
const RAY = argv.includes('--ray');

/** 只往本地打，别让系统代理把 127.0.0.1 拦了（这台机器上 http_proxy 常年挂着）。 */
const local = (u, init) => fetch(u, { ...init, signal: AbortSignal.timeout(30000) })
  .catch((e) => { throw new Error(`${u} 连不上：${e?.message ?? e}`); });

const rcon = async (cmd) => {
  const r = await local(`${EYE}/cmd`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd }),
  });
  const o = await r.json();
  return o?.reply ?? '';
};

const pose = async () => {
  const r = await local(`${EYE}/probe`);
  const o = await r.json();
  if (!o?.online) throw new Error('AI 不在线');
  return o;
};

const play = async (body) => {
  const r = await local(`${SERVE}/play`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json();
};

/** `【周边】前 4.5 · 前右 -- · 右 ? …` → `[4.5, Infinity, null, ...]`（null = 没看过）。 */
function parseRadar(text) {
  const line = (text ?? '').split('\n').find((l) => l.includes('【周边】')) ?? '';
  const out = new Array(8).fill(null);
  for (const part of line.replace('【周边】', '').split('·')) {
    const m = /^\s*(\S+)\s+(--|\?|[\d.]+)\s*$/.exec(part);
    if (!m) continue;
    const i = DIR_NAMES.indexOf(m[1]);
    if (i < 0) continue;
    out[i] = m[2] === '?' ? null : (m[2] === '--' ? Infinity : Number(m[2]));
  }
  return out;
}

/** 一个位置是不是"实心且不可替换"（= 会挡路、也能被看出深度）。 */
async function solid(x, y, z) {
  const out = await rcon(
    `execute unless block ${x} ${y} ${z} minecraft:air `
    + `unless block ${x} ${y} ${z} #minecraft:replaceable run data get entity ai Air`,
  );
  return /entity data/.test(out);
}

/**
 * 八个方向的真值。
 *
 * 默认按**管子**算：沿方向每 0.5 格，在半径 `TUBE` 的横截面上取 9 个点
 * （横 ×3、高 ×3），任意一个是实心就停 —— 复刻雷达的查询口径。
 * `--ray` 换成老的细射线（只戳正中三点），用来对照"人眼会怎么说"。
 *
 * @returns {Promise<number[]>} 单位格；`Infinity` = 16 格内没有实心方块
 */
async function truthAt(p, tube = true) {
  const y = (p.yaw * Math.PI) / 180;
  const fx = -Math.sin(y), fz = Math.cos(y);
  const rx = -Math.cos(y), rz = -Math.sin(y);
  const eye = p.y + EYE_H;
  const lat = tube ? [-TUBE, 0, TUBE] : [0];
  const out = [];

  for (let i = 0; i < 8; i++) {
    const a = (i * 45 * Math.PI) / 180;
    const dx = fx * Math.cos(a) + rx * Math.sin(a);
    const dz = fz * Math.cos(a) + rz * Math.sin(a);
    // 水平垂直方向（管子截面的横轴）
    const px = -dz, pz = dx;
    let hit = Infinity;
    for (let t = 1; t <= R_MAX && hit === Infinity; t += STEP) {
      for (const s of lat) {
        const bx = Math.floor(p.x + dx * t + px * s);
        const bz = Math.floor(p.z + dz * t + pz * s);
        for (const dy of HEIGHTS) {
          if (await solid(bx, Math.floor(eye + dy), bz)) { hit = t; break; }
        }
        if (hit !== Infinity) break;
      }
    }
    out.push(hit);
  }
  return out;
}

const fmt = (v) => (v === null ? '?' : (v === Infinity ? '--' : v.toFixed(1)));

async function main() {
  let allErr = [];
  for (let round = 0; round < ROUNDS; round++) {
    const t0 = Date.now();
    const res = await play({ action: 'scan' });
    const ms = Date.now() - t0;
    if (res.reason !== 'action_done') {
      console.log(`✗ scan 失败：${res.reason} —— ${(res.text ?? '').trim()}`);
      return;
    }
    const got = parseRadar(res.text);
    const detail = (res.text ?? '').split('\n')[0].replace('这是现在的画面。', '');
    const p = await pose();
    const tru = await truthAt(p, !RAY);

    const rows = [];
    let worst = 0;
    for (let i = 0; i < 8; i++) {
      const g = got[i];
      const t = tru[i];
      let err = null;
      if (g !== null && g !== Infinity && t !== Infinity) {
        err = Math.abs(g - t);
        allErr.push(err);
        worst = Math.max(worst, err);
      }
      rows.push(`${DIR_NAMES[i]} ${fmt(g)}/${fmt(t)}${err === null ? '' : ` Δ${err.toFixed(1)}`}`);
    }
    console.log(`\n[${round + 1}/${ROUNDS}] ${detail}  ${ms} ms`);
    console.log(`  位置 (${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)}) yaw ${p.yaw.toFixed(0)}`);
    console.log(`  ${rows.join(' · ')}`);
    if (worst > 0.5) console.log('  ⚠️ 有一路差 >0.5 格');
  }

  if (allErr.length) {
    allErr.sort((a, b) => a - b);
    const med = allErr[allErr.length >> 1];
    const p90 = allErr[Math.floor(allErr.length * 0.9)];
    console.log(`\n合计 ${allErr.length} 路可比：中位 ${med.toFixed(2)} 格  P90 ${p90.toFixed(2)}`
      + `  >1格 ${allErr.filter((e) => e > 1).length} 路`);
  }
}

main().catch((e) => {
  console.error(`跑不动：${e?.message ?? e}`);
  process.exit(1);
});
