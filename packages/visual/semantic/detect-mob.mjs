/**
 * mc/detect-mob.mjs — **认怪侧车**（`tools/mob_worker.py`）的 Node 封装。
 *
 * ## 它解决的是"身份"问题
 *
 * 差分（`mc/detect.mjs`）只能回答"这里有点东西在动"，回答不了"这是不是怪"。
 * 上一轮 30 次实验证明：**斗争的不是阈值，是"没有身份"** —— 树、墙、自己的手
 * 都会变成"最大团块"。这个模块把模型给出的"这是僵尸 / 这是骷髅"接进来。
 *
 * ## 为什么是"侧车进程"而不是每帧起一次 python
 *
 * 模型加载 1~3 s。打怪循环 4~15 Hz，每帧重启 = 每帧多付 2 s。
 * 所以进程**长活**、模型只加载一次，之后每帧只付推理那 15~40 ms。
 *
 * ## 协议（行 JSON，见 `mob_worker.py` 文件头）
 *
 * ```
 * → {"cmd":"ping"}                     ← {"ok":true,"nc":71,"names":[...]}
 * → {"cmd":"detect","path":"f.ppm",…}  ← {"ok":true,"ms":31,"w":1495,"h":703,"boxes":[…]}
 * → {"cmd":"quit"}
 * ```
 *
 * ## 🔴 三个坑（都在交接文档里，这里再钉一遍）
 *
 * 1. **帧写 PPM，不写 PNG**。Node 没有原生 PNG 编码器（采集器里那 40 行是自写的），
 *    而且 PNG 还多一次编解码。`grabFrame()` 拿到的就是 RGB 原始字节，直接拼一个
 *    `P6` 头就行。
 * 2. **NMS 在 worker 里做**（导出的 ONNX 不带 NMS）。这里不要重复过滤，但**要按
 *    真值距离（框高）排序选目标**，不能只按分数 —— 远处的僵尸和近处的尸壳会同时出框。
 * 3. **框是"原图像素坐标"**（worker 已把 letterbox 反算回去），可以直接用 `fx` 做三角。
 */

import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** `packages/visual/semantic/` → `dsh-play-now/`（3 层；原来是 space3d/mc/ 的 2 层） */
export const REPO = path.resolve(HERE, '..', '..', '..');
/** 侧车跟着本文件走（`packages/visual/semantic/tools/`）；数据/模型仍在 `space3d/` 那个数据仓里 */
export const WORKER_PY = path.join(HERE, 'tools', 'mob_worker.py');
/** 这个 venv 里才有 torch/onnxruntime/ultralytics（系统 python 没有） */
export const DEFAULT_PY = 'D:/asr-local/.venv/Scripts/python.exe';
export const DEFAULT_MODEL = path.join(REPO, 'space3d', 'runs', 'mobs', 'mobs-v1', 'weights', 'best.onnx');

const TMP_DIR = path.join(REPO, 'space3d', 'out', 'tmp');

/**
 * 认怪器。
 *
 * ```js
 * const det = await createMobDetector({ model: '…/best.onnx' });
 * const r = await det.detect(frame);      // r.boxes / r.ms
 * det.close();
 * ```
 */
export async function createMobDetector(o = {}) {
  const python = o.python ?? process.env.DSH_PY ?? DEFAULT_PY;
  const model = path.resolve(o.model ?? DEFAULT_MODEL);
  const imgsz = o.imgsz ?? 640;
  const conf = o.conf ?? 0.3;
  const max = o.max ?? 8;
  const cwd = o.cwd ?? REPO;
  const log = o.log ?? (() => {});
  const timeoutMs = o.timeoutMs ?? 20000;

  mkdirSync(TMP_DIR, { recursive: true });
  /** 复用同一个文件：每帧只改内容，不新建 inode（少一次分配） */
  const tmp = path.join(TMP_DIR, `mob-${process.pid}.ppm`);

  const child = spawn(python, ['-u', WORKER_PY, '--model', model, '--imgsz', String(imgsz)], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  /** 按顺序等待的请求队列（worker 是严格一问一答） */
  const pending = [];
  let dead = null;

  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const s = line.trim();
    if (!s) return;
    let msg;
    try { msg = JSON.parse(s); } catch { log(`worker 非 JSON 输出：${s.slice(0, 120)}`); return; }
    const p = pending.shift();
    if (!p) { log(`worker 多吐了一条：${s.slice(0, 120)}`); return; }
    clearTimeout(p.timer);
    p.resolve(msg);
  });

  /** stderr 是模型的加载信息 / 报错 —— 出问题时这是唯一的线索，别吞掉 */
  readline.createInterface({ input: child.stderr }).on('line', (line) => {
    const s = line.trimEnd();
    if (s) log(`[mob_worker] ${s}`);
  });

  child.on('exit', (code, sig) => {
    dead = `worker 退出（code ${code}${sig ? `, ${sig}` : ''}）`;
    while (pending.length) {
      const p = pending.shift();
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: dead });
    }
  });
  child.on('error', (e) => {
    dead = `worker 起不来：${e?.message ?? e}`;
    while (pending.length) {
      const p = pending.shift();
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: dead });
    }
  });

  const send = (obj, ms = timeoutMs) => new Promise((resolve) => {
    if (dead) { resolve({ ok: false, error: dead }); return; }
    const timer = setTimeout(() => {
      const i = pending.findIndex((p) => p.timer === timer);
      if (i >= 0) pending.splice(i, 1);
      resolve({ ok: false, error: `worker 超时 ${ms} ms` });
    }, ms);
    pending.push({ resolve, timer });
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  });

  /** 等模型加载完（ping 排在加载之后，所以第一条 ping 的返回就是"就绪"） */
  const r0 = await send({ cmd: 'ping' }, o.readyTimeoutMs ?? 60000);
  if (!r0.ok) {
    try { child.kill(); } catch { /* 已经死了 */ }
    throw new Error(`认怪侧车起不来：${r0.error ?? '未知'}（python=${python}）`);
  }
  const names = r0.names ?? [];

  /** 把一帧写成 PPM（P6） */
  function writePpm(frame) {
    const { w, h } = frame;
    const src = frame.data;
    const need = w * h * 3;
    if (!src || src.length < need) throw new Error(`帧数据不够：${src?.length ?? 0} < ${need}`);
    const header = Buffer.from(`P6\n${w} ${h}\n255\n`, 'ascii');
    const body = Buffer.isBuffer(src)
      ? src.subarray(0, need)
      : Buffer.from(src.buffer, src.byteOffset, need);
    writeFileSync(tmp, Buffer.concat([header, body]));
  }

  return {
    names,
    model,
    /** worker 挂了吗（挂了下一次 detect 会返回 ok:false，调用方自己决定要不要重建） */
    get dead() { return dead; },

    /**
     * 检测一帧。
     * @param {{w:number,h:number,data:Uint8Array|Buffer}} frame
     * @returns {Promise<{ok:boolean, ms:number, w:number, h:number, boxes:Array, error?:string}>}
     */
    async detect(frame, opt = {}) {
      if (!frame || !(frame.w > 0) || !(frame.h > 0)) return { ok: false, error: '空帧' };
      try { writePpm(frame); } catch (e) { return { ok: false, error: e?.message ?? String(e) }; }
      const r = await send({
        cmd: 'detect',
        path: tmp,
        conf: opt.conf ?? conf,
        max: opt.max ?? max,
      }, opt.timeoutMs ?? timeoutMs);
      if (!r.ok) return { ok: false, error: r.error ?? '未知', boxes: [] };
      return { ok: true, ms: r.ms ?? 0, w: r.w ?? frame.w, h: r.h ?? frame.h, boxes: r.boxes ?? [] };
    },

    close() {
      try { child.stdin.write('{"cmd":"quit"}\n'); } catch { /* 已经断了 */ }
      setTimeout(() => { try { child.kill(); } catch { /* 已经死了 */ } }, 300);
    },
  };
}

/**
 * **框 → 距离**：用"已知类别身高"反推，物理依据比"差分团宽度 1.0 m"硬。
 *
 * ```
 * d = h_m · fx / h_px        （僵尸 h=1.95、fx=502；3 m 时 h_px≈326）
 * ```
 *
 * ## 🔴 两条边界
 *
 * 1. **框被画面上下裁掉时不能用高度**（贴脸时脚和头都出画）。
 *    这时框高只剩"能看见的那截"，反推出来的距离会**偏大 2 倍**（以为 3 m、其实 1.4 m）
 *    ⇒ 判定"还没到"⇒ 一路走进怪身体里。**改用宽度**：碰撞箱宽度是精确的，
 *    而且水平方向通常没被裁。
 * 2. **别用 `BODY_W` 那套宽度公式去套宽框** —— 那是给差分团的拖影校准的（天然宽 1.6 倍），
 *    套到精确框上会系统性偏远 60%。
 *
 * @param {{x0,y0,x1,y1}} b
 * @param {{w:number,h:number}} dim 碰撞箱真实尺寸（米）
 * @param {number} fx 竖直焦距（像素）
 * @param {{W:number,H:number,margin?:number}} scr 画面尺寸
 * @returns {{rangeM:number, clipped:boolean, src:'h'|'w'}}
 */
export function mobRangeOf(b, dim, fx, scr) {
  const m = scr.margin ?? 2;
  const bw = Math.max(1, b.x1 - b.x0);
  const bh = Math.max(1, b.y1 - b.y0);
  const clipV = b.y1 >= scr.H - m || b.y0 <= m;
  const clipH = b.x1 >= scr.W - m || b.x0 <= m;
  if (!clipV && dim.h > 0.1) {
    return { rangeM: Math.max(0.3, Math.min(60, (dim.h * fx) / bh)), clipped: false, src: 'h' };
  }
  if (!clipH && dim.w > 0.1) {
    return { rangeM: Math.max(0.3, Math.min(60, (dim.w * fx) / bw)), clipped: true, src: 'w' };
  }
  // 两个方向都被裁 = 已经糊满屏了，按"贴脸"处理（真值只会更近）
  return { rangeM: 0.9, clipped: true, src: 'w' };
}

/**
 * **从模型框里抠出"生物剪影"**（给跟踪器当模板掩膜）。
 *
 * ## 为什么要抠
 *
 * 跟踪器（`mc/track.mjs`）的模板是"框里那些像素"。如果直接把整个矩形框喂进去，
 * 框的四个角是**背景**（地面/墙）——NCC 会在背景上找到更高分的匹配，然后漂走。
 * 实测过的表现：僵尸被打死后，"跟踪器"还在场景上以 0.9~0.99 的分数连跟 30 s。
 *
 * ## 怎么抠
 *
 * 取框**边缘一圈像素的中位色**当地面/背景的参照，框内"和它差得远"的像素算前景。
 * 纯色背景（MC 的平地、石墙）下这一步非常准；背景本身花的时候会多留一些噪点，
 * 但那些点仍然集中在生物周围，比"整框矩形"好得多。
 *
 * @param {{w:number,h:number,data:Uint8Array|Buffer,channels?:number}} f
 * @param {{x0:number,y0:number,x1:number,y1:number}} box
 * @param {object} [o] `{thr=45, minFrac=0.12}`
 * @returns {{mask:Uint8Array, frac:number}} 整帧大小的掩膜 + 前景占比
 */
export function mobSilhouetteMask(f, box, o = {}) {
  const thr = o.thr ?? 45;
  const minFrac = o.minFrac ?? 0.12;
  const { w, h } = f;
  const ch = f.channels ?? 3;
  const x0 = Math.max(0, Math.round(box.x0));
  const y0 = Math.max(0, Math.round(box.y0));
  const x1 = Math.min(w - 1, Math.round(box.x1));
  const y1 = Math.min(h - 1, Math.round(box.y1));
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  const mask = new Uint8Array(w * h);
  if (bw < 6 || bh < 8) return { mask, frac: 0 };

  // ① 边缘一圈的通道中位色（两条竖边 + 两条横边，各取 1~2 px）
  const ring = [[], [], []];
  const pushAt = (x, y) => {
    const i = (y * w + x) * ch;
    for (let c = 0; c < 3; c += 1) ring[c].push(f.data[i + c]);
  };
  for (let y = y0; y <= y1; y += Math.max(1, Math.floor(bh / 40))) {
    pushAt(x0, y); pushAt(x0 + 1, y); pushAt(x1, y); pushAt(x1 - 1, y);
  }
  for (let x = x0; x <= x1; x += Math.max(1, Math.floor(bw / 40))) {
    pushAt(x, y0); pushAt(x, y0 + 1); pushAt(x, y1); pushAt(x, y1 - 1);
  }
  const med = ring.map((a) => {
    if (!a.length) return 0;
    const s = a.slice().sort((p, q) => p - q);
    return s[s.length >> 1];
  });

  // ② 框内逐个像素比色
  let n = 0;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const i = (y * w + x) * ch;
      const d = Math.abs(f.data[i] - med[0]) + Math.abs(f.data[i + 1] - med[1])
        + Math.abs(f.data[i + 2] - med[2]);
      if (d > thr) { mask[y * w + x] = 1; n += 1; }
    }
  }
  const frac = n / (bw * bh);

  /**
   * 🔴 **兜底：比色失败就退回"中央竖条"**。
   * 生物和背景同色（雪地里的白骷髅、深板岩里的黑蜘蛛）时会抠不出东西，
   * 这时候用中央 62% × 92% 的方块 —— 至少把四个角的背景排除掉。
   */
  if (frac < minFrac) {
    mask.fill(0);
    const halfW = Math.max(3, Math.round(bw * 0.31));
    const halfH = Math.max(4, Math.round(bh * 0.46));
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    for (let y = Math.max(y0, Math.round(cy - halfH)); y <= Math.min(y1, Math.round(cy + halfH)); y += 1) {
      for (let x = Math.max(x0, Math.round(cx - halfW)); x <= Math.min(x1, Math.round(cx + halfW)); x += 1) {
        mask[y * w + x] = 1;
      }
    }
    return { mask, frac };
  }
  return { mask, frac };
}

/**
 * **会主动打你的那几类**（模型术语里的 "hostile"）。
 *
 * ## 为什么要这张表
 *
 * 远处的框分数天然低（12 m 的僵尸只有 0.25~0.3）。为了在 8 m 外也能锁住，
 * 门槛必须降到 0.2 左右 —— 可 0.2 分上"兔子 / 发光鱿鱼 / 生病村民"这些背景噪声也进来了。
 * 它们**永远不该成为目标**（打兔子没有任何意义，还会把 AI 带跑偏）。
 *
 * 所以门槛分两级：威胁类 0.2 就认，非威胁类要 0.45。
 * 这张表就是 `collect-mob-frames.mjs` 的 `CORE`，**去掉**铁傀儡/雪傀儡
 * （它们不主动打人，而且打了会还手）。
 */
export const THREAT_CLASSES = new Set([
  'zombie', 'husk', 'drowned', 'skeleton', 'stray', 'bogged', 'wither_skeleton',
  'creeper', 'spider', 'cave_spider', 'enderman', 'witch',
  'pillager', 'vindicator', 'evoker', 'ravager', 'vex',
  'slime', 'magma_cube', 'blaze', 'phantom', 'silverfish', 'endermite',
  'zombified_piglin', 'piglin', 'piglin_brute', 'hoglin', 'zoglin',
  'guardian', 'elder_guardian', 'shulker', 'warden', 'breeze',
]);

/**
 * 从一堆框里选**一个目标**。
 *
 * ## 为什么不是"取分数最高的"
 *
 * 交接文档 §3.5 最后一条：模型偶尔会把「远处的僵尸」和「近处的尸壳」都框出来。
 * 我们要打的是**威胁最大的**，也就是最近的。框高 ∝ 1/距离，所以按框高排 = 按距离排。
 *
 * ## 为什么要挡"手"
 *
 * 第一人称的手/铁剑永远在**右下角**、并且贴着画面下沿。模型训练集里没有手，
 * 但它偶尔会给个低分框。规则：右下角 45%×25% 区域内、且 y1 贴下沿的框直接丢。
 *
 * @param {Array} boxes worker 的输出
 * @param {{W:number,H:number}} scr
 * @param {object} [o] `{threatOnly=false}`
 *   只留威胁类（见 `THREAT_CLASSES`）。开了之后**建议把 conf 门槛降到 0.2**，
 *   因为远处的框分数本来就低 —— 这是"8 m 外一帧锁住"能不能成立的关键。
 * @returns {Array} 过滤后的候选（按"由近到远"排序）
 */
export function rankMobBoxes(boxes, scr, o = {}) {
  const threatOnly = o.threatOnly ?? false;
  const out = [];
  for (const b of boxes ?? []) {
    const bw = b.x1 - b.x0;
    const bh = b.y1 - b.y0;
    if (!(bw >= 6) || !(bh >= 6)) continue;
    if (threatOnly && !THREAT_CLASSES.has(b.name)) continue;
    // 手/剑：贴右下角
    const handZone = b.x0 > scr.W * 0.52 && b.y1 > scr.H * 0.72 && bh > scr.H * 0.25;
    if (handZone) continue;
    out.push(b);
  }
  out.sort((a, b) => (b.y1 - b.y0) - (a.y1 - a.y0));
  return out;
}
