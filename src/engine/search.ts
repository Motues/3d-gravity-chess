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
 *  - 叶子用静态搜索把强制手链走完，避免水平线效应；
 *  - 时间与节点双上限，低端设备按节点数降级。
 */

import type { Position } from './position';
import { WIN_SCORE } from './position';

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

/** 置换表：定长数组 + 恒定替换，避免每步分配与 GC。 */
class TranspositionTable {
  private readonly keys: Int32Array;
  private readonly depths: Int8Array;
  private readonly flags: Int8Array;
  private readonly scores: Int32Array;
  private readonly moves: Int16Array;
  private readonly mask: number;

  constructor(bits: number) {
    const size = 1 << bits;
    this.mask = size - 1;
    this.keys = new Int32Array(size);
    this.depths = new Int8Array(size);
    this.flags = new Int8Array(size);
    this.scores = new Int32Array(size);
    this.moves = new Int16Array(size);
  }

  clear(): void {
    this.keys.fill(0);
  }

  probeMove(key: number): number {
    const slot = key & this.mask;
    return this.keys[slot] === key ? this.moves[slot] : -1;
  }

  /** 命中且深度足够时返回分数，否则返回 null。 */
  probe(key: number, depth: number, alpha: number, beta: number, ply: number): number | null {
    const slot = key & this.mask;
    if (this.keys[slot] !== key) return null;
    if (this.depths[slot] < depth) return null;

    let score = this.scores[slot];
    if (score > WIN_SCORE / 2) score -= ply;
    else if (score < -WIN_SCORE / 2) score += ply;

    const flag = this.flags[slot];
    if (flag === FLAG_EXACT) return score;
    if (flag === FLAG_LOWER) return score >= beta ? score : null;
    return score <= alpha ? score : null;
  }

  store(key: number, depth: number, flag: number, score: number, move: number, ply: number): void {
    const slot = key & this.mask;
    let stored = score;
    if (score > WIN_SCORE / 2) stored = score + ply;
    else if (score < -WIN_SCORE / 2) stored = score - ply;

    this.keys[slot] = key;
    this.depths[slot] = depth;
    this.flags[slot] = flag;
    this.scores[slot] = stored;
    this.moves[slot] = move;
  }
}

const TT_CACHE = new Map<number, TranspositionTable>();

function tableFor(size: number): TranspositionTable {
  let table = TT_CACHE.get(size);
  if (!table) {
    table = new TranspositionTable(size >= 6 ? 18 : 17);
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
  tt: TranspositionTable;
  colBuf: Int32Array[];
  blockBuf: Int32Array[];
  orderBuf: Float64Array[];
  tacticalBuf: Uint8Array[];
  killers: Int32Array;
  history: Int32Array;
}

const threatOf = (pos: Position, player: number, cell: number): number =>
  player === 1 ? pos.threat1[cell] : pos.threat2[cell];

const setupOf = (pos: Position, player: number, cell: number): number =>
  player === 1 ? pos.setup1[cell] : pos.setup2[cell];

function legalColumns(pos: Position, out: Int32Array): number {
  let n = 0;
  for (let col = 0; col < pos.columnCount; col += 1) {
    if (pos.heights[col] < pos.size) out[n++] = col;
  }
  return n;
}

/**
 * 一手能造出两个不同成线点（对手堵不过来）的落点；没有返回 -1。
 *
 * setup 表已经筛掉「造不出成线点」的格子，剩下的候选通常只有零到一个；
 * 这里再做一次精确复核，避免「两个窗口共用同一个补点」的误判。
 *
 * 还要排除一种假双杀：我这一手把列顶抬高，可能让**对手**的成线点第一次变得可落
 * ——这时对手在我们造出双杀之前就已经赢了，这一手根本不算威胁。
 * （调用方只能保证落子前对手没有成线点，落子后有没有必须自己查。）
 */
export function findDoubleThreat(pos: Position, player: number): number {
  if (pos.doubleSetupMoves(player) === 0) return -1;
  const size = pos.size;
  for (let col = 0; col < pos.columnCount; col += 1) {
    if (pos.heights[col] >= size) continue;
    const cell = col * size + pos.heights[col];
    if (setupOf(pos, player, cell) < 2) continue;
    pos.make(col, player);
    const doubleThreat = pos.winMoves(player) >= 2 && pos.winMoves(3 - player) === 0;
    pos.unmake(col, player);
    if (doubleThreat) return col;
  }
  return -1;
}

/**
 * 单步排序分。数值只用于比较，不参与评估。
 * 立即胜 > 必堵 > 双杀点 > 堵对方双杀点 > 造强制手 > 中心与低层。
 */
export function orderScore(pos: Position, player: number, col: number): number {
  const cell = pos.dropCell(col);
  if (cell < 0) return -Infinity;
  const mine = threatOf(pos, player, cell);
  if (mine > 0) return 1e9 + mine;
  const theirs = threatOf(pos, 3 - player, cell);
  if (theirs > 0) return 1e8 + theirs;

  const setupMine = setupOf(pos, player, cell);
  if (setupMine >= 2) return 5e7 + setupMine;
  const setupTheirs = setupOf(pos, 3 - player, cell);
  if (setupTheirs >= 2) return 4e7 + setupTheirs;

  const geo = pos.geo;
  const win = pos.win;
  const countMine = player === 1 ? pos.count1 : pos.count2;
  const countTheirs = player === 1 ? pos.count2 : pos.count1;

  let score = geo.staticWeight[cell] * 6 + setupMine * 4_000 + setupTheirs * 2_000;
  const start = geo.cellStart[cell];
  const end = geo.cellStart[cell + 1];
  for (let i = start; i < end; i += 1) {
    const w = geo.cellList[i];
    const m = countMine[w];
    const t = countTheirs[w];
    if (t > 0) {
      if (m > 0) continue; // 双方都占，窗口作废
      if (t === win - 2) score += 40; // 挡住对手的准三连
      else score += t * 5;
      continue;
    }
    if (m === win - 2) score += 140;
    else if (m === win - 1) score += 400; // 理论上已被 threat 覆盖
    else score += m * 10;
  }
  return score;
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
  const tactical = ctx.tacticalBuf[ply];
  for (let i = 0; i < count; i += 1) {
    const col = cols[i];
    let score = orderScore(pos, player, col);
    // 成线 / 必堵 / 双杀这类强制手不做纵深裁剪。
    tactical[i] = score >= 1e7 ? 1 : 0;
    if (col === ttMove) score += 5e5;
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
    const tag = tactical[i];
    let j = i - 1;
    while (j >= 0 && scores[j] < score) {
      cols[j + 1] = cols[j];
      scores[j + 1] = scores[j];
      tactical[j + 1] = tactical[j];
      j -= 1;
    }
    cols[j + 1] = col;
    scores[j + 1] = score;
    tactical[j + 1] = tag;
  }
  return cols;
}

function quiesce(
  pos: Position,
  turn: number,
  alpha: number,
  beta: number,
  ply: number,
  ctx: Context,
): number {
  ctx.nodes += 1;
  if ((ctx.nodes & 255) === 0) {
    if (ctx.nodes > ctx.nodeLimit || now() > ctx.deadline) {
      ctx.stop = true;
      return 0;
    }
  }
  // 强制手链太长时不再往下延，直接静态评估（缓冲区按 maxPly 分配）。
  if (ply >= ctx.maxPly) return pos.evaluate(turn);

  const opp = 3 - turn;
  const cols = ctx.colBuf[ply];
  const n = legalColumns(pos, cols);
  if (n === 0) return 0;

  let blockCol = -1;
  let blockCount = 0;
  for (let i = 0; i < n; i += 1) {
    const col = cols[i];
    const cell = pos.dropCell(col);
    if (threatOf(pos, turn, cell) > 0) return WIN_SCORE - ply;
    if (threatOf(pos, opp, cell) > 0) {
      blockCount += 1;
      blockCol = col;
    }
  }

  if (blockCount >= 2) return -WIN_SCORE + ply;
  if (blockCount === 0) {
    // 双方都没有立即成线点：我方一手双杀就是「两手后必胜」。
    const double = findDoubleThreat(pos, turn);
    if (double >= 0) return WIN_SCORE - ply - 2;
    return pos.evaluate(turn);
  }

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

  if (depth <= 0) return quiesce(pos, turn, alpha, beta, ply, ctx);

  const cached = ctx.tt.probe(key, depth, alpha, beta, ply);
  if (cached !== null) return cached;
  const ttMove = ctx.tt.probeMove(key);

  const cols = ctx.colBuf[ply];
  const n = legalColumns(pos, cols);
  if (n === 0) return 0;

  // 我方一步成线，直接终结这一支；顺带收集对手的成线点。
  const blocks = ctx.blockBuf[ply];
  let blockCount = 0;
  for (let i = 0; i < n; i += 1) {
    const col = cols[i];
    const cell = pos.dropCell(col);
    if (threatOf(pos, turn, cell) > 0) return WIN_SCORE - ply;
    if (threatOf(pos, opp, cell) > 0) blocks[blockCount++] = col;
  }

  // 对手一步成线：只能封堵；两个以上且我方无成线手，已是必败。
  let list: Int32Array = cols;
  let count = n;
  if (blockCount > 0) {
    if (blockCount >= 2) return -WIN_SCORE + ply;
    list = blocks;
    count = 1;
  }

  selectMoves(pos, turn, list, count, ctx, ply, ttMove);
  const tactical = ctx.tacticalBuf[ply];
  const width = ctx.width < count ? ctx.width : count;

  const alphaOrig = alpha;
  let best = -Infinity;
  let bestMove = list[0];

  for (let i = 0; i < width; i += 1) {
    const col = list[i];
    const won = pos.make(col, turn);
    let score: number;
    if (won) {
      score = WIN_SCORE - ply;
    } else if (i === 0) {
      score = -negamax(pos, opp, depth - 1, -beta, -alpha, ply + 1, ctx);
    } else {
      // 后段安静手先降深搜（LMR），能超过 alpha 再补一次全深。
      let reduction = 0;
      if (depth >= 3 && i >= 3 && tactical[i] === 0) {
        reduction = i >= 8 ? 2 : 1;
        if (reduction >= depth - 1) reduction = depth - 2;
      }
      score = -negamax(pos, opp, depth - 1 - reduction, -alpha - 1, -alpha, ply + 1, ctx);
      if (reduction > 0 && score > alpha && !ctx.stop) {
        score = -negamax(pos, opp, depth - 1, -alpha - 1, -alpha, ply + 1, ctx);
      }
      if (score > alpha && score < beta && !ctx.stop) {
        score = -negamax(pos, opp, depth - 1, -beta, -alpha, ply + 1, ctx);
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
    ctx.tt.store(key, depth, flag, best, bestMove, ply);
  }
  return best;
}

/** 根节点搜索；返回最佳列。 */
export function searchRoot(pos: Position, player: number, options: SearchOptions): SearchResult {
  const tt = tableFor(pos.size);
  tt.clear();

  // 要跑「近分带重搜」时，先给主搜索压一段预算出来，别把时间用光。
  // 带宽很窄时这一轮几乎全是「快速失败」，用不了多少时间。
  const band = options.nearEqualBand ?? 0;
  const reserve = band > 0 ? Math.min(options.budgetMs * 0.3, 700) : 0;
  const searchDeadline = options.deadline - reserve;

  const maxPly = options.maxDepth + 16;
  const colBuf: Int32Array[] = [];
  const blockBuf: Int32Array[] = [];
  const orderBuf: Float64Array[] = [];
  const tacticalBuf: Uint8Array[] = [];
  for (let i = 0; i < maxPly; i += 1) {
    colBuf.push(new Int32Array(pos.columnCount));
    blockBuf.push(new Int32Array(pos.columnCount));
    orderBuf.push(new Float64Array(pos.columnCount));
    tacticalBuf.push(new Uint8Array(pos.columnCount));
  }

  const ctx: Context = {
    nodes: 0,
    stop: false,
    deadline: searchDeadline,
    nodeLimit: options.nodeLimit,
    width: options.width,
    maxPly,
    tt,
    colBuf,
    blockBuf,
    orderBuf,
    tacticalBuf,
    killers: new Int32Array(2 * maxPly),
    history: new Int32Array(pos.geo.cellCount),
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
  for (let i = 0; i < legalCount; i += 1) {
    const cell = pos.dropCell(legal[i]);
    if (threatOf(pos, player, cell) > 0) {
      return shortcut(legal[i], WIN_SCORE, 1);
    }
  }

  // 2. 对手一步成线：只能封堵。
  const blockCols = new Int32Array(pos.columnCount);
  let blockCount = 0;
  for (let i = 0; i < legalCount; i += 1) {
    const col = legal[i];
    const cell = pos.dropCell(col);
    if (threatOf(pos, 3 - player, cell) > 0) blockCols[blockCount++] = col;
  }
  if (blockCount === 1) {
    return shortcut(blockCols[0], -WIN_SCORE / 2, 1);
  }
  if (blockCount >= 2) {
    // 已经必输：至少挑一个「堵完之后局面最好」的点，而不是在等分里随便捡一个。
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

  // 4. 迭代加深。
  const ordered = selectMoves(pos, player, legal, legalCount, ctx, 0, -1);
  const width = options.width < legalCount ? options.width : legalCount;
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

  for (let depth = 1; depth <= options.maxDepth; depth += 1) {
    if (depth > 1) {
      const remaining = searchDeadline - now();
      // 下一层大概要多久：用最近两次迭代的实测增长比外推（夹在 1.8~6 之间）。
      const growth = prevIterMs > 0 ? Math.min(6, Math.max(1.8, lastIterMs / prevIterMs)) : 3;
      // 只剩这么点时间就开搜：允许被截断，因为截断时也能拿到部分精确结论。
      if (remaining < Math.max(6, lastIterMs * growth * minFraction)) break;
    }
    const iterStart = now();

    let alpha = -Infinity;
    let localBest = -1;
    let localScore = -Infinity;
    let completed = 0;
    let complete = true;
    iterScores.length = 0;

    for (let i = 0; i < width; i += 1) {
      const col = ordered[i];
      const alphaBefore = alpha;
      const won = pos.make(col, player);
      let score: number;
      if (won) {
        score = WIN_SCORE - 1;
      } else if (i === 0) {
        score = -negamax(pos, 3 - player, depth - 1, -Infinity, -alpha, 1, ctx);
      } else {
        score = -negamax(pos, 3 - player, depth - 1, -alpha - 1, -alpha, 1, ctx);
        if (score > alpha && !ctx.stop) {
          score = -negamax(pos, 3 - player, depth - 1, -Infinity, -alpha, 1, ctx);
        }
      }
      pos.unmake(col, player);

      if (ctx.stop) {
        complete = false;
        break;
      }

      completed = i + 1;
      iterScores.push({ col, score, exact: won || i === 0 || score > alphaBefore });
      const jitter = options.jitter > 0 ? (Math.random() * 2 - 1) * options.jitter : 0;
      if (score + jitter > localScore) {
        localScore = score + jitter;
        localBest = col;
      }
      if (score > alpha) alpha = score;
    }

    if (!complete) {
      // 这一层被时间截断。只有在「旧最佳（i=0，完整窗口）已经搜完、且至少完成两个
      // 根着法」时才敢采用：此时 localBest 的分数是同一层的精确值（其余的分数只会
      // 是上界），不会比上一层的结论更差。i=0 都没搜完就整层丢弃。
      if (completed >= 2 && localBest >= 0 && localBest !== best) {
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
    // 置换表里可能有「更深那层」留下的条目，混进来会让分数不可比，先清空。
    ctx.tt.clear();
    const floor = completeBest - band;
    const refined: RootScore[] = [];
    for (let i = 0; i < width; i += 1) {
      const col = ordered[i];
      const won = pos.make(col, player);
      let score: number;
      if (won) {
        score = WIN_SCORE - 1;
      } else {
        score = -negamax(pos, 3 - player, reached - 1, -(completeBest + 1), -floor, 1, ctx);
        // 罕见：32 位哈希撞车可能给出高于基准的分数。那说明这一手至少和基准一样好，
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
