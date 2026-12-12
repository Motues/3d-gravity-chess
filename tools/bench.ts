/**
 * AI 棋力基准（不参与默认测试，手动跑）。
 *
 *   pnpm bench:ai stats                      # 几何规模 + 每步耗时/深度
 *   pnpm bench:ai match hard medium 20 5     # 自对弈，交替先手
 *   pnpm bench:ai match hard medium 20 6 --budget=800
 *
 * 对局用 src/game.ts 的权威规则判定胜负，避免基准和产品各写一套。
 */

import { checkWin, createGrid, dropZ, type Grid } from '../src/game';
import { PROFILES, winLength, type DifficultyProfile } from '../src/engine';
import { positionFromNested } from '../src/engine/position';
import { searchRoot } from '../src/engine/search';

type Side = 1 | 2;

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
    const [x, y] = moves[(Math.random() * moves.length) | 0];
    const z = dropZ(grid, x, y);
    grid[x][y][z] = player;
    if (checkWin(grid, x, y, z, player)) return null;
    player = player === 1 ? 2 : 1;
  }
  return grid;
}

function profileOf(text: string): DifficultyProfile {
  const named = PROFILES[text];
  if (named) return named;
  return { ...PROFILES.medium, ...(JSON.parse(text) as Partial<DifficultyProfile>) };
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
  });
  if (result.col < 0) return null;
  return [result.col % size, (result.col / size) | 0];
}

function cmdStats(samples = 12): void {
  for (const size of [5, 6]) {
    const win = winLength(size);
    const rows: Array<Record<string, number | string>> = [];
    let ms = 0;
    let nodes = 0;
    let depth = 0;
    let count = 0;

    for (let i = 0; i < samples; i += 1) {
      const grid = randomPosition(size, 8 + ((i * 5) % (size * size * 2)));
      if (!grid) { i -= 1; continue; }
      const pos = positionFromNested(grid, size, win);
      const profile = PROFILES.hard;
      const started = performance.now();
      const result = searchRoot(pos, 2, {
        deadline: started + profile.budgetMs,
        budgetMs: profile.budgetMs,
        nodeLimit: profile.nodeLimit,
        maxDepth: profile.maxDepth,
        width: profile.width,
        jitter: 0,
        randomRate: 0,
      });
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

    console.log(`\n== ${size}^3 (win=${win}) hard / ${PROFILES.hard.budgetMs}ms ==`);
    console.table(rows);
    console.log(
      `avg ms ${(ms / count).toFixed(0)}  avg depth ${(depth / count).toFixed(2)}  ` +
        `avg nodes ${(nodes / count).toFixed(0)}  nps ${Math.round(nodes / (ms / 1000))}`,
    );
  }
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
    const [x, y] = moves[(Math.random() * moves.length) | 0];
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

  const baseA = profileOf(aText);
  const baseB = profileOf(bText);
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

const [command, ...rest] = process.argv.slice(2);
if (command === 'stats') cmdStats(rest[0] ? Number(rest[0]) : 12);
else if (command === 'match') cmdMatch(rest);
else console.log('usage: stats [n] | match <a> <b> <games> <size> [--budget=ms]');
