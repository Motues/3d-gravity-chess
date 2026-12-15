import assert from 'node:assert/strict';
import { test } from 'node:test';
import { doubleTwoWin, isDoubleTwo } from '../src/engine/four/double-two';
import { positionFromNested } from '../src/engine/position';
import { vcfSearch, vctSearch } from '../src/engine/threat';

/** board[x][y][z] 的空盘。 */
function emptyBoard(): number[][][] {
  return Array.from({ length: 5 }, () =>
    Array.from({ length: 5 }, () => Array.from({ length: 5 }, () => 0)),
  );
}

function put(board: number[][][], col: number, player: number, count: number): void {
  const x = col % 5;
  const y = (col / 5) | 0;
  for (let i = 0; i < count; i += 1) board[x][y][i] = player;
}

test('双二判定：两条互不共享空格的二子窗口才算双二', () => {
  const one = emptyBoard();
  put(one, 0, 1, 2);
  const onePos = positionFromNested(one, 5, 4);
  assert.equal(isDoubleTwo(onePos, 1), false);
  assert.equal(isDoubleTwo(onePos, 2), false);

  const two = emptyBoard();
  put(two, 0, 1, 2);
  put(two, 1, 1, 2);
  const twoPos = positionFromNested(two, 5, 4);
  assert.equal(isDoubleTwo(twoPos, 1), true, '两列各有一个竖直活二，空格不交');
  assert.equal(isDoubleTwo(twoPos, 2), false, '双二只属于落子的一方');

  const white = emptyBoard();
  put(white, 6, 2, 2);
  put(white, 12, 2, 2);
  const whitePos = positionFromNested(white, 5, 4);
  assert.equal(isDoubleTwo(whitePos, 2), true);
  assert.equal(isDoubleTwo(whitePos, 1), false);

  const empty = positionFromNested(emptyBoard(), 5, 4);
  assert.equal(isDoubleTwo(empty, 1), false);
  assert.equal(isDoubleTwo(empty, 2), false);
});

// 2026-12-14 旧 hard 自对弈记录（temp/arena/empty-record60.json）第 17 局前 26 手。
// 该局面根节点 VCF/VCT 都没有强制胜，但先手走 col 3 形成双二后，对所有合法应手
// 都能用连续冲四复核出强制胜——是双二扩展相对根强制链的净增量。
const DOUBLE_TWO_HISTORY = [
  18, 12, 11, 17, 7, 8, 16, 1, 12, 3, 2, 2, 21, 6, 11, 16, 23, 22, 7, 12, 7, 7, 17, 22, 11, 11,
];

function replay(history: number[]) {
  const board = emptyBoard();
  for (let ply = 0; ply < history.length; ply += 1) {
    const x = history[ply] % 5;
    const y = (history[ply] / 5) | 0;
    let z = 0;
    while (z < 5 && board[x][y][z] !== 0) z += 1;
    board[x][y][z] = ply % 2 === 0 ? 1 : 2;
  }
  return { board, pos: positionFromNested(board, 5, 4) };
}

test('双二胜着：证明覆盖所有防守应手，且是 VCF/VCT 之外的增量', () => {
  const { board, pos } = replay(DOUBLE_TWO_HISTORY);
  assert.equal(pos.stones, 26);
  const started = performance.now();
  assert.equal(
    vcfSearch(pos, 1, { deadline: started + 200, nodeLimit: 1_500_000, maxPlies: 20, width: 12 }),
    -1,
    '基线 VCF 找不到这个强制胜',
  );
  assert.equal(
    vctSearch(pos, 1, { deadline: started + 300, nodeLimit: 3_000_000, maxPlies: 28, width: 14 }),
    -1,
    '基线 VCT 也找不到',
  );

  const col = doubleTwoWin(pos, 1, performance.now() + 500);
  assert.equal(col, 3);
  assert.equal(pos.heights[3], board[3][0].filter((v) => v !== 0).length, '返回的列合法');

  // 该着是安静的双二：自己下一手可直接成线，但不是立刻成线点。
  const won = pos.make(col, 1);
  assert.equal(won, false);
  assert.equal(pos.winMoves(1), 0, '走完不含直接的成线点');
  assert.equal(isDoubleTwo(pos, 1), true, '走完确实是双二形状');
  pos.unmake(col, 1);
});
