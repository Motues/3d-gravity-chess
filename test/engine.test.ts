/**
 * 引擎内部一致性 + 战术正确性。
 *
 * 最要紧的一条：`Position` 里增量维护的「一步成线点」必须和暴力落子判定完全一致，
 * 否则 AI 会以为自己能赢（或以为对手能赢），下出送死的棋。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkWin, createGrid, dropZ, type Grid, type Player } from '../src/game';
import { winLength } from '../src/engine';
import { positionFromNested } from '../src/engine/position';
import { bookEntry, bookLookup, hasBook, transformColumn } from '../src/engine/book';

const SIZES: Array<5 | 6> = [5, 6];

function randomGrid(size: number, plies: number, seed: number): Grid | null {
  let state = seed >>> 0;
  const rand = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const grid = createGrid(size);
  let player: Player = 1;
  for (let i = 0; i < plies; i += 1) {
    const moves: Array<[number, number]> = [];
    for (let x = 0; x < size; x += 1) {
      for (let y = 0; y < size; y += 1) {
        if (dropZ(grid, x, y) >= 0) moves.push([x, y]);
      }
    }
    if (!moves.length) break;
    const [x, y] = moves[Math.floor(rand() * moves.length)];
    const z = dropZ(grid, x, y);
    grid[x][y][z] = player;
    if (checkWin(grid, x, y, z, player)) return null;
    player = player === 1 ? 2 : 1;
  }
  return grid;
}

test('增量「一步成线点」与暴力判定逐格一致', () => {
  for (const size of SIZES) {
    const win = winLength(size);
    let checked = 0;
    for (let seed = 1; seed <= 120; seed += 1) {
      const grid = randomGrid(size, 4 + (seed % (size * size)), seed);
      if (!grid) continue;
      const pos = positionFromNested(grid, size, win);

      for (let col = 0; col < size * size; col += 1) {
        if (pos.heights[col] >= size) continue;
        const x = col % size;
        const y = (col / size) | 0;
        const cell = pos.dropCell(col);

        for (const player of [1, 2] as const) {
          const z = dropZ(grid, x, y);
          grid[x][y][z] = player;
          const brute = checkWin(grid, x, y, z, player) !== null;
          grid[x][y][z] = 0;

          const incremental = (player === 1 ? pos.threat1[cell] : pos.threat2[cell]) > 0;
          assert.equal(
            incremental,
            brute,
            `${size}^3 seed=${seed} (${x},${y}) player=${player}: 增量=${incremental} 暴力=${brute}`,
          );
          assert.equal(pos.winsAt(player, cell), brute, 'winsAt 应与暴力判定一致');
          checked += 1;
        }
      }
    }
    assert.ok(checked > 1000, `样本太少：${checked}`);
  }
});

test('make / unmake 之后局面完全复原', () => {
  for (const size of SIZES) {
    const win = winLength(size);
    const grid = randomGrid(size, 10, 7 + size);
    assert.ok(grid);
    const pos = positionFromNested(grid, size, win);

    const before = {
      hash: pos.hash,
      stones: pos.stones,
      eval: pos.evaluate(1),
      heights: Array.from(pos.heights),
      cells: Array.from(pos.cells),
    };

    const played: number[] = [];
    for (let step = 0; step < 40; step += 1) {
      const legal: number[] = [];
      for (let col = 0; col < size * size; col += 1) {
        if (pos.heights[col] < size) legal.push(col);
      }
      if (!legal.length) break;
      const col = legal[(step * 7 + 3) % legal.length];
      const player: Player = step % 2 === 0 ? 1 : 2;
      pos.make(col, player);
      played.push(col);
    }

    while (played.length) {
      const col = played.pop() as number;
      const player: Player = played.length % 2 === 0 ? 1 : 2;
      pos.unmake(col, player);
    }

    assert.equal(pos.hash, before.hash, 'hash 必须复原');
    assert.equal(pos.stones, before.stones, '棋子数必须复原');
    assert.ok(
      Math.abs(pos.evaluate(1) - before.eval) < 1e-6,
      `评估必须复原：${pos.evaluate(1)} vs ${before.eval}`,
    );
    assert.deepEqual(Array.from(pos.heights), before.heights);
    assert.deepEqual(Array.from(pos.cells), before.cells);
  }
});

test('make 的返回值与 checkWin 一致', () => {
  for (const size of SIZES) {
    const win = winLength(size);
    for (let seed = 1; seed <= 60; seed += 1) {
      const grid = randomGrid(size, 6 + (seed % 24), seed * 3);
      if (!grid) continue;
      const pos = positionFromNested(grid, size, win);
      for (let col = 0; col < size * size; col += 1) {
        if (pos.heights[col] >= size) continue;
        const x = col % size;
        const y = (col / size) | 0;
        const z = dropZ(grid, x, y);
        grid[x][y][z] = 2;
        const brute = checkWin(grid, x, y, z, 2) !== null;
        grid[x][y][z] = 0;

        const won = pos.make(col, 2);
        pos.unmake(col, 2);
        assert.equal(won, brute, `${size}^3 seed=${seed} col=${col}`);
      }
    }
  }
});

/** 把棋盘按对称变换 ti 重排：棋子 (x,y,z) → (t(x,y), z)。 */
function transformedBoard(board: number[][][], size: number, transform: number): number[][][] {
  const out: number[][][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => new Array<number>(size).fill(0)),
  );
  for (let x = 0; x < size; x += 1) {
    for (let y = 0; y < size; y += 1) {
      const from = y * size + x;
      const to = transformColumn(from, transform, size);
      const tx = to % size;
      const ty = (to / size) | 0;
      for (let z = 0; z < size; z += 1) out[tx][ty][z] = board[x][y][z];
    }
  }
  return out;
}

test('开局库记录在 8 种对称变换下是同一个键', () => {
  const size = 5;
  const win = winLength(size);
  const board: number[][][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => new Array<number>(size).fill(0)),
  );
  // 特意做成不对称的形状。
  board[0][1][0] = 1;
  board[1][2][0] = 2;
  board[3][0][0] = 1;
  board[4][3][0] = 2;
  board[1][2][1] = 1;

  const pos = positionFromNested(board, size, win);
  const col = 0 * size + 2;
  const [baseKey, baseStored] = bookEntry(pos, 2, col);

  for (let transform = 0; transform < 8; transform += 1) {
    const rotated = transformedBoard(board, size, transform);
    const rotatedPos = positionFromNested(rotated, size, win);
    const rotatedCol = transformColumn(col, transform, size);
    const [key, stored] = bookEntry(rotatedPos, 2, rotatedCol);
    assert.equal(key, baseKey, `变换 ${transform} 的键应当一致`);
    assert.equal(stored, baseStored, `变换 ${transform} 的库内列号应当一致`);
  }
});

test('开局库命中时给出合法落点', () => {
  for (const size of SIZES) {
    if (!hasBook(size)) continue;
    const win = winLength(size);
    let board: number[][][] = Array.from({ length: size }, () =>
      Array.from({ length: size }, () => new Array<number>(size).fill(0)),
    );

    // 沿「库推荐路线」走几手，每一步都能查到就验证落点合法。
    for (let ply = 0; ply < 4; ply += 1) {
      const player = ply % 2 === 0 ? 1 : 2;
      const pos = positionFromNested(board, size, win);
      const col = bookLookup(pos, player);
      if (col < 0) break;
      assert.ok(col >= 0 && col < size * size, '列号必须在范围内');
      assert.ok(pos.heights[col] < size, '库给的列必须还能落子');

      const x = col % size;
      const y = (col / size) | 0;
      board[x][y][ply === 0 ? 0 : board[x][y].filter((v) => v !== 0).length] = player;
    }
  }
});
