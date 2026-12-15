/**
 * 局面：扁平棋盘 + 增量维护的窗口计数 / 分数 / 威胁表 / 哈希。
 *
 * 第十二轮（P2.1）把「可落空位数」从窗口状态里拿掉，于是落一子只结算
 * **包含该格**的窗口（5³ 约 9.7 个），不再需要第二遍「新顶格变得可落」的结算
 * （原来那遍同样要碰 ~9.7 个窗口，占 make/unmake 的三分之一）。
 *
 *  - 每个窗口维护两个整数：
 *      key      `己方子数 × 步长 + 对方子数`（步长 = win + 1，两字段互不进位，
 *               落一子只是加一个常数：己方 +步长、对方 +1；满窗键恰好是
 *               `win × 步长`（黑胜）或 `win`（白胜），连子数都不用另存）；
 *      leftSum  所有空格编号之和 —— 只剩一个空位时它就是这个空位本身，
 *               于是「补点在哪」是查出来的，不用扫窗口（借自 sin-ai.js 的 left）；
 *  - 分数与威胁归属全部预计算成表：
 *      net[key]    = 该窗口对「己方视角」的净价值 S[key] - S[对调后的键]；
 *      codes[key]  = 一级威胁归属（落下即胜的一方）+ 4 × 二级威胁归属（造双杀的一方）。
 *    每个窗口的结算只有两次表查询和一次常数加法，没有乘法、没有函数调用。
 *  - 威胁登记改成 sin-ai.js 那样「记在所有空格上，查询时看列顶」：
 *      一级（成线点）：窗口已有 win-1 子、对手 0 子 → 唯一空格是成线点；
 *      二级（活二补点）：窗口已有 win-2 子、对手 0 子 → 两个空格都是「补上后
 *        另一个变成成线点」的候选，精确性留给 findDoubleThreat 的 make 复核。
 *    这样做的好处是「某格第一次变得可落」不再需要改任何窗口状态；代价是
 *    winMoves / setupMoves 这些汇总量要按「列顶」过滤，见 creditWin 与 make。
 *  - 评估不再是「窗口里有几个能落的空位」，而是按窗口内子数计分（仍然是
 *    两级威胁 + 静态位置分 + 净窗口分）。这个口径变化用配对 A/B 验证过。
 */

import { geometryFor, type Geometry } from './geometry';
import { zobristFor, type ZobristTable } from './zobrist';
import { DEFAULT_EVAL, makeWeights, type EvalParams } from './params';
import { rankTables } from './order';

/** 终局分：任何静态评估都必须远小于它，保证「胜负 > 局面好坏」。 */
export const WIN_SCORE = 1e7;

/** 窗口内某方有 k 子时的基础权重（下标是子数）。 */
function sideScore(
  mine: number,
  theirs: number,
  win: number,
  weights: Float64Array,
  openBonus: number,
  nearWin: number,
): number {
  if (mine === 0 || theirs > 0) return 0;
  if (mine === win) return WIN_SCORE;
  if (mine === win - 1) return nearWin;
  return weights[mine] * openBonus;
}

/**
 * 每个 (连珠长度, 评估参数) 一份的窗口查表。
 *
 * `codes` 把两级威胁归属压进一个字节：低 2 位是一级（0 无 / 1 黑 / 2 白），
 * 高 4 位是二级。热路径里一次读数就能同时判两级，省掉两轮条件判断。
 */
interface WindowTables {
  /** net[(mine * stride + theirs)]，己方视角的净价值。 */
  readonly net: Float64Array;
  readonly codes: Int8Array;
}

const TABLE_CACHE = new WeakMap<EvalParams, Map<number, WindowTables>>();

function buildTables(win: number, params: EvalParams): WindowTables {
  const stride = win + 1;
  const size = stride * stride;
  const weights = makeWeights(win, params);
  const score = new Float64Array(size);
  const codes = new Int8Array(size);
  for (let mine = 0; mine <= win; mine += 1) {
    for (let theirs = 0; theirs <= win; theirs += 1) {
      const key = mine * stride + theirs;
      score[key] = sideScore(mine, theirs, win, weights, params.openBonus, params.nearWin);
      // 一级：已有 win-1 子、对手 0 子 → 唯一空格落下即胜。
      // 二级：差两子、对手 0 子 → 补上其中一个空格后另一个变成一级威胁。
      let code = 0;
      if (theirs === 0) {
        if (mine === win - 1) code = 1;
        else if (mine === win - 2) code = 4;
      } else if (mine === 0) {
        if (theirs === win - 1) code = 2;
        else if (theirs === win - 2) code = 8;
      }
      codes[key] = code;
    }
  }
  // 折成净价值：同一个窗口对两方一正一负，评估里只用到差值。
  const net = new Float64Array(size);
  for (let mine = 0; mine <= win; mine += 1) {
    for (let theirs = 0; theirs <= win; theirs += 1) {
      const key = mine * stride + theirs;
      net[key] = score[key] - score[theirs * stride + mine];
    }
  }
  return { net, codes };
}

function tablesFor(win: number, params: EvalParams): WindowTables {
  let byWin = TABLE_CACHE.get(params);
  if (!byWin) {
    byWin = new Map<number, WindowTables>();
    TABLE_CACHE.set(params, byWin);
  }
  let tables = byWin.get(win);
  if (!tables) {
    tables = buildTables(win, params);
    byWin.set(win, tables);
  }
  return tables;
}

export class Position {
  readonly geo: Geometry;
  readonly size: number;
  readonly win: number;
  readonly stride: number;
  readonly columnCount: number;
  readonly zob: ZobristTable;
  private readonly staticScale: number;
  private readonly maxEval: number;
  private readonly winMoveValue: number;
  private readonly doubleSetupValue: number;
  private readonly setupValue: number;

  /** 查表用：窗口键对应的净价值与两级威胁归属。 */
  private readonly netTable: Float64Array;
  private readonly codeTable: Int8Array;
  /** 排序用的两张表（黑方 / 白方视角），与 `keys` 同下标。 */
  readonly rank1: Int16Array;
  readonly rank2: Int16Array;

  readonly cells: Uint8Array;
  readonly heights: Uint8Array;

  /** 每个窗口的查表下标；落一子只是加上一个常数。 */
  readonly keys: Int32Array;
  /** 每个窗口所有空格编号之和；只剩一个空位时它就是那个空位。 */
  private readonly leftSum: Int16Array;

  /** 每格「落下即胜」的窗口数（记在所有空格上，查询时只认列顶）。 */
  readonly threat1: Uint8Array;
  readonly threat2: Uint8Array;
  /** 每格「落下后至少造出一个成线点」的窗口数（活二 / 活三的补点）。 */
  readonly setup1: Uint8Array;
  readonly setup2: Uint8Array;

  /** 每个窗口当前把二级威胁记在哪一方、哪两格上（0 = 不构成威胁）。 */
  private readonly setupSide: Uint8Array;
  private readonly setupA: Int16Array;
  private readonly setupB: Int16Array;
  /** 「差两子」窗口的两个空格（二级威胁重算时省掉一次扫窗口）。 */
  private readonly emptyA: Int16Array;
  private readonly emptyB: Int16Array;

  /** 汇总：几处「落下即胜」/「能造出成线点」/「能造出双威胁」。 */
  winMoves1 = 0;
  winMoves2 = 0;
  setupMoves1 = 0;
  setupMoves2 = 0;
  doubleSetup1 = 0;
  doubleSetup2 = 0;

  /** 所有窗口「己方视角净价值」之和（evaluate 直接用，省掉每个窗口算两遍）。 */
  private net = 0;
  private pos1 = 0;
  private pos2 = 0;
  /** 32 位主键：开局库与置换表槽位都用它。 */
  hash = 0;
  /** 第二套 32 位随机数，只给置换表做二次校验（等价 64 位键，见 §十一）。 */
  hashHi = 0;
  stones = 0;
  /** make / unmake 期间跳过这一列的「必杀点汇总」更新（见 creditWin）。 */
  private skipCol = -1;

  constructor(geo: Geometry, params: EvalParams = DEFAULT_EVAL) {
    this.geo = geo;
    this.size = geo.size;
    this.win = geo.win;
    this.stride = geo.win + 1;
    this.columnCount = geo.columnCount;
    this.zob = zobristFor(geo.size);
    this.staticScale = params.staticScale;
    this.winMoveValue = params.winMove;
    this.doubleSetupValue = params.doubleSetup;
    this.setupValue = params.setupMove;
    this.maxEval = Math.max(params.doubleSetup * 3, 600_000);

    const win = geo.win;
    const tables = tablesFor(win, params);
    this.netTable = tables.net;
    this.codeTable = tables.codes;
    const ranks = rankTables(win);
    this.rank1 = ranks.rank;
    this.rank2 = ranks.mirrored;

    this.cells = new Uint8Array(geo.cellCount);
    this.heights = new Uint8Array(geo.columnCount);
    this.keys = new Int32Array(geo.windowCount);
    this.leftSum = new Int16Array(geo.windowCount);
    this.threat1 = new Uint8Array(geo.cellCount);
    this.threat2 = new Uint8Array(geo.cellCount);
    this.setup1 = new Uint8Array(geo.cellCount);
    this.setup2 = new Uint8Array(geo.cellCount);
    this.setupSide = new Uint8Array(geo.windowCount);
    this.setupA = new Int16Array(geo.windowCount).fill(-1);
    this.setupB = new Int16Array(geo.windowCount).fill(-1);
    this.emptyA = new Int16Array(geo.windowCount).fill(-1);
    this.emptyB = new Int16Array(geo.windowCount).fill(-1);

    // 空盘：所有窗口两方 0 子（键 = 0），空格之和固定。
    const windows = geo.windows;
    for (let w = 0; w < geo.windowCount; w += 1) {
      const base = w * win;
      let left = 0;
      for (let k = 0; k < win; k += 1) left += windows[base + k];
      this.leftSum[w] = left;
    }
  }

  /** 该列落子后的格子索引；-1 表示列已满。 */
  dropCell(col: number): number {
    const z = this.heights[col];
    return z < this.size ? col * this.size + z : -1;
  }

  isLegal(col: number): boolean {
    return this.heights[col] < this.size;
  }

  /** 该格是不是「落下即胜」。 */
  winsAt(player: number, cell: number): boolean {
    return (player === 1 ? this.threat1[cell] : this.threat2[cell]) > 0;
  }

  /** 该格落下后能造出几个成线点（0 = 不构成强制手）。 */
  setupAt(player: number, cell: number): number {
    return player === 1 ? this.setup1[cell] : this.setup2[cell];
  }

  /** 该方当前「落下即胜」的点数：>=2 就是对手堵不住的必胜。 */
  winMoves(player: number): number {
    return player === 1 ? this.winMoves1 : this.winMoves2;
  }

  /** 该方当前「能造出双威胁」的点数（近似，同一目标点会多算，判定时需复核）。 */
  doubleSetupMoves(player: number): number {
    return player === 1 ? this.doubleSetup1 : this.doubleSetup2;
  }

  /** 该方当前「能造出成线点」的落点数（即存在冲四着法）。 */
  setupMoves(player: number): number {
    return player === 1 ? this.setupMoves1 : this.setupMoves2;
  }

  /** 落子；返回是否立即成线。 */
  make(col: number, player: number): boolean {
    const geo = this.geo;
    const size = this.size;
    const z = this.heights[col];
    const cell = col * size + z;

    // 旧列顶马上要变成棋子：先把它对「必杀点汇总」的贡献摘掉。
    if (this.threat1[cell] > 0) this.winMoves1 -= 1;
    if (this.threat2[cell] > 0) this.winMoves2 -= 1;

    this.cells[cell] = player;
    this.heights[col] = z + 1;
    this.stones += 1;
    this.hash = (this.hash ^ this.zob.cells[cell * 2 + player - 1]) | 0;
    this.hashHi = (this.hashHi ^ this.zob.cellsHi[cell * 2 + player - 1]) | 0;
    if (player === 1) this.pos1 += geo.staticWeight[cell];
    else this.pos2 += geo.staticWeight[cell];

    // 键的变化：己方子数 +1 → 加一个步长；对方子数 +1 → 加一。
    const delta = player === 1 ? this.stride : 1;
    // 满窗键：黑方 win 子（对方 0 子）是 win×步长；白方是 win。
    const wonKey = player === 1 ? this.win * this.stride : this.win;

    let won = false;
    let net = this.net;
    this.skipCol = col;
    const start = geo.cellStart[cell];
    const end = geo.cellStart[cell + 1];
    for (let i = start; i < end; i += 1) {
      const w = geo.cellList[i];
      net += this.apply(w, delta, -cell);
      if (this.keys[w] === wonKey) won = true;
    }
    this.skipCol = -1;

    // 新顶格第一次变得可落：窗口状态没变，但它已有的威胁从现在起算「可下的必杀点」。
    if (z + 1 < size) {
      const nextCell = cell + 1;
      if (this.threat1[nextCell] > 0) this.winMoves1 += 1;
      if (this.threat2[nextCell] > 0) this.winMoves2 += 1;
    }
    this.net = net;

    return won;
  }

  /** 撤销刚才在 col 的落子。 */
  unmake(col: number, player: number): void {
    const geo = this.geo;
    const size = this.size;
    const z = this.heights[col] - 1;
    const cell = col * size + z;

    // 撤销前的列顶（如果有）先摘掉贡献。
    if (z + 1 < size) {
      const nextCell = cell + 1;
      if (this.threat1[nextCell] > 0) this.winMoves1 -= 1;
      if (this.threat2[nextCell] > 0) this.winMoves2 -= 1;
    }

    this.cells[cell] = 0;
    this.heights[col] = z;
    this.stones -= 1;
    this.hash = (this.hash ^ this.zob.cells[cell * 2 + player - 1]) | 0;
    this.hashHi = (this.hashHi ^ this.zob.cellsHi[cell * 2 + player - 1]) | 0;
    if (player === 1) this.pos1 -= geo.staticWeight[cell];
    else this.pos2 -= geo.staticWeight[cell];

    const delta = player === 1 ? -this.stride : -1;
    let net = this.net;
    this.skipCol = col;
    const start = geo.cellStart[cell];
    const end = geo.cellStart[cell + 1];
    for (let i = start; i < end; i += 1) {
      net += this.apply(geo.cellList[i], delta, cell);
    }
    this.skipCol = -1;

    // 还原后这一格重新成为列顶。
    if (this.threat1[cell] > 0) this.winMoves1 += 1;
    if (this.threat2[cell] > 0) this.winMoves2 += 1;
    this.net = net;
  }

  /**
   * 结算一个窗口的「落子 / 撤子」。
   *
   * `delta` 是查表下标的增量（己方子 +1 = +步长、对方子 +1 = +1），
   * `dLeft` 是空格编号和增量。子数不再单独存：窗口键里已经带着。
   * 分数用「旧键 → 新键」的查表差值累加，一级威胁用编码表比较前后归属，
   * 二级威胁只在「差两子」的窗口上按需重算（少数局面，单独成函数以免拖累快路径）。
   *
   * 返回本窗口的净分变化，由调用方加到一个局部变量上（`this.net` 只在首尾读写一次，
   * 免得每个窗口都把字段写回堆）。
   */
  private apply(w: number, delta: number, dLeft: number): number {
    const key = this.keys[w];
    const next = key + delta;
    this.keys[w] = next;

    const net = this.netTable;
    const delta1 = net[next] - net[key];

    const codeBefore = this.codeTable[key];
    const codeAfter = this.codeTable[next];

    // ---- 一级：落下即胜的点 ----
    const sideBefore = codeBefore & 3;
    const sideAfter = codeAfter & 3;
    if (sideBefore !== sideAfter) {
      const left = this.leftSum[w];
      if (sideBefore !== 0) this.creditWin(sideBefore, left, -1);
      if (sideAfter !== 0) this.creditWin(sideAfter, left + dLeft, 1);
    }
    this.leftSum[w] += dLeft;

    // ---- 二级：一手造出成线点的补点（只有「差两子」的窗口才需要知道两个空位） ----
    // 高 2 位是二级威胁归属：1 = 黑、2 = 白（code 4 / 8 右移两位正好是 1 / 2）。
    const setup = codeAfter >> 2;
    if (setup !== 0) this.refreshSetup(w, setup);
    else if (this.setupSide[w] !== 0) this.clearSetup(w);
    return delta1;
  }

  /** 扫一遍窗口找出两个空格，再交给 registerSetup。 */
  private refreshSetup(w: number, side: number): void {
    const windows = this.geo.windows;
    const cells = this.cells;
    const base = w * this.win;
    let cellA = -1;
    let cellB = -1;
    for (let k = 0; k < this.win; k += 1) {
      const cell = windows[base + k];
      if (cells[cell] !== 0) continue;
      if (cellA < 0) cellA = cell;
      else {
        cellB = cell;
        break;
      }
    }
    this.registerSetup(w, side, cellA, cellB);
  }

  /** 取消一个窗口的二级威胁登记。 */
  private clearSetup(w: number): void {
    const was = this.setupSide[w];
    if (was === 0) return;
    const counts = was === 1 ? this.setup1 : this.setup2;
    this.bumpSetup(was, counts, this.setupA[w], -1);
    this.bumpSetup(was, counts, this.setupB[w], -1);
    this.setupSide[w] = 0;
    this.setupA[w] = -1;
    this.setupB[w] = -1;
  }

  /**
   * 登记一个窗口的二级威胁：两个空格都是候选补点。
   *
   * 精确性（补上 A 之后 B 到底能不能落、算不算成线点）交给 findDoubleThreat
   * 的 make 复核；这里只做「这个窗口有两个空格」这一层的记账，和 sin-ai.js
   * 对威胁的粗粒度记账是同一个取舍。
   */
  private registerSetup(w: number, side: number, cellA: number, cellB: number): void {
    this.clearSetup(w);
    this.emptyA[w] = cellA;
    this.emptyB[w] = cellB;

    this.setupSide[w] = side;
    if (side !== 0 && cellB >= 0) {
      this.setupA[w] = cellA;
      this.setupB[w] = cellB;
      const counts = side === 1 ? this.setup1 : this.setup2;
      this.bumpSetup(side, counts, cellA, 1);
      this.bumpSetup(side, counts, cellB, 1);
    } else {
      this.setupA[w] = -1;
      this.setupB[w] = -1;
    }
  }

  /**
   * 维护「落下即胜」的按格计数与按列顶汇总。
   *
   * 威胁记在所有空格上，但只有「正好是该列当前可落点」的格子才算进 winMoves。
   * make / unmake 期间 `skipCol` 会跳过被操作的那一列：旧列顶的贡献已经先摘掉、
   * 新列顶的贡献在循环结束后按最终状态补上，避免中途重复计数。
   */
  private creditWin(side: number, cell: number, delta: number): void {
    const counts = side === 1 ? this.threat1 : this.threat2;
    const before = counts[cell];
    const after = before + delta;
    counts[cell] = after;

    const col = this.geo.cellCol[cell];
    if (col === this.skipCol) return;
    if (this.heights[col] !== this.geo.cellZ[cell]) return;
    if (side === 1) {
      if (before === 0 && after > 0) this.winMoves1 += 1;
      else if (before > 0 && after === 0) this.winMoves1 -= 1;
    } else if (before === 0 && after > 0) {
      this.winMoves2 += 1;
    } else if (before > 0 && after === 0) {
      this.winMoves2 -= 1;
    }
  }

  private bumpSetup(side: number, counts: Uint8Array, cell: number, delta: number): void {
    if (cell < 0) return;
    const before = counts[cell];
    const after = before + delta;
    counts[cell] = after;
    if (side === 1) {
      if (before === 0 && after > 0) this.setupMoves1 += 1;
      else if (before > 0 && after === 0) this.setupMoves1 -= 1;
      if (before < 2 && after >= 2) this.doubleSetup1 += 1;
      else if (before >= 2 && after < 2) this.doubleSetup1 -= 1;
    } else {
      if (before === 0 && after > 0) this.setupMoves2 += 1;
      else if (before > 0 && after === 0) this.setupMoves2 -= 1;
      if (before < 2 && after >= 2) this.doubleSetup2 += 1;
      else if (before >= 2 && after < 2) this.doubleSetup2 -= 1;
    }
  }

  /** 从 angle 视角的静态评估（越大越有利于 angle）。 */
  evaluate(angle: number): number {
    const other = 3 - angle;
    let value = angle === 1 ? this.net : -this.net;
    value +=
      (angle === 1 ? this.pos1 - this.pos2 : this.pos2 - this.pos1) * this.staticScale;
    value += this.threatValue(angle) - this.threatValue(other);
    const limit = this.maxEval;
    return value > limit ? limit : value < -limit ? -limit : value;
  }

  /** 威胁价值：必杀点 > 双杀点 > 强制手。 */
  private threatValue(side: number): number {
    const wins = side === 1 ? this.winMoves1 : this.winMoves2;
    const doubles = side === 1 ? this.doubleSetup1 : this.doubleSetup2;
    const setups = side === 1 ? this.setupMoves1 : this.setupMoves2;
    let value = 0;
    if (wins > 0) value += this.winMoveValue * (wins > 1 ? 2 : 1);
    if (doubles > 0) value += this.doubleSetupValue;
    if (setups > 0) value += this.setupValue * (1 + Math.min(setups - 1, 3) * 0.25);
    return value;
  }
}

/** board[x][y][z]（0 / 1 / 2）→ Position。 */
export function positionFromNested(
  board: number[][][],
  size: number,
  win: number,
  params: EvalParams = DEFAULT_EVAL,
): Position {
  const position = new Position(geometryFor(size, win), params);
  for (let x = 0; x < size; x += 1) {
    for (let y = 0; y < size; y += 1) {
      const col = y * size + x;
      const column = board[x]?.[y];
      if (!column) continue;
      for (let z = 0; z < size; z += 1) {
        const value = column[z] ? column[z] : 0;
        if (!value) break;
        position.make(col, value);
      }
    }
  }
  return position;
}
