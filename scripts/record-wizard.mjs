#!/usr/bin/env node
/**
 * record-wizard.mjs — 给"不会用命令行"的人：双击 `录制素材.cmd` 就进这里。
 *
 * 它只做三件事：问这次录哪一段 → 调 `record()` → **把自检结果说人话**。
 *
 * 也能直接用命令行跑（调试/脚本用）：
 *   node scripts/record-wizard.mjs --clip base --minutes 10 --wait 0
 */

import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { record, probeSeconds } from './record.mjs';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const FOOTAGE = process.env.PLAYNOW_FOOTAGE || resolve(ROOT, '..', 'footage');

/** 四段素材。`still` = 站着别动，`play` = 照平时玩。 */
const CLIPS = [
  { key: 'base', title: '屋里 / 基地里', mode: 'still', tip: '站在屋子里，别打怪、别开背包、别切窗口' },
  { key: 'field', title: '开阔地 / 草地', mode: 'still', tip: '最吵的一档。站着看风景就行，别往前走' },
  { key: 'night', title: '换个时段', mode: 'still', tip: '傍晚 / 矿洞 / 下雨都行，找个跟前面不一样的地方' },
  { key: 'events', title: '有事的那次', mode: 'play', tip: '照平时玩：怪走近、丢东西、挖/放方块、开箱子、被打一下' },
];

const pad = (s, n) => String(s).padEnd(n);
const mb = (p) => `${(statSync(p).size / 1024 / 1024).toFixed(0)} MB`;

function parseArgs(argv) {
  const a = { clip: null, minutes: null, wait: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--clip') a.clip = argv[++i];
    else if (argv[i] === '--minutes') a.minutes = Number(argv[++i]);
    else if (argv[i] === '--wait') a.wait = Number(argv[++i]);
  }
  return a;
}

/** ffmpeg 在不在 PATH 里 —— 不在就直说，别让人对着黑窗口发呆。 */
function ffmpegOk() {
  const r = spawnSync(process.env.DSH_FFMPEG_PATH || 'ffmpeg', ['-version'], {
    stdio: 'ignore', windowsHide: true, timeout: 15000,
  });
  return r.status === 0;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));

  if (!ffmpegOk()) {
    console.error('\n  [x] 找不到 ffmpeg。');
    console.error('      要么把 ffmpeg 加进 PATH，要么设环境变量 DSH_FFMPEG_PATH 指向 ffmpeg.exe。');
    console.error('      然后把这句话原样发给 AI：「ffmpeg 找不到」。');
    process.exitCode = 1;
    return;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });

  console.log('');
  console.log('  PlayNow · 录素材');
  console.log('  ' + '-'.repeat(52));
  console.log(`  素材存到：${FOOTAGE}`);
  console.log('');

  // 素材清单 + 状态（能不能播放也验一遍，坏文件不算录过）
  const files = CLIPS.map((c) => join(FOOTAGE, `${c.key}.mp4`));
  const state = files.map((f) => {
    if (!existsSync(f)) return { done: false, label: '未录' };
    const sec = probeSeconds(f);
    if (sec == null) return { done: false, label: `上次录坏了（${mb(f)}）` };
    return { done: true, label: `已录 ${(sec / 60).toFixed(1)} 分钟` };
  });
  CLIPS.forEach((c, i) => {
    console.log(`   ${i + 1}) ${pad(c.key, 7)} ${pad(c.title, 16)} ${state[i].label}`);
  });
  console.log('');
  console.log('  说明：base / field / night 三段要「站着别动」；events 那段「照平时玩」。');
  console.log('       四段都录完，回对话里说一句「录好了」就行。');
  console.log('');

  // 选哪一段
  let idx = -1;
  if (a.clip) {
    idx = CLIPS.findIndex((c) => c.key === a.clip);
    if (idx < 0) throw new Error(`没有这一段：${a.clip}（可选 ${CLIPS.map((c) => c.key).join(' / ')}）`);
  } else {
    for (;;) {
      const ans = (await rl.question('  录哪一段？输入 1-4（直接回车 = 退出）：')).trim();
      if (!ans) { rl.close(); console.log('\n  已退出，什么都没录。'); return; }
      const n = Number(ans);
      if (Number.isInteger(n) && n >= 1 && n <= CLIPS.length) { idx = n - 1; break; }
      console.log('  请输 1、2、3 或 4。');
    }
  }

  const clip = CLIPS[idx];
  const out = files[idx];

  // 时长
  let minutes = a.minutes ?? 10;
  if (a.minutes == null) {
    const ans = (await rl.question(`  录多久？直接回车 = ${minutes} 分钟：`)).trim();
    if (ans) {
      const v = Number(ans);
      if (!(v > 0 && v <= 120)) { rl.close(); console.log('\n  分钟数要在 1-120 之间，已退出。'); return; }
      minutes = v;
    }
  }

  // 已有可播放的文件 → 问要不要覆盖
  if (state[idx].done && a.minutes == null) {
    const ans = (await rl.question(`  ${clip.key}.mp4 已经录好了（${state[idx].label}），重录覆盖吗？(y/N)：`))
      .trim().toLowerCase();
    if (ans !== 'y') { rl.close(); console.log('\n  没覆盖，已退出。'); return; }
  }

  // 录前交代清楚 —— 用户上一次就是"看不见任何变化"才以为没在录
  console.log('');
  console.log('  ' + '-'.repeat(52));
  console.log(`  要录：${clip.key}（${clip.title}）· ${minutes} 分钟`);
  console.log(`  这一段的玩法：${clip.tip}`);
  console.log('');
  console.log('  开始之后：');
  console.log('    · 按完回车有 5 秒倒计时，**这 5 秒一定要 Alt+Tab 切到游戏**');
  console.log('      抓的是"桌面上显示的东西"，游戏在后台/被挡住，录到的就是别的窗口');
  console.log('    · 切过去之后就别碰键鼠了，也别再切窗口');
  console.log('    · 游戏画面**不会有任何变化**，也没有红点/边框，这是正常的');
  console.log('    · 这个黑窗口的标题会变成「● 录制中 03:12 / 10:00」，切出去也能看到');
  console.log('    · 开始会"叮"一声；结束会"叮叮叮"三声');
  console.log('    · 别关这个窗口。真要提前停就按 Ctrl+C，文件也能用');
  console.log('    · 桌面上的聊天软件先关掉（弹一下就算一次"事件"）');
  console.log('    · 游戏要窗口化或无边框，独占全屏抓出来是黑的');
  console.log('  ' + '-'.repeat(52));
  if (a.wait == null) await rl.question('\n  准备好了按回车，然后 5 秒内切到游戏窗口…');
  rl.close();

  console.log('');
  const r = await record({ out, minutes, waitSec: a.wait ?? 5 });

  console.log('');
  console.log('  ' + '='.repeat(52));
  if (r.ok) {
    console.log(`  ✓ 录好了：${r.path}`);
    console.log(`    ${(r.seconds / 60).toFixed(1)} 分钟 · ${mb(r.path)} · 画面亮度 ${r.luma}/255（正常）`);
  } else {
    console.log('  ✗ 这段**不能用**，别当成录完了：');
    for (const p of r.problems) console.log(`    · ${p}`);
    if (r.seconds) console.log(`    文件在：${r.path}（${(r.seconds / 60).toFixed(1)} 分钟）`);
  }
  if (r.preview) {
    console.log('');
    console.log(`  看一眼这张图，确认录的是**游戏画面**而不是别的窗口：`);
    console.log(`    ${r.preview}`);
  }

  const left = CLIPS.filter((c, i) => !state[i].done && i !== idx);
  if (r.ok && left.length) {
    console.log(`  还剩 ${left.length} 段：${left.map((c) => c.key).join(' / ')}`);
    console.log('  再双击一次「录制素材.cmd」录下一段。');
  } else if (r.ok) {
    console.log('  四段都齐了，回对话里说一句「录好了」。');
  } else {
    console.log('  把上面这几行原样发给 AI，别自己猜。');
  }
  console.log('  ' + '='.repeat(52));
}

// Ctrl+C：别让窗口直接消失（record() 内部会把 ffmpeg 收尾）
process.on('SIGINT', () => {
  console.log('\n\n  已中断。若正在录，文件已保存到上面那个路径。');
  process.exit(0);
});

main().catch((e) => {
  console.error(`\n  [出错] ${e?.message || e}`);
  process.exitCode = 1;
});
