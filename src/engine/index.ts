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
import { vcfSearch, vctSearch } from './threat';
import { bookLookup } from './book';
import { computeFourMove } from './four';

export { winLength } from './geometry';
export { WIN_SCORE } from './position';
export { DEFAULT_EVAL, makeWeights, withParams } from './params';
export type { EvalParams } from './params';
export type { Position } from './position';
export { positionFromNested } from './position';
export { searchRoot } from './search';
export { vcfSearch, vctSearch } from './threat';
export { DIAG, resetDiag, setDiag } from './diag';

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
  /** 是否在 VCF 之后跑 VCT（冲击四 + 一手双杀）。 */
  vct: boolean;
  /** 是否查开局库。 */
  book: boolean;
  nodeLimit: number;
  /**
   * 迭代加深「最后一层开不开」的时间比例（见 SearchOptions.minIterFraction）。
   * 不填时用 searchRoot 的默认值 0.45；6³ 的局面更长、迭代更多，单独覆盖。
   */
  minIterFraction?: number;
}

type DifficultyLevel = 'easy' | 'medium' | 'hard';

/**
 * 旧版通用 PVS 引擎的原始三档（5³ 口径）。
 *
 * 不再直接作为 5³ 对外的三档名使用：现在 5³ 的 hard 走新四子棋决策层，
 * medium 沿用这里的旧 hard，easy 沿用这里的旧 medium（旧 easy 退役）。
 * 6³ 五子棋没有新决策层，仍按原来的 easy / medium / hard 取用。
 */
const LEGACY_PROFILES: Record<DifficultyLevel, DifficultyProfile> = {
  easy: {
    budgetMs: 260,
    maxDepth: 2,
    width: 6,
    jitter: 70,
    randomRate: 0.22,
    vcf: false,
    vct: false,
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
    vct: false,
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
    vct: true,
    book: true,
    // 节点上限只是「慢设备兜底」：时间预算先到就按时间停。每节点成本压到
    // 0.84 µs 以后，2500ms 能算到 300 万节点，上限贴着预算会白丢时间，所以放宽。
    nodeLimit: 6_000_000,
  },
};

/**
 * 6³ 旧引擎的按尺寸覆盖（与改动前完全一致）。
 *
 * 6³ 一局 100–200 手、威胁稀疏，同样 2500ms 只到 6–8 层，所以困难档单独加预算与
 * 深度上限；简单/中等只要不至于慢到影响手感。
 */
const LEGACY_SIZE_OVERRIDES: Record<number, Partial<Record<DifficultyLevel, Partial<DifficultyProfile>>>> = {
  6: {
    easy: { budgetMs: 300, maxDepth: 3 },
    medium: { budgetMs: 1200, maxDepth: 7, width: 16, nodeLimit: 500_000 },
    // 6³ 一局 100–200 手、迭代次数多，默认 0.45 经常在「下一层开不开」上踩空，
    // 时间只用到 80%。实测 0.2 平均耗时 2707 → 3263ms、完成深度 8.40 → 8.60 层
    // （同一批 10 个固定局面、交错跑三档实测）。
    hard: { budgetMs: 3600, maxDepth: 16, nodeLimit: 10_000_000, minIterFraction: 0.2 },
  },
};

function legacyProfileFor(size: number, level: DifficultyLevel): DifficultyProfile {
  const base = LEGACY_PROFILES[level];
  const override = LEGACY_SIZE_OVERRIDES[size]?.[level];
  return override ? { ...base, ...override } : base;
}

/**
 * 对外的 5³ 三档配置：
 *  - hard   = 新四子棋决策层（`computeFourMove`；预算 2500ms，实际搜索参数在
 *             `four/index.ts`，这里的旧 PVS 字段只作同预算的数值兜底/诊断）。
 *  - medium = 原来的 hard（旧通用引擎，2500ms / 14 层）。
 *  - easy   = 原来的 medium（旧通用引擎，900ms / 5 层）；原 easy 退役。
 *
 * 6³ 五子棋仍走 `legacyProfileFor(6, 原档位)`，行为不变。
 */
export const PROFILES: Record<DifficultyLevel, DifficultyProfile> = {
  easy: legacyProfileFor(5, 'medium'),
  medium: legacyProfileFor(5, 'hard'),
  hard: legacyProfileFor(5, 'hard'),
};

function difficultyKey(difficulty: string): DifficultyLevel {
  return difficulty === 'easy' || difficulty === 'medium' || difficulty === 'hard'
    ? difficulty
    : 'medium';
}

/** 取某一尺寸 + 对外难度档的完整配置。 */
export function profileFor(size: number, difficulty = 'medium'): DifficultyProfile {
  const level = difficultyKey(difficulty);
  if (size === 6) return legacyProfileFor(6, level);
  if (level === 'easy') return PROFILES.easy;
  if (level === 'medium') return PROFILES.medium;
  return PROFILES.hard;
}

/** 威胁搜索配置：冲四链在 4 连里短而致命，在 5 连里稀疏，层数给得不一样。 */
interface ChainConfig {
  maxPlies: number;
  width: number;
  /** 最多占预算的多少。 */
  share: number;
  /** 绝对上限（毫秒）。 */
  capMs: number;
}

/**
 * VCF：加置换表以后同样的层数便宜了一个数量级（重复访问 94% → 十几），
 * 所以预算份额从 0.45 降到 0.12，把时间让给 VCT 与主搜索。
 */
function vcfConfigFor(win: number): ChainConfig {
  return win >= 5
    ? { maxPlies: 16, width: 10, share: 0.12, capMs: 400 }
    : { maxPlies: 20, width: 12, share: 0.12, capMs: 400 };
}

/**
 * VCT：比 VCF 多一层「一手双杀」节点，层数给得更深（去重后 24 层仍然很便宜）。
 * 份额 0.3 是上限，实测（`tools/diag/stats.ts`）远用不到。
 */
function vctConfigFor(win: number): ChainConfig {
  return win >= 5
    ? { maxPlies: 24, width: 14, share: 0.3, capMs: 900 }
    : { maxPlies: 28, width: 14, share: 0.3, capMs: 900 };
}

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
  /** 覆盖根节点「对手反杀」过滤（自对弈 A/B 用，默认交给引擎）。 */
  opponentVcf?: boolean;
  /** 覆盖 VCT 开关（自对弈 A/B 用）。 */
  vct?: boolean;
  /** 覆盖根节点 aspiration 半宽（0 = 关）。 */
  aspirationWindow?: number;
  /** 覆盖置换表跨手复用代数（0 = 每次清空）。 */
  reuseTableAge?: number;
  /** 覆盖置换表桶宽（1 = 单槽直接映射，2 = 2 路桶）。 */
  ttLanes?: number;
  /** 覆盖全局「唯一封堵延伸」次数上限（0 = 不限）。 */
  forcedExtLimit?: number;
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
 * 把 VCT 的「威胁热点」折算成根节点排序加分。
 *
 * 量级必须远小于 `orderScore` 的 1e7 档（强制手判定用的阈值），
 * 单列上限 1800：足够把「参与过深链的列」提到安静列之前，又不会盖掉必杀/必堵。
 */
function hotBonus(hot: Int32Array): Int32Array {
  const bonus = new Int32Array(hot.length);
  for (let i = 0; i < hot.length; i += 1) {
    const count = hot[i];
    if (count > 0) bonus[i] = (count < 6 ? count : 6) * 300;
  }
  return bonus;
}

/**
 * 计算一手棋。返回 null 表示棋盘已满。
 *
 * 三段耗时（查库 / 威胁搜索 / 主搜索）共用同一个绝对 deadline，
 * 所以单步总耗时不会超过 `budgetMs × 1.05`：主搜索最终拿到的 deadline
 * 至多比原 deadline 晚 `min(40ms, budgetMs × 0.05)`。
 */
export function computeMove(input: MoveInput): AutoMove | null {
  const size = Number(input.size) || 5;
  const win = Number(input.win) || winLength(size);
  const player = input.player === 2 ? 2 : 1;
  const difficulty = input.difficulty || 'medium';
  const profile = profileFor(size, difficulty);
  const budgetMs = input.budgetMs && input.budgetMs > 0 ? input.budgetMs : profile.budgetMs;

  // 四子棋（5³）：困难档走新决策层（当前最佳算法）；中等/简单分别沿用旧 hard /
  // 旧 medium，走下面的旧通用路径（`profileFor` 已完成重映射）。
  // 五子棋（6³）没有新层，三档仍走旧路径，行为不变。
  if (size === 5 && win === 4 && difficulty === 'hard') {
    return computeFourMove({
      board: input.board,
      size,
      win,
      player,
      budgetMs,
      evalParams: input.evalParams,
      random: input.random,
      skipBook: input.skipBook,
    });
  }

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

  // 3. 强制胜：先冲四链（便宜），再冲四 + 双杀（VCT）。
  //    两段共用绝对 deadline，所以单步耗时上限不变（见函数头）。
  let rootBonus: Int32Array | null = null;
  const useVct = input.vct ?? profile.vct;
  if (profile.vcf || useVct) {
    const vcf = vcfConfigFor(win);
    const vcfBudget = Math.min(budgetMs * vcf.share, vcf.capMs);
    const vcfDeadline = Math.min(deadline, started + vcfBudget);
    const col = vcfSearch(pos, player, {
      deadline: vcfDeadline,
      nodeLimit: Math.max(2_000, Math.floor(profile.nodeLimit * 0.25)),
      maxPlies: vcf.maxPlies,
      width: vcf.width,
    });
    if (col >= 0) return toXY(col, size);

    if (useVct) {
      const vct = vctConfigFor(win);
      const vctBudget = Math.min(budgetMs * vct.share, vct.capMs);
      const hot = new Int32Array(pos.columnCount);
      const col2 = vctSearch(pos, player, {
        deadline: Math.min(deadline, now() + vctBudget),
        nodeLimit: Math.max(4_000, Math.floor(profile.nodeLimit * 0.5)),
        maxPlies: vct.maxPlies,
        width: vct.width,
        hot,
      });
      if (col2 >= 0) return toXY(col2, size);
      // 未命中：把「参与过深链」的列变成根节点排序加分（不改变任何判定阈值）。
      rootBonus = hotBonus(hot);
    }
  }

  // 4. 主搜索。预算可能被前两段吃掉，这里保证它至少还有一点点时间，
  //    并且额外给的那一点不超过总预算的 5%，这样单步耗时仍然有上限。
  const left = deadline - now();
  const floor = Math.min(40, budgetMs * 0.05);
  const remaining = left > floor ? left : floor;
  const result = searchRoot(pos, player, {
    deadline: now() + remaining,
    budgetMs: remaining,
    nodeLimit: profile.nodeLimit,
    maxDepth: profile.maxDepth,
    width: profile.width,
    jitter: profile.jitter,
    randomRate: profile.randomRate,
    minIterFraction: profile.minIterFraction,
    opponentVcf: input.opponentVcf,
    rootBonus,
    aspirationWindow: input.aspirationWindow,
    reuseTableAge: input.reuseTableAge,
    ttLanes: input.ttLanes,
    forcedExtLimit: input.forcedExtLimit,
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
