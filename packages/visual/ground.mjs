/**
 * ground.mjs — 地面语义掩膜的 Node 侧（起 `tools/ground_worker.py` 侧车）。
 *
 * ## 它解决的那个死结
 *
 * `docs/地面平面先验-20261202.md` 的结论：水平面先验死在"**不知道哪些像素是地面**"上，
 * 而且所有能负担的几何判据都不独立于那个坏掉的深度。所以标签只能从**图像**来。
 *
 * 这里只做三件事：起侧车、发图、收掩膜。模型怎么训的在 `tools/train_ground.py`，
 * 标签怎么来的在 `tools/make-ground-labels.mjs`。
 *
 * 🔴 **推理时只给 RGB**（不传深度/位姿）。要是偷偷把深度塞进去，那就又绕回
 * "用一个坏深度去判另一个坏深度"，这个方法的全部意义就没了。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
/** 数据仓（`<repo>/space3d`）：模型和 out/ 都在那儿，见 `docs/结构-三项目目录-20261204.md` §3.4 */
const WAREHOUSE = path.resolve(HERE, '..', '..', 'space3d');

export class GroundSegmenter {
  constructor(o = {}) {
    this.python = o.python ?? process.env.DSH_PY ?? 'D:/asr-local/.venv/Scripts/python.exe';
    this.worker = o.worker ?? path.join(HERE, 'tools', 'ground_worker.py');
    /**
     * 默认模型：优先 `.onnx`（onnxruntime 跑得快），没有就退 `.pt`（torch）。
     * 🔴 这个 venv 装了 onnxruntime 但**没装 onnx**，`torch.onnx.export` 跑不了，
     *    所以 `.pt` 是主产物、`.onnx` 是可选加速。
     */
    const onnx = path.join(WAREHOUSE, 'models', 'groundseg.onnx');
    const pt = path.join(WAREHOUSE, 'models', 'groundseg.pt');
    this.model = o.model ?? (fs.existsSync(onnx) ? onnx : pt);
    this.cacheDir = o.cacheDir ?? path.join(WAREHOUSE, 'out', '.ground-cache');
    this.threads = o.threads ?? 4;
    this.proc = null;
    this.buf = '';
    this.waiting = [];
    this.totalMs = 0;
    this.frames = 0;
    this.info = null;
  }

  start() {
    if (this.proc) return this;
    if (!fs.existsSync(this.model)) throw new Error(`没有地面模型：${this.model}（先跑 tools/train_ground.py）`);
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this.proc = spawn(this.python, [this.worker], {
      cwd: path.resolve(HERE, '..'),
      env: {
        ...process.env, PYTHONUNBUFFERED: '1',
        DSH_GROUND_MODEL: this.model, DSH_ORT_THREADS: String(this.threads),
      },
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
      if (s) console.error(`  [ground] ${s}`);
    });
    this.proc.on('exit', (code) => {
      const err = new Error(`地面侧车退出（code ${code}）`);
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

  async ping() { this.info = await this._send({ cmd: 'ping' }); return this.info; }

  /**
   * 给一张 RGB 图算地面掩膜。
   * @param {string} png
   * @param {{thr?:number}} [o]
   * @returns {Promise<{mask:Uint8Array,w:number,h:number,cover:number,ms:number}>}
   */
  async mask(png, o = {}) {
    const thr = o.thr ?? 0.5;
    const out = path.join(this.cacheDir, `${path.basename(png, '.png')}-g${thr}.u8`);
    const r = await this._send({ cmd: 'mask', path: path.resolve(png), out, thr });
    if (!r.ok) throw new Error(`ground: ${r.err}`);
    this.totalMs += r.ms;
    this.frames++;
    return { mask: new Uint8Array(fs.readFileSync(out)), w: r.w, h: r.h, cover: r.cover, ms: r.ms };
  }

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
    return { frames: this.frames, msPerFrame: this.frames ? +(this.totalMs / this.frames).toFixed(1) : null };
  }
}
