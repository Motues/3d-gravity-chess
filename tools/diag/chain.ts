/**
 * 诊断 4：强制链（VCF / VCT）的去重效果与有效深度。
 *
 *   pnpm diag:chain                # 采样 400 个局面，挑出「链够深」的那些再对比
 *   pnpm diag:chain 800 24         # 样本数 / 层数
 *
 * 目的只有一个：回答「加置换表到底省了多少」。
 *
 * 为什么不能直接用「平均重复访问率」：绝大多数中局局面**一步造不出成线点**，
 * VCF 扫一遍合法列就返回 -1（2–3 个节点）。这种局面上算出来的「重复率」
 * 是 0% 还是 90% 都没有意义。所以这里先用无表版本筛出「真的搜了 ≥200 节点」
 * 的局面，再在**同一批**局面上比较有表 / 无表的节点数与耗时。
 */

import { checkWin, createGrid, dropZ, type Grid, type Player } from '../../src/game';
import { winLength } from '../../src/engine/geometry';
import { positionFromNested } from '../../src/engine/position';
import { DIAG, resetDiag, setDiag } from '../../src/engine/diag';
import { vcfSearch, vctSearch } from '../../src/engine/threat';

function numberArg(index: number, fallback: number): number {
  const text = process.argv[index];
  if (!text || text.startsWith('--')) return fallback;
  const value = Number(text);
  return Number.isFinite(value) ? value : fallback;
}

const poolSize = numberArg(2, 400);
const plies = numberArg(3, 20);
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

const random = rand(31337);

function randomPosition(stones: number): Grid | null {
  const grid = createGrid(size);
  let player: Player = 1;
  for (let i = 0; i < stones; i += 1) {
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
  return grid;
}

interface Limits {
  deadline: number;
  nodeLimit: number;
  maxPlies: number;
  width: number;
  tableBits?: number;
}

function run(
  kind: 'vcf' | 'vct',
  pos: ReturnType<typeof positionFromNested>,
  player: 1 | 2,
  limits: Limits,
): { col: number; nodes: number; dedup: number; ms: number } {
  setDiag(true);
  resetDiag();
  const nodes0 = DIAG.threat.nodes;
  const dedup0 = DIAG.threat.dedup;
  const started = performance.now();
  const col =
    kind === 'vcf' ? vcfSearch(pos, player, limits) : vctSearch(pos, player, limits);
  const ms = performance.now() - started;
  const nodes = DIAG.threat.nodes - nodes0;
  const dedup = DIAG.threat.dedup - dedup0;
  setDiag(false);
  return { col, nodes, dedup, ms };
}

// ---- 1. 筛局面：无表版本用掉 ≥200 节点的才算「链够深」 ----
const picked: Array<{ grid: Grid; player: 1 | 2; stones: number }> = [];
let scanned = 0;
for (let i = 0; picked.length < 60 && i < poolSize; i += 1) {
  const stones = 8 + ((i * 7) % (plies * 2));
  const grid = randomPosition(stones);
  if (!grid) continue;
  const pos = positionFromNested(grid, size, win);
  const player: 1 | 2 = pos.stones % 2 === 0 ? 1 : 2;
  scanned += 1;
  const result = run('vcf', pos, player, {
    deadline: performance.now() + 3_000,
    nodeLimit: 400_000,
    maxPlies: plies,
    width: 12,
    tableBits: 0,
  });
  if (result.nodes >= 200) picked.push({ grid, player, stones });
}

console.log(
  `\n${size}³：扫描 ${scanned} 个局面，挑出 ${picked.length} 个「VCF 搜索 ≥200 节点」的局面` +
    `（${plies} 层 / 宽 12 / 无表上限 40 万节点）`,
);

if (picked.length === 0) {
  console.log('这一档没有抽到深链局面，把样本数或层数调大再试。');
  process.exit(0);
}

// ---- 2. 同一批局面上比较有表 / 无表 ----
const rows: Array<Record<string, string | number>> = [];
for (const kind of ['vcf', 'vct'] as const) {
  for (const tableBits of [0, 16]) {
    let nodes = 0;
    let dedup = 0;
    let ms = 0;
    let hits = 0;
    for (const sample of picked) {
      const pos = positionFromNested(sample.grid, size, win);
      const result = run(kind, pos, sample.player, {
        deadline: performance.now() + 3_000,
        nodeLimit: 400_000,
        maxPlies: plies,
        width: 12,
        tableBits,
      });
      nodes += result.nodes;
      dedup += result.dedup;
      ms += result.ms;
      if (result.col >= 0) hits += 1;
    }
    rows.push({
      '搜索': kind.toUpperCase(),
      '置换表': tableBits > 0 ? `2^${tableBits}` : '无',
      '节点合计': nodes,
      '平均节点': Math.round(nodes / picked.length),
      '命中/去重': `${((100 * dedup) / Math.max(1, nodes)).toFixed(1)}%`,
      '总耗时': `${ms.toFixed(0)}ms`,
      '命中局面': `${hits}/${picked.length}`,
    });
  }
}

console.table(rows);
