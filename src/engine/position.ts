/**
 * 局面：扁平棋盘 + 增量维护的窗口计数 / 分数 / 威胁计数 / 哈希。
 *
 * 一切都是为了 make / unmake 足够便宜：
 *  - 落一子只改动「包含该格」与「该列新顶格」的窗口（通常十来二十个）；
 *  - 连珠判定由窗口计数直接得出，不再沿 13 个方向扫描；
 *  - 「一步成线点」（威胁）按格子维护计数，排序与强制手识别都是 O(1) 查表。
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

  readonly cells: Uint8Array;
  readonly heights: Uint8Array;

  /** 每个窗口里两方的子数（排序与威胁判定用 O(1) 查询）。 */
  readonly count1: Uint16Array;
  readonly count2: Uint16Array;
  private readonly score1: Float64Array;
  private readonly score2: Float64Array;

  /** 每格「再落一子就能成线」的窗口数，按方分别维护。 */
  readonly threat1: Uint8Array;
  readonly threat2: Uint8Array;
  private readonly indicator1: Uint8Array;
  private readonly indicator2: Uint8Array;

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
    this.maxEval = Math.max(200_000, params.nearWin * 3);

    this.cells = new Uint8Array(geo.cellCount);
    this.heights = new Uint8Array(geo.columnCount);
    this.count1 = new Uint16Array(geo.windowCount);
    this.count2 = new Uint16Array(geo.windowCount);
    this.score1 = new Float64Array(geo.windowCount);
    this.score2 = new Float64Array(geo.windowCount);
    this.threat1 = new Uint8Array(geo.cellCount);
    this.threat2 = new Uint8Array(geo.cellCount);
    this.indicator1 = new Uint8Array(geo.windowCount);
    this.indicator2 = new Uint8Array(geo.windowCount);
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

  /** 某方在该格落子是否立即成线（只看窗口计数）。 */
  winsAt(player: number, cell: number): boolean {
    const geo = this.geo;
    const need = this.win - 1;
    const counts = player === 1 ? this.count1 : this.count2;
    const other = player === 1 ? this.count2 : this.count1;
    const start = geo.cellStart[cell];
    const end = geo.cellStart[cell + 1];
    for (let i = start; i < end; i += 1) {
      const w = geo.cellList[i];
      if (counts[w] === need && other[w] === 0) return true;
    }
    return false;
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

    // 新顶格变空：它的窗口「可落子性」变了，分数要重算。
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
    let value = angle === 1 ? this.total1 - this.total2 : this.total2 - this.total1;
    value +=
      (angle === 1 ? this.pos1 - this.pos2 : this.pos2 - this.pos1) * this.staticScale;
    const limit = this.maxEval;
    return value > limit ? limit : value < -limit ? -limit : value;
  }

  private markWindow(w: number): void {
    if (this.marks[w] === this.generation) return;
    this.marks[w] = this.generation;
    if (this.dirtyCount < this.dirty.length) this.dirty[this.dirtyCount++] = w;
  }

  private recomputeDirty(): void {
    const geo = this.geo;
    const win = this.win;
    const size = this.size;
    for (let d = 0; d < this.dirtyCount; d += 1) {
      const w = this.dirty[d];
      const base = w * win;
      let mine1 = 0;
      let mine2 = 0;
      let open = 0;
      for (let k = 0; k < win; k += 1) {
        const cell = geo.windows[base + k];
        const value = this.cells[cell];
        if (value === 1) mine1 += 1;
        else if (value === 2) mine2 += 1;
        else if (this.heights[(cell / size) | 0] === cell % size) open += 1;
      }

      const next1 = sideScore(mine1, mine2, open, win, this.weights, this.openBonus, this.nearWin);
      const next2 = sideScore(mine2, mine1, open, win, this.weights, this.openBonus, this.nearWin);
      this.total1 += next1 - this.score1[w];
      this.total2 += next2 - this.score2[w];
      this.score1[w] = next1;
      this.score2[w] = next2;

      const ind1 = mine1 === win - 1 && mine2 === 0 ? 1 : 0;
      const ind2 = mine2 === win - 1 && mine1 === 0 ? 1 : 0;
      const old1 = this.indicator1[w];
      const old2 = this.indicator2[w];
      if (ind1 !== old1 || ind2 !== old2) {
        this.indicator1[w] = ind1;
        this.indicator2[w] = ind2;
        const delta1 = ind1 - old1;
        const delta2 = ind2 - old2;
        for (let k = 0; k < win; k += 1) {
          const cell = geo.windows[base + k];
          if (delta1) this.threat1[cell] += delta1;
          if (delta2) this.threat2[cell] += delta2;
        }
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
