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
 * 原来是内层循环里的一串 if；候选很多时（每节点 ~25 个候选 × 每个 ~10 个窗口）
 * 分支预测很容易崩，改成查表后内层只剩一次加。
 */
const RANK_CACHE = new Map<number, Int16Array>();

function rankTable(win: number): Int16Array {
  let table = RANK_CACHE.get(win);
  if (table) return table;
  const stride = win + 1;
  table = new Int16Array(stride * stride);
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
      table[mine * stride + theirs] = value;
    }
  }
  RANK_CACHE.set(win, table);
  return table;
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
  const stride = win + 1;
  const rank = rankTable(win);
  const countMine = player === 1 ? pos.count1 : pos.count2;
  const countTheirs = player === 1 ? pos.count2 : pos.count1;

  let score = geo.staticWeight[cell] * 6 + setupMine * 4_000 + setupTheirs * 2_000;
  const start = geo.cellStart[cell];
  const end = geo.cellStart[cell + 1];
  for (let i = start; i < end; i += 1) {
    const w = geo.cellList[i];
    score += rank[countMine[w] * stride + countTheirs[w]];
  }
  return score;
}
