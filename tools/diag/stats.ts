/**
 * 诊断 2：置换表命中 / 替换 / 强制链去重 / 静态搜索占比。
 *
 *   pnpm diag:stats                        # 5³，生产配置（2500ms / 14 层 / 宽 99）
 *   pnpm diag:stats 2500 6 5 --json=temp/diag/stats.json
 *   pnpm diag:stats 3600 4 6               # 6³（3600ms / 16 层）
 *
 * 只加载**一份**引擎（方案 §8.6：同进程两份副本会让第二份慢 25%），
 * 计数由 `src/engine/diag.ts` 提供，不再复制源码打补丁。
 *
 * 输出三块：
 *  1. 每组局面的深度 / 节点 / nps / 静态搜索占比 / aspiration 重搜次数；
 *  2. 置换表 probe / 命中 / 槽位是别键 / lock 冲突 / 深度不足 / 覆盖写入；
 *  3. 强制链（VCF、VCT）的耗时、命中、节点、重复访问率。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { checkWin, createGrid, dropZ, type Grid, type Player } from '../../src/game';
import { profileFor } from '../../src/engine/index';
import { DIAG, resetDiag, setDiag } from '../../src/engine/diag';
import { positionFromNested } from '../../src/engine/position';
import { searchRoot } from '../../src/engine/search';
import { vcfSearch, vctSearch } from '../../src/engine/threat';
import { winLength } from '../../src/engine/geometry';

function numberArg(index: number, fallback: number): number {
  const text = process.argv[index];
  if (!text || text.startsWith('--')) return fallback;
  const value = Number(text);
  return Number.isFinite(value) ? value : fallback;
}

function stringArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  return undefined;
}

const budget = numberArg(2, 2500);
const samples = numberArg(3, 6);
const size = numberArg(4, 5);
const jsonPath = stringArg('json');

const win = winLength(size);
const profile = profileFor(size, 'hard');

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

const random = rand(size === 5 ? 424242 : 777001);

/** 自对弈到第 12–35 手，取一个真实局面（不是随机撒点：随机局面没有威胁结构）。 */
function collectPositions(count: number): Grid[] {
  const out: Grid[] = [];
  let guard = 0;
  while (out.length < count && guard < count * 40) {
    guard += 1;
    const grid = createGrid(size);
    let player: Player = 1;
    let plies = 0;
    const target = 10 + Math.floor(random() * (size === 5 ? 22 : 30));
    while (plies < size ** 3) {
      if (plies >= target && random() < 0.5) {
        out.push(grid.map((plane) => plane.map((column) => column.slice())));
        break;
      }
      const pos = positionFromNested(grid, size, win);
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
      const z = dropZ(grid, x, y);
      if (z < 0) break;
      grid[x][y][z] = player;
      if (checkWin(grid, x, y, z, player)) break;
      plies += 1;
      player = player === 1 ? 2 : 1;
    }
  }
  return out;
}

function pct(a: number, b: number): string {
  return `${((100 * a) / Math.max(1, b)).toFixed(1)}%`;
}

const grids = collectPositions(samples);
const before = { ...DIAG };
void before;
setDiag(true);
resetDiag();

const rows: Array<Record<string, number>> = [];
let totalNodes = 0;
let totalMs = 0;
let totalDepth = 0;
let played = 0;
let quiesce = 0;

for (const grid of grids) {
  const pos = positionFromNested(grid, size, win);
  const player: Player = pos.stones % 2 === 0 ? 1 : 2;
  resetDiag();
  const started = performance.now();
  const result = searchRoot(pos, player, {
    deadline: started + budget,
    budgetMs: budget,
    nodeLimit: profile.nodeLimit,
    maxDepth: profile.maxDepth,
    width: profile.width,
    jitter: 0,
    randomRate: 0,
    minIterFraction: profile.minIterFraction,
  });
  const ms = performance.now() - started;
  const q = DIAG.search.quiesce;
  const asp = DIAG.search.aspRetry;
  played += 1;
  totalNodes += result.nodes;
  totalMs += ms;
  totalDepth += result.depth;
  quiesce += q;
  const tt = DIAG.tt;
  rows.push({
    depth: result.depth,
    nodes: result.nodes,
    ms: Math.round(ms),
    nps: Math.round(result.nodes / (ms / 1000)),
    quiescePct: Number(((100 * q) / Math.max(1, result.nodes)).toFixed(1)),
    probe: tt.probe,
    hitPct: Number(((100 * tt.hit) / Math.max(1, tt.probe)).toFixed(1)),
    missKeyPct: Number(((100 * tt.missKey) / Math.max(1, tt.probe)).toFixed(1)),
    missLockPct: Number(((100 * tt.missLock) / Math.max(1, tt.probe)).toFixed(2)),
    missEmptyPct: Number(((100 * tt.missEmpty) / Math.max(1, tt.probe)).toFixed(1)),
    shallowPct: Number(((100 * tt.shallow) / Math.max(1, tt.probe)).toFixed(1)),
    replacePct: Number(((100 * tt.replace) / Math.max(1, tt.store)).toFixed(1)),
    aspRetry: asp,
    forcedExt: DIAG.search.forcedExt,
    lmr: DIAG.search.lmr,
  });
}

console.log(`\n=== ${size}³ / ${budget}ms / ${played} 个真实局面（自对弈第 10–35 手）===`);
console.table(rows);

const ttSum = rows.reduce(
  (acc, row) => {
    const probe = row.probe;
    acc.probe += probe;
    acc.hit += (row.hitPct * probe) / 100;
    acc.missKey += (row.missKeyPct * probe) / 100;
    acc.missLock += (row.missLockPct * probe) / 100;
    acc.missEmpty += (row.missEmptyPct * probe) / 100;
    acc.shallow += (row.shallowPct * probe) / 100;
    return acc;
  },
  { probe: 0, hit: 0, missKey: 0, missLock: 0, missEmpty: 0, shallow: 0 },
);

console.log(
  `平均 ${(totalDepth / Math.max(1, played)).toFixed(2)} 层，` +
    `${(totalNodes / Math.max(1, totalMs / 1000) / 1000).toFixed(0)}k nps（计数开启口径），` +
    `静态搜索占 ${pct(quiesce, totalNodes)}`,
);
console.log(
  `置换表：probe ${ttSum.probe} / 命中 ${pct(ttSum.hit, ttSum.probe)} / ` +
    `槽位是别键 ${pct(ttSum.missKey, ttSum.probe)} / lock 冲突 ${pct(ttSum.missLock, ttSum.probe)} / ` +
    `空槽或老化 ${pct(ttSum.missEmpty, ttSum.probe)} / 深度不足 ${pct(ttSum.shallow, ttSum.probe)} / ` +
    `覆盖写入 ${pct(rows.reduce((a, r) => a + (r.replacePct * r.probe) / 100, 0), rows.reduce((a, r) => a + r.probe, 0))}`,
);

// ---- 强制链 ----
setDiag(true);
resetDiag();
console.log(`\n=== 强制链（VCF ${profile.vcf ? '开' : '关'} / VCT 生产档）===`);
let vcfCount = 0;
let vctCount = 0;
let vcfHit = 0;
let vctHit = 0;
const vcfTimes: number[] = [];
const vctTimes: number[] = [];
const chainRows: Array<Record<string, number>> = [];
for (const grid of grids) {
  const pos = positionFromNested(grid, size, win);
  const player: Player = pos.stones % 2 === 0 ? 1 : 2;
  if (pos.winMoves(1) > 0 || pos.winMoves(2) > 0) continue;

  const n0 = DIAG.threat.nodes;
  const d0 = DIAG.threat.dedup;
  const s = performance.now();
  const col1 = vcfSearch(pos, player, {
    deadline: s + 400,
    nodeLimit: Math.floor(profile.nodeLimit * 0.25),
    maxPlies: win >= 5 ? 16 : 20,
    width: 12,
  });
  const vcfMs = performance.now() - s;
  const vcfNodes = DIAG.threat.nodes - n0;
  const vcfDedup = DIAG.threat.dedup - d0;
  vcfTimes.push(vcfMs);
  vcfCount += 1;
  if (col1 >= 0) vcfHit += 1;

  const n1 = DIAG.threat.nodes;
  const d1 = DIAG.threat.dedup;
  const hot = new Int32Array(pos.columnCount);
  const s2 = performance.now();
  const col2 = vctSearch(pos, player, {
    deadline: s2 + 900,
    nodeLimit: Math.floor(profile.nodeLimit * 0.5),
    maxPlies: win >= 5 ? 24 : 28,
    width: 14,
    hot,
  });
  const vctMs = performance.now() - s2;
  const vctNodes = DIAG.threat.nodes - n1;
  const vctDedup = DIAG.threat.dedup - d1;
  vctTimes.push(vctMs);
  vctCount += 1;
  if (col2 >= 0) vctHit += 1;

  chainRows.push({
    stones: pos.stones,
    vcfMs: Number(vcfMs.toFixed(1)),
    vcfNodes,
    vcfDupPct: Number(((100 * vcfDedup) / Math.max(1, vcfNodes)).toFixed(1)),
    vcfHit: col1 >= 0 ? 1 : 0,
    vctMs: Number(vctMs.toFixed(1)),
    vctNodes,
    vctDupPct: Number(((100 * vctDedup) / Math.max(1, vctNodes)).toFixed(1)),
    vctHit: col2 >= 0 ? 1 : 0,
    hotCols: Array.from(hot).filter((v) => v > 0).length,
  });
}
console.table(chainRows);

const stat = (values: number[]): string => {
  if (!values.length) return 'n/a';
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return `p50 ${at(0.5).toFixed(1)}ms / p90 ${at(0.9).toFixed(1)}ms / max ${sorted[sorted.length - 1].toFixed(1)}ms`;
};
console.log(
  `VCF：${vcfCount} 局面 命中 ${vcfHit}（${pct(vcfHit, vcfCount)}）  ${stat(vcfTimes)}  ` +
    `节点合计 ${chainRows.reduce((a, r) => a + r.vcfNodes, 0)}  ` +
    `重复访问 ${pct(chainRows.reduce((a, r) => a + (r.vcfDupPct * r.vcfNodes) / 100, 0), chainRows.reduce((a, r) => a + r.vcfNodes, 0))}`,
);
console.log(
  `VCT：${vctCount} 局面 命中 ${vctHit}（${pct(vctHit, vctCount)}）  ${stat(vctTimes)}  ` +
    `节点合计 ${chainRows.reduce((a, r) => a + r.vctNodes, 0)}  ` +
    `重复访问 ${pct(chainRows.reduce((a, r) => a + (r.vctDupPct * r.vctNodes) / 100, 0), chainRows.reduce((a, r) => a + r.vctNodes, 0))}`,
);
setDiag(false);

if (jsonPath) {
  const abs = path.resolve(jsonPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(
    abs,
    `${JSON.stringify(
      {
        config: { size, win, budgetMs: budget, samples: played },
        search: {
          avgDepth: Number((totalDepth / Math.max(1, played)).toFixed(2)),
          avgNodes: Math.round(totalNodes / Math.max(1, played)),
          nps: Math.round(totalNodes / Math.max(1e-9, totalMs / 1000)),
          quiesceShare: Number((quiesce / Math.max(1, totalNodes)).toFixed(4)),
          rows,
        },
        tt: ttSum,
        chain: {
          vcf: {
            positions: vcfCount,
            hits: vcfHit,
            nodes: chainRows.reduce((a, r) => a + r.vcfNodes, 0),
            dup: Number(
              (
                chainRows.reduce((a, r) => a + (r.vcfDupPct * r.vcfNodes) / 100, 0) /
                Math.max(1, chainRows.reduce((a, r) => a + r.vcfNodes, 0))
              ).toFixed(4),
            ),
            ms: vcfTimes.reduce((a, b) => a + b, 0),
          },
          vct: {
            positions: vctCount,
            hits: vctHit,
            nodes: chainRows.reduce((a, r) => a + r.vctNodes, 0),
            dup: Number(
              (
                chainRows.reduce((a, r) => a + (r.vctDupPct * r.vctNodes) / 100, 0) /
                Math.max(1, chainRows.reduce((a, r) => a + r.vctNodes, 0))
              ).toFixed(4),
            ),
            ms: vctTimes.reduce((a, b) => a + b, 0),
          },
          rows: chainRows,
        },
      },
      null,
      2,
    )}\n`,
  );
  console.log(`结果已写入 ${path.relative(process.cwd(), abs)}`);
}
