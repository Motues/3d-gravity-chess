/**
 * AI 棋力基准（不参与默认测试，手动跑）。
 *
 *   pnpm bench:ai stats                      # 几何规模 + 每步耗时/深度
 *   pnpm bench:ai nps [samples] [nodes]      # 每节点成本（安静局面、同节点预算）
 *   pnpm bench:ai match hard medium 20 5     # 自对弈，交替先手
 *   pnpm bench:ai match hard medium 20 6 --budget=800
 *
 * 对局用 src/game.ts 的权威规则判定胜负，避免基准和产品各写一套。
 */

import { checkWin, createGrid, dropZ, type Grid } from '../src/game';
import { computeMove, PROFILES, profileFor, WIN_SCORE, winLength, type DifficultyProfile } from '../src/engine';
import { positionFromNested } from '../src/engine/position';
import { findDoubleThreat, searchRoot } from '../src/engine/search';
import { vcfSearch } from '../src/engine/threat';

type Side = 1 | 2;

/**
 * 可复现的随机源（mulberry32）。
 *
 * 基准必须能重跑出同一批局面，否则「改完快了多少」全是抽样噪声。
 */
let randomSeed = 0x9e3779b9;
const rand = (): number => {
  randomSeed = (randomSeed + 0x6d2b79f5) >>> 0;
  let t = randomSeed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const randomLegal = (grid: Grid, size: number): Array<[number, number]> => {
  const moves: Array<[number, number]> = [];
  for (let x = 0; x < size; x += 1) {
    for (let y = 0; y < size; y += 1) {
      if (dropZ(grid, x, y) >= 0) moves.push([x, y]);
    }
  }
  return moves;
};

function randomPosition(size: number, plies: number): Grid | null {
  const grid = createGrid(size);
  let player: Side = 1;
  for (let i = 0; i < plies; i += 1) {
    const moves = randomLegal(grid, size);
    if (!moves.length) break;
    const [x, y] = moves[(rand() * moves.length) | 0];
    const z = dropZ(grid, x, y);
    grid[x][y][z] = player;
    if (checkWin(grid, x, y, z, player)) return null;
    player = player === 1 ? 2 : 1;
  }
  return grid;
}

function profileOf(text: string, size: number): DifficultyProfile {
  if (PROFILES[text]) return profileFor(size, text);
  return { ...profileFor(size, 'medium'), ...(JSON.parse(text) as Partial<DifficultyProfile>) };
}

function pickMove(grid: Grid, size: number, player: Side, profile: DifficultyProfile): [number, number] | null {
  const pos = positionFromNested(grid, size, winLength(size));
  if (pos.stones >= size ** 3) return null;

  const result = searchRoot(pos, player, {
    deadline: performance.now() + profile.budgetMs,
    budgetMs: profile.budgetMs,
    nodeLimit: profile.nodeLimit,
    maxDepth: profile.maxDepth,
    width: profile.width,
    jitter: profile.jitter,
    randomRate: profile.randomRate,
    minIterFraction: profile.minIterFraction,
  });
  if (result.col < 0) return null;
  return [result.col % size, (result.col / size) | 0];
}

function cmdStats(samples = 12, minIterOverride?: number): void {
  for (const size of [5, 6]) {
    const win = winLength(size);
    const rows: Array<Record<string, number | string>> = [];
    let ms = 0;
    let nodes = 0;
    let depth = 0;
    let count = 0;
    let tries = 0;

    const profile = profileFor(size, 'hard');
    const minIterFraction = minIterOverride ?? profile.minIterFraction;

    for (let i = 0; i < samples; i += 1) {
      const grid = randomPosition(size, 8 + ((i * 5) % (size * size * 2)));
      if (!grid) { i -= 1; continue; }
      const pos = positionFromNested(grid, size, win);
      const started = performance.now();
      const result = searchRoot(pos, 2, {
        deadline: started + profile.budgetMs,
        budgetMs: profile.budgetMs,
        nodeLimit: profile.nodeLimit,
        maxDepth: profile.maxDepth,
        width: profile.width,
        jitter: 0,
        randomRate: 0,
        minIterFraction,
      });
      // 根节点捷径（一步成线 / 必堵 / 一手双杀）与被证实的必胜局都会以极浅的
      // 名义深度返回，混进来会把「平均完成深度」拉成一个没有意义的数。
      if (result.depth <= 2 || Math.abs(result.score) >= WIN_SCORE - 1000) {
        i -= 1;
        tries += 1;
        if (tries > samples * 5) break;
        continue;
      }
      const elapsed = performance.now() - started;
      ms += elapsed;
      nodes += result.nodes;
      depth += result.depth;
      count += 1;
      rows.push({
        ms: Math.round(elapsed),
        depth: result.depth,
        nodes: result.nodes,
        nps: Math.round(result.nodes / (elapsed / 1000)),
      });
    }

    console.log(
      `\n== ${size}^3 (win=${win}) hard / ${profile.budgetMs}ms / depth<=${profile.maxDepth}` +
        `${minIterFraction !== undefined ? ` / minIter=${minIterFraction}` : ''} ==`,
    );
    console.table(rows);
    console.log(
      `avg ms ${(ms / count).toFixed(0)}  avg depth ${(depth / count).toFixed(2)}  ` +
        `avg nodes ${(nodes / count).toFixed(0)}  nps ${Math.round(nodes / (ms / 1000))}`,
    );
  }
}

/**
 * 每节点成本：固定节点预算，量「一秒能算多少节点」。
 *
 *   pnpm bench:ai nps [samples=8] [nodes=200000] [size]
 *
 * 必须只用**安静局面**（双方都没有一步成线点、也没有一手双杀、VCF 也找不到强制胜），
 * 否则搜索会在根节点走捷径、以毫秒级返回，测出来的 nps 全是噪声。
 */
function quietPosition(size: number, plies: number): { grid: Grid; player: Side } | null {
  const grid = randomPosition(size, plies);
  if (!grid) return null;
  const pos = positionFromNested(grid, size, winLength(size));
  if (pos.winMoves(1) > 0 || pos.winMoves(2) > 0) return null;
  if (findDoubleThreat(pos, 1) >= 0 || findDoubleThreat(pos, 2) >= 0) return null;
  for (const side of [1, 2] as const) {
    const found = vcfSearch(pos, side, {
      deadline: performance.now() + 40,
      nodeLimit: 4_000,
      maxPlies: 10,
      width: 8,
    });
    if (found >= 0) return null;
  }
  return { grid, player: pos.stones % 2 === 0 ? 1 : 2 };
}

function cmdNps(samplesArg?: string | number, nodesArg?: string | number, sizeArg?: string | number): void {
  const samples = Number(samplesArg) || 8;
  const nodeLimit = Number(nodesArg) || 200_000;
  const sizes = sizeArg ? [Number(sizeArg)] : [5, 6];

  for (const size of sizes) {
    const win = winLength(size);
    let nodes = 0;
    let elapsed = 0;
    let count = 0;
    let tries = 0;
    for (let i = 0; i < samples; i += 1) {
      const quiet = quietPosition(size, 8 + ((i * 7) % (size * size * 2)));
      if (!quiet) {
        i -= 1;
        tries += 1;
        if (tries > samples * 40) break;
        continue;
      }
      const pos = positionFromNested(quiet.grid, size, win);
      const started = performance.now();
      const result = searchRoot(pos, quiet.player, {
        deadline: started + 60_000,
        budgetMs: 60_000,
        nodeLimit,
        maxDepth: 40,
        width: 99,
        jitter: 0,
        randomRate: 0,
      });
      const ms = performance.now() - started;
      if (result.nodes < nodeLimit / 2) {
        i -= 1;
        tries += 1;
        if (tries > samples * 40) break;
        continue;
      }
      nodes += result.nodes;
      elapsed += ms;
      count += 1;
      process.stdout.write(`${Math.round(result.nodes / ms)}k `);
    }
    console.log(
      `\n${size}^3 (win=${win}) 安静局面 ${count} 个，每局面 ${nodeLimit} 节点：` +
        `${(nodes / (elapsed / 1000) / 1000).toFixed(0)}k nps，` +
        `每节点 ${((elapsed * 1000) / Math.max(1, nodes)).toFixed(2)} µs`,
    );
  }
}

/**
 * 单步总耗时检查：走完整 pipeline（VCF + 根节点反杀过滤 + 主搜索，跳过开局库），
 * 统计有多少手超过 `budgetMs × 1.05`。
 *
 *   pnpm bench:ai budget [samples=20] [size=5] [budgetMs=该尺寸困难档]
 *
 * 有超预算的手时退出码为 1，CI 里可以直接断言。
 */
function cmdBudget(samples = 20, sizeArg: string | number = 5, budgetArg: string | number = 0): void {
  const size = Number(sizeArg) || 5;
  const profile = profileFor(size, 'hard');
  const budget = Number(budgetArg) > 0 ? Number(budgetArg) : profile.budgetMs;
  const limit = budget * 1.05;
  let over = 0;
  let worst = 0;
  let total = 0;
  let count = 0;

  for (let i = 0; i < samples; i += 1) {
    const grid = randomPosition(size, 4 + ((i * 3) % (size * size)));
    if (!grid) { i -= 1; continue; }
    const board = grid.map((plane) => plane.map((column) => column.map((cell) => cell as number)));
    const started = performance.now();
    const move = computeMove({
      board,
      size,
      player: i % 2 === 0 ? 1 : 2,
      difficulty: 'hard',
      budgetMs: budget,
      skipBook: true,
    });
    const elapsed = performance.now() - started;
    if (!move) { i -= 1; continue; }
    total += elapsed;
    count += 1;
    if (elapsed > worst) worst = elapsed;
    if (elapsed > limit) over += 1;
    process.stdout.write(`${Math.round(elapsed)} `);
  }

  console.log(`\n\n${size}^3 hard budget=${budget}ms  上限 ${limit.toFixed(0)}ms`);
  console.log(
    `avg ${(total / Math.max(1, count)).toFixed(0)}ms  worst ${worst.toFixed(0)}ms  ` +
      `超预算 ${over}/${count} 手`,
  );
  process.exitCode = over > 0 ? 1 : 0;
}

interface GameResult {
  winner: Side | 'draw';
  plies: number;
}

function playGame(size: number, a: DifficultyProfile, b: DifficultyProfile, opening: number): GameResult {
  const grid = createGrid(size);
  let player: Side = 1;
  let plies = 0;

  for (let i = 0; i < opening; i += 1) {
    const moves = randomLegal(grid, size);
    if (!moves.length) break;
    const [x, y] = moves[(rand() * moves.length) | 0];
    const z = dropZ(grid, x, y);
    grid[x][y][z] = player;
    if (checkWin(grid, x, y, z, player)) return { winner: player, plies };
    player = player === 1 ? 2 : 1;
    plies += 1;
  }

  while (plies < size ** 3) {
    const profile = player === 1 ? a : b;
    const move = pickMove(grid, size, player, profile);
    if (!move) return { winner: 'draw', plies };
    const [x, y] = move;
    const z = dropZ(grid, x, y);
    if (z < 0) throw new Error(`非法落点 ${x},${y}`);
    grid[x][y][z] = player;
    plies += 1;
    if (checkWin(grid, x, y, z, player)) return { winner: player, plies };
    player = player === 1 ? 2 : 1;
  }
  return { winner: 'draw', plies };
}

function cmdMatch(args: string[]): void {
  const [aText, bText, gamesText, sizeText] = args;
  const opening = 2;
  const games = Number(gamesText || 20);
  const size = Number(sizeText || 5);
  const budgetArg = args.find((arg) => arg.startsWith('--budget='));
  const budget = budgetArg ? Number(budgetArg.split('=')[1]) : null;

  const baseA = profileOf(aText, size);
  const baseB = profileOf(bText, size);
  const a = budget ? { ...baseA, budgetMs: budget } : baseA;
  const b = budget ? { ...baseB, budgetMs: budget } : baseB;

  let aWins = 0;
  let bWins = 0;
  let draws = 0;
  const started = performance.now();

  for (let i = 0; i < games; i += 1) {
    const swap = i % 2 === 1;
    const result = swap
      ? playGame(size, b, a, opening)
      : playGame(size, a, b, opening);
    const winner =
      result.winner === 'draw' ? 'draw' : result.winner === 1 ? (swap ? 'B' : 'A') : swap ? 'A' : 'B';
    if (winner === 'A') aWins += 1;
    else if (winner === 'B') bWins += 1;
    else draws += 1;
    process.stdout.write(`#${i + 1} ${winner}(${result.plies}) `);
  }

  const seconds = (performance.now() - started) / 1000;
  const rate = aWins / games;
  // 95% 置信区间（正态近似），样本小的时候别过度解读。
  const half = 1.96 * Math.sqrt((rate * (1 - rate)) / games);
  console.log(`\n\n${size}^3  A=${aText}  B=${bText}${budget ? ` (budget ${budget}ms)` : ''}`);
  console.log(
    `A ${aWins} : ${bWins} B  draws ${draws}   ${seconds.toFixed(0)}s (${(seconds / games).toFixed(1)}s/局)`,
  );
  console.log(`A 胜率 ${(rate * 100).toFixed(0)}% ± ${(half * 100).toFixed(0)}%`);
}

/** 从参数里读 `--name=value`（只读数字）。 */
function flagNumber(args: string[], name: string): number | undefined {
  const prefix = `--${name}=`;
  const found = args.find((arg) => arg.startsWith(prefix));
  if (!found) return undefined;
  const value = Number(found.slice(prefix.length));
  return Number.isFinite(value) ? value : undefined;
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'stats') cmdStats(rest[0] ? Number(rest[0]) : 12, flagNumber(rest, 'min-iter'));
else if (command === 'match') cmdMatch(rest);
else if (command === 'nps') cmdNps(rest[0], rest[1], rest[2]);
else if (command === 'budget') cmdBudget(rest[0] ? Number(rest[0]) : 20, rest[1], rest[2]);
else
  console.log(
    'usage: stats [n] [--min-iter=f] | nps [samples] [nodes] [size] | ' +
      'match <a> <b> <games> <size> [--budget=ms] | budget [n] [size] [budgetMs]',
  );
