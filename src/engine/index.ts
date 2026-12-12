/**
 * 引擎对外入口：难度档、开局库、威胁搜索与主搜索的编排。
 *
 * 这里同时服务浏览器（经 esbuild 打成 ESM 下发）与服务端代下，
 * 所以不能引用任何 DOM / Node API。
 */

import { winLength } from './geometry';
import { Position, positionFromNested } from './position';
import { withParams, type EvalParams } from './params';
import { searchRoot } from './search';
import { vcfSearch } from './threat';
import { bookLookup } from './book';

export { winLength } from './geometry';
export { WIN_SCORE } from './position';
export { DEFAULT_EVAL, makeWeights, withParams } from './params';
export type { EvalParams } from './params';
export type { Position } from './position';
export { positionFromNested } from './position';
export { searchRoot } from './search';
export { vcfSearch } from './threat';

export interface AutoMove {
  x: number;
  y: number;
}

export interface DifficultyProfile {
  /** 每步时间预算（毫秒）。 */
  budgetMs: number;
  maxDepth: number;
  /** 每层最多展开的候选数。 */
  width: number;
  /** 根节点随机扰动（分），越大越容易走次优。 */
  jitter: number;
  /** 直接走随机合法列的概率。 */
  randomRate: number;
  /** 是否先跑一次 VCF 威胁搜索。 */
  vcf: boolean;
  /** 是否查开局库。 */
  book: boolean;
  nodeLimit: number;
}

export const PROFILES: Record<string, DifficultyProfile> = {
  easy: {
    budgetMs: 260,
    maxDepth: 2,
    width: 6,
    jitter: 70,
    randomRate: 0.22,
    vcf: false,
    book: false,
    nodeLimit: 60_000,
  },
  medium: {
    budgetMs: 900,
    maxDepth: 5,
    width: 14,
    jitter: 6,
    randomRate: 0.03,
    vcf: true,
    book: false,
    nodeLimit: 350_000,
  },
  hard: {
    budgetMs: 2500,
    maxDepth: 14,
    width: 99,
    jitter: 0,
    randomRate: 0,
    vcf: true,
    book: true,
    nodeLimit: 3_000_000,
  },
};

export interface MoveInput {
  /** board[x][y][z]，0 表示空。 */
  board: number[][][];
  size?: number;
  win?: number;
  player: number;
  difficulty?: string;
  /** 覆盖默认时间预算（毫秒），主要给测试与调参用。 */
  budgetMs?: number;
  /** 生成开局库时要关掉查库，避免自我引用。 */
  skipBook?: boolean;
  /** 覆盖评估参数（自对弈调参用）。 */
  evalParams?: EvalParams;
  /**
   * 随机源：开局库里有多个近分着法时用它挑一个。
   * 默认 Math.random；测试传入固定序列即可复现。
   */
  random?: () => number;
  /** 强制只用库里的第一个着法（测试与「复现同一局」用）。 */
  deterministicBook?: boolean;
}

const now = (): number => performance.now();

function toXY(col: number, size: number): AutoMove {
  return { x: col % size, y: (col / size) | 0 };
}

/** 空盘时选最靠中心的一列，避免开局退化成随机。 */
function openingColumn(size: number): number {
  const center = (size - 1) / 2;
  const cx = Math.round(center);
  const cy = Math.round(center);
  return cy * size + cx;
}

/**
 * 计算一手棋。返回 null 表示棋盘已满。
 */
export function computeMove(input: MoveInput): AutoMove | null {
  const size = Number(input.size) || 5;
  const win = Number(input.win) || winLength(size);
  const player = input.player === 2 ? 2 : 1;
  const profile = PROFILES[input.difficulty || 'medium'] || PROFILES.medium;
  const budgetMs = input.budgetMs && input.budgetMs > 0 ? input.budgetMs : profile.budgetMs;

  const pos = positionFromNested(input.board, size, win, withParams(input.evalParams ?? {}));
  if (pos.stones >= size ** 3) return null;

  const started = now();
  const deadline = started + budgetMs;

  // 1. 开局库：只在前几手查，命中就省下整段搜索。
  //    库里每个局面可能存了多个近分着法，随机挑一个 → 开局不再每局一样。
  if (profile.book && !input.skipBook) {
    const random = input.deterministicBook ? () => 0 : (input.random ?? Math.random);
    const col = bookLookup(pos, player, random);
    if (col >= 0 && pos.heights[col] < size) return toXY(col, size);
  }

  // 2. 空盘：直接占中心（不再是「没有满列就算空盘」）。
  if (pos.stones === 0) return toXY(openingColumn(size), size);

  // 3. 强制胜：先做一次威胁空间搜索。
  if (profile.vcf) {
    const vcfBudget = Math.min(budgetMs * 0.45, 700);
    const col = vcfSearch(pos, player, {
      deadline: Math.min(deadline, started + vcfBudget),
      nodeLimit: Math.max(2_000, Math.floor(profile.nodeLimit * 0.4)),
      maxPlies: 16,
      width: 12,
    });
    if (col >= 0) return toXY(col, size);
  }

  // 4. 主搜索。
  const remaining = Math.max(60, deadline - now());
  const result = searchRoot(pos, player, {
    deadline,
    budgetMs: remaining,
    nodeLimit: profile.nodeLimit,
    maxDepth: profile.maxDepth,
    width: profile.width,
    jitter: profile.jitter,
    randomRate: profile.randomRate,
  });

  if (result.col < 0 || result.col >= pos.columnCount) return null;
  return toXY(result.col, size);
}

/**
 * 服务端代下：联机「每步限时」超时用。
 * 与浏览器同一套引擎，只是预算更小、不做开局库与 VCF。
 */
export function chooseAutoMove(
  grid: number[][][],
  size: number,
  player: number,
  budgetMs = 120,
): AutoMove | null {
  const win = winLength(size);
  const pos: Position = positionFromNested(grid, size, win);
  if (pos.stones >= size ** 3) return null;

  const started = now();
  const result = searchRoot(pos, player === 2 ? 2 : 1, {
    deadline: started + Math.max(16, budgetMs),
    budgetMs: Math.max(16, budgetMs),
    nodeLimit: 250_000,
    maxDepth: 7,
    width: 16,
    jitter: 0,
    randomRate: 0,
  });

  if (result.col < 0 || result.col >= pos.columnCount) return null;
  return toXY(result.col, size);
}
