/**
 * 单批次「重复对局」统计。
 *
 *   pnpm exec tsx tools/diag/repeats.ts temp/arena/<run>.json
 *   pnpm exec tsx tools/diag/repeats.ts temp/arena/<run>.json --json=temp/arena/<run>.repeats.json
 *
 * 输入是 `tools/arena.ts --record` 写出的结果文件。arena 默认成对开局、交换先后手
 * （id 偶数 A 先手、id 奇数 B 先手；新格式若显式带 aFirst 则优先使用它）。
 *
 * 两种重复口径：
 *  1. 完全同局：先手方相同，且逐手列号（x + y * size）完全相同。重复对局按实际出现次数
 *     全部计入；首局不算冗余，「冗余重复」= 总对局数 - 不同对局数。
 *  2. 对称同局：在 1 的基础上允许把整盘棋按棋盘 xy 平面的 8 种对称变换（D4）映射；
 *     先手方 / 棋子颜色保持不变，仍逐手比较列号。用于识别「只是换了个对称方位」的重放。
 *
 * 输出同时给出「全部对局（含重复）」与「去重后各计一局」的胜负统计，避免把重放当作独立样本。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

type Winner = 'A' | 'B' | 'draw';
type Side = 'A-first' | 'B-first';

interface Game {
  id: number;
  winner: Winner;
  plies: number;
  ms: number;
  moves?: number[];
  aFirst?: boolean;
}

interface RunFile {
  config: {
    size: number;
    budgetMs: number;
    nodes: number;
    openingPlies: number;
    seed: number;
    mode: string;
    difficulty: string;
    workers: number;
    a: string;
    b: string;
    aOpts?: Record<string, unknown>;
    bOpts?: Record<string, unknown>;
  };
  summary: Record<string, number>;
  games: Game[];
}

interface Group {
  key: string;
  side: Side;
  winner: Winner;
  plies: number;
  count: number;
  gameIds: number[];
  ms: number[];
}

const rawArgs = process.argv.slice(2);
const inputArgs = rawArgs.filter((arg) => !arg.startsWith('--'));
if (inputArgs.length !== 1) {
  throw new Error('用法：tsx tools/diag/repeats.ts <arena --record 结果.json> [--json=输出] [--markdown=输出]');
}

function option(name: string): string | undefined {
  const prefix = `--${name}=`;
  return rawArgs.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

const inputPath = path.resolve(inputArgs[0]);
const run = JSON.parse(fs.readFileSync(inputPath, 'utf8')) as RunFile;
const size = run.config.size;
const columns = size * size;

if (!Array.isArray(run.games) || run.games.length === 0) throw new Error('结果文件里没有对局');

const games = run.games
  .map((game) => {
    if (!Array.isArray(game.moves)) {
      throw new Error(`第 ${game.id} 局没有记录着法，arena 需要加 --record`);
    }
    if (game.moves.length !== game.plies) {
      throw new Error(`第 ${game.id} 局着法数 ${game.moves.length} 与 plies=${game.plies} 不一致`);
    }
    if (game.moves.length === 0) throw new Error(`第 ${game.id} 局着法为空`);
    for (const col of game.moves) {
      if (!Number.isInteger(col) || col < 0 || col >= columns) {
        throw new Error(`第 ${game.id} 局出现非法列号 ${col}`);
      }
    }
    return { ...game, moves: game.moves.slice() };
  })
  .sort((x, y) => x.id - y.id);

function sideOf(game: Game): Side {
  const aFirst = game.aFirst ?? game.id % 2 === 0;
  return aFirst ? 'A-first' : 'B-first';
}

/** 棋盘 xy 平面的 8 种对称变换；z 轴受重力约束，不做翻转。 */
function transformColumn(col: number, symmetry: number): number {
  let x = col % size;
  let y = Math.floor(col / size);
  if (symmetry & 1) [x, y] = [y, x];
  if (symmetry & 2) x = size - 1 - x;
  if (symmetry & 4) y = size - 1 - y;
  return x + y * size;
}

function canonicalMoves(moves: number[]): string {
  const width = String(columns - 1).length;
  let best: string | null = null;
  for (let symmetry = 0; symmetry < 8; symmetry += 1) {
    const encoded = moves
      .map((col) => String(transformColumn(col, symmetry)).padStart(width, '0'))
      .join(',');
    if (best === null || encoded < best) best = encoded;
  }
  return best as string;
}

function groupBy(keyOf: (game: Game & { moves: number[] }) => string): Group[] {
  const buckets = new Map<string, Array<Game & { moves: number[] }>>();
  for (const game of games) {
    const key = keyOf(game);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(game);
    else buckets.set(key, [game]);
  }
  const groups: Group[] = [];
  for (const [key, list] of buckets) {
    const first = list[0];
    for (const game of list) {
      if (game.winner !== first.winner || game.plies !== first.plies) {
        throw new Error(`相同着法出现不同结果：${list.map((item) => item.id).join(',')}`);
      }
    }
    groups.push({
      key,
      side: sideOf(first),
      winner: first.winner,
      plies: first.plies,
      count: list.length,
      gameIds: list.map((game) => game.id).sort((x, y) => x - y),
      ms: list.map((game) => game.ms),
    });
  }
  return groups.sort((x, y) => y.count - x.count || x.gameIds[0] - y.gameIds[0]);
}

interface Tally {
  games: number;
  aWins: number;
  bWins: number;
  draws: number;
  aScoreRate: number;
  averagePlies: number;
}

function tally(list: Game[]): Tally {
  let aWins = 0;
  let bWins = 0;
  let draws = 0;
  let plies = 0;
  for (const game of list) {
    if (game.winner === 'A') aWins += 1;
    else if (game.winner === 'B') bWins += 1;
    else draws += 1;
    plies += game.plies;
  }
  const total = list.length;
  return {
    games: total,
    aWins,
    bWins,
    draws,
    aScoreRate: total ? (aWins + draws / 2) / total : 0,
    averagePlies: total ? plies / total : 0,
  };
}

const sides: Side[] = ['A-first', 'B-first'];
const exactGroups = groupBy((game) => `${sideOf(game)}|${game.moves.join(',')}`);
const symmetryGroups = groupBy((game) => `${sideOf(game)}|${canonicalMoves(game.moves)}`);

function summarize(groups: Group[], all: Game[]) {
  const repeated = groups.filter((group) => group.count >= 2);
  const bySide = {} as Record<Side, { games: number; distinct: number; repeatedGroups: number; redundant: number }>;
  for (const side of sides) {
    const sideGames = all.filter((game) => sideOf(game) === side);
    const sideGroups = groups.filter((group) => group.side === side);
    const distinct = sideGroups.length;
    bySide[side] = {
      games: sideGames.length,
      distinct,
      repeatedGroups: sideGroups.filter((group) => group.count >= 2).length,
      redundant: sideGames.length - distinct,
    };
  }
  return {
    total: all.length,
    distinct: groups.length,
    redundant: all.length - groups.length,
    repeatedGroups: repeated.length,
    gamesInRepeatedGroups: repeated.reduce((acc, group) => acc + group.count, 0),
    maxMultiplicity: groups.reduce((acc, group) => Math.max(acc, group.count), 0),
    bySide,
    groups,
  };
}

const exact = summarize(exactGroups, games);
const symmetry = summarize(symmetryGroups, games);
function representativeTally(groups: Group[]): Tally {
  const byId = new Map(games.map((game) => [game.id, game]));
  return tally(groups.map((group) => byId.get(group.gameIds[0]) as Game));
}
const uniqueExactTally = representativeTally(exactGroups);
const uniqueSymmetryTally = representativeTally(symmetryGroups);
const rawTally = tally(games);

const report = {
  source: inputPath,
  generatedAt: new Date().toISOString(),
  config: run.config,
  rawTally,
  exact,
  symmetry,
  uniqueExactTally,
  uniqueSymmetryTally,
};

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function winnerLabel(winner: Winner): string {
  return winner === 'A' ? 'A(sin) 胜' : winner === 'B' ? 'B(hard) 胜' : '和棋';
}

function tallyLine(title: string, value: Tally): string {
  return (
    `${title}：${value.games} 局，A 胜 ${value.aWins} / B 胜 ${value.bWins} / 和 ${value.draws}；` +
    `A 得分率 ${pct(value.aScoreRate)}，平均 ${value.averagePlies.toFixed(1)} 手`
  );
}

const lines: string[] = [];
lines.push('=== 单批次重复对局统计 ===');
lines.push(`输入：${path.relative(process.cwd(), inputPath)}`);
lines.push(
  `配置：${size}³，${run.config.nodes > 0 ? `${run.config.nodes} 节点/手` : `${run.config.budgetMs}ms/手`}，` +
    `模式 ${run.config.mode}/${run.config.difficulty}，随机开局 ${run.config.openingPlies} 手，` +
    `种子 ${run.config.seed}，${run.config.workers} 并行进程`,
);
lines.push(`A = ${run.config.a}（sin-ai-v3）    B = ${run.config.b}（仓库 hard）`);
lines.push('');
lines.push(tallyLine('全部对局（含重复，逐局计入）', rawTally));
lines.push('');
lines.push('--- 口径 1：完全同局（先手方相同 + 逐手列号完全相同）---');
lines.push(
  `不同对局 ${exact.distinct}/${exact.total}；重复组 ${exact.repeatedGroups} 个，` +
    `落在重复组内的对局 ${exact.gamesInRepeatedGroups} 局，冗余重复 ${exact.redundant} 局，` +
    `单一着法最高重复 ${exact.maxMultiplicity} 次。`,
);
for (const side of sides) {
  const value = exact.bySide[side];
  lines.push(
    `  ${side === 'A-first' ? 'A 先手（id 偶数）' : 'B 先手（id 奇数）'}：` +
      `${value.games} 局 → ${value.distinct} 种着法，重复组 ${value.repeatedGroups} 个，冗余 ${value.redundant} 局`,
  );
}
const exactRepeated = exact.groups.filter((group) => group.count >= 2);
if (exactRepeated.length) {
  lines.push('  重复组明细：');
  for (const group of exactRepeated) {
    lines.push(
      `    ×${String(group.count).padStart(2)}  ${group.side.padEnd(7)}  ${winnerLabel(group.winner).padEnd(11)}  ` +
        `${String(group.plies).padStart(2)} 手  id=${group.gameIds.join(',')}  用时(ms)=${group.ms.join(',')}`,
    );
  }
}
lines.push('');
lines.push('--- 口径 2：对称同局（先手/颜色不变，允许整个 xy 平面做 8 种对称变换）---');
lines.push(
  `本质不同对局 ${symmetry.distinct}/${symmetry.total}；相对口径 1 多合并 ${exact.distinct - symmetry.distinct} 种；` +
    `对称重复组 ${symmetry.repeatedGroups} 个，冗余 ${symmetry.redundant} 局，最高重复 ${symmetry.maxMultiplicity} 次。`,
);
for (const side of sides) {
  const value = symmetry.bySide[side];
  lines.push(
    `  ${side === 'A-first' ? 'A 先手' : 'B 先手'}：${value.games} 局 → ${value.distinct} 种本质不同着法，` +
      `冗余 ${value.redundant} 局`,
  );
}
lines.push('');
lines.push('--- 去重后各计一局（仅作独立样本参考，不替代上面的原始对局口径）---');
lines.push(tallyLine('按完全同局去重', uniqueExactTally));
lines.push(tallyLine('按对称同局去重', uniqueSymmetryTally));

console.log(lines.join('\n'));

const jsonPath = option('json');
if (jsonPath) {
  const abs = path.resolve(jsonPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\nJSON 报告已写入 ${path.relative(process.cwd(), abs)}`);
}

const markdownPath = option('markdown');
if (markdownPath) {
  const md: string[] = [];
  md.push('# SIN AI v3 vs 仓库 hard：单批次结果与重复对局统计');
  md.push('');
  md.push(`- 输入：\`${path.basename(inputPath)}\``);
  md.push(`- 配置：${size}³ 四子棋，空盘开局（随机开局 ${run.config.openingPlies} 手），每步上限 ${run.config.budgetMs}ms，${run.config.mode}/${run.config.difficulty}，${run.config.workers} 进程并行，种子 ${run.config.seed}`);
  md.push(`- A = ${run.config.a}（sin-ai-v3）；B = ${run.config.b}（仓库 hard）`);
  md.push('');
  md.push('## 胜负统计');
  md.push('');
  md.push('| 口径 | 局数 | SIN 胜 | hard 胜 | 和棋 | SIN 得分率 | SIN 平均每局手数 |');
  md.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  md.push(`| 原始全部对局（含重复，逐局计入） | ${rawTally.games} | ${rawTally.aWins} | ${rawTally.bWins} | ${rawTally.draws} | ${pct(rawTally.aScoreRate)} | ${rawTally.averagePlies.toFixed(1)} |`);
  md.push(`| 按完全同局去重后各计一局 | ${uniqueExactTally.games} | ${uniqueExactTally.aWins} | ${uniqueExactTally.bWins} | ${uniqueExactTally.draws} | ${pct(uniqueExactTally.aScoreRate)} | ${uniqueExactTally.averagePlies.toFixed(1)} |`);
  md.push(`| 按对称同局去重后各计一局 | ${uniqueSymmetryTally.games} | ${uniqueSymmetryTally.aWins} | ${uniqueSymmetryTally.bWins} | ${uniqueSymmetryTally.draws} | ${pct(uniqueSymmetryTally.aScoreRate)} | ${uniqueSymmetryTally.averagePlies.toFixed(1)} |`);
  md.push('');
  md.push('分先后手（原始全部对局逐局计入）：');
  md.push('');
  md.push('| 谁先手 | 局数 | SIN 胜 | hard 胜 | 和棋 | SIN 得分率 | SIN 平均手数 |');
  md.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const side of sides) {
    const list = games.filter((game) => sideOf(game) === side);
    const value = tally(list);
    md.push(`| ${side === 'A-first' ? 'SIN（A 先手）' : 'hard（B 先手）'} | ${value.games} | ${value.aWins} | ${value.bWins} | ${value.draws} | ${pct(value.aScoreRate)} | ${value.averagePlies.toFixed(1)} |`);
  }
  md.push('');
  md.push('## 重复对局');
  md.push('');
  md.push('**口径 1：完全同局** = 先手方相同，且逐手列号完全相同。');
  md.push('');
  md.push(`- 不同对局：**${exact.distinct} / ${exact.total}**`);
  md.push(`- 重复组（同一着法出现 ≥2 次）：**${exact.repeatedGroups} 组**`);
  md.push(`- 落在重复组内的对局（含每组首局）：**${exact.gamesInRepeatedGroups} 局**`);
  md.push(`- 冗余重复（超出首次出现的重放局数）：**${exact.redundant} 局**`);
  md.push(`- 单一着法最高重复次数：**${exact.maxMultiplicity} 次**`);
  md.push('');
  md.push('| 先手方 | 总局数 | 不同着法（完全同局口径） | 重复组 | 冗余重复 | 不同本质着法（对称口径） |');
  md.push('| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const side of sides) {
    const e = exact.bySide[side];
    const s = symmetry.bySide[side];
    md.push(`| ${side === 'A-first' ? 'SIN（A 先手）' : 'hard（B 先手）'} | ${e.games} | ${e.distinct} | ${e.repeatedGroups} | ${e.redundant} | ${s.distinct} |`);
  }
  md.push('');
  if (exactRepeated.length) {
    md.push('### 完全同局重复组明细');
    md.push('');
    md.push('| 重复次数 | 先手方 | 结果 | 手数 | 对局 id | 各组单局用时（ms） |');
    md.push('| ---: | --- | --- | ---: | --- | --- |');
    for (const group of exactRepeated) {
      md.push(`| ${group.count} | ${group.side === 'A-first' ? 'SIN（A 先手）' : 'hard（B 先手）'} | ${winnerLabel(group.winner)} | ${group.plies} | ${group.gameIds.join(', ')} | ${group.ms.join(', ')} |`);
    }
    md.push('');
  }
  md.push('**口径 2：对称同局** = 先手方与棋子颜色不变，允许整盘棋在 xy 平面做 8 种对称变换（D4）后逐手相同。');
  md.push('');
  md.push(`- 本质不同对局（按对称归并）：**${symmetry.distinct} / ${symmetry.total}**`);
  md.push(`- 相对口径 1 额外合并：**${exact.distinct - symmetry.distinct} 种**`);
  md.push(`- 对称重复组：**${symmetry.repeatedGroups} 组**；落在重复组内的对局：**${symmetry.gamesInRepeatedGroups} 局**；冗余重复：**${symmetry.redundant} 局**；最高重复：**${symmetry.maxMultiplicity} 次**`);
  md.push('');
  md.push('> 原始对局的结果按实际出现次数全部计入；「去重后」行只是把每种着法压成一个独立样本，供判断有效样本量，不替代原始统计。');
  md.push('');
  const abs = path.resolve(markdownPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${md.join('\n')}\n`);
  console.log(`Markdown 报告已写入 ${path.relative(process.cwd(), abs)}`);
}
