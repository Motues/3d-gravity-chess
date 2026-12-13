/**
 * 局面：扁平棋盘 + 增量维护的窗口计数 / 分数 / 威胁表 / 哈希。
 *
 * 一切都是为了 make / unmake 足够便宜，所以这里没有「重算」，只有加减：
 *  - 落一子只影响「包含该格」与「该列新顶格」的窗口（5³ 各 ~9.7 个，去重后 ~16 个）；
 *  - 每个窗口维护三个整数：
 *      keyA      `两方子数 + 现在就能落的空位数` 打包成一个整数下标（见下）；
 *      leftSum   所有空格编号之和 —— 只剩一个空位时它就是这个空位本身，
 *                于是「补点在哪」是查出来的，不用扫窗口（借自 sin-ai.js 的 left）；
 *      count1 / count2  两方子数，排序用。
 *  - 分数与威胁归属全部预计算成表，下标 `keyA = (己方子数 × 步长 + 对方子数) × 步长 + 可落空位数`
 *    （步长 = win + 1，所以各字段互不进位，落子/撤子的键变化就是一个常数加法）：
 *      net[key]    = 该窗口对「己方视角」的净价值 S[key] - S[对调后的键]；
 *      codes[key]  = 一级威胁归属（落下即胜的一方）+ 4 × 二级威胁归属（造双杀的一方）。
 *    每个窗口的结算只有两次表查询和一次常数加法，没有乘法、没有函数调用。
 *  - 威胁表按「窗口 → 补点」增量维护，分两级：
 *      一级（成线点）：窗口已有 win-1 子、对手 0 子、唯一空位能落 → 这一格落下即胜；
 *      二级（活二补点）：窗口已有 win-2 子、对手 0 子、两个空位都能落 →
 *        在这一格落子会「一手造出两个成线点」，也就是对手堵不过来的双杀点。
 *    两级都只记在“现在就能落”的空位上，因为重力棋里落不到的空位不算威胁。
 *    二级威胁需要知道「两个空位分别在哪」，只有 `win-2` 的窗口才需要，属于少数局面，
 *    因此按需扫一遍窗口，不进常规快路径。
 *  - 汇总量 winMoves / setupMoves / doubleSetup 让「有几处必杀、几处双杀」变成 O(1)，
 *    搜索、排序、评估都不用再逐个窗口扫。
 */

import { geometryFor, type Geometry } from './geometry';
import { zobristFor, type ZobristTable } from './zobrist';
import { DEFAULT_EVAL, makeWeights, type EvalParams } from './params';

/** 终局分：任何静态评估都必须远小于它，保证「胜负 > 局面好坏」。 */
export const WIN_SCORE = 1e7;

/** 窗口内某方有 k 子时的基础权重（下标是子数）。 */
function sideScore(
  mine: number,
  theirs: number,
  open: number,
  win: number,
  weights: Float64Array,
  openBonus: number,
  nearWin: number,
): number {
  if (mine === 0 || theirs > 0) return 0;
  if (mine === win) return WIN_SCORE;
  if (mine === win - 1) return open > 0 ? nearWin : weights[win - 1];
  return weights[mine] * (open > 0 ? openBonus : 1);
}

/**
 * 每个 (连珠长度, 评估参数) 一份的窗口查表。
 *
 * `codes` 把两级威胁归属压进一个字节：低 2 位是一级（0 无 / 1 黑 / 2 白），
 * 高 4 位是二级。热路径里一次读数就能同时判两级，省掉两轮条件判断。
 */
interface WindowTables {
  /** net[(mine * stride + theirs) * stride + open]，己方视角的净价值。 */
  readonly net: Float64Array;
  readonly codes: Int8Array;
}

const TABLE_CACHE = new WeakMap<EvalParams, Map<number, WindowTables>>();

function buildTables(win: number, params: EvalParams): WindowTables {
  const stride = win + 1;
  const size = stride * stride * stride;
  const weights = makeWeights(win, params);
  const score = new Float64Array(size);
  const codes = new Int8Array(size);
  for (let mine = 0; mine <= win; mine += 1) {
    for (let theirs = 0; theirs <= win; theirs += 1) {
      for (let open = 0; open <= win; open += 1) {
        const key = (mine * stride + theirs) * stride + open;
        score[key] = sideScore(mine, theirs, open, win, weights, params.openBonus, params.nearWin);
        // 一级：只剩一个能落的空位、且已有 win-1 子 → 那一格落下即胜。
        let code = 0;
        if (open === 1) {
          if (theirs === 0 && mine === win - 1) code = 1;
          else if (mine === 0 && theirs === win - 1) code = 2;
        }
        // 二级：差两子、对手 0 子 → 补上其中一个空位后另一个变成一级威胁。
        if (theirs === 0 && mine === win - 2) code += 4;
        else if (mine === 0 && theirs === win - 2) code += 8;
        codes[key] = code;
      }
    }
  }
  // 折成净价值：同一个窗口对两方一正一负，评估里只用到差值。
  const net = new Float64Array(size);
  for (let mine = 0; mine <= win; mine += 1) {
    for (let theirs = 0; theirs <= win; theirs += 1) {
      for (let open = 0; open <= win; open += 1) {
        const key = (mine * stride + theirs) * stride + open;
        net[key] = score[key] - score[(theirs * stride + mine) * stride + open];
      }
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
  /** 落一子 / 多一格可落空位时的键增量。 */
  private readonly keyFill1: number;
  private readonly keyFill2: number;

  readonly cells: Uint8Array;
  readonly heights: Uint8Array;

  /** 每个窗口里两方的子数（排序与威胁判定用 O(1) 查询）。 */
  readonly count1: Uint16Array;
  readonly count2: Uint16Array;
  /** 每个窗口的查表下标；落一子只是加上一个常数。 */
  private readonly keys: Int32Array;
  /** 每个窗口所有空格编号之和；只剩一个空位时它就是那个空位。 */
  private readonly leftSum: Int16Array;

  /** 每格「落下即胜」的窗口数（只记在可落子的空位上）。 */
  readonly threat1: Uint8Array;
  readonly threat2: Uint8Array;
  /** 每格「落下后至少造出一个成线点」的窗口数（活二 / 活三的补点）。 */
  readonly setup1: Uint8Array;
  readonly setup2: Uint8Array;

  /** 每个窗口当前把二级威胁记在哪一方、哪几格上（0 = 不构成威胁）。 */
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

  constructor(geo: Geometry, params: EvalParams = DEFAULT_EVAL) {
    this.geo = geo;
    this.size = geo.size;
    this.win = geo.win;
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
    this.keyFill1 = (win + 1) * (win + 1) - 1;
    this.keyFill2 = win;

    this.cells = new Uint8Array(geo.cellCount);
    this.heights = new Uint8Array(geo.columnCount);
    this.count1 = new Uint16Array(geo.windowCount);
    this.count2 = new Uint16Array(geo.windowCount);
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

    // 空盘：所有窗口两方都是 0 子、空格之和固定；能落的只有每列最底那一格，
    // 所以键值就是「窗口里有几个空格在最底层」。
    const windows = geo.windows;
    const size = geo.size;
    for (let w = 0; w < geo.windowCount; w += 1) {
      const base = w * win;
      let left = 0;
      let open = 0;
      for (let k = 0; k < win; k += 1) {
        const cell = windows[base + k];
        left += cell;
        if (cell % size === 0) open += 1;
      }
      this.leftSum[w] = left;
      this.keys[w] = open;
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

  /** 落子；返回是否立即成线。 */
  make(col: number, player: number): boolean {
    const geo = this.geo;
    const size = this.size;
    const z = this.heights[col];
    const cell = col * size + z;

    this.cells[cell] = player;
    this.heights[col] = z + 1;
    this.stones += 1;
    this.hash = (this.hash ^ this.zob.cells[cell * 2 + player - 1]) | 0;
    this.hashHi = (this.hashHi ^ this.zob.cellsHi[cell * 2 + player - 1]) | 0;
    if (player === 1) this.pos1 += geo.staticWeight[cell];
    else this.pos2 += geo.staticWeight[cell];

    const fill = player === 1 ? this.keyFill1 : this.keyFill2;
    const own = player === 1 ? this.count1 : this.count2;
    const win = this.win;

    let won = false;
    let net = this.net;
    const start = geo.cellStart[cell];
    const end = geo.cellStart[cell + 1];
    for (let i = start; i < end; i += 1) {
      const w = geo.cellList[i];
      net += this.apply(w, fill, player, 1, -cell);
      if (own[w] === win) won = true;
    }

    // 新顶格（z+1）第一次变得可落：它所在窗口的「能落空位数」加一。
    if (z + 1 < size) {
      const next = cell + 1;
      const s = geo.cellStart[next];
      const e = geo.cellStart[next + 1];
      for (let i = s; i < e; i += 1) net += this.applyTop(geo.cellList[i], next, 1);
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

    // 先还原「格子 / 列高」，二级威胁找空位时要看到还原后的局面。
    this.cells[cell] = 0;
    this.heights[col] = z;
    this.stones -= 1;
    this.hash = (this.hash ^ this.zob.cells[cell * 2 + player - 1]) | 0;
    this.hashHi = (this.hashHi ^ this.zob.cellsHi[cell * 2 + player - 1]) | 0;
    if (player === 1) this.pos1 -= geo.staticWeight[cell];
    else this.pos2 -= geo.staticWeight[cell];

    let net = this.net;
    // 顺序反过来：先撤销「新顶格可落」，再撤销「落子」。
    if (z + 1 < size) {
      const next = cell + 1;
      const s = geo.cellStart[next];
      const e = geo.cellStart[next + 1];
      for (let i = s; i < e; i += 1) net += this.applyTop(geo.cellList[i], next, -1);
    }

    const fill = player === 1 ? -this.keyFill1 : -this.keyFill2;
    const start = geo.cellStart[cell];
    const end = geo.cellStart[cell + 1];
    for (let i = start; i < end; i += 1) {
      net += this.apply(geo.cellList[i], fill, player, -1, cell);
    }
    this.net = net;
  }

  /**
   * 结算一个窗口的「落子 / 撤子」。
   *
   * `delta` 是查表下标的增量（落子 = 加一格己方子、同时少一个可落空位），
   * `sign` 是子数增减，`dLeft` 是空格编号和增量。
   * 分数用「旧键 → 新键」的查表差值累加，一级威胁用编码表比较前后归属，
   * 二级威胁只在「差两子」的窗口上按需重算（少数局面，单独成函数以免拖累快路径）。
   *
   * 返回本窗口的净分变化，由调用方加到一个局部变量上（`this.net` 只在首尾读写一次，
   * 免得每个窗口都把字段写回堆）。
   */
  private apply(w: number, delta: number, side: number, sign: number, dLeft: number): number {
    const key = this.keys[w];
    const next = key + delta;
    this.keys[w] = next;
    if (side === 1) this.count1[w] += sign;
    else this.count2[w] += sign;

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
    const setup = codeAfter >> 2;
    if (setup !== 0) this.refreshSetup(w, setup);
    else if (this.setupSide[w] !== 0) this.clearSetup(w);
    return delta1;
  }

  /**
   * 结算「某格第一次变得能落 / 不再能落」：子数没变，只有可落空位数变。
   *
   * 分数、一级威胁照样要按新键重算；二级威胁只有在「变得能落的那格正好是
   * 两个空格之一」时才需要重新判断先后手，其余情况一律不动。
   */
  private applyTop(w: number, cell: number, delta: number): number {
    const key = this.keys[w];
    const next = key + delta;
    this.keys[w] = next;

    const net = this.netTable;
    const delta1 = net[next] - net[key];

    const codeBefore = this.codeTable[key];
    const codeAfter = this.codeTable[next];
    const sideBefore = codeBefore & 3;
    const sideAfter = codeAfter & 3;
    if (sideBefore !== sideAfter) {
      const left = this.leftSum[w];
      if (sideBefore !== 0) this.creditWin(sideBefore, left, -1);
      if (sideAfter !== 0) this.creditWin(sideAfter, left, 1);
    }

    if ((codeAfter >> 2) !== 0 && (cell === this.emptyA[w] || cell === this.emptyB[w])) {
      this.registerSetup(w, this.setupSide[w], this.emptyA[w], this.emptyB[w]);
    }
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
   * 登记一个窗口的二级威胁：先落哪一个空格会成为成线点。
   *
   * 在 A 落子后 B 才是成线点：B 要么现在就能落，要么正好是 A 上方的
   * 那一格（落子把列顶抬高，新顶格才第一次变得可落）。
   */
  private registerSetup(w: number, side: number, cellA: number, cellB: number): void {
    this.clearSetup(w);
    this.emptyA[w] = cellA;
    this.emptyB[w] = cellB;

    let a = -1;
    let b = -1;
    if (side !== 0 && cellB >= 0) {
      const heights = this.heights;
      const colOf = this.geo.cellCol;
      const zOf = this.geo.cellZ;
      const colA = colOf[cellA];
      const zA = zOf[cellA];
      const colB = colOf[cellB];
      const zB = zOf[cellB];
      const aPlayable = heights[colA] === zA;
      const bPlayable = heights[colB] === zB;
      if (aPlayable && (bPlayable || (colB === colA && zB === zA + 1))) a = cellA;
      if (bPlayable && (aPlayable || (colA === colB && zA === zB + 1))) b = cellB;
    }

    this.setupSide[w] = side;
    this.setupA[w] = a;
    this.setupB[w] = b;
    if (side !== 0) {
      const counts = side === 1 ? this.setup1 : this.setup2;
      this.bumpSetup(side, counts, a, 1);
      this.bumpSetup(side, counts, b, 1);
    }
  }

  /** 维护「落下即胜」的按格计数与总点数。 */
  private creditWin(side: number, cell: number, delta: number): void {
    const counts = side === 1 ? this.threat1 : this.threat2;
    const before = counts[cell];
    const after = before + delta;
    counts[cell] = after;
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
