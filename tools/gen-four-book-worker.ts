/**
 * 5³ 通用深开局书生成器（离线，单个分片）。
 *
 *   pnpm exec tsx tools/gen-four-book-worker.ts --seed=1 --games=12 --plies=8 --budget=20000
 *
 * 每局：首手随机（覆盖不同开局），之后双方都用固定预算的深搜；把前 `plies` 手
 * 的（对称归一化局面键 → 最佳列）逐行输出为 JSONL。父进程负责合并去重。
 *
 * 这里刻意不针对任何特定对手：首手随机、双方同一套搜索。
 */

import { checkWin, createGrid, dropZ, type Grid } from '../src/game';
import { winLength } from '../src/engine/geometry';
import { positionFromNested } from '../src/engine/position';
import { searchRoot } from '../src/engine/search';
import { bookEntry } from '../src/engine/book';

function arg(name: string, fallback: number): number {
  const prefix = `--${name}=`;
  for (const item of process.argv.slice(2)) {
    if (item.startsWith(prefix)) {
      const value = Number(item.slice(prefix.length));
      if (Number.isFinite(value)) return value;
    }
  }
  return fallback;
}

const seed = arg('seed', 1);
const games = arg('games', 10);
const plies = arg('plies', 8);
const budget = arg('budget', 20_000);
const size = 5;
const win = winLength(size);

function rng(initial: number): () => number {
  let state = initial >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function toBoard(grid: Grid): number[][][] {
  return grid.map((plane) => plane.map((column) => column.map((cell) => cell as number)));
}

function runGame(gameSeed: number): void {
  const random = rng(gameSeed);
  const grid = createGrid(size);
  let player: 1 | 2 = 1;
  let stones = 0;

  // 首手随机，保证覆盖中心/角/边；之后交给深搜。
  const first = Math.floor(random() * size * size);
  const fx = first % size;
  const fy = (first / size) | 0;
  const fz = dropZ(grid, fx, fy);
  if (fz < 0) return;
  grid[fx][fy][fz] = player;
  if (checkWin(grid, fx, fy, fz, player)) return;
  player = 2;
  stones = 1;

  while (stones < plies && stones < size ** 3) {
    const pos = positionFromNested(toBoard(grid), size, win);
    const started = performance.now();
    const result = searchRoot(pos, player, {
      deadline: started + budget,
      budgetMs: budget,
      nodeLimit: 120_000_000,
      maxDepth: 24,
      width: 99,
      jitter: 0,
      randomRate: 0,
      minIterFraction: 0.35,
      reuseTableAge: 1,
      ttLanes: 2,
    });
    if (result.col < 0) return;
    const col = result.col;
    const x = col % size;
    const y = (col / size) | 0;
    if (dropZ(grid, x, y) < 0) return;

    const entry = bookEntry(pos, player, [col]);
    process.stdout.write(`${JSON.stringify({ key: entry[0], col: entry[1] })}\n`);

    const z = dropZ(grid, x, y);
    grid[x][y][z] = player;
    stones += 1;
    if (checkWin(grid, x, y, z, player)) return;
    player = player === 1 ? 2 : 1;
  }
}

for (let i = 0; i < games; i += 1) {
  runGame(seed * 1_000_003 + i);
}
