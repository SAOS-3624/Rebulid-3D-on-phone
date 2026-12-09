/**
 * cvsgbm.mjs — OpenCV SGBM 侧车的 Node 侧（**第二条前端实现**）。
 *
 * ## 它替代的是什么
 *
 * `sgm-extra.mjs::sgmDense` 是纯 JS 的 SGM：代价体 + 4 路径聚合 + WTA + 唯一性 +
 * 镜像反向一次完整的 LR 检查。640×360 / 128 视差 **45 ms/帧**，
 * 这就是 JS 标量循环的天花板（融合只要 6 ms，前端占了九成以上）。
 *
 * 这里换成 OpenCV 的 `StereoSGBM`（C++ + SIMD + 8 路径 HH 模式），
 * 顺带把左右一致检查交给 `disp12MaxDiff`（省掉我们手工镜像再算一遍，直接砍掉一半工作量）。
 *
 * ## 协议
 *
 * 一行 JSON 一问一答（和 `dynamic.mjs` 的 yolo 侧车同一个套路）：
 * 图走 base64（640×360 灰度 = 230 KB → 307 KB 文本，`JSON.parse` 约 1 ms，
 * 和 8 ms 的 SGBM 比可以接受；换成二进制 framing 能再省 2 ms，但不值这个复杂度）。
 *
 * 🔴 侧车**必须 close**：只 `stdin.end()` 的话管道会把 Node 的事件循环撑住
 * （`dynamic.mjs` 的文件头记过这个坑：活干完 2.4 s，进程挂到 110 s）。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

export class CvSgbm {
  constructor(o = {}) {
    this.python = o.python ?? process.env.DSH_PY ?? 'D:/asr-local/.venv/Scripts/python.exe';
    this.worker = o.worker ?? path.join(HERE, 'tools', 'sgbm_worker.py');
    this.threads = o.threads ?? 4;
    this.proc = null;
    this.buf = '';
    this.waiting = [];
    this.totalMs = 0;
    this.totalCpuMs = 0;
    this.n = 0;
    this.ver = null;
  }

  start() {
    if (this.proc) return this;
    if (!fs.existsSync(this.python)) {
      throw new Error(`找不到带 cv2 的 python：${this.python}（设 DSH_PY 或 --python）`);
    }
    this.proc = spawn(this.python, [this.worker], {
      cwd: path.resolve(HERE, '..'),
      env: { ...process.env, PYTHONUNBUFFERED: '1', DSH_CV_THREADS: String(this.threads) },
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
      if (s) console.error(`  [sgbm] ${s}`);
    });
    this.proc.on('exit', (code) => {
      const err = new Error(`SGBM 侧车退出（code ${code}）`);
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

  async ping() {
    const r = await this._send({ cmd: 'ping' });
    this.ver = r.cv;
    return r;
  }

  /**
   * 跑一对灰度图。
   * @param {Uint8Array} L 左图（w*h，行优先）
   * @param {Uint8Array} R 右图
   * @param {object} [o] dmax / block / p1 / p2 / uniq / lr / mode / speckle
   * @returns {Promise<{disp:Float32Array, ms:number, cpuMs:number, w:number, h:number}>}
   */
  async sgbm(L, R, w, h, o = {}) {
    const b64 = (u) => Buffer.from(u.buffer, u.byteOffset, u.byteLength).toString('base64');
    const r = await this._send({
      cmd: 'sgbm', w, h,
      dmax: o.dmax ?? 128, block: o.block ?? 5,
      p1: o.p1 ?? 0, p2: o.p2 ?? 0, uniq: o.uniq ?? 8, lr: o.lr ?? 1,
      mode: o.mode ?? 'hh', speckle: o.speckle ?? [100, 2],
      L: b64(L), R: b64(R),
    });
    if (!r.ok) throw new Error(`SGBM: ${r.err}${r.tb ? '\n' + r.tb : ''}`);
    const buf = Buffer.from(r.disp, 'base64');
    const disp = new Float32Array(buf.buffer, buf.byteOffset, buf.length >> 2);
    this.totalMs += r.ms;
    this.totalCpuMs += r.cpuMs ?? r.ms;
    this.n++;
    return { disp, ms: r.ms, cpuMs: r.cpuMs ?? r.ms, w: r.w, h: r.h };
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
    return {
      calls: this.n,
      msPerCall: this.n ? +(this.totalMs / this.n).toFixed(2) : null,
      cpuMsPerCall: this.n ? +(this.totalCpuMs / this.n).toFixed(2) : null,
      cvVersion: this.ver,
    };
  }
}
