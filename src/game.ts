/**
 * 服务端权威棋规。
 *
 * 只做纯计算，不碰 socket / 房间，便于单测。
 * 坐标约定：grid[x][y][z]，x/y 是底面坐标，z 是从下往上的层号。
 * 重力方向为 -z：棋子从最高层自由下落，落到该列第一个空格。
 */

export type Player = 1 | 2;
export type Cell = 0 | Player;
export type Grid = Cell[][][];

export interface CellPos {
  x: number;
  y: number;
  z: number;
}

/** 13 个三维方向：3 轴向、6 面对角线、4 体对角线。 */
export const WIN_DIRECTIONS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [1, 1, 0],
  [1, -1, 0],
  [1, 0, 1],
  [1, 0, -1],
  [0, 1, 1],
  [0, 1, -1],
  [1, 1, 1],
  [1, 1, -1],
  [1, -1, 1],
  [1, -1, -1],
];

/** 三维连珠所需子数：5 × 5 × 5 连四，6 × 6 × 6 连五。 */
export function winLength(size: number): number {
  return size >= 6 ? 5 : 4;
}

export function otherPlayer(player: Player): Player {
  return player === 1 ? 2 : 1;
}

export function createGrid(size: number): Grid {
  return Array.from({ length: size }, () =>
    Array.from({ length: size }, () => new Array<Cell>(size).fill(0)),
  );
}

export function cloneGrid(grid: Grid): Grid {
  return grid.map((plane) => plane.map((column) => column.slice()));
}

export function inBounds(size: number, x: number, y: number, z: number): boolean {
  return (
    Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(z) &&
    x >= 0 && x < size && y >= 0 && y < size && z >= 0 && z < size
  );
}

/** 该列落子后的层号；-1 表示列已满或坐标非法。 */
export function dropZ(grid: Grid, x: number, y: number): number {
  const size = grid.length;
  if (!Number.isInteger(x) || !Number.isInteger(y)) return -1;
  if (x < 0 || x >= size || y < 0 || y >= size) return -1;
  const column = grid[x][y];
  for (let z = 0; z < size; z += 1) {
    if (column[z] === 0) return z;
  }
  return -1;
}

export function isGridFull(grid: Grid): boolean {
  const size = grid.length;
  for (let x = 0; x < size; x += 1) {
    for (let y = 0; y < size; y += 1) {
      if (dropZ(grid, x, y) >= 0) return false;
    }
  }
  return true;
}

/**
 * 从最后一子位置沿 13 个方向找连续同色棋子。
 * 返回所有命中的格子（按空间顺序），未连成所需长度返回 null。
 */
export function checkWin(
  grid: Grid,
  x: number,
  y: number,
  z: number,
  player: Player,
): CellPos[] | null {
  const size = grid.length;
  if (!inBounds(size, x, y, z)) return null;
  if (grid[x][y][z] !== player) return null;

  const target = winLength(size);

  for (const [dx, dy, dz] of WIN_DIRECTIONS) {
    const cells: CellPos[] = [{ x, y, z }];

    let cx = x + dx;
    let cy = y + dy;
    let cz = z + dz;
    while (inBounds(size, cx, cy, cz) && grid[cx][cy][cz] === player) {
      cells.push({ x: cx, y: cy, z: cz });
      cx += dx;
      cy += dy;
      cz += dz;
    }

    cx = x - dx;
    cy = y - dy;
    cz = z - dz;
    while (inBounds(size, cx, cy, cz) && grid[cx][cy][cz] === player) {
      cells.push({ x: cx, y: cy, z: cz });
      cx -= dx;
      cy -= dy;
      cz -= dz;
    }

    if (cells.length >= target) {
      cells.sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z);
      return cells;
    }
  }

  return null;
}

/** 已落子总数，便于探测平局 / 统计。 */
export function countPieces(grid: Grid): number {
  let total = 0;
  for (const plane of grid) {
    for (const column of plane) {
      for (const cell of column) {
        if (cell !== 0) total += 1;
      }
    }
  }
  return total;
}
