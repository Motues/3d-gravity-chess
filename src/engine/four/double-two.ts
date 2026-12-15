/**
 * 根节点「双二」威胁扩展（5³ 四子棋专用）。
 *
 * 根节点 `vcfSearch` / `vctSearch` 覆盖：立即胜、一手双杀（双四）、连续冲四
 * 迫使唯一封堵。它不覆盖「先造两个活二（双二），对手无法一手全封，下一手再转成
 * 冲四/双杀」。这里在根节点枚举能形成双二的安静着法，然后对**防守方所有合法
 * 应手**逐一用 `vcfSearch` 复核进攻方仍能连续冲四强制胜；只有全部应手都被证实
 * 才返回该列。只返回经过复核的胜着，宁缺毋滥（预算内未证完就放弃）。
 */

import type { Position } from '../position';
import { vcfSearch } from '../threat';
import { orderScore, soleWinColumn } from '../order';

const now = (): number => performance.now();

/**
 * 走后是否形成「双二」：至少两个 (己方 2 子、对方 0 子、2 空) 的窗口，
 * 且这些窗口的空格集合没有公共格（对手无法一手同时封死所有窗口）。
 *
 * 注意：这里只判断形状；是否真的能强制胜由调用方的 VCF 复核决定。
 */
export function isDoubleTwo(pos: Position, side: number): boolean {
  const win = pos.win;
  const stride = pos.stride;
  const keys = pos.keys;
  const cells = pos.cells;
  const windows = pos.geo.windows;
  let commonA = -1;
  let commonB = -1;
  let count = 0;

  for (let w = 0; w < pos.geo.windowCount; w += 1) {
    const key = keys[w];
    const p1 = (key / stride) | 0;
    const p2 = key - p1 * stride;
    const mine = side === 1 ? p1 : p2;
    const theirs = side === 1 ? p2 : p1;
    if (mine !== 2 || theirs !== 0) continue;

    const base = w * win;
    let e1 = -1;
    let e2 = -1;
    for (let k = 0; k < win; k += 1) {
      const cell = windows[base + k];
      if (cells[cell] === 0) {
        if (e1 < 0) e1 = cell;
        else {
          e2 = cell;
          break;
        }
      }
    }
    if (e2 < 0) continue;
    count += 1;

    if (commonA < 0 && commonB < 0 && count === 1) {
      commonA = e1;
      commonB = e2;
    } else {
      const nextA = commonA === e1 || commonA === e2 ? commonA : -1;
      const nextB = commonB === e1 || commonB === e2 ? commonB : -1;
      commonA = nextA;
      commonB = nextB;
    }

    // 已经出现两个窗口，且没有任何一格同时属于所有窗口的空格集合。
    if (count >= 2 && commonA < 0 && commonB < 0) return true;
  }
  return false;
}

/** 候选/应手按分数降序的插入排序（每层最多25项）。 */
function sortDesc(cols: Int32Array, scores: Float64Array, count: number): void {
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

/**
 * 找一步「双二后对手所有合法应手都输」的胜着；没有或未证完返回 -1。
 * `deadline` 是硬时限：超时后返回 -1（不把未证完的分支当胜）。
 * `depth` = 允许连续使用双二安静着的层数（默认 1：一步双二后全部应手必须被
 * VCF 证胜）。depth > 1 时 VCF 证不到的分支允许再走一步双二，形成递归 TSS。
 */
export function doubleTwoWin(pos: Position, side: number, deadline: number, depth = 1): number {
  const opp = 3 - side;
  const cols = pos.columnCount;
  if (pos.winMoves(side) > 0) {
    const w = soleWinColumn(pos, side);
    return w >= 0 ? w : -1;
  }

  // 先收集所有「落子成双二、且没有立即成线点、也没有让对手立即成线」的候选，
  // 按排序分从高到低尝试：预算内更可能先找到真正能兑现的双二。
  const candidates = new Int32Array(cols);
  const replyCols = new Int32Array(cols);
  const scores = new Float64Array(cols);
  const replyScores = new Float64Array(cols);
  let candidateCount = 0;
  for (let c = 0; c < cols; c += 1) {
    if (now() >= deadline) return -1;
    if (pos.heights[c] >= pos.size) continue;
    const score = orderScore(pos, side, c);
    const won = pos.make(c, side);
    if (won) {
      pos.unmake(c, side);
      return c;
    }
    // 立即冲四/双杀已由根节点 VCF/VCT 覆盖，这里只看没有直接成线点的双二；
    // 同时排除让对手下一手立即成线的坏候选。
    const valid =
      pos.winMoves(opp) === 0 && pos.winMoves(side) === 0 && isDoubleTwo(pos, side);
    pos.unmake(c, side);
    if (valid) {
      candidates[candidateCount] = c;
      scores[candidateCount] = score;
      candidateCount += 1;
    }
  }
  sortDesc(candidates, scores, candidateCount);

  const perCall = 30;
  for (let k = 0; k < candidateCount; k += 1) {
    if (now() >= deadline) return -1;
    const c = candidates[k];
    pos.make(c, side);

    // 防守方应手也按排序分从高到低：最可能反证的分支先试，失败时尽早退出。
    let n = 0;
    for (let r = 0; r < cols; r += 1) {
      if (pos.heights[r] < pos.size) {
        replyCols[n] = r;
        replyScores[n] = orderScore(pos, opp, r);
        n += 1;
      }
    }
    sortDesc(replyCols, replyScores, n);

    let allLose = n > 0;
    for (let i = 0; i < n; i += 1) {
      if (now() >= deadline) {
        allLose = false;
        break;
      }
      const r = replyCols[i];
      const defenderWon = pos.make(r, opp);
      if (defenderWon) {
        pos.unmake(r, opp);
        allLose = false;
        break;
      }
      // VCF 在进攻方每次落子后检查对手是否已有立即成线点，是比 VCT 更严格的
      // 复核器：证明到的分支都是连续冲四的强制胜，未证完的分支一律不算胜。
      let found: number = vcfSearch(pos, side, {
        deadline: Math.min(deadline, now() + perCall),
        nodeLimit: 12_000,
        maxPlies: 24,
        width: 12,
      });
      // VCF 证不到、且还允许更深双二时：递归枚举下一层双二（对手所有应手仍需全败）。
      if (found < 0 && depth > 1 && now() < deadline) {
        found = doubleTwoWin(pos, side, deadline, depth - 1);
      }
      pos.unmake(r, opp);
      if (found < 0) {
        allLose = false;
        break;
      }
    }

    pos.unmake(c, side);
    if (allLose) return c;
  }
  return -1;
}
