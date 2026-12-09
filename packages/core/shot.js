/**
 * shot.js — 抓**渲染客户端自己的画面**。
 *
 * ## 一句话：优先让游戏自己交出来，拿不到再抓窗口
 *
 * 两条通道，同一个 Python 常驻进程（`tools/capture.py`）：
 *
 * | 通道 | 像素从哪来 | 边框 | 分辨率 | 典型耗时 |
 * |------|-----------|------|--------|---------|
 * | `native` | 游戏自己的 `glReadPixels`（按 F2，MC 写 PNG） | **不存在** | framebuffer 原生 | 150~400ms |
 * | `window` | `PrintWindow` 抓客户区 | 没有（`PW_CLIENTONLY`） | 客户区物理像素 | 20~60ms |
 *
 * 顺序是 `native → window`（`DSH_CAPTURE=window|native` 可强制）。
 * 两个都会**失败得快**：客户端没开就立刻返回 null，调用方降级就行。
 *
 * ## 为什么不再用 gdigrab 抓全屏
 *
 * 全屏截图抓的是**屏幕像素**：客户端在后台就只拍到挡住它的窗口，最小化直接拍不到。
 * 而且"游戏画面"在全屏图里只占中间一块，AI 看整张桌面信息密度极低。
 *
 * ## 为什么 native 排第一（2026-11-28 改）
 *
 * `PrintWindow` 拿到的是 **DWM 的合成结果**，本质还是"窗口"。真正的原生画面只有
 * 进程内拿得到（OBS 的"游戏采集"就是注入 hook 拦 `SwapBuffers`，见
 * `docs/CAPTURE-RESEARCH.md`）。我们不改用户客户端、也不注入，走的是等价路线：
 * **让游戏自己的截图管线替我读 framebuffer**。MC 的 `ScreenshotRecorder` 就是
 * `glReadPixels` + PNG，所以那张 PNG 里**不可能**有标题栏和 DPI 缩放。
 *
 * ## 为什么让 Python 输出 PPM 而不是 PNG
 *
 * 拼图（`sheet.js`）要的是 **RGB24 原始像素**。PPM(P6) 自带宽高、又不用解码，
 * node 侧读出来就能直接喂 `composeSheet`，省掉一次 PNG 解码和一次尺寸询问。
 *
 * ## 抓不到的几种情况（都返回 null，由调用方降级）
 *
 * 1. 客户端没开（`cam.pid` 不存在，或进程已退）
 * 2. 窗口**最小化**了 —— 客户区 0×0，GPU 不渲染（window 通道拿不到）
 * 3. GUI 挡着 → native 通道会被吃掉，脚本会补一个 ESC 再试
 * 4. Python / PIL 不在
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

/** 渲染客户端（= AI 自己）的游戏目录。pid 也写在这儿。 */
export const AI_DIR = process.env.DSH_AI_DIR || 'D:\\Minecraft\\.ai';

/**
 * 旧名字，保留是因为 `--cam` 那套旧命令还在文档里。
 *
 * **默认已经指向 `.ai`**：`.cam` 是过渡形态（只渲染、没有手），
 * 现在眼睛和手在同一个客户端里。要给旧客户端抓帧就显式设 `DSH_CAM_DIR`。
 */
export const CAM_DIR = process.env.DSH_CAM_DIR || AI_DIR;

/** 采集脚本。常驻模式和一次性模式是同一个文件。 */
// 🔴 抓帧的 Python 侧在仓库根 `tools/capture.py`（改屏/挪窗口/按键都在它里面）。
// 本文件从 `src/`（1 层）搬到 `packages/core/`（3 层）。
export const CAPTURE_PY = fileURLToPath(new URL('../../tools/capture.py', import.meta.url));

/**
 * 找 Python：环境变量 > OCR 那个 venv（有 PIL 13）> PATH。
 * 这台机器上只有那个 venv 保证有 PIL。
 */
export function findPython() {
  const list = [
    process.env.DSH_PYTHON,
    'D:\\ocr-local\\.venv\\Scripts\\python.exe',
    'python',
  ].filter(Boolean);
  for (const p of list) {
    if (p === 'python') return p;
    if (existsSync(p)) return p;
  }
  return 'python';
}

/** 解析 PPM(P6)：magic / 宽 高 / 最大值 / 一个分隔符 / RGB 数据。 */
export function parsePpm(buf) {
  let i = 0;
  const tokens = [];
  while (tokens.length < 4 && i < buf.length) {
    // 跳过 token 之间的空白（header 里只会有 \n \r 空格）
    while (i < buf.length && (buf[i] === 10 || buf[i] === 13 || buf[i] === 32)) i += 1;
    if (buf[i] === 35) { // '#' 注释行
      while (i < buf.length && buf[i] !== 10) i += 1;
      continue;
    }
    const s = i;
    while (i < buf.length && buf[i] !== 10 && buf[i] !== 13 && buf[i] !== 32) i += 1;
    if (i > s) tokens.push(buf.subarray(s, i).toString('ascii'));
  }
  if (tokens[0] !== 'P6') throw new Error(`不是 PPM P6：${tokens[0]}`);
  // 跳掉最大值的那个分隔符（可能是 \n 或 \r\n）
  if (buf[i] === 13 && buf[i + 1] === 10) i += 2;
  else i += 1;
  const width = Number(tokens[1]);
  const height = Number(tokens[2]);
  if (!(width > 0 && height > 0)) throw new Error(`PPM 尺寸不对：${tokens[1]}x${tokens[2]}`);
  return { width, height, rgb: buf.subarray(i) };
}

/**
 * 客户端现状（不抓帧，只回答问题：开着吗、截图目录在哪）。
 *
 * pid 文件叫什么都认（`ai.pid` / `cam.pid`）：两个账号共用同一套抓帧代码，
 * 写死文件名只会在换档案时静默失效（表现是"抓不到帧"但进程明明活着）。
 *
 * @returns {{pid:number|null, alive:boolean, shotsDir:string, hasShots:boolean, logAge:number|null, pidFile:string|null}}
 */
export function camInfo({ camDir = CAM_DIR } = {}) {
  const shotsDir = join(camDir, 'screenshots');
  let pid = null;
  let pidFile = null;
  let names = [];
  try {
    names = readdirSync(camDir).filter((n) => n.endsWith('.pid'));
  } catch { /* 目录不在 = 客户端没起过 */ }
  // 多个 pid 文件时取最新的那个（换过档案的机器上会同时有 ai.pid 和 cam.pid）
  names.sort((a, b) => {
    try { return statSync(join(camDir, b)).mtimeMs - statSync(join(camDir, a)).mtimeMs; } catch { return 0; }
  });
  for (const n of names) {
    try {
      const s = readFileSync(join(camDir, n), 'utf8').trim();
      if (/^\d+$/.test(s)) { pid = Number(s); pidFile = n; break; }
    } catch { /* 读不了就当没有 */ }
  }
  let alive = false;
  if (pid) {
    try {
      process.kill(pid, 0); // 信号 0 = 只探活，不真的发信号
      alive = true;
    } catch {
      alive = false; // pid 文件是上一局的，进程早退了
    }
  }
  let logAge = null;
  try {
    logAge = Date.now() - statSync(join(camDir, 'logs', 'latest.log')).mtimeMs;
  } catch { /* 没有日志 */ }
  return { pid, pidFile, alive, shotsDir, hasShots: existsSync(shotsDir), logAge };
}

// ---------------------------------------------------------------- 常驻采集进程

/** 一帧的输出路径：**每个 PlayNow 进程一个固定文件**，反复覆盖，不堆垃圾。 */
const FRAME_PPM = join(tmpdir(), `pn-frame-${process.pid}.ppm`);

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * 一个常驻的 `capture.py serve` 进程，请求**串行**（一次只抓一帧）。
 *
 * 为什么常驻：每次起 Python + `import PIL` 在本机要 350~450ms，比抓一帧还贵。
 */
function createWorker({ python = () => findPython(), timeoutMs = 12000 } = {}) {
  let child = null;
  let buf = '';
  let chain = Promise.resolve();
  let seq = 0;
  let dead = false;
  const waiting = new Map(); // id → {resolve, timer}
  const bootLog = [];

  function failAll(reason) {
    for (const [, w] of waiting) {
      clearTimeout(w.timer);
      w.resolve({ ok: false, note: reason });
    }
    waiting.clear();
  }

  function start() {
    if (child || dead) return child;
    const exe = python();
    try {
      child = spawn(exe, [CAPTURE_PY, 'serve'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      dead = true;
      return null;
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue; // 半行/坏行：跳过，下一帧接着读
        }
        if (msg.event === 'ready') {
          bootLog.push(`dpi=${msg.dpi}`);
          continue;
        }
        const w = waiting.get(msg.id);
        if (!w) continue;
        waiting.delete(msg.id);
        clearTimeout(w.timer);
        w.resolve(msg);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (s) => bootLog.push(String(s).trim()));
    child.on('error', () => {
      dead = true;
      child = null;
      failAll('采集进程起不来（Python/PIL 不在？）');
    });
    child.on('exit', () => {
      child = null;
      failAll('采集进程退出了');
    });
    if (child.unref) child.unref();
    return child;
  }

  function request(payload, ms = timeoutMs) {
    return new Promise((resolve) => {
      const c = start();
      if (!c) { resolve({ ok: false, note: '采集进程起不来' }); return; }
      const id = ++seq;
      const timer = setTimeout(() => {
        waiting.delete(id);
        // 卡死的进程留着只会让后面每一帧都卡，直接换一个
        try { c.kill(); } catch { /* 已经死了 */ }
        resolve({ ok: false, note: `采集超时（${ms}ms）` });
      }, ms);
      waiting.set(id, { resolve, timer });
      try {
        c.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch {
        clearTimeout(timer);
        waiting.delete(id);
        resolve({ ok: false, note: '采集进程的 stdin 写不进去' });
      }
    });
  }

  /** 串行执行，避免两个 grab 抢同一个输出文件 / 抢同一个截图。 */
  function send(payload, ms) {
    const p = chain.then(() => request(payload, ms));
    chain = p.then(() => undefined, () => undefined);
    return p;
  }

  function close() {
    dead = true;
    failAll('采集进程关闭');
    try { child?.stdin.end(); child?.kill(); } catch { /* 已退 */ }
    child = null;
  }

  return { send, close, get notes() { return bootLog; } };
}

/** 每个 cam 目录一个 worker（测试要能隔离，所以不是模块级单例）。 */
const workers = new Map();
function workerFor(camDir) {
  if (!workers.has(camDir)) workers.set(camDir, createWorker());
  return workers.get(camDir);
}

/** 进程退出/测试收尾：把常驻的 Python 关掉，别留孤儿。 */
export function closeCapture() {
  for (const w of workers.values()) w.close();
  workers.clear();
  try { unlinkSync(FRAME_PPM); } catch { /* 没有就算了 */ }
}

/**
 * 抓一帧。
 *
 * @param {object} [opts]
 * @param {string} [opts.camDir] 客户端目录（读 `cam.pid`）
 * @param {'auto'|'native'|'window'} [opts.backend] 默认 `DSH_CAPTURE` 或 `auto`
 * @param {boolean} [opts.throwOnFail] 失败时抛错（诊断用），默认返回 null
 * @returns {Promise<{buf:Buffer, width:number, height:number, t:number, backend:string}|null>}
 */
export async function grabFrame({ camDir = CAM_DIR, backend = null, throwOnFail = false } = {}) {
  const want = backend || process.env.DSH_CAPTURE || 'auto';
  const order = want === 'auto' ? ['native', 'window'] : [want];
  const info = camInfo({ camDir });
  const notes = [];

  if (!info.alive) {
    if (throwOnFail) throw new Error(`渲染客户端没在跑（${camDir}\\cam.pid）`);
    return null;
  }

  for (const b of order) {
    const r = await workerFor(camDir).send({
      op: 'grab',
      backend: b,
      pid: info.pid,
      out: FRAME_PPM,
      shotsDir: info.shotsDir,
      timeoutMs: b === 'native' ? 4000 : 8000,
    }, b === 'native' ? 9000 : 12000);
    // 抓到了：native 万一失败会自动降级到 window，这里顺序走一遍就够
    if (r.ok && r.w > 0) {
      try {
        const raw = readFileSync(FRAME_PPM);
        const { width, height, rgb } = parsePpm(raw);
        const need = width * height * 3;
        if (rgb.length < need) { notes.push(`${b}：PPM 不满（${rgb.length}/${need}）`); continue; }
        return { buf: rgb.subarray(0, need), width, height, t: Date.now(), backend: b };
      } catch (e) {
        notes.push(`${b}：${e?.message || e}`);
        continue;
      }
    }
    notes.push(`${b}：${r.note || '失败'}`);
  }

  if (throwOnFail) throw new Error(notes.join('；'));
  return null;
}

/**
 * 动作前 + 动作后各抓一帧。
 *
 * 为什么两张就够：一次动作常常 0.5~3 秒，"做之前什么处境 / 做完之后变成什么样"
 * 这两个问题回答了，中间过程看录像才有意义。抓第三帧要多花一倍时间。
 *
 * @returns {Promise<{frames:Array, note:string|null}>}
 */
export async function grabPair({ before = true, after = true, camDir = CAM_DIR, backend = null } = {}) {
  const frames = [];
  const notes = [];
  for (const [want, role, weight] of [[before, 'first', 0.32], [after, 'last', 0.68]]) {
    if (!want) continue;
    const f = await grabFrame({ camDir, backend });
    if (f) frames.push({ frame: f, role, weight });
    else notes.push(role === 'first' ? '动作前那一帧没抓到' : '动作后那一帧没抓到');
  }
  return { frames, note: notes.length ? notes.join('；') : null };
}

/**
 * 自检：`node -e "import('./shot.js').then(m=>m.captureStatus({probe:true}))"`。（从仓库根跑；import-check-ignore）
 * 只诊断**不抓帧**时 `probe:false`。
 */
export async function captureStatus({ camDir = CAM_DIR, probe = false } = {}) {
  const info = camInfo({ camDir });
  const python = findPython();
  const out = {
    camDir,
    python,
    ...info,
    aliveText: info.alive ? `pid ${info.pid} 在跑` : '没在跑',
    backend: process.env.DSH_CAPTURE || 'auto',
  };
  if (probe && info.alive) {
    out.native = await grabFrame({ camDir, backend: 'native', throwOnFail: false })
      .then((f) => (f ? `ok ${f.width}x${f.height}` : '失败'))
      .catch((e) => `失败：${e.message}`);
    out.window = await grabFrame({ camDir, backend: 'window', throwOnFail: false })
      .then((f) => (f ? `ok ${f.width}x${f.height}` : '失败'))
      .catch((e) => `失败：${e.message}`);
  }
  return out;
}

/**
 * 把客户端窗口"救回来"：**没最小化 + 挪到屏幕外**。
 *
 * 为什么要它：窗口一旦被最小化（实测发生过一次，原因不明），客户区变成 0×0，
 * GPU 停止渲染，抓帧每 34ms 失败一次 —— 表现是"AI 突然瞎了"，而进程还活着、
 * pid 还在、WebSocket 还通。没人救它就会一直瞎下去。
 *
 * 所以抓帧连续失败时调一次这个（`capture.py park` 现在会先 `SW_RESTORE`）。
 *
 * @returns {boolean} 救回来了没有
 */
export function reparkClient({ camDir = CAM_DIR, width = 1280, height = 720 } = {}) {
  const info = camInfo({ camDir });
  if (!info.pid) return false;
  const args = [
    CAPTURE_PY, 'park', '--pid', String(info.pid),
    '--width', String(width), '--height', String(height),
  ];
  const r = spawnSync(findPython(), args, { encoding: 'utf8', timeout: 8000, windowsHide: true });
  // capture.py 现在会打印 "客户区=[1280, 720]"，ok=True 才算救回来
  return r.status === 0 && /ok=True/i.test(r.stdout || '');
}

/**
 * 往客户端窗口**塞一次按键**（PostMessage，不抢焦点、不需要前台）。
 *
 * 目前只有一个用途：死亡界面上 `tab`（焦点移到第一个按钮 = 重生）+ `enter`。
 * 为什么不是 `cursor`+`click`：窗口不在前台时 GLFW 收不到光标事件，
 * MCCTP 的 `cursor` 动作**完全不生效**（实测：发完 cursorX 一点没动）。
 * 而键盘走的是 PostMessage 消息队列，失焦一样能到 —— 这个坑在 F2 上已经踩过一遍了。
 */
export function pressClientKey({ camDir = CAM_DIR, key = 'enter', hold = 0.14 } = {}) {
  const info = camInfo({ camDir });
  if (!info.pid) return false;
  const r = spawnSync(findPython(), [
    CAPTURE_PY, 'key', '--pid', String(info.pid), '--key', key, '--hold', String(hold),
  ], { encoding: 'utf8', timeout: 8000, windowsHide: true });
  return r.status === 0;
}

/** 一次性抓帧（不起常驻进程）：给脚本/自测用。 */
export function grabFrameOnce({ camDir = CAM_DIR, backend = 'window', out = FRAME_PPM } = {}) {  const info = camInfo({ camDir });
  if (!info.pid) return { ok: false, note: '没有 cam.pid' };
  const args = [CAPTURE_PY, 'grab', '--pid', String(info.pid), '--out', out, '--backend', backend];
  if (backend === 'native') args.push('--shots-dir', info.shotsDir);
  const r = spawnSync(findPython(), args, { encoding: 'utf8', timeout: 15000, windowsHide: true });
  try {
    return JSON.parse((r.stdout || '').trim().split('\n').pop());
  } catch {
    return { ok: false, note: (r.stderr || '').slice(0, 200) || '抓帧失败' };
  }
}

export { sleep };
