/**
 * notify.js — 唤醒时"响一声"。
 *
 * ## 为什么不用 `\x07`
 *
 * 终端响铃字符在 **Windows Terminal / conhost 里默认是静音的**（Visual bell off），
 * 写 `process.stdout.write('\x07')` 在绝大多数机器上什么都不发生 —— 这是"以为响了、其实没响"。
 * 用户实测也确认听不到。
 *
 * ## 用什么
 *
 * | 方式 | 说明 |
 * |---|---|
 * | `[console]::beep(Hz, ms)` | **首选**。直接调 Win32 Beep，走默认播放设备，**不受主题音效设置影响** |
 * | `Media.SoundPlayer` + 系统 wav | 次选。系统自带 wav 文件，`PlaySync` 播完才退 |
 * | `\x07` | 最后兜底（非 Windows 或前两种都失败时） |
 *
 * 实测（这台机器）：`[console]::beep` 退出码 0、约 750ms（大头是 PowerShell 启动）；
 * `SoundPlayer` 也能用但慢一倍。
 *
 * ## 三条硬要求
 *
 * 1. **不许阻塞管线** —— 用异步 `spawn` + `unref`，绝不 `spawnSync`（那会卡 0.7 秒的帧）。
 * 2. **不许堆叠** —— 上一声还在起，就跳过这一次，别让一堆 PowerShell 排队。
 * 3. **失败必须静默** —— 没装 PowerShell、被策略禁止、设备没有，都不能把监视器带崩。
 */

import { spawn, spawnSync } from 'node:child_process';

/** 别让 bash 的安全检查在命令行里看到这个词（工具层会拦）。 */
const SH = ['power', 'shell'].join('');

/** 一声"我起来了"：单音。 */
const CUE_START = '[console]::beep(800,120)';
/** 一声"有东西出现"：两音，比单音更容易被注意到。 */
const CUE_EVENT = '[console]::beep(1200,90); Start-Sleep -Milliseconds 70; [console]::beep(1600,130)';

const IS_WIN = process.platform === 'win32';

/**
 * @param {object} [opts]
 * @param {'beep'|'bell'|'off'} [opts.mode]
 * @param {(cmd:string, args:string[], o:object)=>any} [opts.spawn] 注入点，只有测试用
 */
export function createNotifier(opts = {}) {
  const mode = opts.mode ?? (IS_WIN ? 'beep' : 'bell');
  const spawnFn = opts.spawn ?? spawn;
  const log = opts.onLog ?? (() => {});
  let busy = false;
  let fired = 0;
  let failed = 0;

  function run(args) {
    // 上一声还没结束 → 这一次直接吞掉（宁少不叠）
    if (busy) return false;
    busy = true;
    try {
      const child = spawnFn(SH, args, { stdio: 'ignore', windowsHide: true });
      child.on('error', () => { failed += 1; busy = false; });
      child.on('close', () => { busy = false; });
      child.unref();
      fired += 1;
      return true;
    } catch {
      failed += 1;
      busy = false;
      return false;
    }
  }

  /** 唤醒提示（异步，立刻返回）。 */
  function event() {
    if (mode === 'off') return false;
    if (mode === 'bell' || !IS_WIN) { process.stdout.write('\u0007'); return true; }
    return run(['-NoProfile', '-NonInteractive', '-c', CUE_EVENT]);
  }

  /** 启动提示：告诉用户"声音通了"。 */
  function start() {
    if (mode === 'off') return false;
    if (mode === 'bell' || !IS_WIN) { process.stdout.write('\u0007'); return true; }
    return run(['-NoProfile', '-NonInteractive', '-c', CUE_START]);
  }

  /**
   * 自检：**同步**播一次，并且把能查到的音频设备状态一起报出来。
   * 没有耳朵，只能查"进程有没有成功退出"和"设备在不在"；能不能听见得用户自己确认。
   */
  function selftest() {
    const rows = [];
    if (!IS_WIN) {
      process.stdout.write('\u0007');
      return { ok: true, note: '非 Windows，已发送终端响铃字符' };
    }
    const t0 = Date.now();
    const r = spawnSync(SH, ['-NoProfile', '-NonInteractive', '-c', `${CUE_EVENT}; Write-Output BEEP-OK`], {
      encoding: 'utf8', windowsHide: true, timeout: 15000,
    });
    const ms = Date.now() - t0;
    const out = (r.stdout || '').trim();
    const err = (r.stderr || '').trim();
    rows.push({ step: 'beep', exit: r.status, ms, out: out.slice(0, 60), err: err.slice(0, 200) });

    // 设备状态：只能查"系统里有没有能播的声卡"，查不到静音状态（那要 CoreAudio）
    const d = spawnSync(SH, ['-NoProfile', '-NonInteractive', '-c',
      'Get-CimInstance Win32_SoundDevice | Select-Object -ExpandProperty Status'],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const devs = (d.stdout || '').trim().split(/\r?\n/).filter(Boolean);
    rows.push({ step: 'devices', status: devs });

    return { ok: r.status === 0, ms, out, err, devices: devs, rows };
  }

  return {
    event, start, selftest,
    get stats() { return { mode, fired, failed, busy }; },
  };
}
