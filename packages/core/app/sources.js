/**
 * app/sources.js — "帧从哪来" 的两种实现，接口一样。
 *
 * ```
 * const src = createFfmpegSource({...})   // 文件 / 屏幕 / stdin（走 ffmpeg）
 * const src = createClientSource({...})   // AI 客户端自己的画面（不用 ffmpeg）
 * const stop = src.stop
 * const code = await src.start((buf) => tick(buf))   // 一直推帧，直到自己结束或被 stop
 * ```
 *
 * ## 为什么必须抽出来
 *
 * 原来这两段（一段 45 行的 chunk 拼帧、一段 50 行的抓帧循环）直接长在 `main()` 里，
 * 中间靠一个**可变的 `stopSource` 变量**互相覆盖；`tick()` 里还要判断
 * `a.kind === 'cam'` 才知道该做什么。结果就是"读一遍 main 得在脑子里维护三份状态"。
 *
 * 现在每个源自己管自己的生命周期，外面只认识 `start/stop`。
 *
 * ## 两条**不许改**的约定
 *
 * 1. **ffmpeg 的整帧零拷贝路径**：整帧落在一个 chunk 里时直接把视图喂给上层，
 *    不拷贝。上层要留帧自己拷（pipeline 已经这么做了）。
 * 2. **客户端源不做补帧**：抓一帧超过间隔就顺其自然降速 —— 补帧等于编造没发生过的画面。
 */

import { spawn } from 'node:child_process';

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** ffmpeg 命令行。按 `kind` 分三种输入，输出一律 rawvideo rgb24。 */
export function ffmpegArgs(a, ffmpegPath) {
  // --realtime：让 ffmpeg 按原始帧率读（等价于 -re）。不加以文件为源会跑得比实时快很多，
  // 事件全挤在一起，测出来的背压数字没有意义。
  const base = [ffmpegPath, '-hide_banner', '-v', 'error', '-nostdin'];
  if (a.realtime) base.push('-re');
  const scale = `scale=${a.width}:${a.height}:flags=area`;
  if (a.kind === 'file') {
    return [...base, '-protocol_whitelist', 'file', '-i', a.file, '-an', '-sn',
      '-vf', scale, '-r', String(a.fps), '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'];
  }
  if (a.kind === 'screen') {
    if (a.engine === 'gdigrab' || process.platform !== 'win32') {
      return [...base, '-f', 'gdigrab', '-framerate', String(a.fps), '-draw_mouse', '0',
        '-i', 'desktop', '-vf', scale, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'];
    }
    // ddagrab 是 filter source：帧还在 GPU 上，必须先 hwdownload 再缩
    return [...base, '-f', 'lavfi', '-i', `ddagrab=framerate=${a.fps}:draw_mouse=0`,
      '-vf', `hwdownload,format=bgra,${scale}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'];
  }
  // stdin
  return [...base, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${a.width}x${a.height}`,
    '-r', String(a.fps), '-i', '-', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'];
}

/**
 * ffmpeg 帧源（文件 / 桌面 / stdin）。
 *
 * @param {object} o
 * @param {string} o.ffmpegPath
 * @param {object} o.args         `ffmpegArgs()` 的结果（含可执行文件本身）
 * @param {number} o.width
 * @param {number} o.height
 * @param {boolean} [o.stdinInherit] kind==='stdin' 时把本进程 stdin 接过去
 * @param {(chunk:string)=>void} [o.onStderr]
 */
export function createFfmpegSource(o) {
  const {
    ffmpegPath, args, width, height, stdinInherit = false,
  } = o;
  const need = width * height * 3;
  let child = null;
  let stopped = false;

  return {
    kind: 'ffmpeg',
    /** @param {(buf:Buffer)=>void} onFrame */
    start(onFrame) {
      child = spawn(ffmpegPath, args.slice(1), {
        stdio: [stdinInherit ? 'inherit' : 'ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      if (o.onStderr) child.stderr.on('data', (d) => o.onStderr(String(d)));

      // 半帧边界：新进程从任意字节开始，缓冲必须从头攒
      let acc = null;
      let filled = 0;

      return new Promise((resolve) => {
        child.stdout.on('data', (chunk) => {
          let off = 0;
          while (off < chunk.length) {
            const room = need - filled;
            const take = Math.min(chunk.length - off, room);
            if (filled === 0 && take === need) {
              // 整帧落在一个 chunk 里：直接喂，pipeline 自己会拷贝要留下的帧
              onFrame(chunk.subarray(off, off + need));
              off += need;
              continue;
            }
            if (filled === 0) acc = Buffer.allocUnsafe(need);
            chunk.copy(acc, filled, off, off + take);
            filled += take;
            off += take;
            if (filled === need) { onFrame(acc); acc = null; filled = 0; }
          }
        });
        child.on('error', () => resolve(-1));
        child.on('close', (c) => resolve(c ?? 0));
      });
    },
    stop() {
      if (stopped) return;
      stopped = true;
      try { child?.kill(); } catch { /* 已经退了 */ }
    },
    get alive() { return !!child && child.exitCode === null; },
  };
}

/**
 * 客户端帧源：向"AI 自己的那个 MC 客户端"要帧。
 *
 * ## 为什么默认 `window` 而不是 `native`
 *
 * 连续跑要的是**帧率稳定**。`native`（按 F2 走游戏截图管线）一帧 245ms、还要等下一帧，
 * 最多 3~4 fps；而 `window` 一帧 34ms，5~10 fps 随便跑。两条通道的像素是同一张图
 * （实测逐像素差异 <12 的占 91.4%，剩下的差值全是雨滴）。
 *
 * ## 尺寸变了怎么办
 *
 * **必须缩放，不能跳过。** 以前这里是"跳过"，用户把窗口一最大化，每一帧都被判成
 * 尺寸不符全部扔掉，表现就是"它站着一动不动"（0 事件 → 0 动作）。
 *
 * @param {object} o
 * @param {number} o.width    管线要的宽
 * @param {number} o.height
 * @param {number} o.fps      目标帧率（抓不到就顺其自然降速，不补帧）
 * @param {string} [o.camDir]
 * @param {string} [o.backend] window|native|auto
 * @param {(msg:string, level?:string)=>void} [o.log]
 * @param {(miss:number)=>void} [o.onMiss]
 */
export function createClientSource(o) {
  const {
    width, height, grab, scaleInto,
  } = o;
  const gap = Math.max(1, Math.round(1000 / o.fps));
  const log = o.log ?? ((m) => process.stderr.write(`${m}\n`));
  /** 多久画面一个字节都没变就认为它"冻住了"。静态场景也会冻，所以只用来报警 + 重摆窗口。 */
  const frozenMs = Number(o.frozenMs) || 20000;
  let stopped = false;
  let lastTickAt = 0;
  /**
   * 🔴 **"抓到了"不等于"它还在跑"。**
   *
   * 2026-11-29 踩过：AI 客户端的 GL 上下文被（用户切独占全屏换分辨率）打断之后，
   * `PrintWindow` 照样返回一张**完好但永远不变**的图 —— 抓帧"成功"，
   * 于是一路喂给模型同一张冻结画面，模型就反复做同一个动作。
   * 更狠的是 `native`（游戏自己的 framebuffer）直接返回空，说明它根本没渲染。
   *
   * 所以这里加一道"画面到底变没变"的检查。静态场景（盯着墙）也会冻，
   * 所以它只用来**报警 + 重摆窗口**，不做任何破坏性动作。
   */
  let lastHash = -1;
  let sameSince = 0;
  let frozenWarnedAt = 0;

  return {
    kind: 'client',
    /** @param {(buf:Buffer)=>void} onFrame */
    async start(onFrame) {
      let miss = 0;
      let sizeWarned = false;
      // 缩放用的复用缓冲（push 只同步用 buf，留存的自己会拷，所以复用安全）
      const scratch = Buffer.allocUnsafe(width * height * 3);
      let lastStallWarnAt = 0;
      lastTickAt = Date.now();

      while (!stopped) {
        const started = Date.now();
        let f = null;
        try {
          f = await grab();
        } catch {
          f = null;
        }
        if (!f) {
          miss += 1;
          o.onMiss?.(miss);
          // 抓不到就试着"救窗口"：最小化/被压小是最常见的失明原因，
          // 而进程还活着、pid 还在、WS 也通 —— 光看日志看不出来。
          // 6 次（约 3 秒）先救一次，之后每 60 次（约 30 秒）再试，直到它回来。
          if (miss === 6 || (miss > 6 && miss % 60 === 0)) o.onStuck?.(miss);
          if (miss === 1 || miss % 60 === 0) {
            log(`  ⚠️  抓不到帧（客户端没开？）已连续 ${miss} 次 —— 停手等它回来`);
          }
          if (miss >= 600) break; // 约两分钟一帧都没拿到 = 客户端真的没了
          await sleep(500);
          continue;
        }
        miss = 0;
        if (f.width === width && f.height === height) {
          onFrame(f.buf);
        } else {
          if (!sizeWarned) {
            log(`  ℹ️  画面尺寸变成 ${f.width}x${f.height} → 自动缩到 ${width}x${height} 继续跑`);
            sizeWarned = true;
          }
          scaleInto(f.buf, f.width, f.height, scratch, width, 0, 0, width, height);
          onFrame(scratch);
        }
        lastTickAt = Date.now();
        {
          // 抽样哈希：每 4093 字节取一个，够敏感又几乎不花时间
          let hash = 0;
          for (let i = 0; i < f.buf.length; i += 4093) hash = (hash * 31 + f.buf[i]) | 0;
          const now2 = Date.now();
          if (hash !== lastHash) { lastHash = hash; sameSince = now2; }
          else if (sameSince && now2 - sameSince > frozenMs && now2 - frozenWarnedAt > 30000) {
            frozenWarnedAt = now2;
            log(`  ⚠️  画面已经 ${Math.round((now2 - sameSince) / 1000)} 秒一个字节都没变`
              + '（客户端卡住 / GL 上下文断了 / 或者真的在盯着墙）');
            try { o.onFrozen?.(now2 - sameSince); } catch { /* 回调不许带崩采集 */ }
          }
        }
        const spent = Date.now() - started;
        if (spent < gap) await sleep(gap - spent);
        // 看门狗：15 秒一帧都没进管线就说一句。以前这里是静默的 ——
        // 屏幕不动、日志也不动，最难受的就是这种。
        if (lastTickAt && Date.now() - lastTickAt > 15000 && Date.now() - lastStallWarnAt > 15000) {
          lastStallWarnAt = Date.now();
          log(`  ⚠️  ${Math.round((Date.now() - lastTickAt) / 1000)} 秒没有一帧进管线`
            + '（抓到了但都用不上？看上面那行尺寸提示）');
        }
      }
    },
    stop() { stopped = true; },
    /** 上一次真的送进管线的时间（外部心跳/诊断用）。 */
    get lastFrameAt() { return lastTickAt; },
  };
}
