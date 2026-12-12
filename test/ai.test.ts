/**
 * AI 单测：服务端代下 + 前端引擎共用的战术底线。
 *
 * 其中「开局阶段的一步必胜」是这次修复的核心回归：
 * 旧实现把「没有任何一列下满」当成空盘，5³ 整局都在随机落子，永远不会走必胜手。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseAutoMove } from '../src/ai';
import { createGrid, dropZ, type Grid, type Player } from '../src/game';
import { computeMove, PROFILES } from '../src/engine';

function play(grid: Grid, x: number, y: number, player: Player): number {
  const z = dropZ(grid, x, y);
  assert.ok(z >= 0, `(${x},${y}) 应该还能落子`);
  grid[x][y][z] = player;
  return z;
}

const emptyBoard = (size: number): number[][][] =>
  Array.from({ length: size }, () =>
    Array.from({ length: size }, () => new Array<number>(size).fill(0)),
  );

const gridToBoard = (grid: Grid): number[][][] =>
  grid.map((plane) => plane.map((column) => column.map((cell) => cell as number)));

test('能一步成线时直接落子成线', () => {
  const grid = createGrid(5);
  play(grid, 0, 0, 1);
  play(grid, 1, 0, 1);
  play(grid, 2, 0, 1);
  play(grid, 0, 4, 2);
  play(grid, 1, 4, 2);

  const move = chooseAutoMove(grid, 5, 1);
  assert.ok(move);
  assert.equal(move.x, 3);
  assert.equal(move.y, 0);
});

test('对手三连时必须封堵', () => {
  const grid = createGrid(5);
  play(grid, 0, 0, 2);
  play(grid, 1, 0, 2);
  play(grid, 2, 0, 2);
  play(grid, 2, 2, 1);

  const move = chooseAutoMove(grid, 5, 1);
  assert.ok(move);
  assert.equal(move.x, 3);
  assert.equal(move.y, 0);
});

test('6 × 6 × 6 五连：补齐第五子', () => {
  const grid = createGrid(6);
  for (let x = 0; x < 4; x += 1) play(grid, x, 0, 2);
  play(grid, 5, 5, 1);

  const move = chooseAutoMove(grid, 6, 2);
  assert.ok(move);
  assert.equal(move.x, 4);
  assert.equal(move.y, 0);
});

test('空盘返回合法落点，且不会选已满的列', () => {
  const grid = createGrid(5);
  const first = chooseAutoMove(grid, 5, 1);
  assert.ok(first);
  assert.ok(first.x >= 0 && first.x < 5 && first.y >= 0 && first.y < 5);

  for (let z = 0; z < 5; z += 1) grid[0][0][z] = z % 2 === 0 ? 1 : 2;

  for (let i = 0; i < 12; i += 1) {
    const move = chooseAutoMove(grid, 5, 1, 8);
    assert.ok(move);
    assert.ok(!(move.x === 0 && move.y === 0), '不应再选已满的 (0,0)');
    assert.ok(dropZ(grid, move.x, move.y) >= 0, '落点必须还能落子');
  }
});

test('满盘返回 null', () => {
  const grid = createGrid(5);
  for (let x = 0; x < 5; x += 1) {
    for (let y = 0; y < 5; y += 1) {
      for (let z = 0; z < 5; z += 1) grid[x][y][z] = (x + y + z) % 2 === 0 ? 1 : 2;
    }
  }

  assert.equal(chooseAutoMove(grid, 5, 1), null);
});

test('回归：开局阶段（还没有满列）也必须走一步必胜', () => {
  for (const size of [5, 6] as const) {
    const win = size === 5 ? 4 : 5;
    const board = emptyBoard(size);
    // 黄方沿 x 轴连了 win-1 子，只差最后一格。
    for (let x = 0; x < win - 1; x += 1) board[x][0][0] = 2;
    board[0][size - 1][0] = 1;
    board[1][size - 1][0] = 1;

    for (let attempt = 0; attempt < 6; attempt += 1) {
      const move = computeMove({ board, size, win, player: 2, difficulty: 'hard', budgetMs: 200 });
      assert.ok(move, '应当返回一手棋');
      assert.deepEqual(
        { x: move.x, y: move.y },
        { x: win - 1, y: 0 },
        `${size}^3 应当走 (${win - 1},0) 直接成线`,
      );
    }
  }
});

test('开局首手：空盘落在中心附近，且三档一致可复现', () => {
  for (const size of [5, 6] as const) {
    const board = emptyBoard(size);
    const win = size === 5 ? 4 : 5;
    const center = Math.floor((size - 1) / 2);
    for (const difficulty of ['easy', 'medium', 'hard'] as const) {
      const move = computeMove({ board, size, win, player: 1, difficulty });
      assert.ok(move);
      assert.ok(
        Math.abs(move.x - center) <= 1 && Math.abs(move.y - center) <= 1,
        `${size}^3 ${difficulty} 首手应当靠近中心，实际 ${move.x},${move.y}`,
      );
    }
  }
});

test('对手一步成线时必须封堵（5³ / 6³）', () => {
  for (const size of [5, 6] as const) {
    const win = size === 5 ? 4 : 5;
    const board = emptyBoard(size);
    for (let x = 0; x < win - 1; x += 1) board[x][2][0] = 1;
    board[size - 1][size - 1][0] = 2;
    board[size - 1][size - 2][0] = 2;

    const move = computeMove({ board, size, win, player: 2, difficulty: 'hard', budgetMs: 300 });
    assert.ok(move);
    assert.deepEqual({ x: move.x, y: move.y }, { x: win - 1, y: 2 }, `${size}^3 应当封堵 (${win - 1},2)`);
  }
});

test('三档给出的落点始终合法', () => {
  const board = emptyBoard(5);
  board[0][0][0] = 1;
  board[1][1][0] = 2;
  board[0][0][1] = 2;
  board[2][2][0] = 1;

  const legal = new Set<string>();
  for (let x = 0; x < 5; x += 1) {
    for (let y = 0; y < 5; y += 1) {
      if (board[x][y][4] === 0) legal.add(`${x},${y}`);
    }
  }

  for (const difficulty of ['easy', 'medium', 'hard'] as const) {
    for (let i = 0; i < 4; i += 1) {
      const move = computeMove({ board, size: 5, win: 4, player: 2, difficulty, budgetMs: 160 });
      assert.ok(move, `${difficulty} 应当返回一手棋`);
      assert.ok(legal.has(`${move.x},${move.y}`), `${difficulty} 落点必须合法`);
    }
  }
});

test('难度档参数满足「越难算得越久」', () => {
  assert.ok(PROFILES.easy.budgetMs < PROFILES.medium.budgetMs);
  assert.ok(PROFILES.medium.budgetMs < PROFILES.hard.budgetMs);
  assert.ok(PROFILES.easy.maxDepth < PROFILES.medium.maxDepth);
  assert.ok(PROFILES.medium.maxDepth < PROFILES.hard.maxDepth);
  assert.equal(PROFILES.easy.vcf, false);
  assert.equal(PROFILES.hard.book, true);
});

test('gridToBoard 只是把服务端 Grid 转成前端棋盘形状', () => {
  const grid = createGrid(5);
  play(grid, 2, 3, 1);
  const board = gridToBoard(grid);
  assert.equal(board[2][3][0], 1);
});
