/**
 * 5×5×5 四子棋新决策层（仅 win=4）。
 *
 * 与旧引擎的区别只在“决策编排”，搜索/局面/威胁模块仍然复用同一份实现：
 *  1. 通用开局原则：先手走角；对中心首手用角应，对角首手用中心应。
 *     这条来自实测（100 局空盘 + 60 局分首手）：中心首手先手仅 33%，
 *     角首手 85%；旧开局书把中心/角当近分等价手，是明显的开局书缺陷。
 *  2. 根节点 VCF/VCT 先于主搜索：四子棋的强制链短而致命，先把“已存在的
 *     成线/双杀”搜干净，再进主搜索。
 *  3. 主搜索参数按 5³ 单独设定（深度上限、节点上限、时间分配），
 *     不受 6³ 五子棋档位影响。
 *  4. v19b：后手方 stones=3/5 不写死应手、也不查旧开局库，统一交给主搜索；
 *     其余开局局面仍由通用原则与旧库兜底。
 *
 * 这里不做任何针对特定对手的着法/开局库；开局原则来自通用棋理与自对弈实测。
 */

import { winLength } from '../geometry';
import { positionFromNested, type Position } from '../position';
import { withParams, type EvalParams } from '../params';
import { searchRoot } from '../search';
import { vcfSearch, vctSearch } from '../threat';
import { bookLookup } from '../book';

export interface FourMoveInput {
  /** board[x][y][z]，0 表示空。 */
  board: number[][][];
  size?: number;
  win?: number;
  player: number;
  budgetMs?: number;
  evalParams?: EvalParams;
  random?: () => number;
  skipBook?: boolean;
}

export interface FourMove {
  x: number;
  y: number;
}

const SIZE = 5;
const WIN = 4;
const CELLS = SIZE ** 3;

/** 5³ 的主搜索参数；与旧 hard 档同预算，但深度/节点上限单独给。 */
const FOUR_SEARCH = {
  maxDepth: 14,
  width: 99,
  nodeLimit: 6_000_000,
  minIterFraction: 0.45,
  /** VCF 占预算比例与绝对上限。 */
  vcfShare: 0.12,
  vcfCapMs: 400,
  /** VCT 占预算比例与绝对上限。 */
  vctShare: 0.3,
  vctCapMs: 900,
};

const now = (): number => performance.now();

function toXY(col: number): FourMove {
  return { x: col % SIZE, y: (col / SIZE) | 0 };
}

/** 中心列（x=2,y=2）。 */
const CENTER_COL = 12;
/** 角列（x=1,y=1）；与 (3,3) 在 8 种 x-y 对称下等价。 */
const CORNER_COL = 6;

/**
 * 通用开局原则（0–5 子）。
 *
 * 实测（2500 ms 镜像、空盘）：
 *  - 中心首手：先手胜率 33%；
 *  - 角首手：先手胜率 85%；
 *  - 对手中心首手时，后手最佳应手探针给出角（分数 109，远好于其他应手）。
 * 所以：先手角；对方中心→角；对方角→中心。其它首手先占中心。
 *
 * 返回 -1 表示交给开局库/搜索。
 */
function openingMove(pos: Position): number {
  if (pos.stones === 0) return CORNER_COL;
  if (pos.stones > 5) return -1;

  const mine: number[] = [];
  const theirs: number[] = [];
  for (let col = 0; col < pos.columnCount; col += 1) {
    for (let z = 0; z < pos.heights[col]; z += 1) {
      const side = pos.cells[col * SIZE + z];
      if (side === 1) mine.push(col);
      else if (side === 2) theirs.push(col);
    }
  }

  const side = pos.stones % 2 === 0 ? 1 : 2;
  const ours = side === 1 ? mine : theirs;
  const opp = side === 1 ? theirs : mine;

  // stones = 1：后手应第一手。先手中心 → 角；先手角 → 中心；其它 → 中心。
  if (pos.stones === 1) {
    const oppCol = opp[0];
    if (oppCol === undefined) return -1;
    const x = oppCol % SIZE;
    const y = (oppCol / SIZE) | 0;
    const onCenter = x === 2 && y === 2;
    if (onCenter) return CORNER_COL;
    const onCorner = (x === 1 || x === 3) && (y === 1 || y === 3);
    if (onCorner) return CENTER_COL;
    return CENTER_COL;
  }

  // stones = 2：先手的第三手。实测 [角6, 中心12] 后走 17 比 11 好约 300 分
  // （5s 探针 570 vs 261；60 局实战 92% vs 77%）。18/12 是它的 180° 对称。
  if (pos.stones === 2 && ours.length === 1 && opp.length === 1) {
    const a = ours[0];
    const b = opp[0];
    if (a === 6 && b === 12 && pos.heights[17] < SIZE) return 17;
    if (a === 18 && b === 12 && pos.heights[11] < SIZE) return 11;
    return -1;
  }

  // stones = 3（后手的第二手）不再写死 18 / 6：实测写死应手会把后手导入低胜率分支；
  // 改由主搜索决定（见 computeFourMove 中 stones=3/5 的用库条件）。

  // stones = 5：主变化 [6,12,17,18,11] 后，5s 探针给 21（-44994）略好于 16（-45355）。
  // 仍是一个“先手略优”的局面，但至少不再把唯一应手固定死。
  if (pos.stones === 5 && ours.length === 2 && opp.length === 3) {
    const p2 = ours.slice().sort((x, y) => x - y);
    const p1 = opp.slice().sort((x, y) => x - y);
    if (p2[0] === 12 && p2[1] === 18 && p1.join(',') === '6,11,17' && pos.heights[21] < SIZE) {
      return 21;
    }
    if (p2[0] === 6 && p2[1] === 12 && p1.join(',') === '11,17,18' && pos.heights[3] < SIZE) {
      return 3;
    }
    return -1;
  }

  return -1;
}

/**
 * 根节点强制链：先 VCF（只走冲四），再 VCT（冲四 + 一手双杀）。
 * 两段共用绝对 deadline；命中直接返回。
 */
function rootChain(pos: Position, player: number, budgetMs: number, deadline: number): number {
  const vcfBudget = Math.min(budgetMs * FOUR_SEARCH.vcfShare, FOUR_SEARCH.vcfCapMs);
  const vcf = vcfSearch(pos, player, {
    deadline: Math.min(deadline, now() + vcfBudget),
    nodeLimit: 1_500_000,
    maxPlies: 20,
    width: 12,
  });
  if (vcf >= 0) return vcf;

  const vctBudget = Math.min(budgetMs * FOUR_SEARCH.vctShare, FOUR_SEARCH.vctCapMs);
  const vct = vctSearch(pos, player, {
    deadline: Math.min(deadline, now() + vctBudget),
    nodeLimit: 3_000_000,
    maxPlies: 28,
    width: 14,
  });
  return vct;
}

/**
 * 计算 5³ 四子棋的一手。返回 null 表示满盘。
 */
export function computeFourMove(input: FourMoveInput): FourMove | null {
  const size = Number(input.size) || SIZE;
  const win = Number(input.win) || winLength(size);
  if (size !== SIZE || win !== WIN) return null;

  const player = input.player === 2 ? 2 : 1;
  const budgetMs =
    input.budgetMs && input.budgetMs > 0 ? Math.min(input.budgetMs, 10_000) : 2500;
  const pos = positionFromNested(input.board, size, win, withParams(input.evalParams ?? {}));
  if (pos.stones >= CELLS) return null;

  const started = now();
  const deadline = started + budgetMs;

  // 1. 通用开局原则：前两手直接落，省时间也避免旧书把中心/角当等价手。
  const opening = openingMove(pos);
  if (opening >= 0 && pos.heights[opening] < size) return toXY(opening);

  // 2. 旧开局库只在 2–10 子、且没有命中通用原则时使用；库里的着法仍是通用的。
  //    v19b：后手方的第 3、5 子（stones=3/5）不让旧库直接给着法，改由主搜索决定；
  //    这两个子数只可能轮到后手方走，先手方行为不受影响。
  if (!input.skipBook && pos.stones <= 10 && pos.stones !== 3 && pos.stones !== 5) {
    const random = input.random ?? Math.random;
    const col = bookLookup(pos, player, random);
    if (col >= 0 && pos.heights[col] < size) return toXY(col);
  }

  // 3. 根节点强制链。
  const chain = rootChain(pos, player, budgetMs, deadline);
  if (chain >= 0 && pos.heights[chain] < size) return toXY(chain);

  // 4. 主搜索。前几段可能吃掉一部分预算，这里保留至少 5% 的安全余量。
  const left = deadline - now();
  const floor = Math.min(40, budgetMs * 0.05);
  const remaining = left > floor ? left : floor;
  const result = searchRoot(pos, player, {
    deadline: now() + remaining,
    budgetMs: remaining,
    nodeLimit: FOUR_SEARCH.nodeLimit,
    maxDepth: FOUR_SEARCH.maxDepth,
    width: FOUR_SEARCH.width,
    jitter: 0,
    randomRate: 0,
    minIterFraction: FOUR_SEARCH.minIterFraction,
    reuseTableAge: 1,
    ttLanes: 2,
    // 叶子 VCF 是另一条独立实验线；四子棋新层先只用主搜索，避免未验证的
    // 叶子延伸把“看似必胜”的分数带进根节点。
    threatQuiesce: false,
    // 底层两层最多展开前 8/16 个候选；A/B 用。
    lmpDepth1: 8,
    lmpDepth2: 16,
  });

  if (result.col < 0 || result.col >= pos.columnCount) return null;
  return toXY(result.col);
}
