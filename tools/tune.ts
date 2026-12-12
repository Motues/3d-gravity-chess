/**
 * 自对弈调参（爬山 + 对数正态扰动）。
 *
 *   pnpm tune:ai [轮数] [每轮局数] [毫秒预算]
 *
 * 评估参数（src/engine/params.ts）是两个对局方共用的全局配置，所以不能靠
 * 「自己跟自己下」来比较。这里让「候选参数」对阵「当前最佳参数」，
 * 固定同一组开局、交换先后手，胜率明显更高才接受改参数。
 */

import { checkWin, createGrid, dropZ, type Grid } from '../src/game';
import {
  DEFAULT_EVAL,
  positionFromNested,
  searchRoot,
  winLength,
  type EvalParams,
} from '../src/engine';

type Side = 1 | 2;

interface Lane {
  size: number;
  budgetMs: number;
  maxDepth: number;
  width: number;
}

const LANE: Lane = { size: 5, budgetMs: 110, maxDepth: 5, width: 12 };

const OPENINGS: Array<Array<[number, number]>> = [];

function buildOpenings(count: number): void {
  OPENINGS.length = 0;
  for (let seed = 0; seed < count; seed += 1) {
    const grid = createGrid(LANE.size);
    const moves: Array<[number, number]> = [];
    let player: Side = 1;
    const plies = 2 + (seed % 3);
    for (let i = 0; i < plies; i += 1) {
      const legal: Array<[number, number]> = [];
      for (let x = 0; x < LANE.size; x += 1) {
        for (let y = 0; y < LANE.size; y += 1) {
          if (dropZ(grid, x, y) >= 0) legal.push([x, y]);
        }
      }
      const [x, y] = legal[(seed * 7 + i * 13) % legal.length];
      const z = dropZ(grid, x, y);
      grid[x][y][z] = player;
      if (checkWin(grid, x, y, z, player)) break;
      moves.push([x, y]);
      player = player === 1 ? 2 : 1;
    }
    OPENINGS.push(moves);
  }
}

function pickMove(
  grid: Grid,
  player: Side,
  params: EvalParams,
): [number, number] | null {
  const pos = positionFromNested(grid as number[][][], LANE.size, winLength(LANE.size), params);
  if (pos.stones >= LANE.size ** 3) return null;
  const result = searchRoot(pos, player, {
    deadline: performance.now() + LANE.budgetMs,
    budgetMs: LANE.budgetMs,
    nodeLimit: 400_000,
    maxDepth: LANE.maxDepth,
    width: LANE.width,
    jitter: 0,
    randomRate: 0,
  });
  if (result.col < 0) return null;
  return [result.col % LANE.size, (result.col / LANE.size) | 0];
}

function playGame(
  paramsA: EvalParams,
  paramsB: EvalParams,
  opening: Array<[number, number]>,
  swap: boolean,
): Side | 'draw' {
  const size = LANE.size;
  const grid = createGrid(size);
  let player: Side = 1;

  for (const [x, y] of opening) {
    const z = dropZ(grid, x, y);
    if (z < 0) break;
    grid[x][y][z] = player;
    if (checkWin(grid, x, y, z, player)) return player;
    player = player === 1 ? 2 : 1;
  }

  let plies = opening.length;
  while (plies < size ** 3) {
    const params = (player === 1) !== swap ? paramsA : paramsB;
    const move = pickMove(grid, player, params);
    if (!move) return 'draw';
    const z = dropZ(grid, move[0], move[1]);
    if (z < 0) return 'draw';
    grid[move[0]][move[1]][z] = player;
    plies += 1;
    if (checkWin(grid, move[0], move[1], z, player)) return player;
    player = player === 1 ? 2 : 1;
  }
  return 'draw';
}

/** 候选参数对参考参数的胜率（每个开局两侧各下一局，抵消先手优势）。 */
function score(candidate: EvalParams, reference: EvalParams, games: number): number {
  let wins = 0;
  let losses = 0;
  for (let i = 0; i < games; i += 1) {
    // 关键：同一个开局连下两局、交换先后手，避免开局本身带先手偏差。
    const opening = OPENINGS[(i >> 1) % OPENINGS.length];
    const swap = (i & 1) === 1;
    const winner = playGame(candidate, reference, opening, swap);
    if (winner === 'draw') continue;
    const candidateSide: Side = swap ? 2 : 1;
    if (winner === candidateSide) wins += 1;
    else losses += 1;
  }
  const total = wins + losses;
  return total === 0 ? 0.5 : wins / total;
}

const NUMERIC_KEYS: Array<keyof EvalParams> = [
  'scale2',
  'scale3',
  'scale4',
  'scale5',
  'openBonus',
  'nearWin',
  'staticScale',
  'winMove',
  'doubleSetup',
  'setupMove',
];

const LIMITS: Record<string, [number, number]> = {
  scale2: [0.2, 5],
  scale3: [0.2, 5],
  scale4: [0.2, 5],
  scale5: [0.2, 5],
  openBonus: [1, 3],
  nearWin: [0, 200_000],
  staticScale: [0, 8],
  winMove: [0, 300_000],
  doubleSetup: [0, 400_000],
  setupMove: [0, 60_000],
};

function perturb(base: EvalParams, sigma: number): EvalParams {
  const next = { ...base };
  for (const key of NUMERIC_KEYS) {
    const factor = Math.exp((Math.random() * 2 - 1) * sigma);
    const [min, max] = LIMITS[key as string];
    next[key] = Math.min(max, Math.max(min, base[key] * factor));
  }
  return next;
}

const rounds = Number(process.argv[2] || 6);
const games = Number(process.argv[3] || 20);
const budget = Number(process.argv[4] || 0);
const sizeArg = Number(process.argv[5] || 0);

if (budget > 0) LANE.budgetMs = budget;
if (sizeArg === 5 || sizeArg === 6) LANE.size = sizeArg;
buildOpenings(12);

let best: EvalParams = { ...DEFAULT_EVAL };
console.log('起点参数', best);
console.log(
  `赛道 ${LANE.size}^3 / ${LANE.budgetMs}ms / depth<=${LANE.maxDepth} / width ${LANE.width}，每轮 ${games} 局，共 ${rounds} 轮\n`,
);

for (let round = 1; round <= rounds; round += 1) {
  const candidate = perturb(best, 0.3);
  const started = performance.now();
  const rate = score(candidate, best, games);
  const seconds = ((performance.now() - started) / 1000).toFixed(0);
  const accepted = rate > 0.56;
  console.log(
    `第 ${round} 轮：候选胜率 ${(rate * 100).toFixed(0)}%（${seconds}s）${accepted ? ' → 接受' : ''}`,
  );
  if (accepted) best = candidate;
}

console.log('\n最佳参数：');
for (const key of NUMERIC_KEYS) {
  const value = best[key];
  console.log(`  ${key}: ${Number.isInteger(value) ? value : value.toFixed(3)}`);
}

const finalRate = score(best, { ...DEFAULT_EVAL }, games * 2);
console.log(
  `\n复核：最佳参数对默认参数胜率 ${(finalRate * 100).toFixed(0)}%（${games * 2} 局，预算 ${LANE.budgetMs}ms）`,
);
