/**
 * 并行对局工装的对局进程（由 tools/arena.ts 启动，不单独使用）。
 *
 * 从 stdin 逐行读任务（一行一个 JSON），跑完一局向 stdout 写一行 JSON。
 * 每个进程只处理分给自己的局，所以不需要锁，也不受另外几个进程影响。
 */

import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { checkWin, createGrid, dropZ, WIN_DIRECTIONS, type Grid, type Player } from '../src/game';

type EngineSpec = { kind: 'engine'; dir: string } | { kind: 'sin'; file: string };

/** searchRoot 的可覆盖选项（成对 A/B 消融用）。 */
interface SideOptions {
  /** 该边的每步时间预算（毫秒）；不填用 job.budgetMs。 */
  budgetMs?: number;
  maxDepth?: number;
  width?: number;
  nodeLimit?: number;
  minIterFraction?: number;
  lmrBackReduction?: number;
  lmrFirst?: number;
  opponentVcf?: boolean;
  /** engine 模式下是否跳过开局库。 */
  skipBook?: boolean;
  /** engine 模式下 VCT 开关（false = 只跑 VCF）。 */
  vct?: boolean;
  /** 根节点 aspiration 半宽，0 = 关闭。 */
  aspirationWindow?: number;
  /** 置换表跨手复用代数，0 = 每次清空。 */
  reuseTableAge?: number;
  /** 置换表桶宽：1 = 单槽，2 = 2 路桶。 */
  ttLanes?: number;
  /** 全局延伸上限，0 = 不限。 */
  forcedExtLimit?: number;
}

type EvalPatch = Record<string, number>;

interface Job {
  id: number;
  size: number;
  budgetMs: number;
  /** > 0 时改用固定节点预算（结果可复现，用于校验工装本身）。 */
  nodes: number;
  mode: 'search' | 'engine';
  difficulty: string;
  opening: number[];
  seed: number;
  /** true = A 执先手。 */
  aFirst: boolean;
  a: EngineSpec;
  b: EngineSpec;
  aOpts: SideOptions;
  bOpts: SideOptions;
  aEval?: EvalPatch;
  bEval?: EvalPatch;
  /** 回传完整着法序列（重复局分析用）。 */
  record?: boolean;
  /** sin 适配器的节点上限（0 = 用 sin 自己的默认值），避免节点上限先于时间预算生效。 */
  sinLimit?: number;
}

interface Result {
  id: number;
  winner: 'A' | 'B' | 'draw';
  plies: number;
  ms: number;
  /** 只有 `--record` 时才回传（用来做「重复局」分析）。 */
  moves?: number[];
  error?: string;
}

const requireFromRoot = createRequire(path.join(process.cwd(), 'package.json'));
const engineCache = new Map<string, any>();
const sinCache = new Map<string, (...args: any[]) => [number, number]>();

function loadEngine(dir: string): any {
  const file = path.resolve(dir, 'index.ts');
  let engine = engineCache.get(file);
  if (!engine) {
    engine = requireFromRoot(file);
    engineCache.set(file, engine);
  }
  return engine;
}

/**
 * 载入 sin 系 AI，兼容两种形态：
 *   - UMD 模块（sin-ai-v2 起）：`module.exports = { searchMove, DIRS, ... }`，直接 require；
 *   - 早期脚本（sin-ai.js）：顶层只定义全局函数，用 Function 包一层取出 searchMove。
 */
function loadSin(file: string): (...args: any[]) => [number, number] {
  const abs = path.resolve(file);
  let fn = sinCache.get(abs);
  if (!fn) {
    let loaded: any;
    try {
      loaded = requireFromRoot(abs);
    } catch {
      loaded = undefined;
    }
    const fromModule = loaded && typeof loaded.searchMove === 'function' ? loaded.searchMove : undefined;
    if (fromModule) {
      fn = fromModule.bind(loaded);
    } else {
      const source = fs.readFileSync(abs, 'utf8');
      fn = new Function(`${source}\nreturn searchMove;`)();
      if (typeof fn !== 'function') throw new Error(`${abs} 里没有 searchMove 函数`);
    }
    sinCache.set(abs, fn as (...args: any[]) => [number, number]);
  }
  return fn as (...args: any[]) => [number, number];
}

function pickBySin(
  spec: { file: string },
  grid: Grid,
  size: number,
  player: number,
  budgetMs: number,
  sinLimit = 0,
): [number, number] | null {
  if (size !== 5) throw new Error('sin-ai.js 只支持 5³ / 四连');
  const searchMove = loadSin(spec.file);
  // sin 的棋盘是 board[x][y] = 从下往上的棋子数组。
  const board = grid.map((plane) => plane.map((column) => column.filter((value) => value !== 0)));
  // 节点上限必须足够宽，否则「同时间预算」会被节点上限提前截断（v2 单核约 100 万节点/秒）。
  const limit = sinLimit > 0 ? sinLimit : 1_500_000;
  const move = searchMove(board, player, WIN_DIRECTIONS, budgetMs, limit);
  if (!Array.isArray(move) || move.length !== 2) throw new Error('sin-ai.js 返回了非法着法');
  if (dropZ(grid, move[0], move[1]) < 0) throw new Error(`sin-ai.js 返回了非法落点 ${move[0]},${move[1]}`);
  return [move[0], move[1]];
}

function pickByEngine(
  spec: { dir: string },
  opts: SideOptions,
  evalPatch: EvalPatch | undefined,
  job: Job,
  grid: Grid,
  player: Player,
): [number, number] | null {
  const engine = loadEngine(spec.dir);
  const size = job.size;
  const params = engine.withParams(evalPatch ?? {});
  const pos = engine.positionFromNested(grid, size, engine.winLength(size), params);
  if (pos.stones >= size ** 3) return null;

  if (job.mode === 'engine') {
    const budgetMs = opts.budgetMs ?? job.budgetMs;
    const move = engine.computeMove({
      board: grid,
      size,
      player,
      difficulty: job.difficulty,
      budgetMs,
      skipBook: opts.skipBook === true,
      evalParams: params,
      opponentVcf: opts.opponentVcf,
      vct: opts.vct,
      aspirationWindow: opts.aspirationWindow,
      reuseTableAge: opts.reuseTableAge,
      ttLanes: opts.ttLanes,
      forcedExtLimit: opts.forcedExtLimit,
      random: mulberry32(job.seed + player),
    });
    if (!move) return null;
    if (dropZ(grid, move.x, move.y) < 0) throw new Error(`引擎返回了非法落点 ${move.x},${move.y}`);
    return [move.x, move.y];
  }

  const fixedNodes = job.nodes > 0;
  const budgetMs = opts.budgetMs ?? job.budgetMs;
  const result = engine.searchRoot(pos, player, {
    deadline: performance.now() + (fixedNodes ? 600_000 : budgetMs),
    budgetMs: fixedNodes ? 600_000 : budgetMs,
    nodeLimit: fixedNodes ? job.nodes : (opts.nodeLimit ?? 20_000_000),
    maxDepth: opts.maxDepth ?? 40,
    width: opts.width ?? 99,
    jitter: 0,
    randomRate: 0,
    minIterFraction: opts.minIterFraction,
    lmrBackReduction: opts.lmrBackReduction,
    lmrFirst: opts.lmrFirst,
    opponentVcf: opts.opponentVcf,
    aspirationWindow: opts.aspirationWindow,
    reuseTableAge: opts.reuseTableAge,
    ttLanes: opts.ttLanes,
    forcedExtLimit: opts.forcedExtLimit,
  });
  if (result.col < 0) return null;
  if (pos.heights[result.col] >= size) throw new Error(`引擎返回了已满的列 ${result.col}`);
  return [result.col % size, (result.col / size) | 0];
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function playGame(job: Job): { winner: 'A' | 'B' | 'draw'; plies: number; moves: number[] } {
  const size = job.size;
  const grid = createGrid(size);
  let player: Player = 1;
  let plies = 0;
  const moves: number[] = [];

  for (const col of job.opening) {
    const x = col % size;
    const y = (col / size) | 0;
    const z = dropZ(grid, x, y);
    if (z < 0) throw new Error(`开局落点非法 ${x},${y}`);
    grid[x][y][z] = player;
    if (checkWin(grid, x, y, z, player)) throw new Error('随机开局本身已经分出胜负');
    moves.push(col);
    player = player === 1 ? 2 : 1;
    plies += 1;
  }

  while (plies < size ** 3) {
    const aTurn = (player === 1) === job.aFirst;
    const spec = aTurn ? job.a : job.b;
    const opts = aTurn ? job.aOpts : job.bOpts;
    const evalPatch = aTurn ? job.aEval : job.bEval;
    const move =
      spec.kind === 'sin'
        ? pickBySin(spec, grid, size, player, job.budgetMs, job.sinLimit)
        : pickByEngine(spec, opts, evalPatch, job, grid, player);
    if (!move) return { winner: 'draw', plies, moves };

    const [x, y] = move;
    const z = dropZ(grid, x, y);
    if (z < 0) throw new Error(`落点非法 ${x},${y}`);
    grid[x][y][z] = player;
    plies += 1;
    moves.push(x + y * size);
    if (checkWin(grid, x, y, z, player)) return { winner: aTurn ? 'A' : 'B', plies, moves };
    player = player === 1 ? 2 : 1;
  }

  return { winner: 'draw', plies, moves };
}

function handleLine(line: string): void {
  if (!line.trim()) return;
  let job: Job | null = null;
  try {
    job = JSON.parse(line) as Job;
    const started = performance.now();
    const { winner, plies, moves } = playGame(job);
    const result: Result = { id: job.id, winner, plies, ms: Math.round(performance.now() - started) };
    if (job.record) result.moves = moves;
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const message = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
    process.stdout.write(`${JSON.stringify({ id: job?.id ?? -1, error: message })}\n`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', handleLine);
