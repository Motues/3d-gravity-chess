/**
 * 威胁空间搜索（VCF）：只走「我方连续成线威胁」的分支。
 *
 * 一次威胁 = 落一子之后我方出现至少一个「再落一子就成线」的点，对手必须去堵。
 * 如果一手里出现两个这样的点，对手堵不住，就是强制胜。
 * 这条搜索能在几十毫秒内证明 5–9 手的必胜，比单纯加深主搜索划算得多。
 */

import type { Position } from './position';
import { countThreats, orderScore } from './search';

export interface VcfLimits {
  deadline: number;
  nodeLimit: number;
  /** 最多看多少层（每层是「威胁 + 封堵」两手）。 */
  maxPlies: number;
  /** 每个节点最多展开几个威胁手。 */
  width: number;
}

interface VcfContext {
  nodes: number;
  stop: boolean;
  deadline: number;
  nodeLimit: number;
  width: number;
  legal: Int32Array;
  candidate: Int32Array;
  scores: Float64Array;
}

const now = (): number => performance.now();

const threatOf = (pos: Position, player: number, cell: number): number =>
  player === 1 ? pos.threat1[cell] : pos.threat2[cell];

function collectLegal(pos: Position, out: Int32Array): number {
  let n = 0;
  for (let col = 0; col < pos.columnCount; col += 1) {
    if (pos.heights[col] < pos.size) out[n++] = col;
  }
  return n;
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

function vcf(pos: Position, side: number, plies: number, ctx: VcfContext): number {
  ctx.nodes += 1;
  if (ctx.nodes > ctx.nodeLimit || now() > ctx.deadline) {
    ctx.stop = true;
    return -1;
  }
  if (plies < 2) return -1;

  const opp = 3 - side;
  const legal = ctx.legal;
  const n = collectLegal(pos, legal);
  if (n === 0) return -1;

  // 已经能直接成线。
  for (let i = 0; i < n; i += 1) {
    if (threatOf(pos, side, pos.dropCell(legal[i])) > 0) return legal[i];
  }

  // 收集「造出威胁」的手：走后我方至少有一个成线点。
  const candidate = ctx.candidate;
  const scores = ctx.scores;
  let count = 0;
  for (let i = 0; i < n; i += 1) {
    const col = legal[i];
    pos.make(col, side);
    const created = countThreats(pos, side);
    pos.unmake(col, side);
    if (created > 0) {
      candidate[count] = col;
      scores[count] = orderScore(pos, side, col) + created * 50;
      count += 1;
    }
  }
  if (count === 0) return -1;

  insertSortDesc(candidate, scores, count);
  const width = ctx.width < count ? ctx.width : count;

  for (let i = 0; i < width; i += 1) {
    const col = candidate[i];
    pos.make(col, side);

    // 对手能立刻成线：这一手威胁不成立。
    if (countThreats(pos, opp) > 0) {
      pos.unmake(col, side);
      continue;
    }

    const mine = countThreats(pos, side);
    if (mine >= 2) {
      // 两个成线点，对手堵不住。
      pos.unmake(col, side);
      return col;
    }
    if (mine === 0) {
      pos.unmake(col, side);
      continue;
    }

    // 只有一个成线点，对手必须堵在那一格。
    let blockCol = -1;
    for (let c = 0; c < pos.columnCount; c += 1) {
      if (pos.heights[c] >= pos.size) continue;
      const cell = c * pos.size + pos.heights[c];
      if (threatOf(pos, side, cell) > 0) {
        blockCol = c;
        break;
      }
    }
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

    if (found >= 0) return col;
    if (ctx.stop) return -1;
  }

  return -1;
}

/** 返回一条强制胜的第一步所在列；没有则 -1。 */
export function vcfSearch(pos: Position, player: number, limits: VcfLimits): number {
  const ctx: VcfContext = {
    nodes: 0,
    stop: false,
    deadline: limits.deadline,
    nodeLimit: limits.nodeLimit,
    width: limits.width,
    legal: new Int32Array(pos.columnCount),
    candidate: new Int32Array(pos.columnCount),
    scores: new Float64Array(pos.columnCount),
  };
  return vcf(pos, player, limits.maxPlies, ctx);
}
