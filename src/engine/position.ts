/**
 * 局面：扁平棋盘 + 增量维护的窗口计数 / 分数 / 威胁表 / 哈希。
 *
 * 一切都是为了 make / unmake 足够便宜：
 *  - 落一子只改动「包含该格」与「该列新顶格」的窗口（通常十来二十个）；
 *  - 连珠判定由窗口计数直接得出，不再沿 13 个方向扫描；
 *  - 威胁表按「窗口 → 补点」增量维护，分两级：
 *      一级（成线点）：窗口已有 win-1 子、对手 0 子、空位能落 → 这一格落下即胜；
 *      二级（活二补点）：窗口已有 win-2 子、对手 0 子、两个空位都能落 →
 *        在这一格落子会「一手造出两个成线点」，也就是对手堵不过来的双杀点。
 *    两级都只记在“现在就能落”的空位上，因为重力棋里落不到的空位不算威胁。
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

export class Position {
  readonly geo: Geometry;
  readonly size: number;
  readonly win: number;
  readonly columnCount: number;
  readonly zob: ZobristTable;
  private readonly weights: Float64Array;
  private readonly openBonus: number;
  private readonly nearWin: number;
  private readonly staticScale: number;
  private readonly maxEval: number;
  private readonly winMoveValue: number;
  private readonly doubleSetupValue: number;
  private readonly setupValue: number;

  readonly cells: Uint8Array;
  readonly heights: Uint8Array;

  /** 每个窗口里两方的子数（排序与威胁判定用 O(1) 查询）。 */
  readonly count1: Uint16Array;
  readonly count2: Uint16Array;
  private readonly score1: Float64Array;
  private readonly score2: Float64Array;

  /** 每格「落下即胜」的窗口数（只记在可落子的空位上）。 */
  readonly threat1: Uint8Array;
  readonly threat2: Uint8Array;
  /** 每格「落下后至少造出一个成线点」的窗口数（活二 / 活三的补点）。 */
  readonly setup1: Uint8Array;
  readonly setup2: Uint8Array;

  /** 每个窗口当前把一级 / 二级威胁记在哪一方、哪几格上（0 = 不构成威胁）。 */
  private readonly winSide: Uint8Array;
  private readonly winCell: Int16Array;
  private readonly setupSide: Uint8Array;
  private readonly setupA: Int16Array;
  private readonly setupB: Int16Array;

  /** 汇总：几处「落下即胜」/「能造出成线点」/「能造出双威胁」。 */
  winMoves1 = 0;
  winMoves2 = 0;
  setupMoves1 = 0;
  setupMoves2 = 0;
  doubleSetup1 = 0;
  doubleSetup2 = 0;

  total1 = 0;
  total2 = 0;
  private pos1 = 0;
  private pos2 = 0;
  hash = 0;
  stones = 0;

  private readonly marks: Int32Array;
  private readonly dirty: Int32Array;
  private dirtyCount = 0;
  private generation = 0;

  constructor(geo: Geometry, params: EvalParams = DEFAULT_EVAL) {
    this.geo = geo;
    this.size = geo.size;
    this.win = geo.win;
    this.columnCount = geo.columnCount;
    this.zob = zobristFor(geo.size);
    this.weights = makeWeights(geo.win, params);
    this.openBonus = params.openBonus;
    this.nearWin = params.nearWin;
    this.staticScale = params.staticScale;
    this.winMoveValue = params.winMove;
    this.doubleSetupValue = params.doubleSetup;
    this.setupValue = params.setupMove;
    this.maxEval = Math.max(params.doubleSetup * 3, 600_000);

    this.cells = new Uint8Array(geo.cellCount);
    this.heights = new Uint8Array(geo.columnCount);
    this.count1 = new Uint16Array(geo.windowCount);
    this.count2 = new Uint16Array(geo.windowCount);
    this.score1 = new Float64Array(geo.windowCount);
    this.score2 = new Float64Array(geo.windowCount);
    this.threat1 = new Uint8Array(geo.cellCount);
    this.threat2 = new Uint8Array(geo.cellCount);
    this.setup1 = new Uint8Array(geo.cellCount);
    this.setup2 = new Uint8Array(geo.cellCount);
    this.winSide = new Uint8Array(geo.windowCount);
    this.winCell = new Int16Array(geo.windowCount).fill(-1);
    this.setupSide = new Uint8Array(geo.windowCount);
    this.setupA = new Int16Array(geo.windowCount).fill(-1);
    this.setupB = new Int16Array(geo.windowCount).fill(-1);
    this.marks = new Int32Array(geo.windowCount);
    // 单次落子最多触及两格的窗口（5³ 单格最多 26 个窗口），512 足够。
    this.dirty = new Int32Array(512);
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
    const win = this.win;
    const z = this.heights[col];
    const cell = col * size + z;

    this.cells[cell] = player;
    this.heights[col] = z + 1;
    this.stones += 1;
    this.hash = (this.hash ^ this.zob.cells[cell * 2 + player - 1]) | 0;
    if (player === 1) this.pos1 += geo.staticWeight[cell];
    else this.pos2 += geo.staticWeight[cell];

    this.generation += 1;
    this.dirtyCount = 0;

    let won = false;
    const start = geo.cellStart[cell];
    const end = geo.cellStart[cell + 1];
    if (player === 1) {
      for (let i = start; i < end; i += 1) {
        const w = geo.cellList[i];
        if (++this.count1[w] === win) won = true;
        this.markWindow(w);
      }
    } else {
      for (let i = start; i < end; i += 1) {
        const w = geo.cellList[i];
        if (++this.count2[w] === win) won = true;
        this.markWindow(w);
      }
    }

    // 新顶格变空：它的窗口「可落子性」变了，分数与威胁都要重算。
    if (z + 1 < size) {
      const next = col * size + z + 1;
      const s = geo.cellStart[next];
      const e = geo.cellStart[next + 1];
      for (let i = s; i < e; i += 1) this.markWindow(geo.cellList[i]);
    }

    this.recomputeDirty();
    return won;
  }

  /** 撤销刚才在 col 的落子。 */
  unmake(col: number, player: number): void {
    const geo = this.geo;
    const size = this.size;
    const z = this.heights[col] - 1;
    const cell = col * size + z;

    this.generation += 1;
    this.dirtyCount = 0;

    const start = geo.cellStart[cell];
    const end = geo.cellStart[cell + 1];
    if (player === 1) {
      for (let i = start; i < end; i += 1) {
        const w = geo.cellList[i];
        this.count1[w] -= 1;
        this.markWindow(w);
      }
    } else {
      for (let i = start; i < end; i += 1) {
        const w = geo.cellList[i];
        this.count2[w] -= 1;
        this.markWindow(w);
      }
    }

    this.cells[cell] = 0;
    this.heights[col] = z;
    this.stones -= 1;
    this.hash = (this.hash ^ this.zob.cells[cell * 2 + player - 1]) | 0;
    if (player === 1) this.pos1 -= geo.staticWeight[cell];
    else this.pos2 -= geo.staticWeight[cell];

    // 撤销后「原来可落的 z+1」变回不可落，它的窗口可落子性也变了。
    if (z + 1 < size) {
      const above = col * size + z + 1;
      const s = geo.cellStart[above];
      const e = geo.cellStart[above + 1];
      for (let i = s; i < e; i += 1) this.markWindow(geo.cellList[i]);
    }

    this.recomputeDirty();
  }

  /** 从 angle 视角的静态评估（越大越有利于 angle）。 */
  evaluate(angle: number): number {
    const other = 3 - angle;
    let value = angle === 1 ? this.total1 - this.total2 : this.total2 - this.total1;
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

  private markWindow(w: number): void {
    if (this.marks[w] === this.generation) return;
    this.marks[w] = this.generation;
    if (this.dirtyCount < this.dirty.length) this.dirty[this.dirtyCount++] = w;
  }

  /**
   * 重新登记窗口的威胁。
   *
   * 一个窗口最多只能对「一方」构成威胁（一级和二级都一样），所以每个窗口只存
   * 一个 side + 目标格，比较一次就能早退；两级各一次，避免每窗口四次函数调用。
   */
  private creditThreat(
    w: number,
    mine1: number,
    mine2: number,
    open: number,
    emptyA: number,
    setupFirst: number,
    setupSecond: number,
  ): void {
    const win = this.win;
    // ---- 一级：落下即胜 ----
    let side = 0;
    let cell = -1;
    if (open === 1) {
      if (mine1 === win - 1 && mine2 === 0) { side = 1; cell = emptyA; }
      else if (mine2 === win - 1 && mine1 === 0) { side = 2; cell = emptyA; }
    }
    if (side !== this.winSide[w] || cell !== this.winCell[w]) {
      const oldSide = this.winSide[w];
      if (oldSide !== 0) {
        const counts = oldSide === 1 ? this.threat1 : this.threat2;
        const oldCell = this.winCell[w];
        counts[oldCell] -= 1;
        if (counts[oldCell] === 0) {
          if (oldSide === 1) this.winMoves1 -= 1;
          else this.winMoves2 -= 1;
        }
      }
      this.winSide[w] = side;
      this.winCell[w] = cell;
      if (side !== 0) {
        const counts = side === 1 ? this.threat1 : this.threat2;
        if (counts[cell] === 0) {
          if (side === 1) this.winMoves1 += 1;
          else this.winMoves2 += 1;
        }
        counts[cell] += 1;
      }
    }

    // ---- 二级：一手造出成线点 ----
    let setupS = 0;
    let a = -1;
    let b = -1;
    if (setupFirst >= 0 || setupSecond >= 0) {
      if (mine1 === win - 2 && mine2 === 0) setupS = 1;
      else if (mine2 === win - 2 && mine1 === 0) setupS = 2;
      if (setupS !== 0) { a = setupFirst; b = setupSecond; }
    }
    if (setupS === this.setupSide[w] && a === this.setupA[w] && b === this.setupB[w]) return;

    const oldSetupSide = this.setupSide[w];
    if (oldSetupSide !== 0) {
      const counts = oldSetupSide === 1 ? this.setup1 : this.setup2;
      this.bumpSetup(oldSetupSide, counts, this.setupA[w], -1);
      this.bumpSetup(oldSetupSide, counts, this.setupB[w], -1);
    }
    this.setupSide[w] = setupS;
    this.setupA[w] = a;
    this.setupB[w] = b;
    if (setupS !== 0) {
      const counts = setupS === 1 ? this.setup1 : this.setup2;
      this.bumpSetup(setupS, counts, a, 1);
      this.bumpSetup(setupS, counts, b, 1);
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

  private recomputeDirty(): void {
    const geo = this.geo;
    const win = this.win;
    const windows = geo.windows;
    const windowCol = geo.windowCol;
    const windowZ = geo.windowZ;
    const heights = this.heights;
    const cells = this.cells;
    for (let d = 0; d < this.dirtyCount; d += 1) {
      const w = this.dirty[d];
      const base = w * win;
      let mine1 = 0;
      let mine2 = 0;
      let open = 0;
      let emptyA = -1;
      let emptyB = -1;
      let atA = -1;
      let atB = -1;
      for (let k = 0; k < win; k += 1) {
        const at = base + k;
        const cell = windows[at];
        const value = cells[cell];
        if (value === 1) mine1 += 1;
        else if (value === 2) mine2 += 1;
        else {
          if (heights[windowCol[at]] === windowZ[at]) open += 1;
          if (emptyA < 0) { emptyA = cell; atA = at; }
          else if (emptyB < 0) { emptyB = cell; atB = at; }
        }
      }

      const next1 = sideScore(mine1, mine2, open, win, this.weights, this.openBonus, this.nearWin);
      const next2 = sideScore(mine2, mine1, open, win, this.weights, this.openBonus, this.nearWin);
      this.total1 += next1 - this.score1[w];
      this.total2 += next2 - this.score2[w];
      this.score1[w] = next1;
      this.score2[w] = next2;

      // 一级（落下即胜）与二级（一手造双杀）威胁一起登记。
      if (mine1 + mine2 === win - 2 && emptyB >= 0) {
        // 二级：在 A 落子后 B 才是成线点。B 要么现在就能落，要么正好是 A 上方的
        // 那一格（落子把列顶抬高，新顶格才第一次变得可落）。
        const colA = windowCol[atA];
        const zA = windowZ[atA];
        const colB = windowCol[atB];
        const zB = windowZ[atB];
        const aPlayable = heights[colA] === zA;
        const bPlayable = heights[colB] === zB;
        const a = aPlayable && (bPlayable || (colB === colA && zB === zA + 1)) ? emptyA : -1;
        const b = bPlayable && (aPlayable || (colA === colB && zA === zB + 1)) ? emptyB : -1;
        this.creditThreat(w, mine1, mine2, open, emptyA, a, b);
      } else {
        this.creditThreat(w, mine1, mine2, open, emptyA, -1, -1);
      }
    }
    this.dirtyCount = 0;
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
