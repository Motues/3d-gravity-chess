/**
 * Zobrist 哈希表：固定种子，保证「生成开局库」与「运行时查表」得到同一组键。
 * 键覆盖「格子 + 颜色」，另外给轮到谁走单独异或一个常量。
 *
 * 两套独立的随机数：`cells` / `turn` 是开局库与置换表共用的 32 位键（不能动，
 * 换了实现旧开局库就失效）；`cellsHi` / `turnHi` 只给置换表做二次校验，
 * 两者合起来等价 64 位键，见 `doc/ai-strength.md` §十一。
 */

/** 32 位确定性随机（mulberry32），换实现就会让旧开局库失效，别动种子。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

const SEED = 0x9e3779b9;

const TABLES = new Map<string, ZobristTable>();

export interface ZobristTable {
  /** cells[cell * 2 + (player - 1)] */
  readonly cells: Int32Array;
  /** turn[player] */
  readonly turn: Int32Array;
  /** 与 cells 平行的第二套随机数，只用于置换表的二次校验。 */
  readonly cellsHi: Int32Array;
  readonly turnHi: Int32Array;
}

export function zobristFor(size: number): ZobristTable {
  const key = String(size);
  const cached = TABLES.get(key);
  if (cached) return cached;

  const random = mulberry32(SEED + size * 7919);
  const cells = new Int32Array(size ** 3 * 2);
  for (let i = 0; i < cells.length; i += 1) cells[i] = random() | 0;
  const turn = Int32Array.from([0, random() | 0, random() | 0]);
  const cellsHi = new Int32Array(size ** 3 * 2);
  for (let i = 0; i < cellsHi.length; i += 1) cellsHi[i] = random() | 0;
  const turnHi = Int32Array.from([0, random() | 0, random() | 0]);

  const table = { cells, turn, cellsHi, turnHi };
  TABLES.set(key, table);
  return table;
}
