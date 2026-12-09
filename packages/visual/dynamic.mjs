/**
 * dynamic.mjs — 动态物体遮罩的 Node 侧（起一个 Python 侧车，走 stdin/stdout 行 JSON）。
 *
 * ## 为什么是侧车，不给 Node 加依赖
 * 项目铁律：四包零运行时 JS 依赖。YOLO 推理要 onnxruntime + opencv + numpy，
 * 那是 Python 的活。照抄 `tools/capture.py serve` 的模式：**进程常驻，一行 JSON 一问一答**，
 * 省掉每次 3 s 的模型加载。Node 这边只管"发图、收掩膜"，不认识神经网络。
 *
 * ## 掩膜的三个来源（`--mask` 参数）
 *
 * | 来源 | 是什么 | 用在哪 |
 * |---|---|---|
 * | `none` | 不遮 | 对照组：证明"不遮会留幽灵墙" |
 * | `oracle` | 数据集自带的真值掩膜 | **上界**：证明"遮罩这条路本身有效" |
 * | `yolo` | yolo11n-seg 真推理 | 端到端：证明"真检测器也够用" |
 *
 * oracle 和 yolo 要分开量，因为它们回答两个不同的问题：
 * "遮了有用吗" vs "真检测器遮得够不够"。混在一起量，就看不出是方法的锅还是检测器的锅。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
/** 数据仓（`<repo>/space3d`）：模型和 out/ 都在那儿，见 `docs/结构-三项目目录-20261204.md` §3.4 */
const WAREHOUSE = path.resolve(HERE, '..', '..', 'space3d');

export class Masker {
  /**
   * @param {object} [o]
   * @param {string} [o.python] 带 onnxruntime 的 python（默认 D:/asr-local/.venv）
   * @param {string} [o.worker] yolo_worker.py 路径
   * @param {string} [o.model]  onnx 模型路径
   */
  constructor(o = {}) {
    this.python = o.python ?? 'D:/asr-local/.venv/Scripts/python.exe';
    this.worker = o.worker ?? path.join(HERE, 'tools', 'yolo_worker.py');
    this.model = o.model ?? path.join(WAREHOUSE, 'models', 'yolo11n-seg.onnx');
    this.cacheDir = o.cacheDir ?? path.join(WAREHOUSE, 'out', '.mask-cache');
    this.proc = null;
    this.buf = '';
    this.waiting = [];
    this.n = 0;
    this.totalMs = 0;
    this.frames = 0;
  }

  start() {
    if (this.proc) return this;
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this.proc = spawn(this.python, [this.worker], {
      cwd: path.resolve(HERE, '..'),
      env: { ...process.env, DSH_YOLO_MODEL: this.model, PYTHONUNBUFFERED: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        const w = this.waiting.shift();
        if (!w) continue;
        try { w.resolve(JSON.parse(line)); } catch (e) { w.reject(e); }
      }
    });
    this.proc.stderr.on('data', (d) => {
      const s = String(d).trim();
      if (s) console.error(`  [yolo] ${s}`);
    });
    this.proc.on('exit', (code) => {
      const err = new Error(`yolo 侧车退出（code ${code}）`);
      for (const w of this.waiting) w.reject(err);
      this.waiting = [];
      this.proc = null;
    });
    return this;
  }

  _send(req) {
    this.start();
    return new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject });
      this.proc.stdin.write(`${JSON.stringify(req)}\n`);
    });
  }

  /** ping：确认模型能被加载、报一下 providers。 */
  ping() { return this._send({ cmd: 'ping' }); }

  /**
   * 给一张图算动态掩膜。
   * @param {string} png 图片路径
   * @param {object} [opts]
   * @param {number} [opts.thr=0.25]
   * @param {number} [opts.dilate=3]
   * @returns {Promise<{mask: Uint8Array, w:number, h:number, n:number, ms:number, cover:number}>}
   */
  async mask(png, opts = {}) {
    const out = path.join(this.cacheDir,
      `${path.basename(png, path.extname(png))}-${opts.thr ?? 0.25}-${opts.dilate ?? 3}.u8`);
    const r = await this._send({
      cmd: 'mask', path: path.resolve(png), out,
      thr: opts.thr ?? 0.25, dilate: opts.dilate ?? 3,
    });
    if (!r.ok) throw new Error(`yolo: ${r.err}`);
    this.totalMs += r.ms;
    this.frames++;
    return { mask: new Uint8Array(fs.readFileSync(r.out)), w: r.w, h: r.h, n: r.n, ms: r.ms, cover: r.cover };
  }

  /**
   * 关掉侧车。
   * 🔴 **必须这么收尾**：只 `stdin.end()` 的话子进程和两条管道会把 Node 的事件循环
   * 一直撑着 —— 实测 step1 的活 2.4 s 干完了，进程却挂到 110 s 才被 timeout 杀掉。
   */
  close() {
    const p = this.proc;
    if (!p) return;
    this.proc = null;
    try { p.stdin.write('{"cmd":"quit"}\n'); p.stdin.end(); } catch { /* ignore */ }
    const kill = () => { try { p.kill(); } catch { /* ignore */ } };
    const t = setTimeout(kill, 400);
    if (t.unref) t.unref();
    try { p.stdout.destroy(); p.stderr.destroy(); } catch { /* ignore */ }
    p.unref();
  }

  stats() {
    return {
      frames: this.frames,
      msPerFrame: this.frames ? +(this.totalMs / this.frames).toFixed(1) : null,
    };
  }
}

/** 真值掩膜（数据集自带，zlib 压缩的 uint8）。没有就返回 null。 */
export function oracleMask(sceneDir, id, w, h) {
  const f = path.join(sceneDir, 'dyn', `${id}.u8.z`);
  if (!fs.existsSync(f)) return null;
  const u = zlib.inflateSync(fs.readFileSync(f));
  if (u.length !== w * h) throw new Error(`掩膜尺寸不对 ${u.length} vs ${w * h}`);
  return new Uint8Array(u);
}

/** 掩膜降采样 2×2（OR，保守：宁可多遮一点）。 */
export function halfMask(m, w, h) {
  const w2 = w >> 1, h2 = h >> 1;
  const o = new Uint8Array(w2 * h2);
  for (let y = 0; y < h2; y++) {
    for (let x = 0; x < w2; x++) {
      const i = (2 * y) * w + 2 * x;
      o[y * w2 + x] = (m[i] | m[i + 1] | m[i + w] | m[i + w + 1]) ? 1 : 0;
    }
  }
  return o;
}

/** 两张掩膜并（都是 1 = 别用）。 */
export function orMask(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a.length !== b.length) throw new Error('掩膜长度不一致');
  const o = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) o[i] = (a[i] || b[i]) ? 1 : 0;
  return o;
}
