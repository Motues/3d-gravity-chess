/**
 * 生成开局库：用强搜索给「开局前几手」的局面算出最佳一手，写成 book-data.ts。
 *
 *   pnpm gen:book
 *
 * 局面来源是「随机开局 + 引擎自走几手」，再按对称归一化去重；
 * 每条记录都是 [键, 该对称帧下的列号]，查表时用 book.ts 逆变换回真实坐标。
 */

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { checkWin, createGrid, dropZ, type Grid } from '../src/game';
import { winLength } from '../src/engine';
import { positionFromNested } from '../src/engine/position';
import { searchRoot } from '../src/engine/search';
import { vcfSearch } from '../src/engine/threat';
import { bookEntry } from '../src/engine/book';

const BUDGET_MS = Number(process.env.BOOK_BUDGET_MS || 600);
const MAX_BOOK_PLIES = 8;
/**
 * 近分带宽：分数差在这以内的着法都算「一样好」，存进库里随机挑。
 *
 * 我们的评估尺度不大（整盘好几十到几百点），带宽取几十点就够筛出「真正等价」的手；
 * 取太大反而会把位置差的手也当成等价，开局反而变弱。
 */
const BAND = Number(process.env.BOOK_BAND || 30);
/** 每个局面最多存几个近分着法。 */
const MAX_COLUMNS = 3;

interface Sample {
  board: number[][][];
  player: 1 | 2;
}

const toBoard = (grid: Grid): number[][][] =>
  grid.map((plane) => plane.map((column) => column.map((cell) => cell as number)));

function randomOpening(size: number, plies: number): { grid: Grid; player: 1 | 2 } | null {
  const grid = createGrid(size);
  let player: 1 | 2 = 1;
  for (let i = 0; i < plies; i += 1) {
    const moves: Array<[number, number]> = [];
    for (let x = 0; x < size; x += 1) {
      for (let y = 0; y < size; y += 1) {
        if (dropZ(grid, x, y) >= 0) moves.push([x, y]);
      }
    }
    if (!moves.length) return null;
    const [x, y] = moves[Math.floor(Math.random() * moves.length)];
    const z = dropZ(grid, x, y);
    grid[x][y][z] = player;
    if (checkWin(grid, x, y, z, player)) return null;
    player = player === 1 ? 2 : 1;
  }
  return { grid, player };
}

/**
 * 强搜索：VCF 优先，然后主搜索。
 * 返回「最佳手 + 若干个分数差在 BAND 以内的备选」，同一个局面因此可以有几个
 * 等价着法，运行时随机挑一个（开局不再每局一样，棋力也不受影响）。
 */
function bestColumns(board: number[][][], size: number, player: 1 | 2): number[] {
  const win = winLength(size);
  const pos = positionFromNested(board, size, win);

  const vcf = vcfSearch(pos, player, {
    deadline: performance.now() + BUDGET_MS * 0.35,
    nodeLimit: 20_000,
    maxPlies: 16,
    width: 12,
  });
  if (vcf >= 0) return [vcf];

  const result = searchRoot(pos, player, {
    deadline: performance.now() + BUDGET_MS,
    budgetMs: BUDGET_MS,
    nodeLimit: 2_000_000,
    maxDepth: 14,
    width: 99,
    jitter: 0,
    randomRate: 0,
    nearEqualBand: BAND,
  });
  if (result.col < 0) return [];

  // 只有「同一层、分数精确」的着法才能拿来比较「一样好」：
  // null-window 搜索失败低时拿到的是上界，混进来会存下其实很差的备选。
  // （启用 nearEqualBand 时这一层由「近分带重搜」产出，与主搜索是否 partial 无关。）
  const exact = result.scores.filter((s) => s.exact);
  if (exact.length < 2) return [result.col];

  const sorted = [...exact].sort((a, b) => b.score - a.score);
  const top = sorted[0].score;
  const picks: number[] = [];
  for (const entry of sorted) {
    if (entry.score < top - BAND) break;
    picks.push(entry.col);
    if (picks.length >= MAX_COLUMNS) break;
  }
  return picks.length ? picks : [result.col];
}

function applyMove(grid: Grid, col: number, size: number, player: 1 | 2): boolean {
  const x = col % size;
  const y = (col / size) | 0;
  const z = dropZ(grid, x, y);
  if (z < 0) return false;
  grid[x][y][z] = player;
  return checkWin(grid, x, y, z, player) === null;
}

function generate(size: number): Map<number, number[]> {
  const entries = new Map<number, number[]>();
  const seedsPerPly = size === 5 ? 14 : 10;
  const descend = 3;

  for (let plies = 0; plies <= MAX_BOOK_PLIES; plies += 1) {
    for (let seed = 0; seed < seedsPerPly; seed += 1) {
      const opening = randomOpening(size, plies);
      if (!opening) continue;
      const grid = opening.grid;
      let player = opening.player;

      for (let step = 0; step < descend; step += 1) {
        const board = toBoard(grid);
        const pos = positionFromNested(board, size, winLength(size));
        if (pos.stones > MAX_BOOK_PLIES) break;

        const cols = bestColumns(board, size, player);
        if (!cols.length) break;

        // 同一个局面在其它对称帧下被再次算到时，把新的近分着法并进去。
        const [key, ...mapped] = bookEntry(pos, player, cols);
        const existing = entries.get(key);
        if (existing) {
          for (const col of mapped) {
            if (existing.length >= MAX_COLUMNS) break;
            if (!existing.includes(col)) existing.push(col);
          }
        } else {
          entries.set(key, mapped.slice(0, MAX_COLUMNS));
        }

        if (!applyMove(grid, cols[0], size, player)) break;
        player = player === 1 ? 2 : 1;
      }
    }
    process.stdout.write(`  ${size}^3 ply<=${plies}: ${entries.size} 条\n`);
  }

  return entries;
}

function render(all: Map<number, Map<number, number[]>>): string {
  const chunks: string[] = [];
  chunks.push('/**');
  chunks.push(' * 开局库数据（由 `pnpm gen:book` 生成，勿手改）。');
  chunks.push(' *');
  chunks.push(' * 每条是 [对称归一化后的局面键, 该局面帧下的列号...]；同一个局面可以带多个');
  chunks.push(' * 近分着法，查表时随机挑一个（见 book.ts 的 bookLookup）。');
  chunks.push(' */');
  chunks.push('');
  chunks.push('export type BookEntry = readonly [key: number, ...cols: number[]];');
  chunks.push('');
  chunks.push('export const BOOK_DATA: Record<number, readonly BookEntry[]> = {');
  for (const [size, entries] of all) {
    const list = [...entries.entries()].sort((a, b) => a[0] - b[0]);
    chunks.push(`  ${size}: [`);
    let line = '    ';
    for (const [key, cols] of list) {
      const item = `[${key}, ${cols.join(', ')}], `;
      if (line.length + item.length > 108) {
        chunks.push(line.trimEnd());
        line = '    ';
      }
      line += item;
    }
    if (line.trim()) chunks.push(line.trimEnd());
    chunks.push('  ],');
  }
  chunks.push('};');
  chunks.push('');
  return chunks.join('\n');
}

const all = new Map<number, Map<number, number[]>>();
for (const size of [5, 6]) {
  console.log(`生成 ${size}^3 开局库…`);
  all.set(size, generate(size));
}

const target = path.join(__dirname, '..', 'src', 'engine', 'book-data.ts');
writeFileSync(target, render(all), 'utf8');
const total = [...all.values()].reduce((sum, entries) => sum + entries.size, 0);
console.log(`写入 ${target}（共 ${total} 条）`);
