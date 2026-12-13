/**
 * 诊断 3：同预算的「深度 / 节点 / nps」对比，用来做不开对局的快速归因。
 *
 *   pnpm diag:nodes                       # 8 个安静局面 × 7 种配置，30 万节点/局面
 *   pnpm diag:nodes 12 600000             # 12 个局面，60 万节点
 *
 * 为什么不能用 arena 代替：一局棋的胜负是 ±10pp 级别的噪声，改一行排序也要
 * 100 局才看得见；而「同样的节点数下多算半层」是仪器级差异，几十秒就能测出来。
 * 这一步只回答「有没有变慢 / 有没有变浅」，胜率仍必须由 arena 决定。
 *
 * 为什么用**固定节点**而不是固定时间：时间预算受机器负载影响，同一配置两次跑
 * 能差 5%；固定节点完全可复现，比较的是「每节点效率」。
 *
 * 局面必须**安静**：双方都没有一步成线点、也没有一手双杀，否则根节点走捷径，
 * 测出来的节点数全是噪声（同 `bench:ai nps` 的取舍）。
 */

import { checkWin, createGrid, dropZ, type Grid, type Player } from '../../src/game';
import { winLength } from '../../src/engine/geometry';
import { positionFromNested } from '../../src/engine/position';
import { findDoubleThreat, searchRoot, type SearchOptions } from '../../src/engine/search';
import { vcfSearch, vctSearch } from '../../src/engine/threat';

function numberArg(index: number, fallback: number): number {
  const text = process.argv[index];
  if (!text || text.startsWith('--')) return fallback;
  const value = Number(text);
  return Number.isFinite(value) ? value : fallback;
}

const samples = numberArg(2, 8);
const nodeBudget = numberArg(3, 300_000);
const size = 5;
const win = winLength(size);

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

const random = rand(90210);

function quietPosition(plies: number): Grid | null {
  const grid = createGrid(size);
  let player: Player = 1;
  for (let i = 0; i < plies; i += 1) {
    const legal: Array<[number, number]> = [];
    for (let x = 0; x < size; x += 1) {
      for (let y = 0; y < size; y += 1) if (dropZ(grid, x, y) >= 0) legal.push([x, y]);
    }
    if (!legal.length) return null;
    const [x, y] = legal[(random() * legal.length) | 0];
    const z = dropZ(grid, x, y);
    grid[x][y][z] = player;
    if (checkWin(grid, x, y, z, player)) return null;
    player = player === 1 ? 2 : 1;
  }
  const pos = positionFromNested(grid, size, win);
  if (pos.winMoves(1) > 0 || pos.winMoves(2) > 0) return null;
  if (findDoubleThreat(pos, 1) >= 0 || findDoubleThreat(pos, 2) >= 0) return null;
  for (const side of [1, 2] as const) {
    const limits = {
      deadline: performance.now() + 120,
      nodeLimit: 400_000,
      maxPlies: 24,
      width: 14,
    };
    if (vcfSearch(pos, side, limits) >= 0) return null;
    if (vctSearch(pos, side, limits) >= 0) return null;
  }
  return grid;
}

const pool: Grid[] = [];
for (let i = 0; pool.length < samples * 3 && i < samples * 60; i += 1) {
  const grid = quietPosition(10 + ((i * 3) % 16));
  if (grid) pool.push(grid);
}

interface Variant {
  label: string;
  options: Partial<SearchOptions>;
}

const variants: Variant[] = [
  { label: '默认（2 路桶 + 跨手复用，窗口关）', options: {} },
  { label: '单槽表（ttLanes:1）', options: { ttLanes: 1 } },
  { label: '不跨手复用（reuseTableAge:0）', options: { reuseTableAge: 0 } },
  { label: 'aspiration 25', options: { aspirationWindow: 25 } },
  { label: '窗口 50', options: { aspirationWindow: 50 } },
  { label: '窗口 12', options: { aspirationWindow: 12 } },
  { label: '全局延伸上限 2000', options: { forcedExtLimit: 2000 } },
];

function runVariant(grid: Grid, options: Partial<SearchOptions>) {
  const pos = positionFromNested(grid, size, win);
  const player: Player = pos.stones % 2 === 0 ? 1 : 2;
  const started = performance.now();
  const result = searchRoot(pos, player, {
    deadline: started + 600_000,
    budgetMs: 600_000,
    nodeLimit: nodeBudget,
    maxDepth: 14,
    width: 99,
    jitter: 0,
    randomRate: 0,
    minIterFraction: 0.2,
    ...options,
  });
  return result;
}

// 预筛：把「主搜索 6 层内就证明必胜 / 必败」的局面剔掉，它们会以极浅深度提前退出。
const grids: Grid[] = [];
for (const grid of pool) {
  if (grids.length >= samples) break;
  const result = runVariant(grid, {});
  if (result.depth > 2 && Math.abs(result.score) < 1e7 - 1000) grids.push(grid);
}

console.log(
  `\n${size}³ / ${nodeBudget} 节点固定预算 / ${grids.length} 个安静局面（第 10–25 手，双方无强制胜）`,
);

const table: Array<Record<string, string | number>> = [];
for (const variant of variants) {
  let totalDepth = 0;
  let totalNodes = 0;
  for (let i = 0; i < grids.length; i += 1) {
    const result = runVariant(grids[i], variant.options);
    totalDepth += result.depth;
    totalNodes += result.nodes;
  }
  table.push({
    '配置': variant.label,
    '深度': Number((totalDepth / grids.length).toFixed(2)),
    '节点': Math.round(totalNodes / grids.length),
  });
}

console.table(table);
