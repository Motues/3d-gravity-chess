/**
 * 强制链搜索：VCF（连续冲四）与 VCT（连续威胁，含一手双杀）。
 *
 * 两种节点类型：
 *  - **冲四**：落一子之后我方出现至少一个「再落一子就成线」的点，对手必须去堵。
 *    如果一手里出现两个这样的点，对手堵不住，就是强制胜。
 *  - **双杀**：落一子之后我方出现两个成线点（`findDoubleThreat`），同样是两步必胜。
 *
 * 方案调研（`doc/ai-optimization-plan.md` §3.1）的插桩给出两条硬事实，本轮据此重写：
 *  1. 生产配置（16 层 / 宽 12 / 700ms）在 24 个真实局面里命中 0 次，p50 只用 0.4ms
 *     —— 所以「VCF 吃掉预算」是错的，问题是**覆盖不够**；
 *  2. 同一局面在「同等或更多剩余层数」下被重复访问的比例高达 94.1%
 *     —— 加一张定长置换表就能把同样的时间换成两倍以上的有效层数。
 *
 * 于是本文件的结构是：`ChainTable`（每步一张、深度优先替换）+ 两个搜索函数。
 * 表里存的结论带「剩余层数」，只有 `entry.plies >= plies` 才敢剪，避免浅搜结论
 * 污染深搜（方案 §8.2）。
 */

import type { Position } from './position';
import { findDoubleThreat, legalColumns, orderScore, soleWinColumn, threatOf } from './order';
import { DIAG } from './diag';

export interface VcfLimits {
  deadline: number;
  nodeLimit: number;
  /** 最多看多少层（每层是「威胁 + 封堵」两手）。 */
  maxPlies: number;
  /** 每个节点最多展开几个威胁手。 */
  width: number;
  /** 置换表位数，默认 16（65536 条 ≈ 1MB）。0 = 不用表。 */
  tableBits?: number;
}

export interface VctLimits extends VcfLimits {
  /**
   * 威胁热点输出（长度 = columnCount）。命中时每在深度 ≥ 2 处用到某列就 +1。
   * 调用方把它折算成根节点排序加分；不给就不记。
   */
  hot?: Int32Array | null;
}

const EMPTY = -3;
const SHALLOW = -2;

const now = (): number => performance.now();

/**
 * 强制链专用置换表：定长、直接映射、深度优先替换。
 *
 * 条目只有四个数字（key / lock / 剩余层数 / 结论），65536 条约 1MB。
 * `epoch` 每次顶层调用推进一次，老条目自动作废（强制链是「这一步」的临时推理，
 * 跨手复用会带来杀棋手数错位，收益远小于风险）。
 */
class ChainTable {
  private readonly keys: Int32Array;
  private readonly locks: Int32Array;
  private readonly plies: Int8Array;
  private readonly best: Int16Array;
  private readonly stamps: Int32Array;
  private readonly mask: number;
  private epoch = 0;

  constructor(bits: number) {
    const size = bits > 0 ? 1 << bits : 1;
    this.mask = size - 1;
    this.keys = new Int32Array(size);
    this.locks = new Int32Array(size);
    this.plies = new Int8Array(size);
    this.best = new Int16Array(size);
    this.stamps = new Int32Array(size);
  }

  newSearch(): void {
    this.epoch += 1;
    if (this.epoch >= 0x7fff_ff00) {
      this.stamps.fill(0);
      this.epoch = 1;
    }
  }

  /** 返回存下来的结论（>= 0 是必胜列，-1 是「这么多层内无必胜」），没命中返回 EMPTY/SHALLOW。 */
  probe(key: number, lock: number, plies: number): number {
    const slot = key & this.mask;
    if (this.epoch === 0 || this.stamps[slot] !== this.epoch) return EMPTY;
    if (this.keys[slot] !== key || this.locks[slot] !== lock) return EMPTY;
    if (this.plies[slot] < plies) return SHALLOW;
    return this.best[slot];
  }

  store(key: number, lock: number, plies: number, verdict: number): void {
    const slot = key & this.mask;
    if (this.epoch === 0) return;
    if (this.stamps[slot] === this.epoch) {
      // 同键只保留更深的结论；不同键时只顶掉更浅的。
      const same = this.keys[slot] === key && this.locks[slot] === lock;
      if (same && this.plies[slot] >= plies) return;
      if (!same && this.plies[slot] > plies) return;
    }
    this.keys[slot] = key;
    this.locks[slot] = lock;
    this.plies[slot] = plies;
    this.best[slot] = verdict;
    this.stamps[slot] = this.epoch;
  }
}

const VCF_TABLE = new ChainTable(16);
const VCT_TABLE = new ChainTable(16);

interface ChainContext {
  nodes: number;
  stop: boolean;
  deadline: number;
  nodeLimit: number;
  width: number;
  /** null = 不用置换表（`tableBits: 0`，A/B 与自检用）。 */
  tt: ChainTable | null;
  legal: Int32Array;
  candidate: Int32Array;
  scores: Float64Array;
  hot: Int32Array | null;
}

function insertSortDesc(cols: Int32Array, scores: Float64Array, count: number): void {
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
}

/** 我方所有成线点里的第一个（只在该方 winMoves > 0 时调用）。 */
function firstWinColumn(pos: Position, side: number): number {
  for (let col = 0; col < pos.columnCount; col += 1) {
    if (pos.heights[col] >= pos.size) continue;
    if (threatOf(pos, side, pos.dropCell(col)) > 0) return col;
  }
  return -1;
}

/**
 * VCF：只走「落下后我方出现成线点」的手。
 *
 * 与旧版的唯一结构差异是置换表：命中且剩余层数够就整支剪掉。
 */
function vcf(pos: Position, side: number, plies: number, ctx: ChainContext): number {
  ctx.nodes += 1;
  if (DIAG.on) DIAG.threat.nodes += 1;
  if ((ctx.nodes & 127) === 0) {
    if (ctx.nodes > ctx.nodeLimit || now() > ctx.deadline) {
      ctx.stop = true;
      return -1;
    }
  }
  if (plies < 2) return -1;

  const opp = 3 - side;
  const legal = ctx.legal;
  const n = legalColumns(pos, legal);
  if (n === 0) return -1;

  // 已经能直接成线。
  if (pos.winMoves(side) > 0) return firstWinColumn(pos, side);

  const key = (pos.hash ^ pos.zob.turn[side]) | 0;
  const lock = (pos.hashHi ^ pos.zob.turnHi[side]) | 0;
  const cached = ctx.tt ? ctx.tt.probe(key, lock, plies) : EMPTY;
  if (cached !== EMPTY && cached !== SHALLOW) {
    if (DIAG.on) DIAG.threat.dedup += 1;
    return cached;
  }
  if (cached === SHALLOW && DIAG.on) DIAG.threat.shallow += 1;

  // 收集「造出威胁」的手：走后我方至少有一个成线点。
  const candidate = ctx.candidate;
  const scores = ctx.scores;
  let count = 0;
  for (let i = 0; i < n; i += 1) {
    const col = legal[i];
    pos.make(col, side);
    const created = pos.winMoves(side);
    pos.unmake(col, side);
    if (created > 0) {
      candidate[count] = col;
      scores[count] = orderScore(pos, side, col) + created * 50;
      count += 1;
    }
  }
  if (count === 0) {
    if (ctx.tt) ctx.tt.store(key, lock, plies, -1);
    return -1;
  }

  insertSortDesc(candidate, scores, count);
  const width = ctx.width < count ? ctx.width : count;

  for (let i = 0; i < width; i += 1) {
    const col = candidate[i];
    pos.make(col, side);

    // 对手能立刻成线：这一手威胁不成立。
    if (pos.winMoves(opp) > 0) {
      pos.unmake(col, side);
      continue;
    }

    const mine = pos.winMoves(side);
    if (mine >= 2) {
      // 两个成线点，对手堵不住。
      pos.unmake(col, side);
      if (ctx.tt) ctx.tt.store(key, lock, plies, col);
      return col;
    }
    if (mine === 0) {
      pos.unmake(col, side);
      continue;
    }

    // 只有一个成线点，对手必须堵在那一格。
    const blockCol = soleWinColumn(pos, side);
    if (blockCol < 0) {
      pos.unmake(col, side);
      continue;
    }

    const blocked = pos.make(blockCol, opp);
    if (blocked) {
      // 对手在封堵的同时自己成线了。
      pos.unmake(blockCol, opp);
      pos.unmake(col, side);
      continue;
    }

    const found = vcf(pos, side, plies - 2, ctx);
    pos.unmake(blockCol, opp);
    pos.unmake(col, side);

    if (found >= 0) {
      if (ctx.tt) ctx.tt.store(key, lock, plies, col);
      return col;
    }
    if (ctx.stop) return -1;
  }

  if (!ctx.stop && ctx.tt) ctx.tt.store(key, lock, plies, -1);
  return -1;
}

/**
 * VCT：节点类型在 VCF 之上再加「一手双杀」。
 *
 * 5³（四连）里「三子」本身就等于冲四，所以这一层看起来和 VCF 重合；真正的差别在
 * 6³（五连）：那里存在「三子 → 冲四」的两步威胁，`findDoubleThreat` 正是判据。
 * 两档共用同一份代码，5³ 上只是多一次 O(1) 的 `doubleSetupMoves` 快筛。
 */
function vct(pos: Position, side: number, plies: number, ctx: ChainContext): number {
  ctx.nodes += 1;
  if (DIAG.on) DIAG.threat.nodes += 1;
  if ((ctx.nodes & 127) === 0) {
    if (ctx.nodes > ctx.nodeLimit || now() > ctx.deadline) {
      ctx.stop = true;
      return -1;
    }
  }
  if (plies < 2) return -1;

  const opp = 3 - side;
  const legal = ctx.legal;
  const n = legalColumns(pos, legal);
  if (n === 0) return -1;

  // 1. 立即胜。
  if (pos.winMoves(side) > 0) return firstWinColumn(pos, side);

  // 2. 置换表：同局面在「同等或更多剩余层数」下已经证过，直接复用。
  const key = (pos.hash ^ pos.zob.turn[side]) | 0;
  const lock = (pos.hashHi ^ pos.zob.turnHi[side]) | 0;
  const cached = ctx.tt ? ctx.tt.probe(key, lock, plies) : EMPTY;
  if (cached !== EMPTY && cached !== SHALLOW) {
    if (DIAG.on) DIAG.threat.dedup += 1;
    return cached;
  }
  if (cached === SHALLOW && DIAG.on) DIAG.threat.shallow += 1;

  // 3. 一手双杀 = 两步后必胜（不需要再往下搜）。
  const double = findDoubleThreat(pos, side);
  if (double >= 0) {
    if (ctx.tt) ctx.tt.store(key, lock, plies, double);
    return double;
  }

  // 4. 冲四候选：走后我方至少有个成线点，且不能顺手让对手先成线。
  const candidate = ctx.candidate;
  const scores = ctx.scores;
  let count = 0;
  for (let i = 0; i < n; i += 1) {
    const col = legal[i];
    pos.make(col, side);
    const created = pos.winMoves(side);
    const theirs = pos.winMoves(opp);
    pos.unmake(col, side);
    if (created <= 0 || theirs > 0) continue;
    if (created >= 2) {
      // 一手造出两个成线点：直接就是必胜。
      if (ctx.tt) ctx.tt.store(key, lock, plies, col);
      if (ctx.hot && plies >= 2) ctx.hot[col] += 1;
      return col;
    }
    candidate[count] = col;
    scores[count] = orderScore(pos, side, col) + created * 50;
    count += 1;
  }
  if (count === 0) {
    if (ctx.tt) ctx.tt.store(key, lock, plies, -1);
    return -1;
  }

  insertSortDesc(candidate, scores, count);
  const width = ctx.width < count ? ctx.width : count;

  for (let i = 0; i < width; i += 1) {
    const col = candidate[i];
    if (ctx.hot && plies >= 2) ctx.hot[col] += 1;
    pos.make(col, side);

    // 对手唯一应手：堵我们那个成线点。
    const blockCol = soleWinColumn(pos, side);
    if (blockCol < 0) {
      pos.unmake(col, side);
      continue;
    }
    const blocked = pos.make(blockCol, opp);
    if (blocked) {
      pos.unmake(blockCol, opp);
      pos.unmake(col, side);
      continue;
    }

    const found = vct(pos, side, plies - 2, ctx);
    pos.unmake(blockCol, opp);
    pos.unmake(col, side);

    if (found >= 0) {
      if (ctx.tt) ctx.tt.store(key, lock, plies, col);
      return col;
    }
    if (ctx.stop) return -1;
  }

  if (!ctx.stop && ctx.tt) ctx.tt.store(key, lock, plies, -1);
  return -1;
}

function makeContext(
  pos: Position,
  limits: VcfLimits,
  tt: ChainTable | null,
  hot: Int32Array | null,
): ChainContext {
  return {
    nodes: 0,
    stop: false,
    deadline: limits.deadline,
    nodeLimit: limits.nodeLimit,
    width: limits.width,
    tt,
    legal: new Int32Array(pos.columnCount),
    candidate: new Int32Array(pos.columnCount),
    scores: new Float64Array(pos.columnCount),
    hot,
  };
}

/** 返回一条强制胜的第一步所在列；没有则 -1。 */
export function vcfSearch(pos: Position, player: number, limits: VcfLimits): number {
  const tt = (limits.tableBits ?? 16) > 0 ? VCF_TABLE : null;
  const started = DIAG.on ? now() : 0;
  if (tt) tt.newSearch();
  const ctx = makeContext(pos, limits, tt, null);
  const col = vcf(pos, player, limits.maxPlies, ctx);
  if (DIAG.on) {
    DIAG.threat.vcfRuns += 1;
    DIAG.threat.vcfMs += now() - started;
    if (col >= 0) DIAG.threat.vcfHits += 1;
  }
  return col;
}

/**
 * VCT 入口。返回必胜第一步；没有则 -1。
 *
 * `limits.hot` 给出时顺便统计「威胁热点」：在某列上展开过的威胁手次数。
 * 调用方（`index.ts`）把它折算成根节点排序加分——命中不到的时候，这是唯一
 * 能把强制链推理结果用起来的通道。
 */
export function vctSearch(pos: Position, player: number, limits: VctLimits): number {
  const tt = (limits.tableBits ?? 16) > 0 ? VCT_TABLE : null;
  const started = DIAG.on ? now() : 0;
  if (tt) tt.newSearch();
  const hot = limits.hot ?? null;
  if (hot) hot.fill(0);
  const ctx = makeContext(pos, limits, tt, hot);
  const col = vct(pos, player, limits.maxPlies, ctx);
  if (DIAG.on) {
    DIAG.threat.vctRuns += 1;
    DIAG.threat.vctMs += now() - started;
    if (col >= 0) DIAG.threat.vctHits += 1;
  }
  return col;
}
