/**
 * 诊断 5：5³ 对局数据的「重复度」分析。
 *
 *   pnpm diag:dups                          # 分析 temp/arena/history/*.json
 *   pnpm diag:dups temp/arena/dup-fixed-a.json temp/arena/dup-fixed-b.json
 *
 * 回答三个问题：
 *  1. **开局重复**：arena 的开局由 `(size, opening, seed + pair)` 决定，所有跑批默认
 *     `--seed=1`，所以 100 局批次的 50 个开局永远是 400 局批次的前 50 个。
 *     不同的跑批之间到底共用了多少开局？
 *  2. **对局重复**：同配置重跑一次，有多少局是**完全同一局**（着法序列逐手相同）？
 *     这决定「跑两遍取平均」有没有额外信息。
 *  3. **统计后果**：成对开局把 400 局压成 200 个独立单元；跨批次复用开局则让
 *     「两次 100 局都测出 52%」这类说法不成立（它们不是两次独立抽样）。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

interface RunGame {
  id: number;
  winner: string;
  plies: number;
  ms: number;
  moves?: number[];
}

interface Run {
  file: string;
  label: string;
  size: number;
  mode: string;
  budgetMs: number;
  nodes: number;
  seed: number;
  openingPlies: number;
  played: number;
  scoreRate: number;
  p?: number;
  a: string;
  b: string;
  games: RunGame[];
  fingerprint: string;
}

function loadRun(file: string): Run | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const json = JSON.parse(raw) as {
    config: Record<string, unknown>;
    summary: Record<string, number>;
    games: RunGame[];
  };
  const config = json.config as {
    size: number;
    mode: string;
    budgetMs: number;
    nodes: number;
    seed: number;
    openingPlies: number;
    a: string;
    b: string;
    aOpts?: Record<string, unknown>;
    bOpts?: Record<string, unknown>;
    aEval?: Record<string, number>;
    bEval?: Record<string, number>;
  };
  const fingerprint = JSON.stringify({
    size: config.size,
    mode: config.mode,
    budgetMs: config.budgetMs,
    nodes: config.nodes,
    a: config.a,
    b: config.b,
    aOpts: config.aOpts ?? {},
    bOpts: config.bOpts ?? {},
    aEval: config.aEval ?? null,
    bEval: config.bEval ?? null,
    openingPlies: config.openingPlies,
  });
  return {
    file: path.basename(file),
    label: path.basename(file).replace(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-/, '').replace(/\.json$/, ''),
    size: config.size,
    mode: config.mode,
    budgetMs: config.budgetMs,
    nodes: config.nodes,
    seed: config.seed,
    openingPlies: config.openingPlies,
    played: json.summary.played,
    scoreRate: json.summary.scoreRate,
    p: json.summary.mcnemarP,
    a: config.a,
    b: config.b,
    games: json.games,
    fingerprint,
  };
}

function gather(args: string[]): Run[] {
  const files: string[] = [];
  if (args.length) files.push(...args);
  else {
    const dir = path.resolve('temp/arena/history');
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) {
        if (name.endsWith('.json')) files.push(path.join(dir, name));
      }
    }
  }
  const runs: Run[] = [];
  for (const file of files) {
    const run = loadRun(path.resolve(file));
    if (run) runs.push(run);
  }
  return runs.sort((x, y) => x.file.localeCompare(y.file));
}

const runs = gather(process.argv.slice(2));
if (runs.length === 0) {
  console.log('没有可分析的结果文件（先跑一次 pnpm arena --history）。');
  process.exit(0);
}

// ---------------- 1. 开局复用 ----------------
console.log('\n=== 1. 开局复用（开局由 size + opening + seed+pair 决定）===');
const openingUse = new Map<string, number>();
const perRun: Array<Record<string, string | number>> = [];
for (const run of runs) {
  const pairs = Math.floor(run.played / 2);
  let reused = 0;
  let fresh = 0;
  for (let pair = 0; pair < pairs; pair += 1) {
    const key = `${run.size}|${run.openingPlies}|${run.seed + pair}`;
    const seen = openingUse.get(key) ?? 0;
    if (seen > 0) reused += 1;
    else fresh += 1;
    openingUse.set(key, seen + 1);
  }
  perRun.push({
    批次: run.label,
    '尺寸': run.size,
    '模式': run.mode,
    '预算': run.nodes > 0 ? `${run.nodes / 1000}k 节点` : `${run.budgetMs}ms`,
    '局数': run.played,
    '开局对数': pairs,
    '新开局': fresh,
    '已见过开局': reused,
    '得分率': `${(100 * run.scoreRate).toFixed(0)}%`,
  });
}
console.table(perRun);

const totalPairs = perRun.reduce((acc, row) => acc + Number(row['开局对数']), 0);
const distinctOpenings = openingUse.size;
console.log(
  `合计 ${totalPairs} 个「开局对」的位置，只用到 ${distinctOpenings} 个互不相同的开局` +
    `（平均每个开局被用了 ${(totalPairs / distinctOpenings).toFixed(1)} 次）；` +
    `等价独立单元 = ${distinctOpenings} 个开局 × 2 局 = ${distinctOpenings * 2} 局。`,
);
const bySize = new Map<number, { games: number; pairs: number; openings: Set<string> }>();
for (const run of runs) {
  const entry = bySize.get(run.size) ?? { games: 0, pairs: 0, openings: new Set<string>() };
  entry.games += run.played;
  const pairs = Math.floor(run.played / 2);
  entry.pairs += pairs;
  for (let pair = 0; pair < pairs; pair += 1) entry.openings.add(`${run.openingPlies}|${run.seed + pair}`);
  bySize.set(run.size, entry);
}
for (const [size, entry] of bySize) {
  console.log(
    `  ${size}³：${entry.games} 局 / ${entry.pairs} 个开局对位置 / ${entry.openings.size} 个不同开局` +
      ` → 独立单元 ${entry.openings.size * 2} 局，重复率 ${((100 * (entry.games - entry.openings.size * 2)) / entry.games).toFixed(1)}%`,
  );
}

// ---------------- 2. 同配置重跑的逐局比对 ----------------
console.log('\n=== 2. 同配置重跑：有多少局是「完全同一局」===');
const byFingerprint = new Map<string, Run[]>();
for (const run of runs) {
  const list = byFingerprint.get(run.fingerprint) ?? [];
  list.push(run);
  byFingerprint.set(run.fingerprint, list);
}
let comparedPairs = 0;
const rows: Array<Record<string, string | number>> = [];
for (const group of byFingerprint.values()) {
  if (group.length < 2) continue;
  for (let i = 0; i < group.length; i += 1) {
    for (let j = i + 1; j < group.length; j += 1) {
      const x = group[i];
      const y = group[j];
      const byId = new Map(y.games.map((game) => [game.id, game]));
      let common = 0;
      let sameOutcome = 0;
      let sameMoves = 0;
      let sameColumns = 0;
      let moveChecked = 0;
      const diverge: number[] = [];
      for (const game of x.games) {
        const other = byId.get(game.id);
        if (!other) continue;
        common += 1;
        if (game.winner === other.winner && game.plies === other.plies) sameOutcome += 1;
        if (game.moves && other.moves) {
          moveChecked += 1;
          const limit = Math.min(game.moves.length, other.moves.length);
          let at = -1;
          for (let k = 0; k < limit; k += 1) {
            if (game.moves[k] !== other.moves[k]) {
              at = k;
              break;
            }
          }
          if (at < 0 && game.moves.length === other.moves.length) sameMoves += 1;
          else {
            const colored = (moves: number[]): string =>
              moves.map((col, index) => `${col}:${index % 2 === 0 ? 1 : 2}`).join(',');
            if (colored(game.moves) === colored(other.moves)) sameColumns += 1;
            diverge.push(at < 0 ? limit : at);
          }
        }
      }
      if (common === 0) continue;
      comparedPairs += 1;
      const median = diverge.length
        ? diverge.sort((m, n) => m - n)[Math.floor(diverge.length / 2)]
        : 0;
      rows.push({
        'A 批次': x.label,
        'B 批次': y.label,
        '共同局': common,
        '胜负+手数相同': `${sameOutcome}（${((100 * sameOutcome) / common).toFixed(0)}%）`,
        '着法逐手相同': moveChecked ? `${sameMoves}/${moveChecked}（${((100 * sameMoves) / moveChecked).toFixed(0)}%）` : '未记录着法',
        '首个分歧手（中位）': diverge.length ? median + 1 : '—',
      });
    }
  }
}
if (rows.length) console.table(rows);
else console.log('  没有「配置完全相同」的两个批次（重跑实验要用同样的参数与 --record）。');

// ---------------- 3. 同一批次内：一对两局是否重合 ----------------
console.log('\n=== 3. 同一批次内成对开局的两局（交换先后手）===');
const within: Array<Record<string, string | number>> = [];
for (const run of runs) {
  if (!run.games.some((game) => game.moves)) continue;
  const binds = new Map<number, RunGame[]>();
  for (const game of run.games) {
    const key = game.id >> 1;
    const list = binds.get(key) ?? [];
    list.push(game);
    binds.set(key, list);
  }
  let sameWinner = 0;
  let sameMoves = 0;
  let total = 0;
  for (const list of binds.values()) {
    if (list.length !== 2 || !list[0].moves || !list[1].moves) continue;
    total += 1;
    if (list[0].winner === list[1].winner) sameWinner += 1;
    if (list[0].moves.join(',') === list[1].moves.join(',')) sameMoves += 1;
  }
  if (total === 0) continue;
  within.push({
    批次: run.label,
    '成对开局': total,
    '两局同一方获胜': `${sameWinner}（${((100 * sameWinner) / total).toFixed(0)}%）`,
    '两局着法完全相同': `${sameMoves}（${((100 * sameMoves) / total).toFixed(0)}%）`,
  });
}
if (within.length) console.table(within);
else console.log('  没有带 --record 的结果文件。');

console.log(
  '\n读法：批次之间「胜负+手数相同」比例越高，说明越多的局只是同一局的重放；' +
    '成对开局里两局「同一方获胜」说明这个开局的结果由开局本身决定（先手红利压过棋力差）。',
);
