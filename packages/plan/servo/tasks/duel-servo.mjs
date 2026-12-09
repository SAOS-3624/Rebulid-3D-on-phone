/**
 * tasks/duel-servo.mjs — **打一只怪的"内环伺服"版本**（`--servo`）。
 *
 * 和 `mc/combat.mjs` + `mc/act-discrete.mjs` 那条离散路线**并列存在**，
 * 靠 `--servo` 切换 —— A/B 必须有对照，这是交接文档 §5 的硬要求。
 *
 * ```
 * 生产者（12~16 Hz）        消费者（固定 20~30 Hz）
 * grab → 模型 → AgentState  →  servo.step → safety.check → 发包
 * ```
 *
 * ## 为什么是两个循环
 *
 * 抓帧 25~40 ms + 推理 15~40 ms ⇒ 感知封顶 ~16 Hz，而控制要 20~30 Hz。
 * 硬塞进一个循环 = 控制频率被感知拖到 16 Hz，且每拍都要等两张图。
 * 拆开之后：感知**永远在采**，控制**永远读最新快照**（宁可读 30 ms 前的，也不等）。
 *
 * ## 这一层不做的事
 *
 * - 不读 RCON 做决策（自位置采样 2 Hz 只喂 `state.self` 给安全闸和日志）
 * - 不发 `walk {m}`（阻塞）—— 只有 `moveHold / aim / attackPulse / sprint`
 * - 不 `sleep` 等冷却（攻击冷却在 `servo` 的 `nextAttackAt` 里）
 *
 * ## 命中确认（M4）只**测**不**控**
 *
 * 挥手之后看框面积有没有掉（击退）或框内有没有红闪（受伤 overlay），
 * 记 `hits / whiffs` 进报告。**暂时不用它改动作** —— 没有真服数据之前，
 * 让一个没验过的反馈环去改控制，比没有反馈更危险。
 */

import { asFrame, wrap180 } from '../../../visual/semantic/detect.mjs';
import { pickMobTarget, describeMobTarget } from '../../../visual/semantic/perceive/mobs.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
/**
 * **让出一拍宏任务**。
 *
 * 🔴 不是洁癖：生产者里的 `await grab()` / `await detect()` 如果**同步就 resolve**
 * （缓存帧、假驱动、离线回放），整个 `while` 只会消耗微任务队列 ——
 * `setTimeout` 永远排不上，消费者的固定节拍直接被饿死（实测：测试 90 s 不退出）。
 * 真机上抓帧是真 IO，所以看不出来；越是"跑得顺"的环境越会踩。
 */
const yieldNow = () => new Promise((r) => setImmediate(r));

/**
 * 框内"红闪"强度：受伤 overlay 会把目标区域整体推向红。
 * 返回 `R − B` 的均值（0~255）。
 */
function redFlashOf(frame, box) {
  const f = asFrame(frame);
  if (!f || !box) return null;
  const x0 = Math.max(0, Math.round(box[0]));
  const y0 = Math.max(0, Math.round(box[1]));
  const x1 = Math.min(f.w - 1, Math.round(box[2]));
  const y1 = Math.min(f.h - 1, Math.round(box[3]));
  const ch = f.channels ?? 3;
  let sum = 0;
  let n = 0;
  for (let y = y0; y <= y1; y += 3) {
    for (let x = x0; x <= x1; x += 3) {
      const i = (y * f.w + x) * ch;
      sum += f.data[i] - f.data[i + 2];
      n += 1;
    }
  }
  return n ? sum / n : null;
}

/**
 * @param {object} o
 * @param {object} o.env           `openEnv()`
 * @param {(frame:object,opt?:object)=>Promise<object>} o.detect  模型侧车的 `detect`
 * @param {object} o.state         `createState()`
 * @param {object} o.servo         `createServo()`
 * @param {object} o.safety        `createSafety()`
 * @param {number} o.fx
 * @param {{conf:number,confOther:number,allMobs:boolean}} o.pickOpts
 * @param {object} [o.cfg]
 * @param {number} [o.cfg.maxMs=25000]
 * @param {number} [o.cfg.periodMs=33]        控制周期（33 ms ≈ 30 Hz）
 * @param {number} [o.cfg.selfEveryMs=500]    自位置采样（**内环外**）
 * @param {number} [o.cfg.loseFrames=3]       连续几帧没框到算"目标没了"
 * @param {number} [o.cfg.loseRangeM=2.2]     且距离要大于它（贴脸时模型会瞎）
 * @param {number} [o.cfg.neverSeenMs=4000]   一帧都没框到，等这么久判 `no-target`
 * @param {object} [o.metrics]     共享计数器（`firstAttackAt`，给报告算锁定耗时）
 * @param {(e:object)=>void} [o.onEvent]      状态迁移事件
 * @param {(s:string)=>void} [o.onLog]
 */
export async function runDuelServo(o) {
  const {
    env, detect, state, servo, safety, fx, pickOpts,
    metrics = null, onEvent = () => {}, onLog = () => {},
  } = o;
  const cfg = o.cfg ?? {};
  const maxMs = cfg.maxMs ?? 25000;
  const periodMs = cfg.periodMs ?? 33;
  /** 自位置采样：250 ms（掉台判据要在 1 s 内反应过来） */
  const selfEveryMs = cfg.selfEveryMs ?? 250;
  const loseFrames = cfg.loseFrames ?? 3;
  const loseRangeM = cfg.loseRangeM ?? 2.2;
  const neverSeenMs = cfg.neverSeenMs ?? 4000;

  const { drv, grab, rc, posOf, user, yawBook } = env;
  const t0 = Date.now();
  let running = true;
  let stopReason = null;

  const tick = { last: null, prevMove: 0, prevSprint: false };
  const rows = [];
  const periods = [];
  const attackTimes = [];
  const stats = {
    ticks: 0, frames: 0, boxesSeen: 0, attacks: 0, hits: 0, whiffs: 0, lastRange: null, lastCls: null, minY: null,
  };
  let lastAttackAt = null;
  let flashBefore = null;

  /** 生产者：一直采，采到就叫停 */
  async function feed() {
    while (running) {
      await yieldNow();
      const f = asFrame(await grab());
      if (!f) { await sleep(5); continue; }
      const r = await detect(f, { conf: pickOpts.conf });
      stats.frames += 1;
      if (!r?.ok) { await sleep(5); continue; }
      const cands = pickMobTarget(r.boxes, { W: f.w, H: f.h }, pickOpts);
      const mobs = cands.slice(0, 3).map((b) => {
        const est = describeMobTarget(b, f, fx, 0);
        return {
          cls: b.name,
          conf: b.conf,
          box: [b.x0, b.y0, b.x1, b.y1],
          offDeg: est.offDeg,
          rangeM: est.rangeM,
          hPx: b.y1 - b.y0,
          pitchDeg: est.pitchTarget,
          /** 红闪基准（受伤 overlay 会让 R−B 跳起来） */
          red: redFlashOf(f, [b.x0, b.y0, b.x1, b.y1]),
        };
      });
      if (mobs.length) {
        stats.boxesSeen += 1;
        /** 锁定耗时的起点（第一次看见目标）；外环的 `firstSeenMs` 靠它 */
        if (metrics && (metrics.lockSeenAt === null || metrics.lockSeenAt === undefined)) {
          metrics.lockSeenAt = Date.now();
        }
        stats.lastRange = mobs[0].rangeM;
        stats.lastCls = mobs[0].cls;
      }
      /**
       * **命中确认（只测不控）**：挥手后 350 ms 内，如果框内 R−B 比挥之前跳了 12 以上，
       * 或者框面积掉了 25% 以上（击退），记一次 hit。
       */
      if (lastAttackAt !== null && Date.now() - lastAttackAt < 350 && mobs.length) {
        const m = mobs[0];
        const drop = tick.lastBoxArea ? 1 - ((m.box[2] - m.box[0]) * (m.box[3] - m.box[1])) / tick.lastBoxArea : 0;
        if ((flashBefore !== null && m.red !== null && m.red - flashBefore > 12) || drop > 0.25) {
          if (!tick.hitCounted) { stats.hits += 1; tick.hitCounted = true; onEvent({ ev: 'hit' }); }
        }
      }
      if (lastAttackAt !== null && Date.now() - lastAttackAt >= 350 && !tick.hitCounted && tick.attackedOnce) {
        stats.whiffs += 1;
        onEvent({ ev: 'whiff' });
        tick.hitCounted = true;
      }
      if (mobs.length) {
        tick.lastBoxArea = (mobs[0].box[2] - mobs[0].box[0]) * (mobs[0].box[3] - mobs[0].box[1]);
        flashBefore = mobs[0].red;
      } else {
        tick.lastBoxArea = null;
        flashBefore = null;
      }
      state.update({ t: Date.now(), mobs }, Date.now());
    }
  }

  /** 自位置采样：2 Hz，**只喂安全闸和日志**（真值不进决策） */
  async function sampleSelf() {
    let last = 0;
    while (running) {
      /**
       * 🔴 睡要**切片**（≤100 ms）。一觉睡满 `selfEveryMs` 的话，
       * `stop` 之后这个循环还要再睡 500 ms 才肯退出 —— 收工会被它拖住。
       */
      if (Date.now() - last >= selfEveryMs) {
        last = Date.now();
        const p = await posOf(user);
        if (p) {
          const hp = Number((await rc(`data get entity ${user} Health`)).match(/([\d.]+)[fFdDsS]?$/)?.[1]);
          if (stats.minY === null || p.y < stats.minY) stats.minY = p.y;
          state.update({
            t: Date.now(),
            self: {
              x: p.x, y: p.y, z: p.z, hp: Number.isFinite(hp) ? hp : null, yaw: yawBook.yaw,
            },
          }, Date.now());
        }
      }
      await sleep(100);
    }
  }

  /** 一条 Command → 协议包（**全非阻塞**） */
  async function apply(cmd) {
    if (cmd.turnDeg || cmd.dpitch) {
      await drv.run('aim', { dyaw: cmd.turnDeg, dpitch: cmd.dpitch }, { timeoutMs: 1000 });
      state.noteApplied(cmd);
      yawBook.yaw = wrap180(yawBook.yaw + (cmd.turnDeg || 0));
    }
    if (cmd.move !== tick.prevMove) {
      await drv.run('moveHold', {
        dir: cmd.move >= 0 ? 'forward' : 'backward', on: cmd.move !== 0,
      }, { timeoutMs: 1000 });
      if (cmd.move === 0) {
        // 松手时把两个方向都松开（换向那一拍尤其重要）
        await drv.run('moveHold', { dir: cmd.move >= 0 ? 'backward' : 'forward', on: false }, { timeoutMs: 1000 });
      }
      tick.prevMove = cmd.move;
    }
    if (cmd.sprint !== tick.prevSprint) {
      await drv.run('sprint', { state: cmd.sprint ? 'start' : 'stop' }, { timeoutMs: 1000 });
      tick.prevSprint = cmd.sprint;
    }
    if (cmd.attack) {
      await drv.run('attackPulse', {}, { timeoutMs: 1000 });
      stats.attacks += 1;
      /** 锁定耗时的终点（第一次真的挥出去）；离散模式那边在 `act-discrete` 里记 */
      if (metrics && metrics.firstAttackAt === null) metrics.firstAttackAt = Date.now();
      attackTimes.push(Date.now() - t0);
      lastAttackAt = Date.now();
      tick.hitCounted = false;
      tick.attackedOnce = true;
    }
  }

  onEvent({ ev: 'start' });
  const feeding = feed();
  const sampling = sampleSelf();

  /** 消费者：固定节拍。**超时就跳过不补**（Windows 定时器精度 ~15 ms，补会把节奏拖垮） */
  let nextAt = Date.now();
  while (running) {
    const now = Date.now();
    if (now - t0 > maxMs) { stopReason = 'timeout'; break; }
    /**
     * 目标没了：连续几帧没框到 + **以前真的框到过** + 不在贴脸盲区。
     *
     * 🔴 少了中间那条会出现"开局 3 帧空白就判 target-gone"（真机第一次跑就是 2.5 s 收工）：
     * 竞技台刚建好、客户端还在渲染，前两三帧没框到很正常，那叫"还没看见"，不叫"没了"。
     */
    if (stats.boxesSeen > 0 && state.missStreak >= loseFrames) {
      /**
       * 🔴 **看不见就先退，别急着判死**。
       *
       * 真机踩了三遍：僵尸贴到 1.2 m 时模型必瞎（v2b 的训练槽位从 1.5 m 起），
       * 而"上一帧距离"可能还是 2.5 m —— 拿它做判据会直接 `target-gone`，
       * 明明僵尸就在脸上、只挨了一刀。
       *
       * 所以不管多远，**先退 2 m 再看一眼**（v1 验证过的老办法），最多两次。
       * 退完把 miss 计数清零，否则退完立刻又触发。
       */
      if ((tick.backoffs ?? 0) < 2) {
        tick.backoffs = (tick.backoffs ?? 0) + 1;
        onEvent({ ev: 'backoff' });
        await drv.run('walk', { m: -2.0 }, { timeoutMs: 3000 });
        state.clearMiss();
        continue;
      }
      stopReason = 'target-gone';
      break;
    }
    if (stats.boxesSeen === 0 && now - t0 > neverSeenMs) { stopReason = 'no-target'; break; }
    if (now < nextAt) { await sleep(Math.min(nextAt - now, 4)); continue; }

    const dt = tick.last === null ? null : now - tick.last;
    if (dt !== null) periods.push(dt);
    tick.last = now;
    nextAt += periodMs;
    /** 落后超过三拍就重新对齐（别试图"补上"，那只会更晚） */
    if (now - nextAt > periodMs * 3) nextAt = now + periodMs;

    const snapState = state.get(now);
    const cmd = safety.check(snapState, servo.step(snapState, now), now);
    if (cmd.veto?.includes('fell-off')) { stopReason = 'fell-off'; break; }
    await apply(cmd);
    stats.ticks += 1;

    /** 每 10 拍记一行（别把几万帧全写进报告） */
    if (stats.ticks % 10 === 0) {
      rows.push({
        t: now - t0,
        tick: stats.ticks,
        periodMs: dt,
        src: 'servo',
        /** 误差（度，正 = 该往右转）；`null` = 这拍没目标 */
        err: Number.isFinite(snapState.target?.err) ? +snapState.target.err.toFixed(1) : null,
        brg: snapState.target?.brg ?? null,
        range: snapState.target?.rangePred ?? null,
        age: snapState.target?.age ?? null,
        move: cmd.move,
        atk: cmd.attack ? 1 : 0,
        reason: cmd.reason,
      });
    }
  }

  running = false;
  onEvent({ ev: 'stop', reason: stopReason });
  /** 收尾：松手 + 等两个后台循环退出 */
  try {
    await drv.run('moveHold', { dir: 'forward', on: false }, { timeoutMs: 1000 });
    await drv.run('moveHold', { dir: 'backward', on: false }, { timeoutMs: 1000 });
    await drv.run('sprint', { state: 'stop' }, { timeoutMs: 1000 });
  } catch { /* 松手失败不该盖住真正的原因 */ }
  await Promise.allSettled([feeding, sampling]);

  const gaps = attackTimes.slice(1).map((t, i) => t - attackTimes[i]);
  const wallMs = Date.now() - t0;
  const ok = stopReason === 'target-gone';
  onLog(`内环：${stats.ticks} 拍 / ${stats.frames} 帧 · 挥 ${stats.attacks} 刀（间隔中位 ${median(gaps) ?? '—'} ms）`
    + ` · 命中 ${stats.hits} / 空 ${stats.whiffs}`);
  return {
    ok,
    reason: stopReason,
    wallMs,
    rows,
    stats: {
      ...stats,
      periods,
      attacks: stats.attacks,
      attackGaps: gaps,
      periodP50: median(periods),
      periodP95: percentile(periods, 0.95),
      attackGapP50: median(gaps),
    },
  };
}

function median(a) {
  if (!a.length) return null;
  const s = a.slice().sort((x, y) => x - y);
  return s[s.length >> 1];
}
function percentile(a, p) {
  if (!a.length) return null;
  const s = a.slice().sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}
