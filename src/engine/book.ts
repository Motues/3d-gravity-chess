/**
 * 开局库：把「强引擎在高预算下算出的前几手」固化下来。
 *
 * 棋盘在 x / y 上是对称的（重力只跟 z 有关），所以查表前把局面按 8 种
 * x-y 对称变换都试一遍，命中后把库里的列映射回真实坐标。
 * 键用 zobrist 表算，种子固定，生成与运行时一致。
 *
 * 每个局面可以存多个**近分**着法（分数差在带宽内的前几手）：查表时随机挑一个，
 * 这样困难档开局不会每局都一模一样，而棋力损失被带宽限制住。
 */

import type { Position } from './position';
import { BOOK_DATA } from './book-data';

/** 库只覆盖开局若干手，往后交给搜索。 */
const MAX_BOOK_STONES = 10;

type Entry = readonly [key: number, ...cols: number[]];

const TABLES = new Map<number, Map<number, Int16Array>>();
const FORWARD = new Map<number, Int16Array[]>();
const INVERSE = new Map<number, Int16Array[]>();

/** 8 个 x-y 对称变换：4 个旋转 × 2 个镜像。 */
const TRANSFORMS: ReadonlyArray<(x: number, y: number, n: number) => readonly [number, number]> = [
  (x, y) => [x, y],
  (x, y, n) => [n - 1 - x, y],
  (x, y, n) => [x, n - 1 - y],
  (x, y, n) => [n - 1 - x, n - 1 - y],
  (x, y) => [y, x],
  (x, y, n) => [y, n - 1 - x],
  (x, y, n) => [n - 1 - y, x],
  (x, y, n) => [n - 1 - y, n - 1 - x],
];

function permutations(size: number): { forward: Int16Array[]; inverse: Int16Array[] } {
  const cachedForward = FORWARD.get(size);
  const cachedInverse = INVERSE.get(size);
  if (cachedForward && cachedInverse) return { forward: cachedForward, inverse: cachedInverse };

  const forward: Int16Array[] = [];
  const inverse: Int16Array[] = [];
  for (const transform of TRANSFORMS) {
    const map = new Int16Array(size * size);
    const back = new Int16Array(size * size);
    for (let x = 0; x < size; x += 1) {
      for (let y = 0; y < size; y += 1) {
        const [tx, ty] = transform(x, y, size);
        const from = y * size + x;
        const to = ty * size + tx;
        map[from] = to;
        back[to] = from;
      }
    }
    forward.push(map);
    inverse.push(back);
  }

  FORWARD.set(size, forward);
  INVERSE.set(size, inverse);
  return { forward, inverse };
}

function tableFor(size: number): Map<number, Int16Array> {
  const cached = TABLES.get(size);
  if (cached) return cached;

  const table = new Map<number, Int16Array>();
  const entries = (BOOK_DATA as Record<number, readonly Entry[]>)[size];
  if (entries) {
    for (const [key, ...cols] of entries) table.set(key, Int16Array.from(cols));
  }
  TABLES.set(size, table);
  return table;
}

/** 局面在对称变换 ti 下的键（含行棋方）。 */
export function bookKey(pos: Position, transform: number, player: number): number {
  const { forward } = permutations(pos.size);
  const map = forward[transform];
  let hash = pos.zob.turn[player] | 0;
  for (let col = 0; col < pos.columnCount; col += 1) {
    const height = pos.heights[col];
    if (height === 0) continue;
    const mapped = map[col];
    for (let z = 0; z < height; z += 1) {
      const cell = col * pos.size + z;
      const target = mapped * pos.size + z;
      hash = (hash ^ pos.zob.cells[target * 2 + (pos.cells[cell] - 1)]) | 0;
    }
  }
  return hash;
}

/** 列号在对称变换下的像 / 原像（生成器与测试共用）。 */
export function transformColumn(col: number, transform: number, size: number): number {
  return permutations(size).forward[transform][col];
}

export function inverseColumn(col: number, transform: number, size: number): number {
  return permutations(size).inverse[transform][col];
}

/**
 * 查开局库；返回真实坐标下的列号，没有则 -1。
 *
 * 同一局面存了多个近分着法时，用 `random` 挑一个（默认 Math.random）；
 * 传入固定随机源可以让测试与复现完全确定。
 */
export function bookLookup(pos: Position, player: number, random: () => number = Math.random): number {
  if (pos.stones > MAX_BOOK_STONES) return -1;
  const table = tableFor(pos.size);
  if (table.size === 0) return -1;

  for (let transform = 0; transform < TRANSFORMS.length; transform += 1) {
    const key = bookKey(pos, transform, player);
    const cols = table.get(key);
    if (!cols || cols.length === 0) continue;
    // 随机起点轮转，挑第一个「现在真的能落」的候选。
    const start = cols.length === 1 ? 0 : Math.floor(random() * cols.length) % cols.length;
    for (let step = 0; step < cols.length; step += 1) {
      const col = inverseColumn(cols[(start + step) % cols.length], transform, pos.size);
      if (col >= 0 && col < pos.columnCount && pos.heights[col] < pos.size) return col;
    }
    return -1;
  }
  return -1;
}

/** 生成器用：库为空时跳过对称展开。 */
export function hasBook(size: number): boolean {
  return tableFor(size).size > 0;
}

/**
 * 生成器用：把「真实坐标下的若干候选手」转成一条库记录。
 * 键取 8 种对称变换里最小的那个，列也换算到那一帧，查表时再逆变换回来。
 */
export function bookEntry(
  pos: Position,
  player: number,
  cols: readonly number[],
): readonly [key: number, ...cols: number[]] {
  let bestKey = bookKey(pos, 0, player);
  let bestTransform = 0;
  for (let transform = 1; transform < TRANSFORMS.length; transform += 1) {
    const key = bookKey(pos, transform, player);
    if (key < bestKey) {
      bestKey = key;
      bestTransform = transform;
    }
  }
  return [bestKey, ...cols.map((col) => transformColumn(col, bestTransform, pos.size))];
}
