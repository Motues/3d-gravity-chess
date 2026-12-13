/**
 * 诊断脚本 1：重力棋的对称群与「对称归一化」的实际收益上限。
 *
 *   pnpm exec tsx temp/diag/symmetry.ts
 *
 * 回答三个问题：
 *  1) 胜负判定结构（13 方向 × 长度 win 的窗口集合）在哪个群下不变？
 *  2) 但**合法局面空间**（重力：每列是前缀填满的）在哪个子群下不变？
 *  3) 真实对局里，局面的稳定化子（stabilizer）有多大？
 *     ——置换成「最小键」只在稳定化子非平凡时能合并节点，所以这就是收益上限。
 */

import { createGrid, dropZ, checkWin, type Grid, type Player } from '../../src/game';
import { geometryFor } from '../../src/engine/geometry';
import { positionFromNested } from '../../src/engine/position';
import { searchRoot } from '../../src/engine/search';

type T = [(x: number, y: number, n: number) => readonly [number, number], string];

const TRANSFORMS: T[] = [
  [(x, y) => [x, y], 'id'],
  [(x, y, n) => [n - 1 - x, y], 'flipX'],
  [(x, y, n) => [x, n - 1 - y], 'flipY'],
  [(x, y, n) => [n - 1 - x, n - 1 - y], 'rot180'],
  [(x, y) => [y, x], 'transpose'],
  [(x, y, n) => [y, n - 1 - x], 'rot90'],
  [(x, y, n) => [n - 1 - y, x], 'rot270'],
  [(x, y, n) => [n - 1 - y, n - 1 - x], 'antiTranspose'],
];

const ZFLIP = (x: number, y: number, z: number, n: number) => [x, y, n - 1 - z] as const;

function cellIndex(size: number, x: number, y: number, z: number): number {
  return (y * size + x) * size + z;
}

function coords(size: number, cell: number): [number, number, number] {
  return [cell % size, ((cell / size) | 0) % size, (cell / (size * size)) | 0];
}

function windowSetKey(size: number, mapCell: (c: number) => number): string {
  const geo = geometryFor(size);
  const out: number[][] = [];
  for (let w = 0; w < geo.windowCount; w += 1) {
    const cells: number[] = [];
    for (let k = 0; k < geo.win; k += 1) cells.push(mapCell(geo.windows[w * geo.win + k]));
    cells.sort((a, b) => a - b);
    out.push(cells);
  }
  out.sort((a, b) => {
    for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
  });
  return out.map((c) => c.join(',')).join('|');
}

/** 把 grid 按 (x,y) 变换搬过去；z 不变（重力方向）。 */
function transformGrid(grid: Grid, size: number, fn: (x: number, y: number, n: number) => readonly [number, number]): Grid {
  const out = createGrid(size);
  for (let x = 0; x < size; x += 1) {
    for (let y = 0; y < size; y += 1) {
      const [tx, ty] = fn(x, y, size);
      out[tx][ty] = grid[x][y].slice();
    }
  }
  return out;
}

/** 局面在 8 个变换下的稳定化子大小（含恒等）。 */
function stabilizer(grid: Grid, size: number): number {
  let count = 0;
  for (const [fn] of TRANSFORMS) {
    const g = transformGrid(grid, size, fn);
    let same = true;
    for (let x = 0; x < size && same; x += 1) {
      for (let y = 0; y < size && same; y += 1) {
        for (let z = 0; z < size; z += 1) {
          if (g[x][y][z] !== grid[x][y][z]) { same = false; break; }
        }
      }
    }
    if (same) count += 1;
  }
  return count;
}

function rand(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function main(): void {
  for (const size of [5, 6]) {
    const win = size >= 6 ? 5 : 4;
    const base = windowSetKey(size, (c) => c);

    // 1) D4（x-y 平面）下窗口集合是否不变
    const d4: string[] = [];
    for (const [fn, name] of TRANSFORMS) {
      const map = (cell: number): number => {
        const [x, y, z] = coords(size, cell);
        const [tx, ty] = fn(x, y, size);
        return cellIndex(size, tx, ty, z);
      };
      const ok = windowSetKey(size, map) === base;
      d4.push(`${name}:${ok ? '不变' : '不变!!'}`);
    }
    // 2) z 翻转下窗口集合是否不变
    const zOk =
      windowSetKey(size, (cell) => {
        const [x, y, z] = coords(size, cell);
        const [, , tz] = ZFLIP(x, y, z, size);
        return cellIndex(size, x, y, tz);
      }) === base;

    console.log(`\n=== ${size}³ win=${win} / 窗口数 ${geometryFor(size).windowCount} ===`);
    console.log(`窗口集合在 x-y 的 D4 下：${d4.join('  ')}`);
    console.log(`窗口集合在 z 翻转下：${zOk ? '不变' : '不变!!'}`);

    // 3) 合法局面空间：z 翻转会把「前缀填满」变成「后缀填满」，不是合法局面
    const grid = createGrid(size);
    grid[0][0][0] = 1;
    grid[0][0][1] = 2;
    const zf = createGrid(size);
    zf[0][0][size - 1] = 1;
    zf[0][0][size - 2] = 2;
    console.log(
      `z 翻转后的局面是否「重力合法」（每列前缀填满）：${
        zf[0][0][0] === 0 && zf[0][0][size - 1] !== 0 ? '否 → z 翻转不是合法局面' : '?'
      }`,
    );

    // 4) 评估函数在 D4 下是否严格相等（归一化的正确性前提）
    const random = rand(20260101 + size);
    const pos = positionFromNested(grid, size, win);
    let evalMismatch = 0;
    for (let trial = 0; trial < 20; trial += 1) {
      const g = createGrid(size);
      let player: Player = 1;
      const plies = 6 + Math.floor(random() * 10);
      for (let i = 0; i < plies; i += 1) {
        const legal: number[] = [];
        for (let x = 0; x < size; x += 1) for (let y = 0; y < size; y += 1) if (dropZ(g, x, y) >= 0) legal.push(cellIndex(size, x, y, 0));
        if (!legal.length) break;
        const pick = legal[(random() * legal.length) | 0];
        const [x, y] = coords(size, pick);
        g[x][y][dropZ(g, x, y)] = player;
        player = player === 1 ? 2 : 1;
      }
      const p = positionFromNested(g, size, win);
      const v = p.evaluate(1);
      for (const [fn] of TRANSFORMS) {
        const v2 = positionFromNested(transformGrid(g, size, fn), size, win).evaluate(1);
        if (Math.abs(v - v2) > 1e-9) evalMismatch += 1;
      }
    }
    void pos;
    console.log(`评估函数在 D4 下不相等的次数：${evalMismatch}/160（0 = 完全对称，归一化安全）`);

    // 5) 稳定化子统计：随机合法局面 + 真实自对弈局面
    const hist = new Map<number, number>();
    const rand2 = rand(777 + size);
    let sampled = 0;
    for (let trial = 0; trial < 3000; trial += 1) {
      const g = createGrid(size);
      let player: Player = 1;
      const plies = 4 + Math.floor(rand2() * 20);
      let dead = false;
      for (let i = 0; i < plies; i += 1) {
        const legal: Array<[number, number]> = [];
        for (let x = 0; x < size; x += 1) for (let y = 0; y < size; y += 1) if (dropZ(g, x, y) >= 0) legal.push([x, y]);
        const [x, y] = legal[(rand2() * legal.length) | 0];
        const z = dropZ(g, x, y);
        g[x][y][z] = player;
        if (checkWin(g, x, y, z, player)) { dead = true; break; }
        player = player === 1 ? 2 : 1;
      }
      if (dead) continue;
      sampled += 1;
      const s = stabilizer(g, size);
      hist.set(s, (hist.get(s) ?? 0) + 1);
    }
    console.log(`随机合法局面（${sampled} 个）稳定化子分布：${[...hist.entries()].map(([k, v]) => `${k}→${v}`).join('  ')}`);
  }

  // 6) 真实自对弈（5³/120ms）里每一步的稳定化子
  {
    const size = 5;
    const win = 4;
    const hist = new Map<number, number>();
    let pliesTotal = 0;
    let pliesSymmetric = 0;
    const random = rand(999);
    for (let game = 0; game < 8; game += 1) {
      const g = createGrid(size);
      let player: Player = 1;
      let plies = 0;
      while (plies < size ** 3) {
        const pos = positionFromNested(g, size, win);
        const result = searchRoot(pos, player, {
          deadline: performance.now() + 120,
          budgetMs: 120,
          nodeLimit: 400_000,
          maxDepth: 40,
          width: 99,
          jitter: 0,
          randomRate: 0,
        });
        if (result.col < 0) break;
        const x = result.col % size;
        const y = (result.col / size) | 0;
        const z = dropZ(g, x, y);
        if (z < 0) break;
        g[x][y][z] = player;
        plies += 1;
        pliesTotal += 1;
        const s = stabilizer(g, size);
        hist.set(s, (hist.get(s) ?? 0) + 1);
        if (s > 1) pliesSymmetric += 1;
        if (checkWin(g, x, y, z, player)) break;
        player = player === 1 ? 2 : 1;
        void random;
      }
    }
    console.log(
      `\n真实自对弈（5³/120ms，${pliesTotal} 个局面）稳定化子分布：` +
        `${[...hist.entries()].map(([k, v]) => `${k}→${v}`).join('  ')}；非平凡占 ${(
          (100 * pliesSymmetric) / Math.max(1, pliesTotal)
        ).toFixed(1)}%`,
    );
  }
}

main();
