/**
 * 局面相关的打分助手：威胁查表与单步排序分。
 *
 * 单独拆出来是为了让 `search.ts` 与 `threat.ts` 都能用，而不互相 import：
 * VCF 搜索要排序候选、主搜索要排序候选，两边若是互相依赖就会形成循环导入，
 * 在 tsc 产出的 CommonJS 里尤其危险。
 *
 * 本轮（第十三轮）把「合法列 / 唯一成线列 / 一手双杀」也搬到这里：VCT（`threat.ts`）
 * 需要和主搜索完全同一套判定，复制一份必然漂移。`search.ts` 仍然把它们
 * re-export 出去，外部调用方（tools、测试）的 import 路径不变。
 */

import type { Position } from './position';
import { DIAG } from './diag';

/** 某方在某格的「落下即胜」等级（0 = 不是成线点）。 */
export const threatOf = (pos: Position, player: number, cell: number): number =>
  player === 1 ? pos.threat1[cell] : pos.threat2[cell];

/** 某方在某格「落下后能造出几个成线点」。 */
export const setupOf = (pos: Position, player: number, cell: number): number =>
  player === 1 ? pos.setup1[cell] : pos.setup2[cell];

/** 把当前所有可落列写进 out，返回个数。 */
export function legalColumns(pos: Position, out: Int32Array): number {
  let n = 0;
  for (let col = 0; col < pos.columnCount; col += 1) {
    if (pos.heights[col] < pos.size) out[n++] = col;
  }
  return n;
}

/**
 * 找出对手唯一的成线点所在列；没有返回 -1（只在 winMoves === 1 时才需要扫）。
 */
export function soleWinColumn(pos: Position, player: number): number {
  for (let col = 0; col < pos.columnCount; col += 1) {
    if (pos.heights[col] >= pos.size) continue;
    const cell = col * pos.size + pos.heights[col];
    if (threatOf(pos, player, cell) > 0) return col;
  }
  return -1;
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
  if (DIAG.on) DIAG.search.doubleCall += 1;
  if (pos.doubleSetupMoves(player) === 0) return -1;
  if (DIAG.on) DIAG.search.doubleScan += 1;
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
 * 窗口对排序分的贡献，下标 `己方子数 × 步长 + 对方子数`。
 *
 * 两张表共用同一个「窗口键」（`Position.keys`）：`rank` 是黑方视角，
 * `mirrored` 是白方视角。这样排序时每个窗口只剩「读键 + 查表 + 加法」，
 * 不用再读两方子数、做一次乘法。
 */
const RANK_CACHE = new Map<number, { rank: Int16Array; mirrored: Int16Array }>();

export function rankTables(win: number): { rank: Int16Array; mirrored: Int16Array } {
  let tables = RANK_CACHE.get(win);
  if (tables) return tables;
  const stride = win + 1;
  const rank = new Int16Array(stride * stride);
  for (let mine = 0; mine <= win; mine += 1) {
    for (let theirs = 0; theirs <= win; theirs += 1) {
      let value: number;
      if (theirs > 0) {
        value = mine > 0 ? 0 : theirs === win - 2 ? 40 : theirs * 5;
      } else if (mine === win - 2) {
        value = 140;
      } else if (mine === win - 1) {
        value = 400; // 理论上已被 threat 覆盖
      } else {
        value = mine * 10;
      }
      rank[mine * stride + theirs] = value;
    }
  }
  const mirrored = new Int16Array(stride * stride);
  for (let mine = 0; mine <= win; mine += 1) {
    for (let theirs = 0; theirs <= win; theirs += 1) {
      mirrored[mine * stride + theirs] = rank[theirs * stride + mine];
    }
  }
  tables = { rank, mirrored };
  RANK_CACHE.set(win, tables);
  return tables;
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
  // 两张排序表都按「窗口键」索引，直接读 Position 增量维护的 keys。
  const rank = player === 1 ? pos.rank1 : pos.rank2;
  const keys = pos.keys;

  let score = geo.staticWeight[cell] * 6 + setupMine * 4_000 + setupTheirs * 2_000;
  const start = geo.cellStart[cell];
  const end = geo.cellStart[cell + 1];
  for (let i = start; i < end; i += 1) {
    score += rank[keys[geo.cellList[i]]];
  }
  return score;
}
