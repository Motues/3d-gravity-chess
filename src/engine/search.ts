/**
 * 搜索：迭代加深 + PVS + 置换表 + 杀手/历史启发 + 强制手静态搜索。
 *
 * 关键点：
 *  - 「威胁」用 Position 里按格维护的计数查表，排序和强制手识别都是 O(1)；
 *  - 成线点分两级：
 *      一级 = 落下即胜（threat 表）；
 *      二级 = 一手造出两个成线点（双杀，setup 表 + 精确复核）。
 *    对手有双杀点时只靠「堵一步」是拦不住的，所以这层判断必须在搜索里做成强制项：
 *    能双杀直接判胜，被双杀直接判负，这才不会出现「对手两头空的二连没人管」。
 *  - 对手有一步成线点时只搜封堵；两个以上且我方无成线手，直接判负；
 *  - 「唯一封堵」是强制手，子节点不消耗深度（否则强制链要靠叶子的静态搜索补，
 *    5³ 这种战术密集的局面会白丢关键层）；单条路径最多延伸 8 次；
 *  - 根节点在进入主搜索前做一次「对手反杀」过滤：走完这手后对手若在 3–5 层内
 *    有连续冲四的强制胜，这手直接不展开；
 *  - 叶子用静态搜索把强制手链走完，避免水平线效应；
 *  - 时间与节点双上限，低端设备按节点数降级。
 */

import type { Position } from './position';
import { WIN_SCORE } from './position';
import { findDoubleThreat, legalColumns, orderScore, soleWinColumn, threatOf } from './order';
import { vcfSearch } from './threat';
import { DIAG } from './diag';

/**
 * `findDoubleThreat` 与 `soleWinColumn` 的实现搬到 `order.ts` 了（VCT 也要用同一套），
 * 这里继续 re-export，`tools/` 与测试的 import 路径不变。
 */
export { findDoubleThreat, soleWinColumn } from './order';
export { orderScore } from './order';

export interface SearchOptions {
  /** 该时间点必须返回（performance.now 口径）。 */
  deadline: number;
  /** 本次搜索的总预算，用于决定还要不要开新一层。 */
  budgetMs: number;
  nodeLimit: number;
  maxDepth: number;
  /** 每层最多展开多少个候选（按排序分截断）。 */
  width: number;
  /** 根节点随机扰动幅度（分），用于中/低难度制造不一致。 */
  jitter: number;
  /** 直接走随机合法列的概率（低难度）。 */
  randomRate: number;
  /**
   * 允许开一个「预计搜不完」的最后一层：剩余时间达到「预估下一层耗时」的
   * 多少比例就开搜。1 = 只开能搜完的层（旧行为），默认 0.45。
   *
   * 开搜后如果被时间截断，只采用「已完成且分数精确」的根着法
   * （至少完成 2 个，且上一层的最佳手已经搜完），见 searchRoot 里的说明。
   */
  minIterFraction?: number;
  /**
   * 近分带宽（分）。> 0 时在最后用「下界窗口」重搜一轮：
   * 比 `best - band` 差的着法快速失败，落在带内的着法拿到**精确**分数。
   * 生成开局库时用它挑「一样好」的备选着法；默认 0（不启用）。
   */
  nearEqualBand?: number;
  /**
   * 根节点的「对手反杀」过滤，默认**关**。
   *
   * 对每个根候选落子后用 VCF 搜对手的强制胜，命中就把这一手从主搜索里剔除。
   * 它是 sin-ai.js 最核心的一招，但在本仓库的实测里没赚到：
   *  - 5³ / 400ms 配对自对弈：开 60%，关 59%（同为 100 局，差异在噪声内）；
   *  - 5³ / 400ms 对 sin-ai.js：开 25%，关 35%，HEAD 旧引擎 35%。
   * 也就是说「因为理论上必输而剔除一手」只在对局双方都算得完那条强制线时才划算，
   * 面对更弱的对手反而丢掉了最好的实战着法。保留开关，默认按实测结果关掉。
   */
  opponentVcf?: boolean;
  /**
   * LMR（后段安静手降深）在「很靠后」的候选上降几层，默认 1。
   *
   * 原来是 2。配对实测：减 2 → 53%，减 1 → 60%（同为 100 局 / 400ms / 5³）。
   * 4 连里「看着安静、其实一手就能翻盘」的候选比 5 连多得多，重剪枝会漏掉它们。
   */
  lmrBackReduction?: number;
  /** 从第几个候选开始降深（含），默认 3。sin-ai.js 取 6。 */
  lmrFirst?: number;
  /**
   * 根节点 aspiration 窗口的初始半宽（分），**默认 0 = 关闭**。
   *
   * 开着时窗口按 4 倍放大，最多重搜 2 次后退回全窗；放大到超过 `aspirationLimit`
   * 也直接退回全窗。
   *
   * **默认关掉**，因为两条独立量法都没赚到：
   * 固定 40 万节点下完成深度 8.4（开）vs 8.6（关）；100 局 400ms 配对
   * 关窗一方 51% ± 10。（窗口在这里不划算的原因：本搜索的根着法排序已经由
   * TT/杀手/历史+VCT 热点决定，层间分数波动远大于 25 分。）
   */
  aspirationWindow?: number;
  /** aspiration 窗口放大上限（分），超过就退回全窗，默认 2000。 */
  aspirationLimit?: number;
  /**
   * 置换表跨搜索复用几代，默认 1（上一手写下的条目还能用）。
   * 0 = 每次搜索只用本次写入的条目（旧行为）。
   */
  reuseTableAge?: number;
  /** 每个桶的槽数：2 = 2 路桶（默认），1 = 单槽直接映射（旧行为，A/B 用）。 */
  ttLanes?: number;
  /**
   * 根节点每列的排序加分（由强制链搜索的「威胁热点」算出，长度 = columnCount）。
   * 只影响根节点候选顺序，不改任何判定阈值；必须远小于 orderScore 的 1e7 档位。
   */
  rootBonus?: Int32Array | null;
  /**
   * 全局「唯一封堵延伸」次数上限，默认 0 = 不限（与旧行为一致）。
   *
   * 原来是单条路径限 8 次（`MAX_FORCED_EXT`），多条链叠加时没有总上限。
   * 实测 2500ms 下没有出现超预算手，所以默认不开；慢设备或节点预算收紧时再启用。
   */
  forcedExtLimit?: number;
  /**
   * 叶子强制链延伸：静态搜索到安静局面时，若我方可造四，跑一次小预算 VCF。
   *
   * 主搜索的 horizon 之外经常还剩 4–8 手的连续冲四；只靠 `quiesce` 的
   * 「立即成线 / 一手双杀」两层会漏掉。默认关（置 true 才启用）；当前 6³ 与
   * 5³ 新层均未启用，保留作实验与诊断。
   */
  threatQuiesce?: boolean;
  /**
   * 后段安静手裁剪：深度 1/2 时最多展开前 N 个候选（0 = 关闭）。
   * 只裁 orderScore < 1e7 的非强制手；成线/封堵/双杀不受影响。
   */
  lmpDepth1?: number;
  lmpDepth2?: number;
  /**
   * Futility：深度 1 的安静节点，静态评估 + margin ≤ alpha 时直接返回评估。
   * 0 = 关闭。只在非强制封堵节点生效，避免漏掉必堵/成线。
   */
  futilityMargin?: number;
}

/** 根节点某个着法在最后一层完整迭代里的分数。 */
export interface RootScore {
  col: number;
  score: number;
  /** 分数是否精确（null-window 搜索失败低时只是上界，不能拿去比较「一样好」）。 */
  exact: boolean;
}

export interface SearchResult {
  col: number;
  score: number;
  depth: number;
  nodes: number;
  /** 最后一层完整迭代里各根着法的分数（开局库挑「近分备选」用）。 */
  scores: RootScore[];
  /** 结果是否来自没搜完的那一层（只采用已完成、分数精确的根着法）。 */
  partial: boolean;
}

const now = (): number => performance.now();

const FLAG_EXACT = 0;
const FLAG_LOWER = 1;
const FLAG_UPPER = 2;

/** 单条路径上「唯一封堵」最多延伸几次，防止极端长链把节点数打爆。 */
const MAX_FORCED_EXT = 8;

/**
 * 根节点反杀过滤的参数：只看 3 层强制威胁（6 ply），每个候选最多 3000 节点。
 * 实测 16 层 VCF 在随机局面平均才 1.4ms，这里只会更便宜。
 */
const FILTER_MAX_PLIES = 6;
const FILTER_WIDTH = 8;
const FILTER_NODES = 3_000;

/**
 * 置换表：**2 路桶 + 深度优先替换 + 世代老化**。
 *
 * `tools/diag/stats.ts` 的插桩给出三条硬事实：
 *  - 命中率 21.2%，而同键 lock 冲突 0.00% → 「64 位键不够宽」的猜想是错的；
 *  - 槽位上是别的键 33.7%、写入时顶掉活条目 42.2% → 纯粹是容量 / 替换策略问题；
 *  - 一次搜索 274 万节点写 2^18 个槽 → 每个槽平均被写 10 次。
 *
 * 于是改成：每个桶两个槽，新条目优先占空槽、其次更新同键，最后才顶掉
 * 「深度更浅、同样浅则更旧」的那个。桶数不变（`mask` 不变），槽数翻倍。
 *
 * 世代：`newSearch()` 只把 `epoch += 1`。`age = 1` 时上一手写下的条目还能用
 * （跨手复用，B2），`age = 0` 就退回「每次搜索清零」的老行为。跨世代命中时
 * **杀棋分一律不用**：`score ± ply` 是相对各自根节点的距离，跨根复用会算出
 * 错误的手数（见方案 §8.7）。
 */
class TranspositionTable {
  private readonly keys: Int32Array;
  /** 第二套键：只有两个 32 位键都对上才算命中，等价 64 位键。 */
  private readonly locks: Int32Array;
  private readonly depths: Int8Array;
  private readonly flags: Int8Array;
  private readonly scores: Int32Array;
  private readonly moves: Int16Array;
  /** 每个槽位最后一次写入时的 epoch。 */
  private readonly stamps: Int32Array;
  private readonly mask: number;
  private epoch = 1;
  /** 允许复用的世代跨度：0 = 只用本次搜索写入的条目。 */
  age = 1;
  /** 每个桶的槽数：2 = 2 路桶（默认），1 = 退回单槽直接映射（A/B 用）。 */
  lanes = 2;

  constructor(bits: number) {
    const buckets = 1 << bits;
    this.mask = buckets - 1;
    const size = buckets * 2;
    this.keys = new Int32Array(size);
    this.locks = new Int32Array(size);
    this.depths = new Int8Array(size);
    this.flags = new Int8Array(size);
    this.scores = new Int32Array(size);
    this.moves = new Int16Array(size);
    this.stamps = new Int32Array(size);
  }

  /** 新的一次搜索：只推进世代，老条目按 `age` 自然过期。 */
  newSearch(): void {
    // epoch 从 1 起算、Int32 上限 2^31-1，实际对局永远到不了；真到了就整表归零重来。
    if (this.epoch >= 0x7fff_ff00) {
      this.stamps.fill(0);
      this.epoch = 1;
      return;
    }
    this.epoch += 1;
  }

  /** 硬清空（近分带重搜要用「只剩本次写入条目」的表）。 */
  hardClear(): void {
    this.stamps.fill(0);
    this.epoch = 1;
  }

  /** 槽位是否可用：非空且还没过保质期。 */
  private fresh(slot: number): boolean {
    const stamp = this.stamps[slot];
    return stamp !== 0 && this.epoch - stamp <= this.age;
  }

  /** 该槽是不是「本世代写的」（杀棋分只有本世代才可信）。 */
  private sameEpoch(slot: number): boolean {
    return this.stamps[slot] === this.epoch;
  }

  probeMove(key: number, lock: number): number {
    const base = (key & this.mask) << 1;
    for (let i = 0; i < this.lanes; i += 1) {
      const slot = base + i;
      if (this.fresh(slot) && this.keys[slot] === key && this.locks[slot] === lock) {
        return this.moves[slot];
      }
    }
    return -1;
  }

  /** 命中且深度足够时返回分数，否则返回 null。 */
  probe(
    key: number,
    lock: number,
    depth: number,
    alpha: number,
    beta: number,
    ply: number,
  ): number | null {
    const base = (key & this.mask) << 1;
    const stats = DIAG.on ? DIAG.tt : null;
    if (stats) stats.probe += 1;

    let slot = -1;
    let sawEmpty = false;
    let sawOtherKey = false;
    let sawLock = false;
    for (let i = 0; i < this.lanes; i += 1) {
      const s = base + i;
      if (!this.fresh(s)) {
        sawEmpty = true;
        continue;
      }
      if (this.keys[s] !== key) {
        sawOtherKey = true;
        continue;
      }
      if (this.locks[s] !== lock) {
        sawLock = true;
        continue;
      }
      slot = s;
      break;
    }
    if (slot < 0) {
      // 每个 probe 只记一个「没命中」的原因，比例才可比（桶里两个槽都不同时算「别键」）。
      if (stats) {
        if (sawOtherKey) stats.missKey += 1;
        else if (sawLock) stats.missLock += 1;
        else if (sawEmpty) stats.missEmpty += 1;
      }
      return null;
    }
    if (this.depths[slot] < depth) {
      if (stats) stats.shallow += 1;
      return null;
    }
    // 跨世代复用：杀棋分的手数是相对上一次搜索的根算的，不能直接用。
    if (!this.sameEpoch(slot) && Math.abs(this.scores[slot]) > WIN_SCORE / 2) {
      if (stats) stats.shallow += 1;
      return null;
    }

    let score = this.scores[slot];
    if (score > WIN_SCORE / 2) score -= ply;
    else if (score < -WIN_SCORE / 2) score += ply;

    const flag = this.flags[slot];
    if (flag === FLAG_EXACT) {
      if (stats) stats.hit += 1;
      return score;
    }
    if (flag === FLAG_LOWER) {
      if (score >= beta) {
        if (stats) stats.hit += 1;
        return score;
      }
      return null;
    }
    if (score <= alpha) {
      if (stats) stats.hit += 1;
      return score;
    }
    return null;
  }

  store(
    key: number,
    lock: number,
    depth: number,
    flag: number,
    score: number,
    move: number,
    ply: number,
  ): void {
    const base = (key & this.mask) << 1;
    const stats = DIAG.on ? DIAG.tt : null;
    if (stats) stats.store += 1;

    // 1) 同键就地更新；2) 有空槽就占；3) 否则顶掉「更浅 / 更旧」的那个。
    let target = -1;
    for (let i = 0; i < this.lanes; i += 1) {
      const s = base + i;
      if (this.fresh(s) && this.keys[s] === key && this.locks[s] === lock) {
        target = s;
        break;
      }
    }
    if (target < 0) {
      for (let i = 0; i < this.lanes; i += 1) {
        if (!this.fresh(base + i)) {
          target = base + i;
          break;
        }
      }
    }
    if (target < 0) {
      const a = base;
      const b = base + 1;
      const takeA =
        this.lanes === 1 ||
        this.depths[a] < this.depths[b] ||
        (this.depths[a] === this.depths[b] && this.stamps[a] <= this.stamps[b]);
      target = takeA ? a : b;
    }

    if (stats) {
      if (this.fresh(target)) {
        if (this.keys[target] === key && this.locks[target] === lock) stats.deepen += 1;
        else stats.replace += 1;
      }
    }

    let stored = score;
    if (score > WIN_SCORE / 2) stored = score + ply;
    else if (score < -WIN_SCORE / 2) stored = score - ply;

    this.keys[target] = key;
    this.locks[target] = lock;
    this.depths[target] = depth;
    this.flags[target] = flag;
    this.scores[target] = stored;
    this.moves[target] = move;
    this.stamps[target] = this.epoch;
  }
}

const TT_CACHE = new Map<number, TranspositionTable>();

/**
 * 每个尺寸一份表，浏览器与服务端共用。
 *
 * 2 路桶把槽数翻倍：5³ 2^18 桶 × 2 槽 = 524 288 条 ≈ 10 MB，
 * 6³ 2^19 桶 × 2 槽 ≈ 21 MB（每槽 20 字节：两个键 + 深度 + 标记 + 分数 + 着法 + 时间戳）。
 * 移动端吃紧时把位数降一位即可回到改造前的内存量（桶数减半、槽数不变）。
 */
function tableFor(size: number): TranspositionTable {
  let table = TT_CACHE.get(size);
  if (!table) {
    // 5³ 从 2^18 提到 2^19：诊断显示 34.5% 的写入在顶掉不同键的活条目，
    // 桶数翻倍能把替换率压下来（约 +10~20% 有效命中），内存 10MB → 20MB。
    // 2^20 实测没有更好（100 局后手 14% vs 18%），且多占 20MB，不采用。
    table = new TranspositionTable(19);
    TT_CACHE.set(size, table);
  }
  return table;
}

interface Context {
  nodes: number;
  stop: boolean;
  deadline: number;
  nodeLimit: number;
  width: number;
  maxPly: number;
  /** 棋盘总格数，用来 O(1) 判满盘。 */
  capacity: number;
  /** 后段候选的 LMR 降深。 */
  lmrBack: number;
  /** 从第几个候选开始 LMR。 */
  lmrFirst: number;
  tt: TranspositionTable;
  colBuf: Int32Array[];
  blockBuf: Int32Array[];
  orderBuf: Float64Array[];
  /** 根节点反杀过滤后的候选缓冲。 */
  safeBuf: Int32Array;
  killers: Int32Array;
  history: Int32Array;
  /** 根节点每列的排序加分（强制链热点），可为 null。 */
  rootBonus: Int32Array | null;
  /** 全局延伸次数上限（0 = 不限）。 */
  forcedExtLimit: number;
  /** 已经用掉的延伸次数。 */
  forcedExt: number;
  /** 叶子 VCF 剩余调用次数（0 = 关闭）。 */
  tssCalls: number;
  /** 叶子 VCF 的总时间上限（与主搜索 deadline 取较早者）。 */
  tssDeadline: number;
  /** 深度 1/2 的后段安静手裁剪阈值（0 = 关闭）。 */
  lmpDepth1: number;
  lmpDepth2: number;
  futilityMargin: number;
}

function selectMoves(
  pos: Position,
  player: number,
  cols: Int32Array,
  count: number,
  ctx: Context,
  ply: number,
  ttMove: number,
): Int32Array {
  const scores = ctx.orderBuf[ply];
  for (let i = 0; i < count; i += 1) {
    const col = cols[i];
    // 成线 / 必堵 / 双杀这类强制手的排序分都在 1e7 以上，不做纵深裁剪；
    // 后面加上的 tt / 杀手 / 历史奖励都远小于 1e7，所以排完序还能用分数本身判定。
    let score = orderScore(pos, player, col);
    if (col === ttMove) score += 5e5;
    // 根节点的强链热点：只加在候选顺序上，量级远小于 1e7（不影响强制手判定）。
    if (ply === 0) {
      const bonus = ctx.rootBonus;
      if (bonus !== null) score += bonus[col];
    }
    const killer = ctx.killers[ply * 2];
    if (col === killer) score += 1e4;
    else if (col === ctx.killers[ply * 2 + 1]) score += 5e3;
    const cell = pos.dropCell(col);
    score += ctx.history[cell] * 0.01;
    scores[i] = score;
  }

  // 插入排序：候选最多 36 个，比分堆更划算。
  for (let i = 1; i < count; i += 1) {
    const col = cols[i];
    const score = scores[i];
    let j = i - 1;
    while (j >= 0 && scores[j] < score) {
      cols[j + 1] = cols[j];
      scores[j + 1] = scores[j];
      j -= 1;
    }
    cols[j + 1] = col;
    scores[j + 1] = score;
  }
  return cols;
}

/**
 * 静态搜索（强制手链）。
 *
 * 只要还有「立即成线 / 必堵 / 一手双杀」，就继续走，直到局面安静为止。
 * 顺序按便宜到贵排：先看 O(1) 的威胁汇总，只有真的存在必堵点时才去扫列。
 */
function quiesce(
  pos: Position,
  turn: number,
  alpha: number,
  beta: number,
  ply: number,
  ctx: Context,
): number {
  ctx.nodes += 1;
  if (DIAG.on) DIAG.search.quiesce += 1;
  if ((ctx.nodes & 255) === 0) {
    if (ctx.nodes > ctx.nodeLimit || now() > ctx.deadline) {
      ctx.stop = true;
      return 0;
    }
  }
  // 强制手链太长时不再往下延，直接静态评估（缓冲区按 maxPly 分配）。
  if (ply >= ctx.maxPly) return pos.evaluate(turn);
  if (pos.stones >= ctx.capacity) return 0;

  const opp = 3 - turn;

  // 我方有落下即胜的点：这一支已经赢定。
  if (pos.winMoves(turn) > 0) return WIN_SCORE - ply;

  const theirWins = pos.winMoves(opp);
  // 对手两个成线点，堵不过来。
  if (theirWins >= 2) return -WIN_SCORE + ply;

  if (theirWins === 0) {
    // 双方都没有立即成线点：我方一手双杀就是「两手后必胜」。
    const double = findDoubleThreat(pos, turn);
    if (double >= 0) return WIN_SCORE - ply - 2;
    // 再往下一层：连续冲四（VCF）可能已经是一条强制胜线。只在「存在造四着法」
    // 且还有调用额度时跑，单次上限 4ms / 3000 节点，避免把主搜索拖慢。
    if (ctx.tssCalls > 0 && now() < ctx.tssDeadline && ply >= 2 && pos.setupMoves(turn) > 0) {
      ctx.tssCalls -= 1;
      if (DIAG.on) DIAG.search.tssRuns += 1;
      const tssDeadline = Math.min(ctx.deadline, ctx.tssDeadline, now() + 4);
      const col = vcfSearch(pos, turn, {
        deadline: tssDeadline,
        nodeLimit: 3_000,
        maxPlies: 12,
        width: 8,
      });
      if (col >= 0) {
        if (DIAG.on) DIAG.search.tssHits += 1;
        return WIN_SCORE - ply - 4;
      }
    }
    return pos.evaluate(turn);
  }

  // 对手只有一个成线点：唯一的应手，必须跟进。
  const blockCol = soleWinColumn(pos, opp);
  if (blockCol < 0) return pos.evaluate(turn);

  const won = pos.make(blockCol, turn);
  const score = won ? WIN_SCORE - ply : -quiesce(pos, opp, -beta, -alpha, ply + 1, ctx);
  pos.unmake(blockCol, turn);
  return score;
}

function negamax(
  pos: Position,
  turn: number,
  depth: number,
  alpha: number,
  beta: number,
  ply: number,
  ext: number,
  ctx: Context,
): number {
  ctx.nodes += 1;
  if ((ctx.nodes & 255) === 0) {
    if (ctx.nodes > ctx.nodeLimit || now() > ctx.deadline) {
      ctx.stop = true;
      return 0;
    }
  }

  const opp = 3 - turn;
  const key = (pos.hash ^ pos.zob.turn[turn]) | 0;
  const lock = (pos.hashHi ^ pos.zob.turnHi[turn]) | 0;

  if (depth <= 0) return quiesce(pos, turn, alpha, beta, ply, ctx);

  const cached = ctx.tt.probe(key, lock, depth, alpha, beta, ply);
  if (cached !== null) return cached;
  const ttMove = ctx.tt.probeMove(key, lock);

  // 我方一步成线，直接终结这一支（汇总计数是 O(1)，不用再逐列扫）。
  if (pos.winMoves(turn) > 0) return WIN_SCORE - ply;

  // 对手一步成线：两个以上且我方无成线手，已是必败；一个则只能封堵。
  const theirWins = pos.winMoves(opp);
  if (theirWins >= 2) return -WIN_SCORE + ply;

  const cols = ctx.colBuf[ply];
  const n = legalColumns(pos, cols);
  if (n === 0) return 0;

  let list: Int32Array = cols;
  let count = n;
  let forced = false;
  if (theirWins === 1) {
    const blockCol = soleWinColumn(pos, opp);
    if (blockCol >= 0) {
      list = ctx.blockBuf[ply];
      list[0] = blockCol;
      count = 1;
      forced = true;
    }
  }

  // Futility：最后一层、非强制节点，静态评估已经明显低于 alpha 时不再展开。
  if (depth === 1 && !forced && ctx.futilityMargin > 0) {
    const staticEval = pos.evaluate(turn);
    if (staticEval + ctx.futilityMargin <= alpha) return staticEval;
  }

  selectMoves(pos, turn, list, count, ctx, ply, ttMove);
  const orderScores = ctx.orderBuf[ply];
  const width = ctx.width < count ? ctx.width : count;

  // 唯一封堵不消耗深度：强制链要继续算下去，不能交给叶子的静态搜索。
  const extend = forced && ext < MAX_FORCED_EXT && ply + 1 < ctx.maxPly;
  // 全局延伸预算（默认不限）：多条强制链叠加时，单路径的 8 次限制管不住总量。
  const extendLeft =
    extend && (ctx.forcedExtLimit === 0 || ctx.forcedExt < ctx.forcedExtLimit);
  const childDepth = extendLeft ? depth : depth - 1;
  const childExt = extendLeft ? ext + 1 : ext;
  if (extendLeft) {
    ctx.forcedExt += 1;
    if (DIAG.on) DIAG.search.forcedExt += 1;
  }

  const alphaOrig = alpha;
  let best = -Infinity;
  let bestMove = list[0];

  for (let i = 0; i < width; i += 1) {
    // 后段安静手裁剪：只在最底层两层、且当前候选已不是强制手时生效。
    // orderScores 已降序，遇到安静手即可整段裁掉（后面的分数更低）。
    if (
      i > 0 &&
      !forced &&
      orderScores[i] < 1e7 &&
      ((depth === 1 && ctx.lmpDepth1 > 0 && i >= ctx.lmpDepth1) ||
        (depth === 2 && ctx.lmpDepth2 > 0 && i >= ctx.lmpDepth2))
    ) {
      break;
    }
    const col = list[i];
    const won = pos.make(col, turn);
    let score: number;
    if (won) {
      score = WIN_SCORE - ply;
    } else if (i === 0) {
      score = -negamax(pos, opp, childDepth, -beta, -alpha, ply + 1, childExt, ctx);
    } else {
      // 后段安静手先降深搜（LMR），能超过 alpha 再补一次全深。
      let reduction = 0;
      if (depth >= 3 && i >= ctx.lmrFirst && orderScores[i] < 1e7) {
        reduction = i >= 8 ? ctx.lmrBack : 1;
        if (reduction >= childDepth) reduction = childDepth - 1;
      }
      const reduced = childDepth - reduction;
      if (reduction > 0 && DIAG.on) DIAG.search.lmr += 1;
      score = -negamax(pos, opp, reduced, -alpha - 1, -alpha, ply + 1, childExt, ctx);
      if (reduction > 0 && score > alpha && !ctx.stop) {
        if (DIAG.on) DIAG.search.lmrResearch += 1;
        score = -negamax(pos, opp, childDepth, -alpha - 1, -alpha, ply + 1, childExt, ctx);
      }
      if (score > alpha && score < beta && !ctx.stop) {
        score = -negamax(pos, opp, childDepth, -beta, -alpha, ply + 1, childExt, ctx);
      }
    }
    pos.unmake(col, turn);

    if (ctx.stop) return 0;

    if (score > best) {
      best = score;
      bestMove = col;
    }
    if (score > alpha) alpha = score;
    if (alpha >= beta) {
      if (i > 0) {
        const cell = pos.dropCell(col);
        ctx.history[cell] += depth * depth;
        if (ctx.killers[ply * 2] !== col) {
          ctx.killers[ply * 2 + 1] = ctx.killers[ply * 2];
          ctx.killers[ply * 2] = col;
        }
      }
      break;
    }
  }

  if (!ctx.stop) {
    const flag = best <= alphaOrig ? FLAG_UPPER : best >= beta ? FLAG_LOWER : FLAG_EXACT;
    ctx.tt.store(key, lock, depth, flag, best, bestMove, ply);
  }
  return best;
}

/** 根节点搜索；返回最佳列。 */
export function searchRoot(pos: Position, player: number, options: SearchOptions): SearchResult {
  const tt = tableFor(pos.size);
  tt.age = options.reuseTableAge ?? 1;
  tt.lanes = options.ttLanes === 1 ? 1 : 2;
  tt.newSearch();

  // 要跑「近分带重搜」时，先给主搜索压一段预算出来，别把时间用光。
  // 带宽很窄时这一轮几乎全是「快速失败」，用不了多少时间。
  const band = options.nearEqualBand ?? 0;
  const reserve = band > 0 ? Math.min(options.budgetMs * 0.3, 700) : 0;
  const searchDeadline = options.deadline - reserve;

  const maxPly = options.maxDepth + 16;
  const colBuf: Int32Array[] = [];
  const blockBuf: Int32Array[] = [];
  const orderBuf: Float64Array[] = [];
  for (let i = 0; i < maxPly; i += 1) {
    colBuf.push(new Int32Array(pos.columnCount));
    blockBuf.push(new Int32Array(pos.columnCount));
    orderBuf.push(new Float64Array(pos.columnCount));
  }

  const ctx: Context = {
    nodes: 0,
    stop: false,
    deadline: searchDeadline,
    nodeLimit: options.nodeLimit,
    width: options.width,
    maxPly,
    capacity: pos.size ** 3,
    lmrBack: options.lmrBackReduction ?? 1,
    lmrFirst: options.lmrFirst ?? 3,
    tt,
    colBuf,
    blockBuf,
    orderBuf,
    safeBuf: new Int32Array(pos.columnCount),
    killers: new Int32Array(2 * maxPly),
    history: new Int32Array(pos.geo.cellCount),
    rootBonus: options.rootBonus ?? null,
    forcedExtLimit: options.forcedExtLimit ?? 0,
    forcedExt: 0,
    // 默认关：6³ 五子棋必须保持旧行为；5³ 新层需要时显式打开。
    tssCalls: options.threatQuiesce === true ? 32 : 0,
    // 叶子强制链只占主搜索预算的 5%（最多 40ms）：它是「补 horizon」，
    // 不是第二套主搜索；超了就让 PVS 自己继续。
    tssDeadline: now() + Math.min(40, options.budgetMs * 0.05),
    lmpDepth1: options.lmpDepth1 ?? 0,
    lmpDepth2: options.lmpDepth2 ?? 0,
    futilityMargin: options.futilityMargin ?? 0,
  };

  const legal = new Int32Array(pos.columnCount);
  const legalCount = legalColumns(pos, legal);

  /** 不经主搜索就能下结论的结果（强制手 / 随机档），没有根着法分数表。 */
  const shortcut = (col: number, score: number, depth: number): SearchResult => ({
    col,
    score,
    depth,
    nodes: ctx.nodes,
    scores: [],
    partial: false,
  });

  if (legalCount === 0) return shortcut(-1, 0, 0);

  // 随机档（简单难度）：直接放弃搜索。
  if (options.randomRate > 0 && Math.random() < options.randomRate) {
    return shortcut(legal[(Math.random() * legalCount) | 0], 0, 0);
  }

  // 1. 立即成线。
  if (pos.winMoves(player) > 0) {
    for (let i = 0; i < legalCount; i += 1) {
      const col = legal[i];
      if (threatOf(pos, player, pos.dropCell(col)) > 0) return shortcut(col, WIN_SCORE, 1);
    }
  }

  // 2. 对手一步成线：只能封堵。
  const theirWins = pos.winMoves(3 - player);
  if (theirWins === 1) {
    const blockCol = soleWinColumn(pos, 3 - player);
    if (blockCol >= 0) return shortcut(blockCol, -WIN_SCORE / 2, 1);
  } else if (theirWins >= 2) {
    // 已经必输：至少挑一个「堵完之后局面最好」的点，而不是在等分里随便捡一个。
    const blockCols = new Int32Array(pos.columnCount);
    let blockCount = 0;
    for (let i = 0; i < legalCount; i += 1) {
      const col = legal[i];
      if (threatOf(pos, 3 - player, pos.dropCell(col)) > 0) blockCols[blockCount++] = col;
    }
    let pick = blockCols[0];
    let pickValue = -Infinity;
    for (let i = 0; i < blockCount; i += 1) {
      const col = blockCols[i];
      pos.make(col, player);
      const value = pos.evaluate(player);
      pos.unmake(col, player);
      if (value > pickValue) {
        pickValue = value;
        pick = col;
      }
    }
    return shortcut(pick, -WIN_SCORE + 1, 1);
  }

  // 3. 一步造出两个成线点，对手堵不住。
  const double = findDoubleThreat(pos, player);
  if (double >= 0) {
    return shortcut(double, WIN_SCORE - 2, 2);
  }

  // 4. 对手反杀过滤：走完这手，对手有没有 3–5 层内的强制胜。
  //    静态搜索只看「立即成线 / 一手双杀」，看不到对手接下来连冲四的强制线。
  let rootList: Int32Array = legal;
  let rootCount = legalCount;
  if (options.opponentVcf === true && legalCount > 1) {
    const safe = ctx.safeBuf;
    const filterCap = Math.min(options.budgetMs * 0.12, 160);
    let filterDeadline = now() + filterCap;
    if (filterDeadline > searchDeadline - 1) filterDeadline = searchDeadline - 1;

    let safeCount = 0;
    for (let i = 0; i < legalCount; i += 1) {
      // 预算用完：剩下的候选没有反证，按安全处理（保守）。
      if (i > 0 && now() > filterDeadline) {
        for (let j = i; j < legalCount; j += 1) safe[safeCount++] = legal[j];
        break;
      }
      const col = legal[i];
      const won = pos.make(col, player);
      let unsafe = false;
      if (!won) {
        unsafe =
          vcfSearch(pos, 3 - player, {
            deadline: filterDeadline,
            nodeLimit: FILTER_NODES,
            maxPlies: FILTER_MAX_PLIES,
            width: FILTER_WIDTH,
          }) >= 0;
      }
      pos.unmake(col, player);
      if (!unsafe) safe[safeCount++] = col;
    }

    // 全部被证伪说明已经必败：退回原逻辑，让主搜索（与「必输择优」）自己挑。
    if (safeCount > 0 && safeCount < legalCount) {
      rootList = safe;
      rootCount = safeCount;
    }
  }

  // 5. 迭代加深。
  const ordered = selectMoves(pos, player, rootList, rootCount, ctx, 0, -1);
  const width = options.width < rootCount ? options.width : rootCount;
  const minFraction = options.minIterFraction ?? 0.45;

  let best = ordered[0];
  let bestScore = -Infinity;
  let reached = 0;
  let rootScores: RootScore[] = [];
  /** 最后一层「完整」迭代的最佳分数（近分带重搜要和它在同一层上比较）。 */
  let completeBest = -Infinity;
  let partial = false;
  let lastIterMs = 0;
  let prevIterMs = 0;
  const iterScores: RootScore[] = [];
  /** aspiration 初始半宽：0 = 关闭（每层全窗，旧行为）。 */
  const baseWindow = options.aspirationWindow ?? 0;
  const windowLimit = options.aspirationLimit ?? 2000;

  for (let depth = 1; depth <= options.maxDepth; depth += 1) {
    if (depth > 1) {
      const remaining = searchDeadline - now();
      // 下一层大概要多久：用最近两次迭代的实测增长比外推（夹在 1.8~6 之间）。
      const growth = prevIterMs > 0 ? Math.min(6, Math.max(1.8, lastIterMs / prevIterMs)) : 3;
      // 只剩这么点时间就开搜：允许被截断，因为截断时也能拿到部分精确结论。
      if (remaining < Math.max(6, lastIterMs * growth * minFraction)) break;
    }
    const iterStart = now();

    // aspiration：用上一层的分数做中心。窗口只在本层内放大，成功/失败后都复位。
    let depthWindow = baseWindow;
    let alpha = -Infinity;
    let localBest = -1;
    let localScore = -Infinity;
    let completed = 0;
    let complete = true;
    let lo = -Infinity;
    let hi = Infinity;
    /** i=0（上一层最佳手）这一轮的分数是否精确 —— 截断时敢不敢采用就靠它。 */
    let firstExact = false;

    for (let attempt = 0; ; attempt += 1) {
      const windowed = depth > 1 && depthWindow > 0 && reached === depth - 1 && bestScore > -Infinity;
      lo = windowed ? bestScore - depthWindow : -Infinity;
      hi = windowed ? bestScore + depthWindow : Infinity;
      alpha = lo;
      localBest = -1;
      localScore = -Infinity;
      completed = 0;
      complete = true;
      firstExact = !windowed;
      iterScores.length = 0;

      for (let i = 0; i < width; i += 1) {
        const col = ordered[i];
        const alphaBefore = alpha;
        const won = pos.make(col, player);
        let score: number;
        if (won) {
          score = WIN_SCORE - 1;
        } else if (i === 0) {
          score = -negamax(pos, 3 - player, depth - 1, -hi, -alpha, 1, 0, ctx);
        } else {
          score = -negamax(pos, 3 - player, depth - 1, -alpha - 1, -alpha, 1, 0, ctx);
          if (score > alpha && score < hi && !ctx.stop) {
            score = -negamax(pos, 3 - player, depth - 1, -hi, -alpha, 1, 0, ctx);
          }
        }
        pos.unmake(col, player);

        if (ctx.stop) {
          complete = false;
          break;
        }

        completed = i + 1;
        if (i === 0) {
          // 落在窗口内才是精确值；等于边界说明这一轮 fail low / fail high。
          firstExact = won || (score > lo && score < hi);
        }
        iterScores.push({
          col,
          score,
          exact: won || (i === 0 ? firstExact : score > alphaBefore && score < hi),
        });
        const jitter = options.jitter > 0 ? (Math.random() * 2 - 1) * options.jitter : 0;
        if (score + jitter > localScore) {
          localScore = score + jitter;
          localBest = col;
        }
        if (score > alpha) alpha = score;
      }

      // 截断：不再折腾窗口，交给下面的「部分层」判定。
      if (!complete || !windowed) break;
      // fail low / fail high：放大窗口重搜本层（最多 2 次，超限退回全窗）。
      if (alpha > lo && alpha < hi) break;
      if (DIAG.on) {
        DIAG.search.aspRetry += 1;
        DIAG.search.aspFail += 1;
      }
      depthWindow *= 4;
      if (attempt >= 1 || depthWindow > windowLimit) depthWindow = 0;
    }

    if (!complete) {
      // 这一层被时间截断。只有「旧最佳手这一轮的分数精确、且至少完成两个根着法」
      // 时才敢采用：此时 localBest 的分数是同一层的精确值（其余的分数只会是上界），
      // 不会比上一层的结论更差。i=0 都没搜完、或者窗口把它截成界值，就整层丢弃。
      if (completed >= 2 && localBest >= 0 && localBest !== best && firstExact) {
        best = localBest;
        bestScore = localScore;
        partial = true;
      }
      break;
    }

    best = localBest;
    bestScore = localScore;
    reached = depth;
    rootScores = iterScores.slice();
    completeBest = bestScore;
    if (bestScore >= WIN_SCORE - 1000) break;

    const iterMs = Math.max(1, now() - iterStart);
    prevIterMs = lastIterMs;
    lastIterMs = iterMs;

    // 把上一层最佳提到最前，下一层先搜它。
    const at = ordered.indexOf(best);
    if (at > 0) {
      for (let k = at; k > 0; k -= 1) ordered[k] = ordered[k - 1];
      ordered[0] = best;
    }
  }

  if (bestScore === -Infinity) {
    return { col: ordered[0], score: 0, depth: 0, nodes: ctx.nodes, scores: [], partial: false };
  }

  // 可选：在最终「完整」深度上用「下界窗口」重搜一轮，给近分着法拿到精确分数。
  // 窗口取 [base - band, base + 1]（base 是同一层完整迭代的最佳分）：比下界差的着法
  // 快速失败，落在带内的精确。只有整轮都跑完才采用——不影响主搜索的着法与返回值。
  if (band > 0 && reached > 0 && completeBest > -Infinity && completeBest < WIN_SCORE - 1000) {
    ctx.deadline = options.deadline - 1;
    ctx.stop = false;
    // 主搜索可能已经撞到节点上限，那样这一轮会在第一次检查时立刻停摆；
    // 这段重搜窗口很窄、只走失败快的着法，所以单独记账，受时间约束就够了。
    const mainNodes = ctx.nodes;
    ctx.nodes = 0;
    // 置换表里可能有「更深那层」留下的条目，混进来会让分数不可比，先清空。
    ctx.tt.hardClear();
    const floor = completeBest - band;
    const refined: RootScore[] = [];
    for (let i = 0; i < width; i += 1) {
      const col = ordered[i];
      const won = pos.make(col, player);
      let score: number;
      if (won) {
        score = WIN_SCORE - 1;
      } else {
        score = -negamax(pos, 3 - player, reached - 1, -(completeBest + 1), -floor, 1, 0, ctx);
        // 罕见：哈希撞车可能给出高于基准的分数。那说明这一手至少和基准一样好，
        // 按基准处理即可，免把「下界」当成精确值去和别人比。
        if (score > completeBest) score = completeBest;
      }
      pos.unmake(col, player);
      if (ctx.stop) break;
      // 严格大于下界才算精确：落在窗口边界上的值是被截断的失败值，不是真分数。
      refined.push({ col, score, exact: won || score > floor });
    }
    if (refined.length === width) {
      refined.sort((a, b) => b.score - a.score);
      rootScores = refined;
    }
    ctx.nodes += mainNodes;
  }

  return { col: best, score: bestScore, depth: reached, nodes: ctx.nodes, scores: rootScores, partial };
}

/** 某方当前「再落一子就成线」的格子数（O(1)，由 Position 增量维护）。 */
export function countThreats(pos: Position, player: number): number {
  return pos.winMoves(player);
}

/** 某方全部「一步成线」的落点（返回列号）。 */
export function winningColumns(pos: Position, player: number, out: Int32Array): number {
  let n = 0;
  for (let col = 0; col < pos.columnCount; col += 1) {
    if (pos.heights[col] >= pos.size) continue;
    const cell = col * pos.size + pos.heights[col];
    if (threatOf(pos, player, cell) > 0) out[n++] = col;
  }
  return n;
}
