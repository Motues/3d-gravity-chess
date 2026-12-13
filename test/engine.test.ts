/**
 * 引擎内部一致性 + 战术正确性。
 *
 * 最要紧的一条：`Position` 里增量维护的「一步成线点」必须和暴力落子判定完全一致，
 * 否则 AI 会以为自己能赢（或以为对手能赢），下出送死的棋。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkWin, createGrid, dropZ, type Grid, type Player } from '../src/game';
import { winLength } from '../src/engine';
import { geometryFor } from '../src/engine/geometry';
import { positionFromNested } from '../src/engine/position';
import { findDoubleThreat, searchRoot } from '../src/engine/search';
import { vcfSearch, vctSearch } from '../src/engine/threat';
import { bookEntry, bookLookup, hasBook, transformColumn } from '../src/engine/book';
import { BOOK_DATA } from '../src/engine/book-data';

const SIZES: Array<5 | 6> = [5, 6];

function randomGrid(size: number, plies: number, seed: number): Grid | null {
  let state = seed >>> 0;
  const rand = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const grid = createGrid(size);
  let player: Player = 1;
  for (let i = 0; i < plies; i += 1) {
    const moves: Array<[number, number]> = [];
    for (let x = 0; x < size; x += 1) {
      for (let y = 0; y < size; y += 1) {
        if (dropZ(grid, x, y) >= 0) moves.push([x, y]);
      }
    }
    if (!moves.length) break;
    const [x, y] = moves[Math.floor(rand() * moves.length)];
    const z = dropZ(grid, x, y);
    grid[x][y][z] = player;
    if (checkWin(grid, x, y, z, player)) return null;
    player = player === 1 ? 2 : 1;
  }
  return grid;
}

test('增量「一步成线点」与暴力判定逐格一致', () => {
  for (const size of SIZES) {
    const win = winLength(size);
    let checked = 0;
    for (let seed = 1; seed <= 120; seed += 1) {
      const grid = randomGrid(size, 4 + (seed % (size * size)), seed);
      if (!grid) continue;
      const pos = positionFromNested(grid, size, win);

      for (let col = 0; col < size * size; col += 1) {
        if (pos.heights[col] >= size) continue;
        const x = col % size;
        const y = (col / size) | 0;
        const cell = pos.dropCell(col);

        for (const player of [1, 2] as const) {
          const z = dropZ(grid, x, y);
          grid[x][y][z] = player;
          const brute = checkWin(grid, x, y, z, player) !== null;
          grid[x][y][z] = 0;

          const incremental = (player === 1 ? pos.threat1[cell] : pos.threat2[cell]) > 0;
          assert.equal(
            incremental,
            brute,
            `${size}^3 seed=${seed} (${x},${y}) player=${player}: 增量=${incremental} 暴力=${brute}`,
          );
          assert.equal(pos.winsAt(player, cell), brute, 'winsAt 应与暴力判定一致');
          checked += 1;
        }
      }
    }
    assert.ok(checked > 1000, `样本太少：${checked}`);
  }
});

test('make / unmake 之后局面完全复原', () => {
  for (const size of SIZES) {
    const win = winLength(size);
    const grid = randomGrid(size, 10, 7 + size);
    assert.ok(grid);
    const pos = positionFromNested(grid, size, win);

    const before = {
      hash: pos.hash,
      hashHi: pos.hashHi,
      stones: pos.stones,
      eval: pos.evaluate(1),
      heights: Array.from(pos.heights),
      cells: Array.from(pos.cells),
      threat1: Array.from(pos.threat1),
      threat2: Array.from(pos.threat2),
      setup1: Array.from(pos.setup1),
      setup2: Array.from(pos.setup2),
      winMoves1: pos.winMoves(1),
      winMoves2: pos.winMoves(2),
    };

    const played: number[] = [];
    for (let step = 0; step < 40; step += 1) {
      const legal: number[] = [];
      for (let col = 0; col < size * size; col += 1) {
        if (pos.heights[col] < size) legal.push(col);
      }
      if (!legal.length) break;
      const col = legal[(step * 7 + 3) % legal.length];
      const player: Player = step % 2 === 0 ? 1 : 2;
      pos.make(col, player);
      // 必杀点汇总是「列顶过滤」后的值，必须与逐列暴力数出来的一致。
      for (const side of [1, 2] as const) {
        let brute = 0;
        for (let c = 0; c < size * size; c += 1) {
          if (pos.heights[c] >= size) continue;
          const cell = c * size + pos.heights[c];
          if ((side === 1 ? pos.threat1[cell] : pos.threat2[cell]) > 0) brute += 1;
        }
        assert.equal(pos.winMoves(side), brute, `${size}^3 step=${step} p${side} winMoves 汇总`);
      }
      played.push(col);
    }

    while (played.length) {
      const col = played.pop() as number;
      const player: Player = played.length % 2 === 0 ? 1 : 2;
      pos.unmake(col, player);
    }

    assert.equal(pos.hash, before.hash, 'hash 必须复原');
    assert.equal(pos.hashHi, before.hashHi, 'hashHi 必须复原');
    assert.equal(pos.stones, before.stones, '棋子数必须复原');
    assert.ok(
      Math.abs(pos.evaluate(1) - before.eval) < 1e-6,
      `评估必须复原：${pos.evaluate(1)} vs ${before.eval}`,
    );
    assert.deepEqual(Array.from(pos.heights), before.heights);
    assert.deepEqual(Array.from(pos.cells), before.cells);
    assert.deepEqual(Array.from(pos.threat1), before.threat1, 'threat1 必须复原');
    assert.deepEqual(Array.from(pos.threat2), before.threat2, 'threat2 必须复原');
    assert.deepEqual(Array.from(pos.setup1), before.setup1, 'setup1 必须复原');
    assert.deepEqual(Array.from(pos.setup2), before.setup2, 'setup2 必须复原');
    assert.equal(pos.winMoves(1), before.winMoves1);
    assert.equal(pos.winMoves(2), before.winMoves2);
  }
});

test('make 的返回值与 checkWin 一致', () => {
  for (const size of SIZES) {
    const win = winLength(size);
    for (let seed = 1; seed <= 60; seed += 1) {
      const grid = randomGrid(size, 6 + (seed % 24), seed * 3);
      if (!grid) continue;
      const pos = positionFromNested(grid, size, win);
      for (let col = 0; col < size * size; col += 1) {
        if (pos.heights[col] >= size) continue;
        const x = col % size;
        const y = (col / size) | 0;
        const z = dropZ(grid, x, y);
        grid[x][y][z] = 2;
        const brute = checkWin(grid, x, y, z, 2) !== null;
        grid[x][y][z] = 0;

        const won = pos.make(col, 2);
        pos.unmake(col, 2);
        assert.equal(won, brute, `${size}^3 seed=${seed} col=${col}`);
      }
    }
  }
});

/** 把棋盘按对称变换 ti 重排：棋子 (x,y,z) → (t(x,y), z)。 */
function transformedBoard(board: number[][][], size: number, transform: number): number[][][] {
  const out: number[][][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => new Array<number>(size).fill(0)),
  );
  for (let x = 0; x < size; x += 1) {
    for (let y = 0; y < size; y += 1) {
      const from = y * size + x;
      const to = transformColumn(from, transform, size);
      const tx = to % size;
      const ty = (to / size) | 0;
      for (let z = 0; z < size; z += 1) out[tx][ty][z] = board[x][y][z];
    }
  }
  return out;
}

test('开局库记录在 8 种对称变换下是同一个键', () => {
  const size = 5;
  const win = winLength(size);
  const board: number[][][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => new Array<number>(size).fill(0)),
  );
  // 特意做成不对称的形状。
  board[0][1][0] = 1;
  board[1][2][0] = 2;
  board[3][0][0] = 1;
  board[4][3][0] = 2;
  board[1][2][1] = 1;

  const pos = positionFromNested(board, size, win);
  const col = 0 * size + 2;
  const [baseKey, baseStored] = bookEntry(pos, 2, [col]);

  for (let transform = 0; transform < 8; transform += 1) {
    const rotated = transformedBoard(board, size, transform);
    const rotatedPos = positionFromNested(rotated, size, win);
    const rotatedCol = transformColumn(col, transform, size);
    const [key, stored] = bookEntry(rotatedPos, 2, [rotatedCol]);
    assert.equal(key, baseKey, `变换 ${transform} 的键应当一致`);
    assert.equal(stored, baseStored, `变换 ${transform} 的库内列号应当一致`);
  }
});

test('开局库命中时给出合法落点', () => {
  for (const size of SIZES) {
    if (!hasBook(size)) continue;
    const win = winLength(size);
    let board: number[][][] = Array.from({ length: size }, () =>
      Array.from({ length: size }, () => new Array<number>(size).fill(0)),
    );

    // 沿「库推荐路线」走几手，每一步都能查到就验证落点合法。
    for (let ply = 0; ply < 4; ply += 1) {
      const player = ply % 2 === 0 ? 1 : 2;
      const pos = positionFromNested(board, size, win);
      const col = bookLookup(pos, player);
      if (col < 0) break;
      assert.ok(col >= 0 && col < size * size, '列号必须在范围内');
      assert.ok(pos.heights[col] < size, '库给的列必须还能落子');

      const x = col % size;
      const y = (col / size) | 0;
      board[x][y][ply === 0 ? 0 : board[x][y].filter((v) => v !== 0).length] = player;
    }
  }
});

test('增量威胁表与暴力重算一致（成线点 / 双杀点）', () => {
  for (const size of SIZES) {
    const win = winLength(size);
    const geo = geometryFor(size, win);
    for (let seed = 1; seed <= 80; seed += 1) {
      const grid = randomGrid(size, 3 + (seed % (size * size + 4)), seed);
      if (!grid) continue;
      const pos = positionFromNested(grid, size, win);

      for (const player of [1, 2] as const) {
        // 一级：落下即胜的点数
        let bruteWins = 0;
        const bruteSetup = new Array<number>(pos.geo.cellCount).fill(0);
        for (let col = 0; col < size * size; col += 1) {
          const x = col % size;
          const y = (col / size) | 0;
          const z = dropZ(grid, x, y);
          if (z < 0) continue;
          grid[x][y][z] = player;
          if (checkWin(grid, x, y, z, player)) bruteWins += 1;
          grid[x][y][z] = 0;
        }
        assert.equal(pos.winMoves(player), bruteWins, `${size}^3 seed=${seed} p${player} winMoves`);

        // 二级：把每个窗口的「差两子、两个空格」摊到两个空格上。
        // 第十二轮（P2.1）起 setup 表不再过滤「补点现在能不能落」，
        // 精确性交给 findDoubleThreat 的 make 复核；这里按窗口记账逐格比对。
        for (let w = 0; w < geo.windowCount; w += 1) {
          let mine = 0;
          let theirs = 0;
          const empties: number[] = [];
          for (let k = 0; k < win; k += 1) {
            const cell = geo.windows[w * win + k];
            const value = pos.cells[cell];
            if (value === player) mine += 1;
            else if (value !== 0) theirs += 1;
            else empties.push(cell);
          }
          if (theirs > 0 || mine !== win - 2) continue;
          const [a, b] = empties;
          bruteSetup[a] += 1;
          bruteSetup[b] += 1;
        }
        for (let cell = 0; cell < pos.geo.cellCount; cell += 1) {
          assert.equal(
            pos.setupAt(player, cell),
            bruteSetup[cell],
            `${size}^3 seed=${seed} p${player} cell=${cell} setup`,
          );
        }
        let bruteSetups = 0;
        let bruteDouble = 0;
        for (const value of bruteSetup) {
          if (value > 0) bruteSetups += 1;
          if (value >= 2) bruteDouble += 1;
        }
        assert.equal(
          pos.doubleSetupMoves(player),
          bruteDouble,
          `${size}^3 seed=${seed} p${player} doubleSetup`,
        );

        // 双杀候选的完备性：在自己还没有成线点时，一手造出两个成线点的格子 setup 必然 >= 2。
        // （已经有成线点时搜索早已终局，findDoubleThreat 也只在这种局面之外被调用。）
        if (pos.winMoves(player) === 0) {
          for (let col = 0; col < size * size; col += 1) {
            if (pos.heights[col] >= size) continue;
            const cell = col * size + pos.heights[col];
            const before = pos.setupAt(player, cell);
            pos.make(col, player);
            const double = pos.winMoves(player) >= 2;
            pos.unmake(col, player);
            if (double) {
              assert.ok(before >= 2, `${size}^3 seed=${seed} p${player} (${cell}) 双杀点 setup=${before}`);
            }
          }
        }
      }
    }
  }
});

test('开局库每条记录的备选着法：数量 1–3、互不相同、都在棋盘内', () => {
  for (const size of SIZES) {
    const entries = (BOOK_DATA as Record<number, ReadonlyArray<readonly [number, ...number[]]>>)[size];
    if (!entries) continue;
    let multi = 0;
    for (const [key, ...cols] of entries) {
      assert.ok(Number.isInteger(key), '键必须是整数');
      assert.ok(cols.length >= 1 && cols.length <= 3, `${size}^3 键 ${key} 有 ${cols.length} 个备选`);
      assert.equal(new Set(cols).size, cols.length, `${size}^3 键 ${key} 备选重复`);
      for (const col of cols) {
        assert.ok(col >= 0 && col < size * size, `${size}^3 键 ${key} 列号越界：${col}`);
      }
      if (cols.length > 1) multi += 1;
    }
    assert.ok(multi > 0, `${size}^3 应当有若干「多备选」局面`);
  }
});

test('双杀复核：不允许「落子后反而给对手造出成线点」的假双杀', () => {
  for (const size of SIZES) {
    const win = winLength(size);
    let found = 0;
    for (let seed = 1; seed <= 120; seed += 1) {
      const grid = randomGrid(size, 3 + (seed % (size * size + 6)), seed);
      if (!grid) continue;
      const pos = positionFromNested(grid, size, win);
      for (const player of [1, 2] as const) {
        const col = findDoubleThreat(pos, player);
        if (col < 0) continue;
        found += 1;
        pos.make(col, player);
        assert.ok(pos.winMoves(player) >= 2, `${size}^3 seed=${seed} 双杀点应当留下两个成线点`);
        assert.equal(
          pos.winMoves(3 - player),
          0,
          `${size}^3 seed=${seed} 双杀点把对手的成线点也造出来了（对手先赢）`,
        );
        pos.unmake(col, player);
      }
    }
    assert.ok(found > 0, `${size}^3 样本里应当出现双杀点`);
  }
});

test('近分带重搜：备选分数都在带宽内、都标成精确，且落点合法', () => {
  const size = 5;
  const win = winLength(size);
  const band = 30;
  const blank = (): number[][][] =>
    Array.from({ length: size }, () =>
      Array.from({ length: size }, () => new Array<number>(size).fill(0)),
    );
  // 近分带只在「局面还很空、很多手几乎等价」时才有多备选，用开局局面来测。
  const boards = [blank()];
  const one = blank();
  one[2][2][0] = 1;
  boards.push(one);
  const two = blank();
  two[2][2][0] = 1;
  two[1][2][0] = 2;
  boards.push(two);

  let checked = 0;
  for (const board of boards) {
    const pos = positionFromNested(board, size, win);
    // 用节点上限而不是时间上限：这类「跑了几个根着法」的断言不该受机器快慢影响。
    const result = searchRoot(pos, pos.stones === 0 ? 1 : 2, {
      deadline: performance.now() + 120_000,
      budgetMs: 120_000,
      nodeLimit: 1_500_000,
      maxDepth: 10,
      width: 99,
      jitter: 0,
      randomRate: 0,
      nearEqualBand: band,
    });
    if (result.score > 1e6) continue; // 必胜局面走的是强制手捷径
    const exact = result.scores.filter((s) => s.exact);
    if (exact.length < 2) continue; // 这一轮没跑完，或带宽内只有它自己
    checked += 1;

    const top = Math.max(...exact.map((s) => s.score));
    for (const entry of exact) {
      assert.ok(
        top - entry.score <= band + 1e-6,
        `备选 ${entry.col} 的分数 ${entry.score} 超出带宽（top=${top}）`,
      );
      assert.ok(pos.heights[entry.col] < size, `备选 ${entry.col} 必须还能落子`);
    }
  }

  assert.ok(checked > 0, '应当至少有一个局面跑出多备选');
});

/**
 * aspiration 窗口只影响「每层从多宽的窗口开始」，不能影响结论。
 *
 * 做法：把搜索限制在固定深度（不撞节点上限、不撞时间上限），三种窗口配置必须
 * 给出同样的着法与分数。窗口过窄时引擎会放大重搜，最终仍然收敛到同一个值 ——
 * 这条断言就是方案 §8.8 说的「partial 层与 aspiration 混用」的守门员。
 */
test('aspiration 窗口不改变「搜完同一深度」的结论', () => {
  const size = 5;
  const win = winLength(size);
  const windows = [0, 25, 2000];
  let checked = 0;
  for (let seed = 1; seed <= 6; seed += 1) {
    const grid = randomGrid(size, 6, seed);
    if (!grid) continue;
    const pos = positionFromNested(grid, size, win);
    if (pos.winMoves(1) > 0 || pos.winMoves(2) > 0) continue;
    const player: Player = pos.stones % 2 === 0 ? 1 : 2;
    const results = windows.map((aspirationWindow) =>
      searchRoot(pos, player, {
        deadline: performance.now() + 120_000,
        budgetMs: 120_000,
        nodeLimit: 6_000_000,
        maxDepth: 4,
        width: 12,
        jitter: 0,
        randomRate: 0,
        reuseTableAge: 0,
        aspirationWindow,
      }),
    );
    if (results.some((result) => result.depth < 4 || Math.abs(result.score) > 1e6)) continue;
    checked += 1;
    for (let i = 1; i < results.length; i += 1) {
      assert.equal(
        results[i].score,
        results[0].score,
        `seed=${seed} 窗口 ${windows[i]} 的分数与窗口 ${windows[0]} 不一致`,
      );
      assert.equal(
        results[i].col,
        results[0].col,
        `seed=${seed} 窗口 ${windows[i]} 的着法与窗口 ${windows[0]} 不一致`,
      );
    }
  }
  assert.ok(checked > 0, '应当至少有一个局面能搜完 4 层');
});

/** 2 路桶与单槽直接映射在完整深度下必须给出同样的结论。 */
test('置换表桶宽不影响完整深度下的结论', () => {
  const size = 5;
  const win = winLength(size);
  let checked = 0;
  for (let seed = 11; seed <= 16; seed += 1) {
    const grid = randomGrid(size, 5, seed);
    if (!grid) continue;
    const pos = positionFromNested(grid, size, win);
    if (pos.winMoves(1) > 0 || pos.winMoves(2) > 0) continue;
    const player: Player = pos.stones % 2 === 0 ? 1 : 2;
    const options = {
      deadline: performance.now() + 120_000,
      budgetMs: 120_000,
      nodeLimit: 6_000_000,
      maxDepth: 4,
      width: 12,
      jitter: 0,
      randomRate: 0,
      reuseTableAge: 0,
      aspirationWindow: 0,
    };
    const wide = searchRoot(pos, player, { ...options, ttLanes: 2 });
    const single = searchRoot(pos, player, { ...options, ttLanes: 1 });
    if (wide.depth < 4 || single.depth < 4) continue;
    checked += 1;
    assert.equal(single.score, wide.score, `seed=${seed} 单槽与 2 路桶的分数不一致`);
    assert.equal(single.col, wide.col, `seed=${seed} 单槽与 2 路桶的着法不一致`);
  }
  assert.ok(checked > 0, '应当至少有一个局面能搜完 4 层');
});

/**
 * VCF / VCT 返回的着法必须真的是「强制手」：
 *  - 列必须合法；
 *  - 落下后要么直接成线，要么至少有一个成线点，且对手没有任何成线点。
 */
test('VCF / VCT 命中的着法都是真威胁（不送对手先赢）', () => {
  const size = 5;
  const win = winLength(size);
  const limits = { deadline: 0, nodeLimit: 400_000, maxPlies: 20, width: 12 };
  let hits = 0;
  for (let seed = 1; seed <= 80; seed += 1) {
    const grid = randomGrid(size, 4 + (seed % 20), seed);
    if (!grid) continue;
    const pos = positionFromNested(grid, size, win);
    for (const player of [1, 2] as const) {
      const vcf = vcfSearch(pos, player, { ...limits, deadline: performance.now() + 200 });
      const vct = vctSearch(pos, player, { ...limits, deadline: performance.now() + 200 });
      for (const [kind, col] of [['vcf', vcf], ['vct', vct]] as const) {
        if (col < 0) continue;
        hits += 1;
        assert.ok(col >= 0 && col < pos.columnCount, `${kind} seed=${seed} 列号越界`);
        assert.ok(pos.heights[col] < size, `${kind} seed=${seed} 返回了已满的列`);
        const won = pos.make(col, player);
        if (kind === 'vcf' || won) {
          assert.ok(
            won || pos.winMoves(player) >= 1,
            `${kind} seed=${seed} 落子后既没成线也没有成线点`,
          );
        }
        // 已经成线就结束了（此时对手有几个成线点都无所谓）。
        if (!won) {
          assert.equal(
            pos.winMoves(3 - player),
            0,
            `${kind} seed=${seed} 落子后把成线点送给了对手`,
          );
        }
        pos.unmake(col, player);
      }
    }
  }
  assert.ok(hits > 0, '样本里应当出现强制链命中');
});

/**
 * 强制链置换表只做剪枝，不能改变结论（含「无必胜」这种否定结论）。
 *
 * 这里刻意把层数压到 8、宽度压到 8：两层搜索都必须**跑完**，
 * 否则「没算完 → 返回 -1」会被误读成「没有必胜」（见方案 §8.3 的排查项）。
 */
test('VCF 置换表不改变结论', () => {
  const size = 5;
  const win = winLength(size);
  let compared = 0;
  let wins = 0;
  for (let seed = 1; seed <= 60; seed += 1) {
    const grid = randomGrid(size, 4 + (seed % 18), seed);
    if (!grid) continue;
    const pos = positionFromNested(grid, size, win);
    for (const player of [1, 2] as const) {
      const base = { deadline: 0, nodeLimit: 10_000_000, maxPlies: 8, width: 8 };
      const plain = vcfSearch(pos, player, { ...base, deadline: performance.now() + 10_000, tableBits: 0 });
      const hashed = vcfSearch(pos, player, { ...base, deadline: performance.now() + 10_000 });
      compared += 1;
      if (plain >= 0) wins += 1;
      assert.equal(
        hashed >= 0,
        plain >= 0,
        `seed=${seed} 玩家 ${player}：置换表把「${plain >= 0 ? '有胜' : '无胜'}」判成了「${hashed >= 0 ? '有胜' : '无胜'}」`,
      );
    }
  }
  assert.ok(compared > 0);
  assert.ok(wins > 0, '样本里应当出现若干必胜');
});
