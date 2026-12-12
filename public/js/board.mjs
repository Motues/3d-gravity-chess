/**
 * 棋盘纯逻辑（前端镜像）。
 *
 * board[x][y][z]：null 表示空，1 表示红子，2 表示黄子。
 * 重力方向 -z：棋子落到该列第一个空格。
 * 与服务端 src/game.ts 保持同一套规则（服务端权威，前端只做预判与渲染）。
 */

import { WIN_DIRECTIONS, winLengthFor } from "./config.mjs";

export function createBoard(N) {
  const board = [];
  for (let x = 0; x < N; x += 1) {
    const plane = [];
    for (let y = 0; y < N; y += 1) {
      plane.push(new Array(N).fill(null));
    }
    board.push(plane);
  }
  return board;
}

/** 服务端下发的 0/1/2 网格转成前端棋盘。 */
export function boardFromGrid(grid) {
  return grid.map((plane) => plane.map((column) => column.map((cell) => (cell === 0 ? null : cell))));
}

/** 该列落子后的层号；-1 表示列已满或坐标非法。 */
export function getDropZ(board, x, y) {
  const N = board.length;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= N || y < 0 || y >= N) {
    return -1;
  }
  for (let z = 0; z < N; z += 1) {
    if (board[x][y][z] === null) return z;
  }
  return -1;
}

export function isBoardFull(board) {
  const N = board.length;
  for (let x = 0; x < N; x += 1) {
    for (let y = 0; y < N; y += 1) {
      if (getDropZ(board, x, y) >= 0) return false;
    }
  }
  return true;
}

/**
 * 从最后一子位置沿 13 个方向检查连续同色棋子。
 * 返回 { player, cells } 或 null；cells 为整条连线。
 * 5 × 5 × 5 需要 4 子，6 × 6 × 6 需要 5 子。
 */
export function checkWinOnBoard(board, x, y, z, player, win = winLengthFor(board.length)) {
  if (!board[x] || !board[x][y] || board[x][y][z] !== player) return null;
  const N = board.length;

  for (let d = 0; d < WIN_DIRECTIONS.length; d += 1) {
    const [dx, dy, dz] = WIN_DIRECTIONS[d];
    const cells = [{ x, y, z }];

    let cx = x + dx;
    let cy = y + dy;
    let cz = z + dz;
    while (
      cx >= 0 && cx < N && cy >= 0 && cy < N && cz >= 0 && cz < N &&
      board[cx][cy][cz] === player
    ) {
      cells.push({ x: cx, y: cy, z: cz });
      cx += dx;
      cy += dy;
      cz += dz;
    }

    cx = x - dx;
    cy = y - dy;
    cz = z - dz;
    while (
      cx >= 0 && cx < N && cy >= 0 && cy < N && cz >= 0 && cz < N &&
      board[cx][cy][cz] === player
    ) {
      cells.push({ x: cx, y: cy, z: cz });
      cx -= dx;
      cy -= dy;
      cz -= dz;
    }

    if (cells.length >= win) {
      cells.sort((a, b) => (a.x - b.x) || (a.y - b.y) || (a.z - b.z));
      return { player, cells };
    }
  }

  return null;
}
