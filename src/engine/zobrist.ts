/**
 * Zobrist 哈希表：固定种子，保证「生成开局库」与「运行时查表」得到同一组键。
 * 键覆盖「格子 + 颜色」，另外给轮到谁走单独异或一个常量。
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

const TABLES = new Map<string, { cells: Int32Array; turn: Int32Array }>();

export interface ZobristTable {
  /** cells[cell * 2 + (player - 1)] */
  readonly cells: Int32Array;
  /** turn[player] */
  readonly turn: Int32Array;
}

export function zobristFor(size: number): ZobristTable {
  const key = String(size);
  const cached = TABLES.get(key);
  if (cached) return cached;

  const random = mulberry32(SEED + size * 7919);
  const cells = new Int32Array(size ** 3 * 2);
  for (let i = 0; i < cells.length; i += 1) cells[i] = random() | 0;
  const turn = Int32Array.from([0, random() | 0, random() | 0]);

  const table = { cells, turn };
  TABLES.set(key, table);
  return table;
}
