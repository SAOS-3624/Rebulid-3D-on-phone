/**
 * mc/anvil.mjs — 直接读 MC 的 region（Anvil）文件，拿到**逐方块**的真相。
 *
 * ## 为什么不再用 `/data get block` 逐列取
 *
 * 交接里给的两条路：`/data get block` 逐列取（跑起来就行），或解 region（干净但要写
 * Anvil 解析）。逐列取的账：64×64 的地形 = 4096 列 × 每列 3~8 个方块 = **2 万条 RCON
 * 往返**，每条 10~30 ms ⇒ 5~10 分钟，而且**必须开着服**、必须 op、还会刷日志。
 * 解 region：一次读 4 个文件，**3 秒**，离线、可重放、和运行时完全解耦。
 *
 * 顺手解决了另一件事：真值不再依赖"游戏当时在跑"，`data/` 里的数据集可以长期复现。
 *
 * ## 只做我们真需要的那一小块（不是通用库）
 *
 * - NBT：只解 `TAG_Compound / List / LongArray / Int / Byte / String` 这几个，
 *   够读 `sections[].block_states`。遇到不认识的类型**直接抛**，不静默跳过
 *   （静默跳过 = 读出一半的方块 = 真值缺一块，比直接失败难查得多）。
 * - 位打包：1.16+ 的"不跨 long 边界"和更早的"连续比特流"两种都实现了，
 *   按 `DataVersion` 选。**1.21 走前者**。
 * - 方块名：只判断"这个格子算不算一个表面"，不建材质表（渲染用不到）。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// ───────────────────────────────────────────────────────────── NBT

const T = {
  END: 0, BYTE: 1, SHORT: 2, INT: 3, LONG: 4, FLOAT: 5, DOUBLE: 6,
  BYTE_ARRAY: 7, STRING: 8, LIST: 9, COMPOUND: 10, INT_ARRAY: 11, LONG_ARRAY: 12,
};

class Reader {
  constructor(buf) { this.b = buf; this.p = 0; }
  u8() { return this.b[this.p++]; }
  i8() { const v = this.b.readInt8(this.p); this.p += 1; return v; }
  i16() { const v = this.b.readInt16BE(this.p); this.p += 2; return v; }
  u16() { const v = this.b.readUInt16BE(this.p); this.p += 2; return v; }
  i32() { const v = this.b.readInt32BE(this.p); this.p += 4; return v; }
  i64() { const v = this.b.readBigInt64BE(this.p); this.p += 8; return v; }
  f64() { const v = this.b.readDoubleBE(this.p); this.p += 8; return v; }
  f32() { const v = this.b.readFloatBE(this.p); this.p += 4; return v; }
  str() { const n = this.u16(); const s = this.b.toString('utf8', this.p, this.p + n); this.p += n; return s; }
}

function readPayload(r, type) {
  switch (type) {
    case T.BYTE: return r.i8();
    case T.SHORT: return r.i16();
    case T.INT: return r.i32();
    case T.LONG: return r.i64();
    case T.FLOAT: return r.f32();
    case T.DOUBLE: return r.f64();
    case T.STRING: return r.str();
    case T.BYTE_ARRAY: { const n = r.i32(); const v = r.b.subarray(r.p, r.p + n); r.p += n; return v; }
    case T.INT_ARRAY: { const n = r.i32(); const a = new Int32Array(n); for (let i = 0; i < n; i++) a[i] = r.i32(); return a; }
    case T.LONG_ARRAY: { const n = r.i32(); const a = new BigInt64Array(n); for (let i = 0; i < n; i++) a[i] = r.i64(); return a; }
    case T.LIST: {
      const et = r.u8(); const n = r.i32();
      const a = [];
      for (let i = 0; i < n; i++) a.push(readPayload(r, et));
      return a;
    }
    case T.COMPOUND: {
      const o = {};
      for (;;) {
        const t = r.u8();
        if (t === T.END) break;
        const name = r.str();
        o[name] = readPayload(r, t);
      }
      return o;
    }
    default:
      throw new Error(`NBT：不认识的 tag 类型 ${type}（偏移 ${r.p}）—— 不静默跳过`);
  }
}

/** 解一整段 NBT（根是 compound，带一个名字）。 */
export function parseNBT(buf) {
  const r = new Reader(buf);
  const t = r.u8();
  if (t !== T.COMPOUND) throw new Error(`NBT 根不是 compound（${t}）`);
  r.str();                       // 根名字，通常是空串
  return readPayload(r, T.COMPOUND);
}

// ───────────────────────────────────────────────────────────── region

const SECTOR = 4096;

/**
 * 一个 region 文件里的全部 chunk。
 * @returns {Map<string, object>} key = `"cx,cz"`（chunk 坐标），value = chunk 的 NBT
 */
export function readRegion(file) {
  const buf = fs.readFileSync(file);
  const out = new Map();
  if (buf.length < 2 * SECTOR) return out;
  for (let i = 0; i < 1024; i++) {
    const off = buf.readUIntBE(i * 4, 3);
    const cnt = buf[i * 4 + 3];
    if (!off || !cnt) continue;
    const start = off * SECTOR;
    if (start + 5 > buf.length) continue;
    const len = buf.readUInt32BE(start);
    const comp = buf[start + 4];
    const body = buf.subarray(start + 5, start + 4 + len);
    let raw;
    try {
      if (comp === 1) raw = zlib.gunzipSync(body);
      else if (comp === 2) raw = zlib.inflateSync(body);
      else if (comp === 3) raw = body;
      else if (comp === 4) throw new Error('LZ4 压缩（装了 lz4 mod？）—— 本解析器不支持');
      else throw new Error(`未知压缩类型 ${comp}`);
    } catch (e) {
      // 单个坏 chunk 不该让整片地形报废，但也绝不静默：报出来
      console.warn(`  ! ${path.basename(file)} chunk#${i} 解压失败：${e.message}`);
      continue;
    }
    let nbt;
    try { nbt = parseNBT(raw); } catch (e) {
      console.warn(`  ! ${path.basename(file)} chunk#${i} NBT 解析失败：${e.message}`);
      continue;
    }
    const cx = nbt.xPos ?? (i % 32);
    const cz = nbt.zPos ?? ((i / 32) | 0);
    out.set(`${cx},${cz}`, nbt);
  }
  return out;
}

/**
 * section 里的调色板索引 → 方块名。
 *
 * 🔴 两个版本差异（写错了会整整错位一片区域，而且**看起来仍然像地形**）：
 *  - 1.18+ 字段叫 `block_states`（`palette` + `data`），更早叫 `Palette` + `BlockStates`；
 *  - 1.16+ 的打包**不跨 long 边界**（每 long 塞 floor(64/bits) 个），更早是连续比特流。
 */
export function sectionPalette(sec) {
  const bs = sec.block_states ?? sec;
  const pal = bs.palette ?? bs.Palette;
  if (!pal) return null;
  return pal.map((e) => String(e.Name ?? 'minecraft:air').replace(/^minecraft:/, ''));
}

export function sectionData(sec, bits) {
  const bs = sec.block_states ?? sec;
  const data = bs.data ?? bs.BlockStates;
  return { data, bits };
}

/**
 * 逐方块读出某片区域的**表面方块**（内部方块丢掉 —— 它们不改变并集，只拖慢距离查询）。
 *
 * @param {string} regionDir
 * @param {{x0:number,z0:number,x1:number,z1:number,y0?:number,y1?:number,
 *          keep?:(name:string,x:number,y:number,z:number)=>boolean}} area 闭区间，方块坐标
 * @returns {{blocks:Map<string,string>, stats:object}}
 */
export function loadArea(regionDir, area) {
  const { x0, z0, x1, z1 } = area;
  const y0 = area.y0 ?? -64;
  const y1 = area.y1 ?? 320;
  const keep = area.keep ?? (() => true);

  const cx0 = Math.floor(x0 / 16), cx1 = Math.floor(x1 / 16);
  const cz0 = Math.floor(z0 / 16), cz1 = Math.floor(z1 / 16);

  const grid = new Map();          // "x,y,z" → name（只有表面候选）
  const all = new Set();           // 全部实心格（判"内部"用）
  const stats = { chunks: 0, sections: 0, blocks: 0, ms: 0, missingChunks: [] };
  const t0 = performance.now();

  for (let rx = Math.floor(cx0 / 32); rx <= Math.floor(cx1 / 32); rx++) {
    for (let rz = Math.floor(cz0 / 32); rz <= Math.floor(cz1 / 32); rz++) {
      const f = path.join(regionDir, `r.${rx}.${rz}.mca`);
      if (!fs.existsSync(f)) { stats.missingChunks.push(`r.${rx}.${rz}.mca 不存在`); continue; }
      const chunks = readRegion(f);
      for (let cx = Math.max(cx0, rx * 32); cx <= Math.min(cx1, rx * 32 + 31); cx++) {
        for (let cz = Math.max(cz0, rz * 32); cz <= Math.min(cz1, rz * 32 + 31); cz++) {
          const ch = chunks.get(`${cx},${cz}`);
          if (!ch) { stats.missingChunks.push(`chunk ${cx},${cz} 未生成`); continue; }
          stats.chunks++;
          const dv = ch.DataVersion ?? 0;
          for (const sec of (ch.sections ?? [])) {
            const sy = sec.Y ?? 0;
            const baseY = sy * 16;
            if (baseY + 15 < y0 || baseY > y1) continue;
            const pal = sectionPalette(sec);
            if (!pal || pal.length === 0) continue;
            stats.sections++;
            const bits = Math.max(4, Math.ceil(Math.log2(pal.length)));
            const { data } = sectionData(sec, bits);
            if (!data || data.length === 0) {
              // 只有一种方块（通常是 air 或石头）
              if (pal.length === 1 && pal[0] !== 'air') {
                for (let yy = 0; yy < 16; yy++) for (let zz = 0; zz < 16; zz++) for (let xx = 0; xx < 16; xx++) {
                  const x = cx * 16 + xx, y = baseY + yy, z = cz * 16 + zz;
                  if (x < x0 || x > x1 || z < z0 || z > z1 || y < y0 || y > y1) continue;
                  if (!keep(pal[0], x, y, z)) continue;
                  all.add(`${x},${y},${z}`);
                  grid.set(`${x},${y},${z}`, pal[0]);
                }
              }
              continue;
            }
            const perLong = Math.floor(64 / bits);
            const span = (1 << bits) - 1;
            const crossing = dv > 0 && dv < 2529;
            for (let yy = 0; yy < 16; yy++) {
              const y = baseY + yy;
              if (y < y0 || y > y1) continue;
              for (let zz = 0; zz < 16; zz++) {
                const z = cz * 16 + zz;
                if (z < z0 || z > z1) continue;
                for (let xx = 0; xx < 16; xx++) {
                  const x = cx * 16 + xx;
                  if (x < x0 || x > x1) continue;
                  const idx = (yy * 16 + zz) * 16 + xx;
                  let pi;
                  if (crossing) {
                    // 旧格式：连续比特流，值可以跨 long
                    const bp = idx * bits;
                    const li = (bp / 64) | 0;
                    const sh = bp % 64;
                    const lo = Number(BigInt.asUintN(64, data[li] ?? 0n) >> BigInt(sh));
                    const hi = sh + bits > 64 ? Number(BigInt.asUintN(64, data[li + 1] ?? 0n) << BigInt(64 - sh)) : 0;
                    pi = (lo | hi) & span;
                  } else {
                    const li = (idx / perLong) | 0;
                    const sh = (idx % perLong) * bits;
                    pi = Number((BigInt.asUintN(64, data[li] ?? 0n) >> BigInt(sh)) & BigInt(span));
                  }
                  const name = pal[pi] ?? 'air';
                  if (name === 'air' || name === 'cave_air' || name === 'void_air') continue;
                  if (!keep(name, x, y, z)) continue;
                  all.add(`${x},${y},${z}`);
                  grid.set(`${x},${y},${z}`, name);
                }
              }
            }
          }
        }
      }
    }
  }

  // ── 只留"表面"：六邻居里至少有一个不是实心。内部方块对并集的形状没有贡献。
  const surface = new Map();
  for (const [k, name] of grid) {
    const [x, y, z] = k.split(',').map(Number);
    let inner = true;
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      if (!all.has(`${x + dx},${y + dy},${z + dz}`)) { inner = false; break; }
    }
    if (!inner) surface.set(k, name);
  }
  stats.blocks = grid.size;
  stats.surface = surface.size;
  stats.ms = +(performance.now() - t0).toFixed(0);
  return { blocks: surface, all, stats };
}

/**
 * 方块名 → "这一格算不算一个可视表面"。
 *
 * 判据只关心**几何**（射线会不会被它挡住），不关心材质：
 *  - 空气类 → 不是；
 *  - 一格高的植物/火把/藤蔓这类**不是完整立方体**的 → 不是
 *    （它们只有几个像素宽，DDA 把整格当实体等于给真值凭空造出一面墙）；
 *  - 水/岩浆 → 算（相机确实看到水面；不想要可以 `--water 0`）。
 */
const NOT_SURFACE = new Set([
  'air', 'cave_air', 'void_air',
  'short_grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush', 'bush',
  'dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet', 'red_tulip',
  'orange_tulip', 'white_tulip', 'pink_tulip', 'oxeye_daisy', 'cornflower',
  'lily_of_the_valley', 'wither_rose', 'sunflower', 'lilac', 'rose_bush', 'peony',
  'torch', 'wall_torch', 'soul_torch', 'soul_wall_torch', 'redstone_torch',
  'redstone_wall_torch', 'lantern', 'soul_lantern', 'chain',
  'oak_sapling', 'spruce_sapling', 'birch_sapling', 'jungle_sapling',
  'acacia_sapling', 'dark_oak_sapling', 'cherry_sapling',
  'sugar_cane', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass',
  'vine', 'weeping_vines', 'twisting_vines', 'glow_lichen', 'moss_carpet',
  'snow',            // 一层雪（不是 snow_block）
  'tripwire', 'tripwire_hook', 'cobweb', 'rail', 'powered_rail',
  'detector_rail', 'activator_rail', 'lever', 'stone_button', 'oak_button',
  'ladder', 'scaffolding', 'flower_pot', 'candle', 'cake', 'redstone_wire',
  'wheat', 'carrots', 'potatoes', 'beetroots', 'melon_stem', 'pumpkin_stem',
  'brown_mushroom', 'red_mushroom', 'crimson_fungus', 'warped_fungus',
  'water', 'lava',   // 由 `水/岩浆算不算表面` 单独控制（见 makeKeep）
]);

/**
 * 造一个 `keep` 判据。`water=true` 时水面/岩浆面算表面。
 *
 * `everything=true` 时**除了空气什么都不排除** —— 草丛、花、藤蔓、火把都当成实心格。
 * 为什么需要这个开关：真值是要跟**渲染出来的画面**对账的，而渲染器**会**画草和花。
 * 把它们从真值里剔掉，等于让射线穿过 1 m 厚的可见草叶 → SGM 测到草叶、真值说"后面 1 m 的地"，
 * **系统性偏差**就出来了（实测自然地形上两条基线互相一致率 70~83%，和真值只有 42~52%，
 * 差的那部分正是这一类）。两种口径都跑一遍，用数据决定用哪个。
 *
 * FIXME 名字里的 `_carpet` / `_slab` 不是完整立方体（半格），这里按全格算 ——
 * 会带来 ≤0.5 m 的真值误差。自然地形里极少（地毯是玩家放的），暂时接受，
 * 但如果哪天地图上出现大面积半砖，这条必须改（`voxdepth` 也得跟着支持半格）。
 */
export function makeKeep({ water = true, everything = false } = {}) {
  return (name) => {
    if (name === 'air' || name === 'cave_air' || name === 'void_air') return false;
    if (everything) return true;
    if (name === 'water' || name === 'lava') return water;
    return !NOT_SURFACE.has(name);
  };
}
