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
import { computeMove, PROFILES, profileFor } from '../src/engine';
import { positionFromNested } from '../src/engine/position';
import { bookKey, bookLookup, inverseColumn } from '../src/engine/book';
import { BOOK_DATA } from '../src/engine/book-data';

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
    // 蓝方沿 x 轴连了 win-1 子，只差最后一格。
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
      // 困难档首手来自开局库（可能有多个近分备选），固定成「库里的第一手」再断言位置。
      const move = computeMove({ board, size, win, player: 1, difficulty, deterministicBook: true });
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

test('四子棋难度档重映射：hard=新决策层，medium=原 hard，easy=原 medium', () => {
  // 简单 = 原中等（旧通用引擎 900 ms / 5 层 / 有随机扰动 / 无 VCF），原 easy 退役。
  assert.deepEqual(profileFor(5, 'easy'), {
    budgetMs: 900,
    maxDepth: 5,
    width: 14,
    jitter: 6,
    randomRate: 0.03,
    vcf: true,
    vct: false,
    book: false,
    nodeLimit: 350_000,
  });
  // 中等 = 原 hard（旧通用引擎 2500 ms / 14 层 / 有开局库 / VCF+VCT）。
  const oldHard = {
    budgetMs: 2500,
    maxDepth: 14,
    width: 99,
    jitter: 0,
    randomRate: 0,
    vcf: true,
    vct: true,
    book: true,
    nodeLimit: 6_000_000,
  };
  assert.deepEqual(profileFor(5, 'medium'), oldHard);
  // 困难 = 新四子棋决策层：预算同为 2500 ms，但走 computeFourMove（空盘固定角 (1,1)）。
  assert.deepEqual(profileFor(5, 'hard'), oldHard);
  const board = emptyBoard(5);
  assert.deepEqual(
    computeMove({ board, size: 5, win: 4, player: 1, difficulty: 'hard', deterministicBook: true }),
    { x: 1, y: 1 },
  );
  // 简单档走旧引擎空盘占中心 (2,2)，可区分于新层。
  assert.deepEqual(
    computeMove({ board, size: 5, win: 4, player: 1, difficulty: 'easy', deterministicBook: true }),
    { x: 2, y: 2 },
  );
});

test('五子棋 6³ 难度档保持原 easy / medium / hard 不变', () => {
  assert.deepEqual(profileFor(6, 'easy'), {
    budgetMs: 300,
    maxDepth: 3,
    width: 6,
    jitter: 70,
    randomRate: 0.22,
    vcf: false,
    vct: false,
    book: false,
    nodeLimit: 60_000,
  });
  assert.deepEqual(profileFor(6, 'medium'), {
    budgetMs: 1200,
    maxDepth: 7,
    width: 16,
    jitter: 6,
    randomRate: 0.03,
    vcf: true,
    vct: false,
    book: false,
    nodeLimit: 500_000,
  });
  assert.deepEqual(profileFor(6, 'hard'), {
    budgetMs: 3600,
    maxDepth: 16,
    width: 99,
    jitter: 0,
    randomRate: 0,
    vcf: true,
    vct: true,
    book: true,
    nodeLimit: 10_000_000,
    minIterFraction: 0.2,
  });
  // 对外 PROFILES 的默认口径（5³）仍满足「easy 比 medium 快」。
  assert.ok(PROFILES.easy.budgetMs < PROFILES.medium.budgetMs);
  assert.ok(PROFILES.easy.maxDepth < PROFILES.medium.maxDepth);
  assert.equal(PROFILES.easy.vcf, true);
  assert.equal(PROFILES.hard.book, true);
});

test('gridToBoard 只是把服务端 Grid 转成前端棋盘形状', () => {
  const grid = createGrid(5);
  play(grid, 2, 3, 1);
  const board = gridToBoard(grid);
  assert.equal(board[2][3][0], 1);
});

/** 一手就能造出两个不同成线点的落点（对手堵不过来的双杀）。 */
function doubleThreatMoves(board: number[][][], size: number, player: Player): Array<[number, number]> {
  const win = size >= 6 ? 5 : 4;
  const pos = positionFromNested(board, size, win);
  const out: Array<[number, number]> = [];
  for (let x = 0; x < size; x += 1) {
    for (let y = 0; y < size; y += 1) {
      const col = y * size + x;
      if (pos.heights[col] >= size) continue;
      pos.make(col, player);
      const doubleThreat = pos.winMoves(player) >= 2;
      pos.unmake(col, player);
      if (doubleThreat) out.push([x, y]);
    }
  }
  return out;
}

function applyMove(board: number[][][], size: number, x: number, y: number, player: Player): void {
  for (let z = 0; z < size; z += 1) {
    if (!board[x][y][z]) {
      board[x][y][z] = player;
      return;
    }
  }
  throw new Error(`(${x},${y}) 已满`);
}

test('对手两头空的二连：不能放着让对方一手成双杀', () => {
  // 红方(1) 在 (1,2)、(2,2) 摆了两颗，两头 (0,2) / (3,2) 都空；
  // 其中 (3,2) 一落就是「两头各一个成线点」的双杀，AI 必须提前处理掉。
  const size = 5;
  const win = 4;
  const board = emptyBoard(size);
  board[1][2][0] = 1;
  board[2][2][0] = 1;
  board[0][0][0] = 2; // AI 只有一颗远处子，没有任何自己的威胁

  const dangerBefore = doubleThreatMoves(board, size, 1);
  assert.ok(dangerBefore.length > 0, '测试局面本身要有双杀点');

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const move = computeMove({ board, size, win, player: 2, difficulty: 'hard', budgetMs: 400 });
    assert.ok(move);
    const after = board.map((plane) => plane.map((column) => column.slice()));
    applyMove(after, size, move.x, move.y, 2);

    const ownThreat = positionFromNested(after, size, win).winMoves(2) >= 2;
    const dangerAfter = doubleThreatMoves(after, size, 1);
    assert.ok(
      ownThreat || dangerAfter.length === 0,
      `AI 走 (${move.x},${move.y}) 后人类仍能一手双杀：${dangerAfter.map(([x, y]) => `(${x},${y})`).join(' ')}`,
    );
  }
});

test('自己有两头空的二连时：直接走出双杀（两手后必胜）', () => {
  const size = 5;
  const win = 4;
  const board = emptyBoard(size);
  board[1][2][0] = 2;
  board[2][2][0] = 2;
  board[0][0][0] = 1;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const move = computeMove({ board, size, win, player: 2, difficulty: 'hard', budgetMs: 400 });
    assert.ok(move);
    const after = board.map((plane) => plane.map((column) => column.slice()));
    applyMove(after, size, move.x, move.y, 2);
    const threats = positionFromNested(after, size, win).winMoves(2);
    assert.ok(threats >= 2, `AI 应当走出双杀，实际成线点 ${threats}`);
  }
});

test('已经必输（对手两个成线点）时：至少占掉一个成线点', () => {
  const size = 5;
  const win = 4;
  const board = emptyBoard(size);
  // 红方三连 (1,2)-(2,2)-(3,2)，两头 (0,2) / (4,2) 都空 → 两个成线点，蓝方必输。
  board[1][2][0] = 1;
  board[2][2][0] = 1;
  board[3][2][0] = 1;
  board[0][0][0] = 2;
  board[4][4][0] = 2;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const move = computeMove({
      board,
      size,
      win,
      player: 2,
      difficulty: 'hard',
      budgetMs: 200,
      skipBook: true,
    });
    assert.ok(move);
    assert.ok(
      move.y === 2 && (move.x === 0 || move.x === 4),
      `必输局面也应当去占一个成线点，实际 (${move.x},${move.y})`,
    );
  }
});

test('开局库多备选：按随机源在候选里挑，且落点始终合法', () => {
  const size = 5;
  const win = 4;
  const board = emptyBoard(size);
  const pos = positionFromNested(board, size, win);

  const table = new Map<number, number[]>();
  for (const [key, ...cols] of BOOK_DATA[size]) table.set(key, cols);
  const candidates = new Set<number>();
  for (let transform = 0; transform < 8; transform += 1) {
    const cols = table.get(bookKey(pos, transform, 1));
    if (!cols) continue;
    for (const col of cols) candidates.add(inverseColumn(col, transform, size));
  }
  assert.ok(candidates.size >= 1, '空盘应当能查到开局库');

  for (const r of [0, 0.35, 0.7, 0.999]) {
    const col = bookLookup(pos, 1, () => r);
    assert.ok(col >= 0 && col < size * size, `随机源 ${r} 给出的列号越界：${col}`);
    assert.ok(candidates.has(col), `随机源 ${r} 给出的列不在该局面的候选里`);
    assert.ok(pos.heights[col] < size, '库给的列必须还能落子');
  }
});
