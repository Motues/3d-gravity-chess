/**
 * 搜索：迭代加深 + PVS + 置换表 + 杀手/历史启发 + 强制手静态搜索。
 *
 * 关键点：
 *  - 「威胁」用 Position 里按格维护的计数查表，排序和强制手识别都是 O(1)；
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
}

export interface SearchResult {
  col: number;
  score: number;
  depth: number;
  nodes: number;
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
  killers: Int32Array;
  history: Int32Array;
}

const threatOf = (pos: Position, player: number, cell: number): number =>
  player === 1 ? pos.threat1[cell] : pos.threat2[cell];

function legalColumns(pos: Position, out: Int32Array): number {
  let n = 0;
  for (let col = 0; col < pos.columnCount; col += 1) {
    if (pos.heights[col] < pos.size) out[n++] = col;
  }
  return n;
}

/**
 * 单步排序分。数值只用于比较，不参与评估。
 * 立即胜 > 必堵 > 造三连/挡三连 > 中心与低层。
 */
export function orderScore(pos: Position, player: number, col: number): number {
  const cell = pos.dropCell(col);
  if (cell < 0) return -Infinity;
  const mine = threatOf(pos, player, cell);
  if (mine > 0) return 1e9 + mine;
  const theirs = threatOf(pos, 3 - player, cell);
  if (theirs > 0) return 1e8 + theirs;

  const geo = pos.geo;
  const win = pos.win;
  const countMine = player === 1 ? pos.count1 : pos.count2;
  const countTheirs = player === 1 ? pos.count2 : pos.count1;

  let score = geo.staticWeight[cell] * 6;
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
  for (let i = 0; i < count; i += 1) {
    const col = cols[i];
    let score = orderScore(pos, player, col);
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

  if (blockCount === 0) return pos.evaluate(turn);
  if (blockCount >= 2) return -WIN_SCORE + ply;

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

  // 我方一步成线，直接终结这一支。
  for (let i = 0; i < n; i += 1) {
    const cell = pos.dropCell(cols[i]);
    if (threatOf(pos, turn, cell) > 0) return WIN_SCORE - ply;
  }

  // 对手一步成线：只能封堵；两个以上且我方无成线手，已是必败。
  const blocks = ctx.blockBuf[ply];
  let blockCount = 0;
  for (let i = 0; i < n; i += 1) {
    const col = cols[i];
    const cell = pos.dropCell(col);
    if (threatOf(pos, opp, cell) > 0) {
      blocks[blockCount++] = col;
    }
  }

  let list: Int32Array = cols;
  let count = n;
  if (blockCount > 0) {
    if (blockCount >= 2) return -WIN_SCORE + ply;
    list = blocks;
    count = 1;
  }

  selectMoves(pos, turn, list, count, ctx, ply, ttMove);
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
      score = -negamax(pos, opp, depth - 1, -alpha - 1, -alpha, ply + 1, ctx);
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
  const started = now();
  const tt = tableFor(pos.size);
  tt.clear();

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
    deadline: options.deadline,
    nodeLimit: options.nodeLimit,
    width: options.width,
    maxPly,
    tt,
    colBuf,
    blockBuf,
    orderBuf,
    killers: new Int32Array(2 * maxPly),
    history: new Int32Array(pos.geo.cellCount),
  };

  const legal = new Int32Array(pos.columnCount);
  const legalCount = legalColumns(pos, legal);

  if (legalCount === 0) return { col: -1, score: 0, depth: 0, nodes: 0 };

  // 随机档（简单难度）：直接放弃搜索。
  if (options.randomRate > 0 && Math.random() < options.randomRate) {
    return {
      col: legal[(Math.random() * legalCount) | 0],
      score: 0,
      depth: 0,
      nodes: 0,
    };
  }

  // 1. 立即成线。
  for (let i = 0; i < legalCount; i += 1) {
    const cell = pos.dropCell(legal[i]);
    if (threatOf(pos, player, cell) > 0) {
      return { col: legal[i], score: WIN_SCORE, depth: 1, nodes: 0 };
    }
  }

  // 2. 对手一步成线，只能封堵。
  let blockCol = -1;
  let blockCount = 0;
  for (let i = 0; i < legalCount; i += 1) {
    const col = legal[i];
    const cell = pos.dropCell(col);
    if (threatOf(pos, 3 - player, cell) > 0) {
      blockCount += 1;
      blockCol = col;
    }
  }
  if (blockCount === 1) {
    return { col: blockCol, score: -WIN_SCORE / 2, depth: 1, nodes: 0 };
  }

  // 3. 一步造出两个成线点，对手堵不住。
  for (let i = 0; i < legalCount; i += 1) {
    const col = legal[i];
    pos.make(col, player);
    const threats = countThreats(pos, player);
    pos.unmake(col, player);
    if (threats >= 2) {
      return { col, score: WIN_SCORE - 2, depth: 2, nodes: ctx.nodes };
    }
  }

  // 4. 迭代加深。
  const ordered = selectMoves(pos, player, legal, legalCount, ctx, 0, -1);
  const width = options.width < legalCount ? options.width : legalCount;

  let best = ordered[0];
  let bestScore = -Infinity;
  let reached = 0;

  for (let depth = 1; depth <= options.maxDepth; depth += 1) {
    if (depth > 1 && now() - started > options.budgetMs * 0.55) break;

    let alpha = -Infinity;
    let localBest = -1;
    let localScore = -Infinity;
    let complete = true;

    for (let i = 0; i < width; i += 1) {
      const col = ordered[i];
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

      const jitter = options.jitter > 0 ? (Math.random() * 2 - 1) * options.jitter : 0;
      if (score + jitter > localScore) {
        localScore = score + jitter;
        localBest = col;
      }
      if (score > alpha) alpha = score;
    }

    if (!complete) break;
    best = localBest;
    bestScore = localScore;
    reached = depth;
    if (bestScore >= WIN_SCORE - 1000) break;
    if (now() - started > options.budgetMs * 0.8) break;

    // 把上一层最佳提到最前，下一层先搜它。
    const at = ordered.indexOf(best);
    if (at > 0) {
      for (let k = at; k > 0; k -= 1) ordered[k] = ordered[k - 1];
      ordered[0] = best;
    }
  }

  if (bestScore === -Infinity) best = ordered[0];
  return { col: best, score: bestScore, depth: reached, nodes: ctx.nodes };
}

/** 某方当前「再落一子就成线」的格子数。 */
export function countThreats(pos: Position, player: number): number {
  let total = 0;
  for (let col = 0; col < pos.columnCount; col += 1) {
    if (pos.heights[col] >= pos.size) continue;
    const cell = col * pos.size + pos.heights[col];
    if (threatOf(pos, player, cell) > 0) total += 1;
  }
  return total;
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
