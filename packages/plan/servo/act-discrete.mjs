/**
 * mc/act-discrete.mjs — **离散模式的驱动适配层**：把 `combat.fight` 要的
 * `look / goto / attack / wait` 翻译成"纯视觉能做的事"。
 *
 * 从 `tools/vision-combat.mjs` 里搬出来的（和 `mc/sense.mjs` 是一对）。
 * 这一层是**要被内环伺服取代的那一半**（M3 之后 `--servo` 走另一条路），
 * 但只要它还在，`combat.mjs` 那个"看一眼走一步"的对照组就还能跑 —— A/B 全靠它。
 *
 * ## 三个翻译（都在"纯视觉"这个约束下逼出来的）
 *
 * | `combat.fight` 想要 | 现实里能给什么 |
 * |---|---|
 * | `look {yaw: 绝对角}` | 相对 `turn` + 自己记账的 `yawBook`（驱动只写不读） |
 * | `goto {x,y,z}` | **没有世界坐标**：朝当前方位走一小步，走完重看 |
 * | 走近时顺便避障 | 上一轮同一对视差图算出来的扇区（`pickHeading`） |
 *
 * ## 🔴 三条"改了就更糟"的地方（都有实测数字，别乱动）
 *
 * 1. **2.6~3.3 m 这一段故意不走**：僵尸自己会冲过来（3.9 m/s），迎上去等于把 1 s 的
 *    感知间隙直接烧掉，下一轮就贴脸，然后 4 下里空 3 下。
 * 2. **近身只许朝目标走 ≤0.8 m，一次近身最多 3 m**：方位一旦被碎片带偏 40°，
 *    一步一步走下去就是"离僵尸 20 m、y 从 100 掉到 40"。
 * 3. **跳坎是开环的，必须记账**（`pendingHop`）：跳完没上去就把它当墙绕。
 *    这一条正是"没有内环"的证据 —— M6 会把整套 `pendingHop` 删掉。
 */

import { wrap180 } from '../../visual/semantic/detect.mjs';
import { pickHeading, scanLine } from '../../visual/scan.mjs';

/**
 * @param {object} deps
 * @param {object} deps.drv           mcctp 驱动（只写不读）
 * @param {{yaw:number}} deps.yawBook 自记账朝向（会被 `turnTo` 改）
 * @param {(absYaw:number)=>Promise<any>} deps.turnTo
 * @param {object} deps.sense         `createSense(...)`（读 lastRange/closeMode/lastScan…）
 * @param {object} deps.metrics       共享计数器（`firstAttackAt` / `falseTargets`）
 * @param {(cmd:string)=>Promise<string>} deps.rc
 * @param {(who:string)=>Promise<object|null>} deps.posOf
 * @param {(text:string)=>({yaw:number,pitch:number}|null)} deps.parseRotation
 * @param {string} deps.user
 * @param {object} [deps.cfg]
 * @param {number} [deps.cfg.hitRange=2.5]
 * @param {number} [deps.cfg.dist=8]        起始距离（只用于 `plannedStep` 的初值语义）
 * @param {boolean} [deps.cfg.noHop=false]
 * @param {boolean} [deps.cfg.avoid=true]
 * @param {boolean} [deps.cfg.debugScan=false]
 * @param {number} [deps.cfg.fx]
 * @param {(m:string)=>void} [deps.onLog]
 */
export function createDiscreteAct(deps) {
  const {
    drv, yawBook, turnTo, sense, metrics, rc, posOf, parseRotation, user, onLog = () => {}, cfg = {},
  } = deps;
  const HIT_RANGE = cfg.hitRange ?? 2.5;
  const NO_HOP = !!cfg.noHop;
  const AVOID = cfg.avoid !== false;
  const DEBUG_SCAN = !!cfg.debugScan;
  const FX = cfg.fx;
  const log = onLog;

  /**
   * T6 的状态：绕障会不会一直往同一边磨。
   *
   * 墙是斜的时候，每轮都能在**同一侧**找到"勉强够空"的方向，于是沿墙一路滑下去 ——
   * 每轮看起来都有进展，整体上离目标越来越远。唯一的反馈是**距离有没有缩短**。
   */
  let avoidSign = 0;          // 上一次是往哪边偏（+1 右 / −1 左）
  let avoidRange = null;      // 那一次的距离
  let stuckCount = 0;         // 连续"同侧偏 + 没靠近"的次数
  let flipCount = 0;          // 翻过几次边 —— 左右都试过还不行就得退出去

  /**
   * **跳坎是开环的，必须验**：`hop` 只保证"按了前进 + 补了跳"，不保证上去了。
   * 所以跳完记下当时的距离，下一轮再看：没缩短 0.25 m 以上就是没上去。
   * 连续两次没上去 ⇒ 把它当墙绕（`hopMaxH: 0`），不然会一直对着同一道坎跳。
   */
  let pendingHop = null;      // { range, cycle }
  let hopFail = 0;

  /** 这次近身已经走了多少米（上限 3 m） */
  let closeWalk = 0;
  /** 🔴 自记账的 MC 俯仰（正 = 低头） */
  let pitchMC = 0;

  /** 下一步打算走多远（`look` 和 `goto` 都要知道，因为"够不够空"是按这一步算的） */
  const plannedStep = () => {
    const lastRange = sense.lastRange;
    /**
     * 🔴 **近身不给绕障，但允许"缩短到 3.4 m"的小步。**
     * 跟踪一丢就退回远距模式、绕障把 1 m 外的僵尸当成"正前方有墙"，
     * 一路转身走开 ⇒ **y 从 100 走到 67（掉下台子）**。
     */
    if (sense.closeMode) {
      if (!(lastRange > 3.6)) return 0;
      /** 🔴 **一次近身最多走 3 m**（方位被带偏时，3 m 是能兜住的量） */
      if (closeWalk >= 3.0) return 0;
      return Math.max(0.3, Math.min(0.8, lastRange - 3.4));
    }
    /** 🔴 **2.6~3.3 m 这一段故意不走**（见文件头第 1 条） */
    if (!(lastRange > HIT_RANGE + 0.8)) return 0;
    return Math.max(0.4, Math.min(1.2, lastRange - (HIT_RANGE + 0.8)));
  };

  /**
   * **按团块的垂直位置瞄**（近战真正的瞄准）。
   *
   * 之前整个系统只控制 yaw，pitch 永远是 0 —— 视线水平射出。但僵尸的身体中心在地平线
   * **以下**，而且实测 AI 有一次站在 `y=100.47`（眼高 102.09）而僵尸头顶只有 101.95 ——
   * **水平射线从头顶 0.14 m 处掠过，7 刀全是空的**。
   */
  async function aimPitch() {
    const d = Math.max(-22, Math.min(22, sense.pitchTarget - pitchMC));
    if (Math.abs(d) < 1.5) return;
    // 驱动 `look {deg}` 正 = 抬头；MC 正 = 低头。所以要低头 d 度就发 -d
    const r = await drv.run('look', { deg: -d }, { timeoutMs: 4000 });
    if (r.ok) pitchMC += d;
  }

  const driverForFight = {
    async run(action, args = {}, ctx = {}) {
      if (action === 'look') {
        const absTarget = wrap180(Number(args.yaw));
        let abs = absTarget;
        let avoid = null;
        const step = plannedStep();
        /**
         * **转向的同时问一句"这个方向能不能走"**。
         *
         * 扇区是上一轮检测时（同一对视差图）扫出来的，所以它的角度基准是**当时的朝向**
         * `lastScanYaw`；目标方位要换算到这个基准上，选出来的方向也要换算回去。
         * 偏转上限卡在 45°：水平半视场约 56°，偏太多目标就出画。
         */
        const lastScan = sense.lastScan;
        const lastScanYaw = sense.lastScanYaw;
        if (AVOID && !sense.closeMode && !sense.tracker && lastScan && lastScanYaw !== null && step > 0) {
          // 0) 先把上一轮跳坎的结果结账（跳是开环的）
          if (pendingHop && sense.cycleNow > pendingHop.cycle) {
            if (sense.lastRange > pendingHop.range - 0.25) {
              hopFail += 1;
              log(`    上次跳坎没上去（${pendingHop.range.toFixed(1)} → ${sense.lastRange.toFixed(1)} m，第 ${hopFail} 次）`);
            } else hopFail = 0;
            pendingHop = null;
          }
          const goalRel = wrap180(absTarget - lastScanYaw);
          /**
           * `needM` 用**固定前视 2.5 m**，不跟步长走：按步长算会变成"贴到墙根才想起来要绕"。
           */
          const needM = Math.max(2.5, step + 0.8);
          const h = pickHeading(lastScan, {
            goalDeg: goalRel,
            needM,
            maxTurnDeg: 45,
            preferSide: avoidSign,
            hopMaxH: (NO_HOP || hopFail >= 2) ? 0 : 1.3,   // 跳不上去的坎，当墙处理
          });

          // ① 正前方是矮坎 ⇒ 对正，跳过去（不为坎绕路）
          if (h && h.action === 'hop') {
            await turnTo(wrap180(lastScanYaw + h.deg));
            const before = sense.lastRange;
            const hr = await drv.run('hop', { m: 1.2, n: 2 }, { timeoutMs: 12000 });
            pendingHop = { range: before, cycle: sense.cycleNow };
            sense.scaleChanged();
            await sleep(200);
            log(`    跳坎：${(h.topH ?? 0).toFixed(1)} m 高（偏 ${h.turnDeg}°）`
              + ` → ${hr.ok ? '跳了' : '没跳成'}，下一轮看有没有上去`);
            return { ok: true, hopped: true, ...hr };
          }

          // ② 哪儿都过不去 ⇒ 退一步 + 转头重看（别原地顶着墙打转）
          if (!h) {
            await drv.run('walk', { m: -1.0 }, { timeoutMs: 8000 });
            await sleep(140);
            const away = wrap180(yawBook.yaw + (avoidSign <= 0 ? 60 : -60));
            await turnTo(away);
            avoidSign = -avoidSign || 1;
            log(`    全堵死了：退 1 m 转 60°（朝 ${away.toFixed(0)}°）重新看`);
            return { ok: true, boxedIn: true };
          }

          if (Math.abs(h.turnDeg) >= 5) {
            abs = wrap180(lastScanYaw + h.deg);
            avoid = h;
          }
        }
        const yawBefore = yawBook.yaw;
        const r = await turnTo(abs);
        /**
         * **自运动补偿**：向右转 `d` 度 ⇒ 画面里的东西左移 ⇒ 目标的像素列减小：
         * `Δu = −fx·tan(Δyaw)`。不补这一项，一次 15° 的修正就是 135 px 的位移，
         * 超出跟踪器的搜索窗口 ⇒ 白丢一帧。
         */
        const dYaw = wrap180(yawBook.yaw - yawBefore);
        sense.noteTurn(dYaw);
        if (avoid) {
          /**
           * **绕障有没有进展？** 唯一可信的信号是距离。
           * 斜墙会让人"每轮都能在同一侧找到一点空当"→ 沿墙一路滑，越走越远。
           */
          const sign = Math.sign(avoid.turnDeg);
          const improved = avoidRange !== null && sense.lastRange < avoidRange - 0.3;
          if (sign === avoidSign && !improved) stuckCount += 1;
          else stuckCount = 0;
          if (stuckCount >= 2) {
            /** 🔴 **翻边要有上限**：翻一次还是不通，再翻回去就是原地摇。第三次就退出去重找。 */
            flipCount += 1;
            if (flipCount > 2) {
              await drv.run('walk', { m: -1.5 }, { timeoutMs: 9000 });
              await sleep(160);
              const away = wrap180(yawBook.yaw + 120);
              await turnTo(away);
              avoidSign = 0; stuckCount = 0; flipCount = 0; avoidRange = null;
              log(`    左右都绕不通 ⇒ 退 1.5 m、转 120°（朝 ${away.toFixed(0)}°）重新找路`);
              return { ok: true, escaped: true };
            }
            avoidSign = -sign;
            stuckCount = 0;
            log(`    绕行没进展（连着往${sign > 0 ? '右' : '左'}偏且没靠近）`
              + `⇒ 下一轮换另一边（第 ${flipCount} 次翻边）`);
          } else if (!avoidSign) {
            avoidSign = sign;
          }
          avoidRange = sense.lastRange;
          log(`    绕障：朝目标 ${absTarget.toFixed(0)}° → 实际走 ${abs.toFixed(0)}°`
            + `（偏 ${avoid.turnDeg > 0 ? '+' : ''}${avoid.turnDeg}°，该方向 ${Number.isFinite(avoid.near) ? `${avoid.near.toFixed(1)} m 通畅` : '没数据'}）`);
        }
        if (DEBUG_SCAN && lastScan) {
          log(`    扇区 障碍(-80→+80°, 每10°) ${scanLine(lastScan, { step: 2 })}`);
          log(`    扇区 地面断点              ${scanLine(lastScan, { step: 2, mode: 'pit' })}`
            + `  [${lastScan.pts ?? '?'} 点 · 障碍 ${lastScan.obstaclePts} · 地面 ${lastScan.groundPts} · 坑底 ${lastScan.pitPts}]`);
        }
        return r;
      }

      if (action === 'goto') {
        /**
         * 纯视觉没有"目标的世界坐标"，只有距离 ⇒ 只能"朝当前朝向走一小步"。
         * 🔴 **步长必须小**：怪自己会跑过来（实测 1.5 s 能贴掉 3 m），
         * 一次迈 2.5 m 会直接跨到它身上 —— 那时候它糊满屏，什么都测不出来。
         */
        const step = plannedStep();
        if (step <= 0) return { ok: true, skipped: true, step: 0 };
        if (sense.closeMode) closeWalk += step;    // 近身走路的额度记账（上限 3 m）
        const r = await drv.run('walk', { m: step }, { timeoutMs: 12000 });
        // 走完还会往前滑一小段，等站定了再让人看见
        sense.noteWalked();
        /** 走近 1.2 m，目标在画面里的尺度会变 40%+ ⇒ 下一帧必须放宽尺度搜索 */
        sense.scaleChanged();
        await sleep(220);
        return { ...r, step };
      }

      // 连挥 4 下：铁剑 6 伤 ⇒ 3 下 18 血、4 下 24 血。
      // 第 3 下之后僵尸会被击退 1.5 格，第 4 下大概率空 —— 但留着它比"只挥 3 下然后重来一轮"划算。
      //
      // 🔴 **试过在 attack 里追 0.7 m 再补 2 刀，更糟**（20~36 下才打死）：
      // 盲追那 0.7 m 时僵尸已经绕到侧面，补的两刀全空。**必须让 detect 重新给方位**。
      if (action === 'attack') {
        const want = sense.tracker ? 1 : (args.n === 3 ? 4 : (args.n ?? 4));
        await aimPitch();
        const r = await drv.run('attack', { n: want }, { timeoutMs: 20000 });
        /** 击退 1.5 格 ⇒ 尺度骤变，下一帧放宽尺度搜索 */
        sense.scaleChanged();
        // 打分：挥完看它掉了多少血 + 离多远（"打不着"和"太近了反而打不着"是两回事）
        const zh = await rc('data get entity @e[type=minecraft:zombie,limit=1] Health');
        const hp = Number(zh.match(/([\d.]+)[fFdDsS]?$/)?.[1]);
        const me = await posOf(user);
        const zz = await posOf('@e[type=minecraft:zombie,limit=1,sort=nearest]');
        const dist = me && zz ? Math.hypot(zz.x - me.x, zz.z - me.z).toFixed(2) : '?';
        /**
         * **锁定耗时的终点** + **假目标计数**（交接文档 §3.4 的两个新指标）。
         * - 锁定耗时 = 第一次检测到第一次挥击（目标 < 3 s）
         * - 假目标 = 挥击时真值距离 > 5 m 的次数（目标 0；只有真值能判，且不参与决策）
         */
        if (metrics.firstAttackAt === null) metrics.firstAttackAt = Date.now();
        if (me && zz && Math.hypot(zz.x - me.x, zz.z - me.z) > 5) metrics.falseTargets += 1;
        const ry = me && zz ? ((Math.atan2(-(zz.x - me.x), zz.z - me.z) * 180) / Math.PI).toFixed(0) : '?';
        /**
         * 🔴 **打印"真实 Rotation"，而不是只打印 `yawBook`**。
         * `yawBook` 是自己记账的（驱动只写不读），一旦和真实朝向脱节，
         * 表现就是"每一刀都朝错方向砍、血一点不掉"，而日志里看起来完全正常。
         */
        const rotTrue = parseRotation(await rc(`data get entity ${user} Rotation`));
        log(`    挥了 ${r.hits ?? '?'} 下 · 僵尸血 ${Number.isFinite(hp) ? hp.toFixed(1) : '—'}`
          + ` · 距 ${dist} m · 真方位 ${ry}° · 我朝 ${yawBook.yaw.toFixed(0)}°`
          + (rotTrue ? `（实际 ${rotTrue.yaw.toFixed(0)}° / 俯 ${rotTrue.pitch.toFixed(0)}°）` : '')
          + (me ? ` y ${me.y.toFixed(2)}` : ''));
        return r;
      }
      if (action === 'wait') return drv.run('wait', { sec: args.sec ?? 0.2 }, { timeoutMs: 5000 });
      return { ok: false, reason: 'unsupported', detail: action };
    },
  };

  return {
    driver: driverForFight,
    /** 新一次近身：重新给 3 m 的走近额度（原来是 detect 里 `closeWalk = 0`） */
    onCloseEnter() { closeWalk = 0; },
    stats() { return { hopFail, closeWalk }; },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
