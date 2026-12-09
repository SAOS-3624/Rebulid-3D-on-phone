/**
 * gate/track.js — 记忆：同一个东西只提醒一次。
 *
 * ## 它解决什么
 *
 * `novelty` 的差分只跟 `lagSec`（默认 2 秒）前的帧比。一头牛在画面里慢慢走过 40 秒，
 * 它每走到一个新位置就是"新变化的块"，于是被报了 6 次（实测 `field.mp4`）。
 * 那不是误报 —— 那是**同一件事被数了 6 遍**。
 *
 * 所以这一层不做判定，只做**记账**：给每个变化的块发一个 id，跨帧跟着它走，
 * 一个 track 的一生只允许报一次。
 *
 * ## 为什么这里不用神经网络
 *
 * 要回答的问题是"这个块和刚才那个块是不是同一个" —— 这是**记录**，不是**预测**。
 * 拿轨迹最近邻 + 速度外推就够，而且答案可解释、可复现、零训练。
 * `storyboard` 的 CfC 是用来预测"下一帧像不像切点"的，那个才需要学；
 * 这里没有需要学的量，上模型就是画蛇添足。
 *
 * ## 从 storyboard 抄的三条纪律（不是抄代码）
 *
 * 1. **退化保证**：`ttlSec=0` 时每个块都算新 track —— 行为退回"每个位置各报一次"（旧口径）。
 *    新机制的最差情况不能比原来更糟。
 * 2. **单一实现**：关联只有这一份。以后真要上 CfC 做轨迹预测，也是替换 `associate()`，
 *    不是另写一套并列跑。
 * 3. **后处理同形**：一个 track 只报一次 = storyboard 的"局部极大 + 最小间隔"在时间轴上的等价物。
 *
 * ## 它不管什么
 *
 * - 不判断"该不该唤醒"（那是 `novelty` 的阈值和面积带）。
 * - 不认识类别。牛和苦力怕在它眼里都是"一个块"。
 * - 两个块合并 / 一个块碎成两个时，会断成两条 track。这是已知取舍（见 `test`）。
 */

/**
 * @param {object} o
 * @param {number} o.ttlMs      多久没再出现就算"走了"（毫秒）。0 = 关（每块都算新的）
 * @param {number} o.gateCells  关联半径（格）。超过它就当另一个东西
 * @param {number} o.maxTracks  同时最多跟几条，防病态场景把内存吃满
 * @param {number} o.velAlpha   速度估计的 EMA 学习率
 */
export function createTracker({ ttlMs = 2000, gateCells = 6, maxTracks = 32, velAlpha = 0.5, mergeCells = 0 } = {}) {
  /** @type {Array<{id:number, cx:number, cy:number, vx:number, vy:number, since:number, lastAt:number, area:number, hits:number, reported:boolean}>} */
  let tracks = [];
  let nextId = 1;
  /** 合并记录：被并掉的 id → 幸存者 id。出参要靠它改指向，见 step() 末尾。 */
  const mergedInto = new Map();

  /**
   * 合并挨得很近的 track。
   *
   * **这是"一件事只叫一次"的另一半。** 关联只能让"新块并进旧 track"，
   * 但一个事件在**第一帧**就会同时冒出好几块，那时还没有任何 track 可并，
   * 于是当场建出好几条 —— 一头牛走进画面实测建 3 条，落在 y=0.47 / 0.56 / 0.78。
   * 关联半径（6 格）够不到彼此，所以需要一道**粗尺度**的合并。
   *
   * 合并规则：谁先出现谁是主，`reported` 取或（任一报过就算报过），位置取面积大的那个。
   * 合并半径应该明显大于关联半径 —— 关联要"分清"，合并要"归堆"。
   */
  function merge() {
    mergedInto.clear();
    if (mergeCells <= 0 || tracks.length < 2) return;
    const r2 = mergeCells * mergeCells;
    // 反复扫到不动为止：三块一条线排开时，1↔2 合并后位置要挪到两者中间，
    // 3 才够得着（只保留第一块的位置会把第三块落下 → 实测三块只并成两块）。
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < tracks.length && !changed; i += 1) {
        for (let k = i + 1; k < tracks.length; k += 1) {
          const a = tracks[i];
          const b = tracks[k];
          if ((a.cx - b.cx) ** 2 + (a.cy - b.cy) ** 2 > r2) continue;
          const [keep, drop] = a.since <= b.since ? [a, b] : [b, a];
          keep.reported = keep.reported || drop.reported;
          keep.reportedAt = Math.max(keep.reportedAt || 0, drop.reportedAt || 0);
          keep.level = Math.max(keep.level, drop.level);
          keep.hits += drop.hits;
          // 位置按面积加权求中点，作为下一次比较的锚点
          const wA = keep.area || 1;
          const wB = drop.area || 1;
          keep.cx = (keep.cx * wA + drop.cx * wB) / (wA + wB);
          keep.cy = (keep.cy * wA + drop.cy * wB) / (wA + wB);
          keep.area = Math.max(wA, wB);
          keep.lastAt = Math.max(keep.lastAt, drop.lastAt);
          const at = tracks.indexOf(drop);
          if (at >= 0) tracks.splice(at, 1);
          mergedInto.set(drop.id, keep.id);
          changed = true;
          break;
        }
      }
    }
  }

  function prune(t) {
    if (ttlMs <= 0) { tracks = []; return; }
    for (let i = tracks.length - 1; i >= 0; i -= 1) {
      if (t - tracks[i].lastAt > ttlMs) tracks.splice(i, 1);
    }
  }

  /** 一条 track 在这一刻"应该在哪"（匀速外推，仅用于关联，不用于出图）。 */
  function predict(tr, t) {
    const dtSec = Math.max(0, (t - tr.lastAt) / 1000);
    return [tr.cx + tr.vx * dtSec, tr.cy + tr.vy * dtSec];
  }

  /**
   * 关联距离 = min(到预测点, 到当前位置)。
   *
   * **必须两个都看。** 只用预测点的话，一次坏的速度估计（一个块在一帧里跳 3 格，
   * 折成 cells/sec 就是 36）会把预测点甩到画面外，于是明明停在原地的东西也会被判成"新东西"。
   * 实测就是靠这个 bug 让同一个位置 2 秒内报两次（t=78.58 和 80.58，bbox 一模一样）。
   */
  function dist2(c, tr, t) {
    const dc = (tr.cx - c.cx) ** 2 + (tr.cy - c.cy) ** 2;
    const [px, py] = predict(tr, t);
    const dp = (px - c.cx) ** 2 + (py - c.cy) ** 2;
    return dp < dc ? dp : dc;
  }

  /**
   * 把这一帧的候选块接到 track 上。
   *
   * 全局贪心：把"候选 × track"的距离全算出来、从小到大配对。
   * 候选最多 `maxBlobs`（6）条、track 最多 32 条 → 最多 192 个距离，不值得上匈牙利。
   *
   * @param {Array<{cx:number,cy:number,area:number}>} cands
   * @param {number} t 毫秒
   * @returns {Array<{cand:object, track:object, isNew:boolean}>} 与 `cands` 同序
   */
  function step(cands, t) {
    prune(t);

    // ── 关联：**多对一**（关键）──
    //
    // 一个物理事件在差分图上常常碎成好几块（一头牛走进来，实测 4 秒内出 9 块）。
    // 如果关联是一对一的，第二块发现最近的 track 已被占用就新建一条，于是"一件事"变成 9 条
    // track、叫 9 次。实测就是这么从 27 次涨到 53 次的。
    //
    // 所以这里允许**多块并进同一条 track**：每块各自找最近的 track（不做互斥），
    // 谁能并进就并进。track 的位置用"最强的那块"更新，其余成员只算出席、不更新。
    const link = new Array(cands.length).fill(null);
    const bestOf = new Map();   // track.id → {i, strength}

    for (let i = 0; i < cands.length; i += 1) {
      const c = cands[i];
      let bestK = -1;
      let bestD2 = Infinity;
      for (let k = 0; k < tracks.length; k += 1) {
        const d2 = dist2(c, tracks[k], t);
        // 快速目标给更大的关联半径：跑得快的块下一帧本来就会跑远
        const sp = Math.hypot(tracks[k].vx, tracks[k].vy) * ((t - tracks[k].lastAt) / 1000);
        const r = gateCells + Math.min(4, sp);
        if (d2 <= r * r && d2 < bestD2) { bestD2 = d2; bestK = k; }
      }
      if (bestK < 0) continue;
      const tr = tracks[bestK];
      link[i] = tr;
      // 位置用"离 track 当前位置最近的那块"更新，**不用最强的那块**。
      // 用最强的话，一个远处的强碎片会把整条 track 拽过去，下一帧真正的主体就落到半径外，
      // 又变成"新东西"——实测就是同一个位置 2 秒内报两次的原因。
      const prev = bestOf.get(tr.id);
      if (!prev || bestD2 < prev.d2) bestOf.set(tr.id, { i, d2: bestD2 });
    }

    const out = new Array(cands.length);
    for (let i = 0; i < cands.length; i += 1) {
      const c = cands[i];
      const tr = link[i];
      if (tr) {
        tr.lastAt = t;
        tr.hits += 1;
        const win = bestOf.get(tr.id);
        if (win && win.i === i) {
          // 只有最强的那块更新位置/速度/面积，避免碎片把轨迹拽来拽去
          const dtSec = Math.max(1e-3, (t - tr.cxAt) / 1000);
          const vx = dtSec > 0 ? (c.cx - tr.cx) / dtSec : 0;
          const vy = dtSec > 0 ? (c.cy - tr.cy) / dtSec : 0;
          tr.vx += (vx - tr.vx) * velAlpha;
          tr.vy += (vy - tr.vy) * velAlpha;
          // 钳到 ±20 格/秒：一个块在单帧里跳几格折成"每秒"会得到荒谬的数字
          const sp = Math.hypot(tr.vx, tr.vy);
          if (sp > 20) { tr.vx *= 20 / sp; tr.vy *= 20 / sp; }
          tr.cx = c.cx;
          tr.cy = c.cy;
          tr.cxAt = t;
          tr.area = c.area;
        }
        // 这块地方"平时有多强"（习惯化电平）。EMA 慢一点，别被单帧尖峰带跑。
        tr.level += ((c.strength ?? 0) - tr.level) * 0.05;
        out[i] = { cand: c, track: tr, isNew: false };
        continue;
      }

      // 新东西。`ttlMs=0` 时 prune 已经把 tracks 清空，所以这里必然新建 ——
      // 这就是"退化回旧口径"的那条路径。
      const nt = {
        id: nextId++,
        cx: c.cx, cy: c.cy, cxAt: t, vx: 0, vy: 0,
        since: t, lastAt: t, area: c.area, hits: 1, reported: false,
        reportedAt: 0, level: c.strength ?? 0,
      };
      // 满了要淘汰"最久没出现"的那条（LRU），**不是最早创建的那条**。
      // 用 FIFO 会把还在跟的旧轨迹挤掉：实测 field 里 52 秒时才 track 2、78 秒已经 track 84，
      // 32 的上限长期饱和，于是一个还在动的块被挤出去后又被当成新东西报了一次
      //（t=78.6 和 80.6，bbox 一模一样）。
      if (tracks.length >= maxTracks) {
        let oldest = 0;
        for (let i = 1; i < tracks.length; i += 1) {
          if (tracks[i].lastAt < tracks[oldest].lastAt) oldest = i;
        }
        tracks.splice(oldest, 1);
      }
      tracks.push(nt);
      out[i] = { cand: c, track: nt, isNew: true };
    }

    merge();

    // ⚠️ 合并可能把**刚新建**的那条并进旧轨迹。这时出参里的 `track` 指向的对象已经被
    // 从 tracks 里删掉了，novelty 读它的 `reported` 永远是 false → 又报一次。
    // 实测：t=78.58 和 t=80.58 同位置同大小报两次，就是这条漏的。
    if (mergedInto.size) {
      for (let i = 0; i < out.length; i += 1) {
        const tr = out[i].track;
        const keeperId = mergedInto.get(tr.id);
        if (keeperId === undefined) continue;
        const keeper = tracks.find((x) => x.id === keeperId);
        if (keeper) out[i] = { ...out[i], track: keeper, isNew: false };
      }
    }

    return out;
  }

  return {
    step,
    reset() { tracks = []; nextId = 1; },
    get size() { return tracks.length; },
    /** 调试/日志用：现在活着的 track 快照。 */
    snapshot() {
      return tracks.map((t) => ({
        id: t.id, since: t.since, lastAt: t.lastAt,
        x: +t.cx.toFixed(1), y: +t.cy.toFixed(1),
        vx: +t.vx.toFixed(2), vy: +t.vy.toFixed(2),
        area: t.area, hits: t.hits, reported: t.reported,
      }));
    },
  };
}
