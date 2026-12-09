#!/usr/bin/env node
/**
 * keyboard-selftest.mjs — **P1 的验收**：真的动键鼠，然后把落点读回来逐字比对。
 *
 * 为什么不用记事本当目标：Win11 的记事本是"多标签 + 会话恢复"的现代应用，
 * (a) 输入快一点会吞键，(b) 每次开临时文件都并进同一个窗口，删了临时目录它还会去恢复，
 * 弹"系统找不到指定的路径"（踩过，留了一屏空标签）。所以主目标用
 * `test/fixtures/kb-target.ps1`：一个只有多行文本框的窗口，每 100ms 把全文落盘。
 *
 * 会做的事（都要 --yes）：
 *   1. 混排文本（ASCII / 空格 / 大写 / 符号 / 中文 / 换行）逐字比对
 *   3. 焦点切走：打到一半把目标窗口关掉（下面的窗口自动顶上来）→ 立刻取消，
 *      且**下面那个窗口一个字都没收到**
 *   4. 白名单：窗口不在名单 → 一个键都不发
 *   5. 暂停：pause 立刻松手、暂停期间零输入；resume 能继续
 *   6. 速率闸：走真队列，10 次按键的实际耗时 ≥ 理论下限
 *
 * ⚠️ 3 用的是"关窗口"而不是"激活另一个窗口"：Windows 有前台锁，后台进程 SetForegroundWindow
 * 时灵时不灵，用 AttachThreadInput 硬抢可能把输入队列挂住（踩过一次）。关窗口让系统自己换前台，
 * 既真实又不会挂。
 *
 * 用法：node scripts/keyboard-selftest.mjs --yes
 * 退出码：0 全过；1 有失败；2 前置条件不满足
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDriver } from '../apps/mc-now/drivers/keyboard/index.js';
import { spawnHost } from '../apps/mc-now/drivers/keyboard/host.js';
import { createQueue } from '../apps/mc-now/actions/queue.js';
import { createSafety } from '../apps/mc-now/actions/safety.js';
import { resolveParams } from '../packages/core/params.js';

const PS = 'powershell.exe';
const TARGET = fileURLToPath(new URL('../test/fixtures/kb-target.ps1', import.meta.url));

const argv = process.argv.slice(2);
const has = (k) => argv.includes(`--${k}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const line = (s = '') => process.stdout.write(`${s}\n`);

if (!has('yes')) {
  line('这个脚本会真的往窗口里打字（抢焦点）。要先明确同意：');
  line('');
  line('  node scripts/keyboard-selftest.mjs --yes');
  process.exit(1);
}
if (process.platform !== 'win32') {
  line('keyboard driver 只在 Windows 上实现（SendInput）。');
  process.exit(2);
}

const P = resolveParams({}).values.action;
const dir = mkdtempSync(join(tmpdir(), 'dsh-kb-'));
const procs = [];
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  line(`  ${ok ? '✓' : '✗'} ${name}${detail ? `  ${detail}` : ''}`);
  return ok;
};

let seq = 0;
function startTarget(tag) {
  seq += 1;
  const token = `kbt${tag}${process.pid}_${seq}`;
  const out = join(dir, `${token}.txt`);
  const ready = join(dir, `${token}.ready`);
  const p = spawn(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', TARGET,
    '-Token', token, '-Out', out, '-ReadyFile', ready], { stdio: 'ignore', windowsHide: true });
  procs.push(p);
  return { token, out, ready, proc: p };
}

const readText = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
/** 换行在 Windows 控件里是 \r\n，比对前统一成 \n（内容对不对看字符，不看行尾风格）。 */
const norm = (s) => String(s).replace(/\r\n/g, '\n');

const env = { host: null };

async function waitReady(t, timeoutMs = 12000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (existsSync(t.ready)) return true;
    await sleep(60);
  }
  return false;
}

async function foreground() {
  const r = await env.host.send({ op: 'foreground' }, { timeoutMs: 2000 });
  return r?.ok ? String(r.title ?? '') : '';
}

async function waitForeground(token, timeoutMs = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if ((await foreground()).includes(token)) return true;
    await sleep(80);
  }
  return false;
}

const TEXT = 'dsh-play-now P1 验收 0123456789\nAbC ~!@#$%^&*()_+{}[]\n中文混排 abc 结尾';

try {
  line('P1 键盘驱动验收（真注入）');
  line('');

  // ── 0. 宿主 ──
  const t0 = Date.now();
  env.host = spawnHost({});
  const ready = await env.host.waitReady(20000);
  check('PowerShell 宿主起来了', ready, `${Date.now() - t0}ms`);
  if (!ready) {
    line(`  stderr: ${env.host.stderrTail.join(' | ')}`);
    throw new Error('宿主没起来');
  }

  // ── 1. 假目标：混排文本 ──
  const A = startTarget('A');
  await waitReady(A);
  await sleep(300);
  check('假目标窗口在前台', await waitForeground(A.token), `「${A.token}」`);

  const driverA = createDriver({
    host: env.host, windowTitle: A.token, scanCodes: false,
    params: { ...P, focusPollMs: 50, injectGapMs: 6 },
  });
  await driverA.init();

  const tType = Date.now();
  const rType = await driverA.run('type_text', { text: TEXT });
  const typeMs = Date.now() - tType;
  const injectedAfterType = driverA.injected;
  await sleep(400);
  const gotA = readText(A.out);
  check(`${TEXT.length} 字混排逐字一致`, norm(gotA) === norm(TEXT),
    norm(gotA) === norm(TEXT)
      ? `${TEXT.length} 字 / ${typeMs}ms / ${(typeMs / TEXT.length).toFixed(2)}ms 每字 / ${injectedAfterType} 次注入`
      : `读到 ${norm(gotA).length} 字`);
  if (norm(gotA) !== norm(TEXT)) {
    line(`    期望 ${JSON.stringify(norm(TEXT))}`);
    line(`    实际 ${JSON.stringify(norm(gotA))}`);
    line(`    type 返回 ${JSON.stringify(rType)}`);
  }

  // ── 2. （已删）记事本冒烟 ──
  // 原来这里拿记事本当"第三方应用"验证，结果踩了个大坑：Win11 记事本是**多标签**的，
  // 每次 `notepad.exe <临时文件>` 都并进同一个窗口，测试结束删掉临时目录之后，
  // 它下次启动会去恢复那些不存在的文件，弹"系统找不到指定的路径"，还留着十几个空标签。
  // 结论：记事本不适合当测试目标（不是我们的 bug，是它的会话恢复）。真实第三方应用的
  // 输入路径和假目标的 Edit 控件是同一条 WM_CHAR，假目标已经覆盖。

  // ── 3. 焦点切走：目标窗口消失 → 立刻取消，下面的窗口零错投 ──
  const B = startTarget('B');          // 先开 B（在下面）
  await waitReady(B);
  await sleep(200);
  const C = startTarget('C');          // 再开 C（在上面，前台）
  await waitReady(C);
  await sleep(300);
  const cIsFront = await waitForeground(C.token, 4000);
  check('新目标 C 在前台', cIsFront, `「${C.token}」`);

  const driverC = createDriver({
    host: env.host, windowTitle: C.token, scanCodes: false,
    params: { ...P, focusPollMs: 40, injectGapMs: 6 },
  });
  await driverC.init();

  const typing = driverC.run('type_text', { text: 'z'.repeat(200) });
  await sleep(120);                    // 先打十几个字
  const tSteal = Date.now();
  try { C.proc.kill(); } catch { /* ignore */ }
  const rSteal = await typing;
  const stealMs = Date.now() - tSteal;
  await sleep(400);
  const gotB = readText(B.out);
  check('目标窗口没了 → 立刻取消并松手',
    rSteal.ok === false && rSteal.reason === 'focus_lost',
    `${stealMs}ms / ${rSteal.reason ?? rSteal.detail}`);
  check('顶上来那个窗口一个字都没收到', gotB.length === 0, gotB.length ? `收到 ${gotB.length} 字` : '0 字');

  // ── 4. 白名单：不在名单 → 零注入 ──
  const bogus = createDriver({ host: env.host, windowTitle: '这个窗口绝对不存在-42', params: { ...P, focusPollMs: 50 } });
  const rBogus = await bogus.run('key_press', { key: 'W' });
  check('窗口不在白名单 → 一个键都不发', rBogus.reason === 'focus_lost' && bogus.injected === 0, rBogus.reason);

  // ── 5. 暂停 / 恢复（用新窗口 D）──
  const D = startTarget('D');
  await waitReady(D);
  await sleep(300);
  check('新目标 D 在前台', await waitForeground(D.token), `「${D.token}」`);

  const driverD = createDriver({
    host: env.host, windowTitle: D.token, scanCodes: false,
    params: { ...P, focusPollMs: 40, injectGapMs: 6 },
  });
  driverD.pause();
  const rPaused = await driverD.run('key_press', { key: 'W' });
  check('暂停期间拒绝注入', rPaused.ok === false && rPaused.reason === 'cancelled', rPaused.reason);
  await sleep(150);
  const pausedText = readText(D.out);
  check('暂停期间一个字都没打进去', pausedText.length === 0, `${pausedText.length} 字`);

  driverD.resume();
  const rResumed = await driverD.run('key_press', { key: 'W' });
  await sleep(200);
  const resumedText = norm(readText(D.out));
  check('恢复后能继续', rResumed.ok === true && resumedText === 'w',
    `type=${rResumed.ok}/${rResumed.reason ?? ''}｜文本框=${JSON.stringify(resumedText)}｜注入 ${driverD.injected} 次`);

  // ── 6. 速率闸：走真队列（live + injectInput）──
  const safety = createSafety({ live: true, capabilities: { injectInput: true }, params: P });
  const queue = createQueue({ driver: driverD, safety, params: P });
  const tRate = Date.now();
  const rs = await Promise.all(Array.from({ length: 10 }, () => queue.push({
    actionId: 'key_press', args: { key: 'A', times: 1 }, risk: 'move',
  })));
  const rateMs = Date.now() - tRate;
  const floor = 9 * P.injectMinGapMs;
  check('速率闸生效（10 次按键排队）',
    rs.every((r) => r.ok) && rateMs >= floor,
    `${rateMs}ms，下限 ${floor}ms（每 ${P.injectMinGapMs}ms 最多 1 次）`
    + (rs.some((r) => !r.ok) ? `｜失败：${rs.find((r) => !r.ok)?.reason}` : ''));

  line('');
  line(`真实注入次数：${driverA.injected + driverC.injected + driverD.injected}`);
  line(`宿主坏行：${env.host.badLines}｜stderr 行：${env.host.stderrTail.length}`);
} catch (e) {
  check('验收没跑完', false, e?.message ?? String(e));
} finally {
  try { if (env.host) await env.host.close(); } catch { /* host 的 finally 会松键 */ }
  for (const p of procs) { try { p.kill(); } catch { /* ignore */ } }
  await sleep(300);
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

line('');
const bad = results.filter((r) => !r.ok);
line(bad.length ? `✗ ${bad.length}/${results.length} 项没过` : `✓ ${results.length} 项全过`);
process.exit(bad.length ? 1 : 0);
