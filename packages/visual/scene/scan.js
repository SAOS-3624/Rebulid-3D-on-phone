/**
 * scan.js — `scan` 动作：**横着挪一格，用两帧量出周围多远。**
 *
 * 这是几何感知唯一的入口。它只按这个顺序做四件事：
 *
 * ```
 * 问位姿 → 抓帧A → 侧移一格 → 问位姿 → 抓帧B → 测深 → 入地图 → 八方向报告
 * ```
 *
 * ## 为什么必须侧移，不能直走
 *
 * 直走时运动方向自己的像（极点）落在准星上，那一带的视差恒为 0 —— 实测画面中心
 * 79 个采样点里通过可信性检验的是 **0 个**。侧移的极点在画面外的正左/正右，
 * 整幅图才都有横向视差。所以"扫一眼"在几何上就等于"横着挪一下"。
 *
 * ## 为什么基线用**实测**的位移
 *
 * `Z = f·b/d` 里 b 在分母上。开环按 4.317 m/s × 时长算出的 b 有 ±25% 误差，
 * 深度就跟着错 ±25%。而一次位姿往返只要 5ms，直接量更准，也更好解释：
 * 报告里能说"往右挪了 0.78 格"，而不是"我以为挪了 1 格"。
 *
 * ## 为什么前后位移卡死在 0.15 格
 *
 * 同时有前后位移时极点会进画面，整幅图还会多一个"径向膨胀"的假视差：
 * 10 格外的点，0.15 格的前后位移就带 4 px 假视差，而它真实视差才 25 px。
 * 不是保守，是必须。
 *
 * ## 依赖是注进来的
 *
 * `grab` / `probe` / `move` 由外面给（真实环境是抓帧通道、位姿探针、驱动器），
 * 所以整个流程能在没有游戏的机器上跑单测。
 */

import { writeFileSync } from 'node:fs';

import { toGray, half, focalFromFov, framePoints } from './depth.js';

export const SCAN_DEFAULTS = Object.freeze({
  /** 竖直视场（度）。必须和客户端 FOV 设置一致，否则内参全错。 */
  fov: 70,
  /**
   * 档位（按输出行数分）。两个都在 1.5~16 格带宽内达标，差别是**点数**和**耗时**：
   * `fine` = 360 行（1280×720 → 640×360，f≈257）：中位 0.025 / P90 0.11，1241 点，890 ms
   * `fast` = 180 行（→ 320×180，f≈128）：  中位 0.069 / P90 0.37， 585 点，128 ms
   *
   * 选 fine 的真正理由不是精度（两个都够），是**点密度**：585 个点摊到八个方向上，
   * 有些方向会凑不够"3 点成簇"，于是报 `--`（看着像"没东西"，其实是"没测到"）。
   */
  tier: 'fine',
  /** 侧移之后等身体停稳（松手后还会滑一小段）。 */
  settleMs: 250,
  /** 请求挪多远（格）。实测拿到 0.6~0.8，真实值一律以位姿为准。 */
  strafeM: 1,
  /**
   * 依次试这几个方向。**两个不够**：野外地面很少是平的，而"旁边一格高/低"时
   * 两帧会上下错开，横向搜索救不回来（这是已知平移立体的固有约束，不是 bug）。
   * 但站在格子里的**位置**每次都略有不同，多试两次经常就有一侧是平的。
   */
  tries: [1, -1, 1, -1],
});

const TIERS = Object.freeze({ fine: { rows: 360 }, fast: { rows: 180 } });

/** 最近能看清多近（格）。视差搜索上限就是从它反推的。 */
const Z_NEAR = 2.7;

/**
 * 视差搜索上限：`dmax = f / zNear`。
 *
 * 这个比值是**唯一**该改的地方：640 档 f=257 → 96（最近的 2.7 格），
 * 320 档 f=128 → 48。写死成 96 的话 320 档会白算一半的 d，写死成 48 又看不见近处。
 * `packages/visual/tools/proto/bench_sgm.mjs` 也用这个函数，保证"评的"和"跑的"是同一套参数。
 */
export function dmaxForFocal(f) {
  return Math.ceil(f / Z_NEAR);
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, Math.max(0, ms)); });

/** 角度归一到 (−180, 180]（MC 的 yaw 会一直累加，也可能从 −179 跳到 179）。 */
const wrapDeg = (d) => {
  const x = ((d % 360) + 360) % 360;
  return x > 180 ? x - 360 : x;
};

/**
 * @param {object} o
 * @param {() => Promise<{buf:Buffer|Uint8Array, width:number, height:number}|null>} o.grab
 * @param {() => Promise<{x:number,y:number,z:number,yaw:number,pitch:number}|null>} o.probe
 * @param {(m:number) => Promise<{ok:boolean, detail?:string}>} o.move 横向挪（正=右）
 * @param {object} o.radar createRadar()
 * @param {object} [o.opts] 见 SCAN_DEFAULTS
 */
export function createScan(o = {}) {
  const P = { ...SCAN_DEFAULTS, ...o.opts };
  const { grab, probe, move, radar } = o;
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const settleMs = P.settleMs;
  const rows = (TIERS[P.tier] ?? TIERS.fine).rows;

  /**
   * 位姿探针**会偶发失败**：它背后是一串 RCON 命令，而旁观者每秒也在轮询同一个连接。
   * 实测不重试的话，一次扫描有不小的概率直接在"读不到位姿"上失败（第一次真机测试就撞上了）。
   * 三次、间隔 60ms —— 一次往返只要 5ms，这点代价换掉一整类随机失败。
   */
  async function pose(tries = 3) {
    for (let i = 0; i < tries; i++) {
      const p = await probe();
      /**
       * **朝向必须是有限数**。`/probe` 里 Pos 和 Rotation 是两条独立命令，
       * 单条失败时位置有、`yaw` 是 null —— 而 `basisOf(null)` 会把它当 0 用，
       * 整团点云静默旋 180°，报警都没有（2026-11-29 真机第二次扫描踩到：
       * 点数从 1533 掉到 182、八个方向一半变 `?`）。
       */
      if (p && Number.isFinite(p.yaw)) return p;
      if (i + 1 < tries) await sleep(60);
    }
    return null;
  }

  /** RGB 帧 → 灰度，并按 2 的幂缩到目标行数附近（每步都是 2×2 盒式）。 */
  function prepare(frame) {
    let gray = toGray(frame.buf, frame.width, frame.height);
    let w = frame.width;
    let h = frame.height;
    while (h > rows * 1.5 && w > rows * 1.5) {
      gray = half(gray, w, h);
      w >>= 1;
      h >>= 1;
    }
    return { gray, w, h };
  }

  /**
   * 跑一次扫描。
   *
   * @returns {Promise<{ok:boolean, reason?:string, detail?:string, text?:string,
   *                    points?:number, total?:number, baseline?:number, ms?:number}>}
   */
  async function run() {
    const t0 = now();
    let lastWhy = null;

    for (const dir of P.tries) {
      const p0 = await pose();
      if (!p0) return { ok: false, reason: 'no_pose', detail: '读不到位姿/朝向（旁观者没起，或 RCON 一直忙）' };
      const f0 = await grab();
      if (!f0) return { ok: false, reason: 'no_frame', detail: '抓不到画面（客户端没开 / 最小化）' };

      const mv = await move(dir * P.strafeM);
      if (mv?.ok === false) { lastWhy = mv.detail ?? '挪不动'; continue; }
      await sleep(settleMs);

      const p1 = await pose();
      if (!p1) return { ok: false, reason: 'no_pose', detail: '挪完读不到位姿/朝向' };
      /**
       * **两帧之间绝对不许转头**。侧移取的两帧必须是"平移 + 不转"的立体对，
       * 转了就不再是已校正的一维视差（极线歪掉），深度会整体偏，而且没有任何报错。
       * 2° 是宽容的：真转了 5° 时误差已经 3.2 格。
       */
      const dyaw = Math.abs(wrapDeg(p1.yaw - p0.yaw));
      if (dyaw > 2) {
        lastWhy = `挪的时候视角转了 ${dyaw.toFixed(1)}°（>2°），这一对帧不能当立体对用`;
        continue;
      }
      const f1 = await grab();
      if (!f1) return { ok: false, reason: 'no_frame', detail: '抓不到画面' };
      if (f0.width !== f1.width || f0.height !== f1.height) {
        return { ok: false, reason: 'resized', detail: '两张帧尺寸不一样（窗口被改大小了）' };
      }

      const A = prepare(f0);
      const B = prepare(f1);
      const f = focalFromFov(P.fov, A.h);
      const pts = framePoints({
        a: A.gray, b: B.gray, w: A.w, h: A.h, f, poseA: p0, poseB: p1,
        opts: { dmax: dmaxForFocal(f), stride: A.h >= 360 ? 6 : 4 },
      });
      if (!pts.ok) { lastWhy = pts.why; continue; }

      /**
       * 排查用：`DSH_SCAN_DUMP=<前缀>` 把**真正喂给 SGM 的那两帧灰度**和位姿落盘。
       *
       * 现场出问题时，"读数不对"这四个字里没有任何信息 —— 是帧不对、还是几何不对？
       * 把帧倒出来用 `packages/visual/tools/proto/scan_offline.mjs` 重算一遍，一眼就分开了。
       */
      if (process.env.DSH_SCAN_DUMP) {
        try {
          const d = process.env.DSH_SCAN_DUMP;
          writeFileSync(`${d}.json`, JSON.stringify({
            w: A.w, h: A.h, f, baseline: pts.baseline, pose0: p0, pose1: p1,
            points: pts.n, detail: `往${dir > 0 ? '右' : '左'}`,
          }));
          writeFileSync(`${d}.a.u8`, A.gray);
          writeFileSync(`${d}.b.u8`, B.gray);
        } catch { /* 转储失败不影响扫描 */ }
      }

      radar.tick(1);            // 先忘旧的，再进新的 —— 反过来会让新点当场掉精度
      radar.addScan(pts.pos, pts.wt, {
        yaw: p0.yaw,
        hfovDeg: (2 * Math.atan(A.w / 2 / f) * 180) / Math.PI,
      });
      const rep = radar.report(p1);
      return {
        ok: true,
        detail: `往${dir > 0 ? '右' : '左'}挪了 ${pts.baseline.toFixed(2)} 格，`
          + `${A.w}×${A.h} 上测到 ${pts.n} 个点（图里共 ${radar.size} 个）`,
        text: rep.text,
        points: pts.n,
        total: radar.size,
        baseline: pts.baseline,
        unknown: rep.unknown,
        ms: now() - t0,
        depthMs: pts.ms,
      };
    }

    /**
     * 失败时说清楚**下一步该干什么**。"测不准"三个字对模型没有用；
     * "旁边一格有台阶，走两步换个地方"它才知道该做什么。
     */
    const hint = /上下/.test(lastWhy ?? '')
      ? ' —— 旁边一格高/低。先走两步到平一点的地方再 scan。'
      : (/只挪了/.test(lastWhy ?? '')
        ? ' —— 两边都被挡住了。换个开阔点的地方再 scan。'
        : ' —— 换个地方再扫。');
    return {
      ok: false,
      reason: 'blocked',
      detail: `${lastWhy ?? '四个方向都没挪动'}${lastWhy ? hint : ''}`,
      ms: now() - t0,
    };
  }

  /**
   * `radar` 必须**暴露出去**：`session` 每轮要靠它拼【周边】那一行。
   * 少了这个字段不会报错 —— 只会静默地"永远没有周边"，最难查的那一类。
   */
  return { run, radar, tier: P.tier };
}
