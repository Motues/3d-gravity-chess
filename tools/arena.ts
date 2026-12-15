/**
 * 并行对局基准（A/B）：同一批随机开局各下两局、交换先后手，按核数分片。
 *
 *   pnpm arena                                   # 当前引擎 vs HEAD，100 局 / 5³ / 400ms
 *   pnpm arena --a=src/engine --b=head --games=200
 *   pnpm arena --a=src/engine --b=temp/arena/before/src/engine --a-opt=lmrBackReduction:2
 *   pnpm arena --a=src/engine --b=sin --games=120          # 对 sin-ai.js（--sin-path 换成 v2 亦可）
 *   pnpm arena --a=src/engine --b=head --nodes=200000 --games=20   # 固定节点，可复现
 *
 * 为什么必须成对：5³ 先手胜率接近九成，不配对的话棋力差会被先手优势压成 50% 附近的噪声
 * 同一个开局连下两局，A/B 各执一次先手，再看分颜色胜率。
 *
 * 引擎目录约定：目录下必须有 index.ts，导出 positionFromNested / searchRoot / winLength /
 * withParams / computeMove（即 src/engine 的对外入口）。`head` 会自动把 HEAD 的 src/engine
 * 快照到 temp/arena/head；`sin` 走 sin 系 AI 的 searchMove 适配器（只支持 5³），
 * 同时兼容 UMD 模块（sin-ai-v2）与定义全局函数的老脚本（sin-ai.js）。
 */

import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { checkWin, createGrid, dropZ, type Player } from '../src/game';

type Spec = { kind: 'engine'; dir: string } | { kind: 'sin'; file: string };

interface SideOptions {
  /** 该边的每步时间预算（毫秒）；不填用全局 --budget。 */
  budgetMs?: number;
  maxDepth?: number;
  width?: number;
  nodeLimit?: number;
  minIterFraction?: number;
  lmrBackReduction?: number;
  lmrFirst?: number;
  opponentVcf?: boolean;
  skipBook?: boolean;
  vct?: boolean;
  aspirationWindow?: number;
  reuseTableAge?: number;
  ttLanes?: number;
  forcedExtLimit?: number;
}

interface JobSpec {
  id: number;
  size: number;
  budgetMs: number;
  nodes: number;
  mode: 'search' | 'engine';
  difficulty: string;
  opening: number[];
  seed: number;
  aFirst: boolean;
  a: Spec;
  b: Spec;
  aOpts: SideOptions;
  bOpts: SideOptions;
  aEval?: Record<string, number>;
  bEval?: Record<string, number>;
  /** 回传完整着法序列（`--record`，重复局分析用）。 */
  record?: boolean;
  /** sin 适配器的节点上限（0 = sin 自己的默认值）。 */
  sinLimit: number;
}

interface GameResult {
  id: number;
  winner: 'A' | 'B' | 'draw';
  plies: number;
  ms: number;
  moves?: number[];
  error?: string;
}

const rawArgs = process.argv.slice(2);

function readArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (arg === `--${name}`) return rawArgs[i + 1];
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  return undefined;
}

function hasFlag(name: string): boolean {
  return rawArgs.includes(`--${name}`);
}

function numberArg(name: string, fallback: number): number {
  const text = readArg(name);
  if (text === undefined || text === '') return fallback;
  const value = Number(text);
  if (!Number.isFinite(value)) throw new Error(`--${name} 不是数字：${text}`);
  return value;
}

function parsePairs(name: string): SideOptions {
  const text = readArg(name);
  const out: Record<string, unknown> = {};
  if (!text) return out as SideOptions;
  for (const part of text.split(',')) {
    if (!part.trim()) continue;
    const at = part.indexOf(':');
    if (at <= 0) throw new Error(`--${name} 的格式应为 key:value：${part}`);
    const key = part.slice(0, at).trim();
    const raw = part.slice(at + 1).trim();
    const value = raw === 'true' ? true : raw === 'false' ? false : Number(raw);
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new Error(`--${name} 的 ${key} 不是数字：${raw}`);
    }
    out[key] = value;
  }
  return out as SideOptions;
}

function parseEval(name: string): Record<string, number> | undefined {
  const text = readArg(name);
  if (!text) return undefined;
  const out: Record<string, number> = {};
  for (const part of text.split(',')) {
    if (!part.trim()) continue;
    const at = part.indexOf(':');
    if (at <= 0) throw new Error(`--${name} 的格式应为 key:value：${part}`);
    const key = part.slice(0, at).trim();
    const value = Number(part.slice(at + 1));
    if (!Number.isFinite(value)) throw new Error(`--${name} 的 ${key} 不是数字`);
    out[key] = value;
  }
  return out;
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

/** 取出 HEAD 的 src/engine 快照，按 commit 缓存，供「改完 vs 改前」配对。 */
function snapshotHead(): { dir: string; label: string } {
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const outDir = path.resolve('temp/arena/head');
  const stamp = path.join(outDir, '.sha');
  const dir = path.join(outDir, 'src/engine');
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8').trim() === sha && fs.existsSync(dir)) {
    return { dir, label: `head@${sha.slice(0, 8)}` };
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const tarPath = path.resolve('temp/arena/head.tar');
  try {
    execFileSync('git', ['archive', '--format=tar', 'HEAD', 'src/engine', '-o', tarPath], {
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    execFileSync('tar', ['-xf', tarPath, '-C', outDir], { stdio: ['ignore', 'inherit', 'inherit'] });
  } finally {
    fs.rmSync(tarPath, { force: true });
  }
  fs.writeFileSync(stamp, sha);
  if (!fs.existsSync(path.join(dir, 'index.ts'))) {
    throw new Error(`HEAD 快照里没有 ${dir}/index.ts（git archive 或 tar 解包失败）`);
  }
  return { dir, label: `head@${sha.slice(0, 8)}` };
}

function resolveSpec(text: string, sinPath: string): { spec: Spec; label: string } {
  if (text === 'head') {
    const { dir, label } = snapshotHead();
    return { spec: { kind: 'engine', dir }, label };
  }
  if (text === 'sin') {
    const file = path.resolve(sinPath);
    if (!fs.existsSync(file)) {
      throw new Error(`找不到 sin-ai.js：${file}，用 --sin-path=<path> 指定`);
    }
    return { spec: { kind: 'sin', file }, label: `sin (${path.basename(file)})` };
  }
  const dir = path.resolve(text);
  if (!fs.existsSync(path.join(dir, 'index.ts'))) {
    throw new Error(`引擎目录里没有 index.ts：${dir}`);
  }
  return { spec: { kind: 'engine', dir }, label: text };
}

/** 随机开局前缀：greedy 随机合法列，保证不立即分出胜负。 */
function openingFor(size: number, plies: number, seed: number): number[] {
  let attempt = seed;
  for (;;) {
    const rand = mulberry32(attempt);
    const grid = createGrid(size);
    const opening: number[] = [];
    let player: Player = 1;
    let won = false;
    for (let i = 0; i < plies; i += 1) {
      const legal: number[] = [];
      for (let col = 0; col < size * size; col += 1) {
        if (dropZ(grid, col % size, (col / size) | 0) >= 0) legal.push(col);
      }
      if (!legal.length) break;
      const col = legal[(rand() * legal.length) | 0];
      const x = col % size;
      const y = (col / size) | 0;
      const z = dropZ(grid, x, y);
      grid[x][y][z] = player;
      if (checkWin(grid, x, y, z, player)) {
        won = true;
        break;
      }
      opening.push(col);
      player = player === 1 ? 2 : 1;
    }
    if (!won && opening.length === plies) return opening;
    attempt += 1_000_003;
  }
}

function formatDuration(ms: number): string {
  return ms >= 10_000 ? `${(ms / 1000).toFixed(0)}s` : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * McNemar 精确检验（双侧）。
 *
 * 每对开局下两局、交换先后手，所以「成对」是有意义的：同一开局的两次结果构成一个
 * 匹配对。只统计 **discordant** 对（一胜一负），全胜 / 全负的对不携带信息。
 * 用精确二项分布而不是 χ²：discordant 对数常常只有十几个，χ² 近似太松。
 */
function mcnemarExact(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  let tail = 0;
  let comb = 1; // C(n, 0)
  for (let i = 0; i <= k; i += 1) {
    if (i > 0) comb = (comb * (n - i + 1)) / i;
    tail += comb;
  }
  const p = tail / 2 ** n;
  return Math.min(1, 2 * p);
}

/** 得分率 → Elo 差（logistic 模型，1 分 = 400 Elo 的十进 logit）。 */
function eloDelta(scoreRate: number): number {
  if (scoreRate <= 0) return -Infinity;
  if (scoreRate >= 1) return Infinity;
  return Math.round(-400 * Math.log10(1 / scoreRate - 1));
}

function runWorker(
  workerPath: string,
  jobs: JobSpec[],
  index: number,
  onResult: (result: GameResult) => void,
): Promise<GameResult[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', workerPath], {
      cwd: process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const results: GameResult[] = [];
    let stderr = '';
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const result = JSON.parse(line) as GameResult;
        results.push(result);
        onResult(result);
      } catch (error) {
        reject(
          new Error(
            `worker ${index} 处理结果失败：${error instanceof Error ? error.message : String(error)}\n` +
              `原始行：${line.slice(0, 200)}`,
          ),
        );
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`worker ${index} 退出码 ${code}\n${stderr.slice(-2000)}`));
        return;
      }
      resolve(results);
    });
    child.stdin.write(`${jobs.map((job) => JSON.stringify(job)).join('\n')}\n`);
    child.stdin.end();
  });
}

async function main(): Promise<void> {
  const games = Math.max(2, Math.floor(numberArg('games', 100)));
  const total = games % 2 === 0 ? games : games + 1;
  const size = numberArg('size', 5);
  const budgetMs = numberArg('budget', 400);
  const nodes = numberArg('nodes', 0);
  const openingPlies = numberArg('opening', 2);
  /** 固定开局（逗号分隔的列号）；给出时忽略 --opening，所有对局共用这段前缀。 */
  const openingColsArg = readArg('opening-cols');
  const fixedOpening = openingColsArg
    ? openingColsArg.split(',').filter((part) => part.trim() !== '').map((part) => Number(part))
    : null;
  const seed = numberArg('seed', 1);
  const mode = (readArg('mode') ?? 'search') as 'search' | 'engine';
  if (mode !== 'search' && mode !== 'engine') throw new Error(`--mode 只能是 search / engine`);
  const difficulty = readArg('difficulty') ?? 'hard';
  const sinPath = readArg('sin-path') ?? path.join(os.homedir(), 'Desktop', 'sin-ai.js');
  // sin 内部还有一道节点上限。默认 1.5M 会在 2500ms 档先于时间预算生效
  // （v2 单核约 100 万节点/秒），那等于缩短了 sin 的思考时间，所以放宽到 1200 万。
  const sinLimit = numberArg('sin-limit', 12_000_000);
  const quiet = hasFlag('quiet');

  const a = resolveSpec(readArg('a') ?? 'src/engine', sinPath);
  const b = resolveSpec(readArg('b') ?? 'head', sinPath);
  const aOpts = parsePairs('a-opt');
  const bOpts = parsePairs('b-opt');
  const aEval = parseEval('a-eval');
  const bEval = parseEval('b-eval');
  const record = hasFlag('record');
  /** 强制 A 执先手（固定开局/单色对照用）。 */
  const forceAFirst = hasFlag('a-first');

  const pairs = total / 2;
  const jobs: JobSpec[] = [];
  for (let pair = 0; pair < pairs; pair += 1) {
    const opening = fixedOpening ?? openingFor(size, openingPlies, seed + pair);
    for (let k = 0; k < 2; k += 1) {
      jobs.push({
        id: jobs.length,
        size,
        budgetMs,
        nodes,
        mode,
        difficulty,
        opening,
        // 固定开局 / 强制 A 先手时两局不再互为镜像，给每局独立种子避免重复同一盘。
        seed: forceAFirst || fixedOpening ? seed + pair * 2 + k : seed + pair,
        // 固定开局时开局前缀永远由玩家 1 落下；再交换颜色会让“固定开局”落到对手手里，
        // 因此固定开局模式下统一让 A 执先手（用于“同一首手、不同预算”的对照）。
        aFirst: forceAFirst || fixedOpening ? true : k === 0,
        a: a.spec,
        b: b.spec,
        aOpts,
        bOpts,
        aEval,
        bEval,
        record,
        sinLimit,
      });
    }
  }

  const defaultWorkers = Math.max(1, Math.min(os.availableParallelism() - 2, jobs.length));
  const workerCount = Math.max(1, Math.min(Math.floor(numberArg('workers', defaultWorkers)), jobs.length));
  const workerPath = path.join(__dirname, 'arena-worker.ts');
  const started = performance.now();

  const shards: JobSpec[][] = Array.from({ length: workerCount }, () => []);
  jobs.forEach((job, index) => {
    shards[index % workerCount].push(job);
  });

  const collected: GameResult[] = [];
  let done = 0;
  const slurp = (result: GameResult): void => {
    if (result.error) throw new Error(`第 ${result.id} 局出错：${result.error}`);
    collected.push(result);
    done += 1;
    if (!quiet && done % 5 === 0) {
      const elapsed = performance.now() - started;
      const eta = (elapsed / done) * (jobs.length - done);
      process.stdout.write(
        `\r[${String(done).padStart(String(jobs.length).length)}/${jobs.length}] ` +
          `${formatDuration(elapsed)} 已用，剩余约 ${formatDuration(eta)}`,
      );
    }
  };

  await Promise.all(
    shards
      .filter((shard) => shard.length > 0)
      .map((shard, index) => runWorker(workerPath, shard, index, slurp)),
  );
  if (!quiet) process.stdout.write(`\r${' '.repeat(80)}\r`);

  const elapsed = performance.now() - started;
  let aWins = 0;
  let bWins = 0;
  let draws = 0;
  let plies = 0;
  let aFirstGames = 0;
  let aFirstWins = 0;
  let aSecondGames = 0;
  let aSecondWins = 0;
  for (const result of collected) {
    plies += result.plies;
    if (result.winner === 'A') aWins += 1;
    else if (result.winner === 'B') bWins += 1;
    else draws += 1;
    const aFirst = result.id % 2 === 0;
    if (aFirst) {
      aFirstGames += 1;
      if (result.winner === 'A') aFirstWins += 1;
    } else {
      aSecondGames += 1;
      if (result.winner === 'A') aSecondWins += 1;
    }
  }

  const played = collected.length;
  const scoreRate = (aWins + draws * 0.5) / played;
  const half = 1.96 * Math.sqrt((scoreRate * (1 - scoreRate)) / played);
  const pct = (value: number): string => `${(value * 100).toFixed(0)}%`;

  // ---- 配对统计（McNemar）：按开局配对，只看一胜一负的对 ----
  const byPair = new Map<number, { a: number; b: number; draw: number }>();
  for (const result of collected) {
    const key = result.id >> 1;
    let slot = byPair.get(key);
    if (!slot) {
      slot = { a: 0, b: 0, draw: 0 };
      byPair.set(key, slot);
    }
    if (result.winner === 'A') slot.a += 1;
    else if (result.winner === 'B') slot.b += 1;
    else slot.draw += 1;
  }
  let aSweep = 0;
  let bSweep = 0;
  let split = 0;
  for (const slot of byPair.values()) {
    if (slot.a === 2) aSweep += 1;
    else if (slot.b === 2) bSweep += 1;
    else if (slot.a === 1 && slot.b === 1) split += 1;
  }
  // 成对开局的设计里，只有「一边双胜」的对携带方向信息（各胜一局的对是 1:1 平手）。
  // 于是用符号检验：H0 下「A 双胜」与「B 双胜」等概率 —— 这就是配对情形的 McNemar。
  const pValue = mcnemarExact(aSweep, bSweep);

  // ---- 以「开局对」为独立单元的置信区间 ----
  // 同一对里的两局是同一开局、交换先后手，不独立；把每对压成一个 [0, 0.5, 1] 的分数
  // 再算均值与标准误，才是这套设计的正确口径（比按 400 局算正态 CI 更紧也更诚实）。
  const pairScores: number[] = [];
  for (const slot of byPair.values()) {
    pairScores.push((slot.a + slot.draw * 0.5) / 2);
  }
  const pairCount = pairScores.length;
  const pairMean = pairScores.reduce((acc, value) => acc + value, 0) / Math.max(1, pairCount);
  const pairVar =
    pairScores.reduce((acc, value) => acc + (value - pairMean) ** 2, 0) / Math.max(1, pairCount - 1);
  const pairHalf = 1.96 * Math.sqrt(pairVar / Math.max(1, pairCount));
  const firstRate = aFirstGames ? aFirstWins / aFirstGames : 0;
  const secondRate = aSecondGames ? aSecondWins / aSecondGames : 0;
  const colorHalf = (rate: number, n: number): number =>
    n > 0 ? (1.96 * Math.sqrt((rate * (1 - rate)) / n) * 100) : 0;

  console.log(`\n${size}³  ${nodes > 0 ? `${nodes} 节点/手` : `${budgetMs}ms/手`}  模式 ${mode}`);
  console.log(`A = ${a.label}`);
  console.log(`B = ${b.label}`);
  if (Object.keys(aOpts).length) console.log(`A 选项 ${JSON.stringify(aOpts)}`);
  if (Object.keys(bOpts).length) console.log(`B 选项 ${JSON.stringify(bOpts)}`);
  if (aEval) console.log(`A 评估 ${JSON.stringify(aEval)}`);
  if (bEval) console.log(`B 评估 ${JSON.stringify(bEval)}`);
  console.log(
    `${played} 局 / ${pairs} 个成对开局 / ${workerCount} 进程 / 种子 ${seed}，耗时 ${formatDuration(elapsed)}`,
  );
  console.log(`A ${aWins} : ${bWins} B，和棋 ${draws}`);
  console.log(
    `A 得分率 ${pct(scoreRate)} ± ${(half * 100).toFixed(0)}%（95% 置信区间，按 ${played} 局独立计算）`,
  );
  console.log(
    `配对口径：${pairCount} 个开局对，每对得分 ${pct(pairMean)} ± ${(pairHalf * 100).toFixed(1)}pp` +
      `（95% CI，按开局对为单位；每对 = 同一开局交换先后手两局）`,
  );
  console.log(
    `分颜色：A 先手 ${aFirstWins}/${aFirstGames}（${pct(aFirstGames ? aFirstWins / aFirstGames : 0)}），` +
      `A 后手 ${aSecondWins}/${aSecondGames}（${pct(aSecondGames ? aSecondWins / aSecondGames : 0)}）`,
  );
  console.log(
    `分颜色 95% CI：先手 ±${colorHalf(firstRate, aFirstGames).toFixed(0)}pp，` +
      `后手 ±${colorHalf(secondRate, aSecondGames).toFixed(0)}pp`,
  );
  console.log(
    `配对：A 双胜 ${aSweep} 对 / B 双胜 ${bSweep} 对 / 各胜一局 ${split} 对`,
  );
  console.log(
    `McNemar 符号检验（${aSweep} vs ${bSweep}）p = ${pValue.toFixed(3)}` +
      `${pValue < 0.05 ? '（显著）' : pValue < 0.2 ? '（趋势）' : '（不显著）'}` +
      `  等效 Elo ${eloDelta(scoreRate) >= 0 ? '+' : ''}${Number.isFinite(eloDelta(scoreRate)) ? eloDelta(scoreRate) : '∞'}`,
  );
  console.log(`平均 ${(plies / played).toFixed(1)} 手/局`);

  const jsonPath = readArg('json');
  const summary = {
    config: { size, budgetMs, nodes, openingPlies, seed, mode, difficulty, workers: workerCount, a: a.label, b: b.label, aOpts, bOpts, aEval, bEval },
    summary: {
      played,
      aWins,
      bWins,
      draws,
      scoreRate,
      halfWidth: half,
      pairCount,
      pairMean,
      pairHalfWidth: pairHalf,
      aFirstWins,
      aFirstGames,
      aSecondWins,
      aSecondGames,
      aSweep,
      bSweep,
      split,
      mcnemarP: pValue,
      elo: eloDelta(scoreRate),
      elapsedMs: Math.round(elapsed),
    },
    games: collected,
  };
  if (jsonPath) {
    const abs = path.resolve(jsonPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(`结果已写入 ${path.relative(process.cwd(), abs)}`);
  }

  // 历史归档：每次 A/B 都留一份，方便事后回滚对比（方案 F1）。
  if (hasFlag('history')) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const label = readArg('label') ?? `${mode}-${size}cubed-${budgetMs}ms-${seed}`;
    const dir = path.resolve('temp/arena/history');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${stamp}-${label}.json`);
    fs.writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(`历史已归档 ${path.relative(process.cwd(), file)}`);
  }
}

main().catch((error: unknown) => {
  console.error(`\narena 失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
