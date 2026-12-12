/**
 * 服务端棋规单测：落子高度、四连 / 五连判定、平局、克隆独立性。
 * 运行：pnpm test
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  checkWin,
  cloneGrid,
  countPieces,
  createGrid,
  dropZ,
  isGridFull,
  WIN_DIRECTIONS,
} from '../src/game';

function place(grid: ReturnType<typeof createGrid>, x: number, y: number, player: 1 | 2): number {
  const z = dropZ(grid, x, y);
  assert.ok(z >= 0, '列已满，测试用例写错了');
  grid[x][y][z] = player;
  return z;
}

test('落子沿 -z 方向堆叠', () => {
  const grid = createGrid(5);
  assert.equal(dropZ(grid, 2, 2), 0);
  place(grid, 2, 2, 1);
  assert.equal(dropZ(grid, 2, 2), 1);
  place(grid, 2, 2, 2);
  assert.equal(dropZ(grid, 2, 2), 2);
});

test('列满后 dropZ 返回 -1', () => {
  const grid = createGrid(5);
  for (let i = 0; i < 5; i += 1) place(grid, 0, 0, i % 2 === 0 ? 1 : 2);
  assert.equal(dropZ(grid, 0, 0), -1);
});

test('竖直方向四连', () => {
  const grid = createGrid(5);
  let last = { x: 0, y: 0, z: 0 };
  for (let i = 0; i < 4; i += 1) {
    const z = place(grid, 1, 1, 1);
    last = { x: 1, y: 1, z };
  }
  const win = checkWin(grid, last.x, last.y, last.z, 1);
  assert.ok(win);
  assert.equal(win.length, 4);
  assert.deepEqual(
    win.map((c) => c.z).sort((a, b) => a - b),
    [0, 1, 2, 3],
  );
});

test('水平方向四连', () => {
  const grid = createGrid(5);
  for (let x = 0; x < 3; x += 1) place(grid, x, 0, 1);
  const z = place(grid, 3, 0, 1);
  const win = checkWin(grid, 3, 0, z, 1);
  assert.ok(win);
  assert.equal(win.length, 4);
});

test('6 × 6 × 6 需要五连才算胜', () => {
  const grid = createGrid(6);
  for (let x = 0; x < 3; x += 1) place(grid, x, 0, 1);
  const four = place(grid, 3, 0, 1);
  assert.equal(checkWin(grid, 3, 0, four, 1), null, '四连不足以在 6³ 判胜');
  const five = place(grid, 4, 0, 1);
  const win = checkWin(grid, 4, 0, five, 1);
  assert.ok(win);
  assert.equal(win.length, 5);
});

test('6 × 6 × 6 竖直方向五连', () => {
  const grid = createGrid(6);
  let last = { x: 2, y: 2, z: 0 };
  for (let i = 0; i < 5; i += 1) {
    const z = place(grid, 2, 2, 1);
    last = { x: 2, y: 2, z };
  }
  const win = checkWin(grid, last.x, last.y, last.z, 1);
  assert.ok(win);
  assert.equal(win.length, 5);
});

test('面对角线四连', () => {
  const grid = createGrid(5);
  // 在 z=0 层沿 x=y 方向放子：先垫好其它格让它们落到底层。
  for (let i = 0; i < 4; i += 1) place(grid, i, i, 1);
  const win = checkWin(grid, 3, 3, 0, 1);
  assert.ok(win);
  assert.equal(win.length, 4);
});

test('体对角线四连', () => {
  const grid = createGrid(5);
  // (0,0,0) 没被占，且每次落子都落在递增的 z 上，需要先垫子。
  // (x,y) 列里 (0,0) 的第 1 层要靠先落一子再落，构造阶梯。
  const coords: Array<[number, number]> = [
    [0, 0],
    [1, 1],
    [2, 2],
    [3, 3],
  ];
  // 先把 (1,1)(2,2)(3,3) 各垫一层，保证红子落在同一体对角线上。
  place(grid, 1, 1, 2);
  place(grid, 2, 2, 2);
  place(grid, 2, 2, 2);
  place(grid, 3, 3, 2);
  place(grid, 3, 3, 2);
  place(grid, 3, 3, 2);

  for (const [x, y] of coords) {
    const z = dropZ(grid, x, y);
    grid[x][y][z] = 1;
  }

  const win = checkWin(grid, 3, 3, 3, 1);
  assert.ok(win, '体对角线应判胜');
  assert.equal(win.length, 4);
  assert.deepEqual(
    win.map((c) => [c.x, c.y, c.z]),
    [[0, 0, 0], [1, 1, 1], [2, 2, 2], [3, 3, 3]],
  );
});

test('三连不算胜', () => {
  const grid = createGrid(5);
  for (let x = 0; x < 3; x += 1) place(grid, x, 0, 1);
  const z = place(grid, 3, 0, 2);
  assert.equal(checkWin(grid, 3, 0, z, 2), null);
  assert.equal(checkWin(grid, 2, 0, 0, 1), null);
});

test('双方棋子交错不会误判', () => {
  const grid = createGrid(5);
  place(grid, 0, 0, 1);
  place(grid, 1, 0, 2);
  place(grid, 2, 0, 1);
  place(grid, 3, 0, 2);
  assert.equal(checkWin(grid, 3, 0, 0, 2), null);
});

test('13 个方向互不重复且覆盖三维', () => {
  assert.equal(WIN_DIRECTIONS.length, 13);
  const keys = new Set(WIN_DIRECTIONS.map(([x, y, z]) => `${x},${y},${z}`));
  assert.equal(keys.size, 13);
});

test('满盘判定与棋子计数', () => {
  const grid = createGrid(5);
  assert.equal(isGridFull(grid), false);
  for (let x = 0; x < 5; x += 1) {
    for (let y = 0; y < 5; y += 1) {
      for (let z = 0; z < 5; z += 1) {
        grid[x][y][z] = (x + y + z) % 2 === 0 ? 1 : 2;
      }
    }
  }
  assert.equal(isGridFull(grid), true);
  assert.equal(countPieces(grid), 125);
});

test('cloneGrid 是深拷贝', () => {
  const grid = createGrid(5);
  grid[1][2][3] = 2;
  const copy = cloneGrid(grid);
  copy[1][2][3] = 1;
  assert.equal(grid[1][2][3], 2);
  assert.equal(copy[1][2][3], 1);
});
