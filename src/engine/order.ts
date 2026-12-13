/**
 * 局面相关的打分助手：威胁查表与单步排序分。
 *
 * 单独拆出来是为了让 `search.ts` 与 `threat.ts` 都能用，而不互相 import：
 * VCF 搜索要排序候选、主搜索要排序候选，两边若是互相依赖就会形成循环导入，
 * 在 tsc 产出的 CommonJS 里尤其危险。
 */

import type { Position } from './position';

/** 某方在某格的「落下即胜」等级（0 = 不是成线点）。 */
export const threatOf = (pos: Position, player: number, cell: number): number =>
  player === 1 ? pos.threat1[cell] : pos.threat2[cell];

/** 某方在某格「落下后能造出几个成线点」。 */
export const setupOf = (pos: Position, player: number, cell: number): number =>
  player === 1 ? pos.setup1[cell] : pos.setup2[cell];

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
