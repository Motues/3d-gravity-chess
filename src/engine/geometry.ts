/**
 * 三维棋盘的静态几何：直线、窗口、每格所属窗口、静态位置分。
 *
 * 坐标系：cell = (y * size + x) * size + z，列号 col = y * size + x。
 * 窗口 = 一条直线上长度恰为 win 的连续片段；连珠判定与评估都只在窗口上做，
 * 因此 13 个方向只在这里出现一次，其余模块都不用再关心方向。
 */

/** 13 个三维方向：3 轴向、6 面对角线、4 体对角线。 */
export const WIN_DIRECTIONS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [1, 1, 0],
  [1, -1, 0],
  [1, 0, 1],
  [1, 0, -1],
  [0, 1, 1],
  [0, 1, -1],
  [1, 1, 1],
  [1, 1, -1],
  [1, -1, 1],
  [1, -1, -1],
];

export interface Geometry {
  readonly size: number;
  readonly win: number;
  readonly cellCount: number;
  readonly columnCount: number;
  /** 所有窗口首尾相接：窗口 w 的第 k 格是 windows[w * win + k]。 */
  readonly windows: Int16Array;
  readonly windowCount: number;
  /** 与 windows 平行：每格所属的列号与层号（省掉热路径里的除法取模）。 */
  readonly windowCol: Uint8Array;
  readonly windowZ: Uint8Array;
  /** 每格所属窗口在 cellList 里的区间 [cellStart[c], cellStart[c + 1])。 */
  readonly cellStart: Int32Array;
  readonly cellList: Int32Array;
  /** 静态位置分：越靠中心、越低越好的小权重，用来打破平手。 */
  readonly staticWeight: Float32Array;
}

const CACHE = new Map<string, Geometry>();

/** 三维连珠所需子数：5 × 5 × 5 连四，6 × 6 × 6 连五。 */
export function winLength(size: number): number {
  return size >= 6 ? 5 : 4;
}

function inside(size: number, x: number, y: number, z: number): boolean {
  return x >= 0 && x < size && y >= 0 && y < size && z >= 0 && z < size;
}

export function geometryFor(size: number, win = winLength(size)): Geometry {
  const key = `${size}:${win}`;
  const cached = CACHE.get(key);
  if (cached) return cached;

  // 1. 所有长度 >= win 的直线（只从线头开始遍历，避免重复）。
  const lines: number[][] = [];
  for (const [dx, dy, dz] of WIN_DIRECTIONS) {
    for (let x = 0; x < size; x += 1) {
      for (let y = 0; y < size; y += 1) {
        for (let z = 0; z < size; z += 1) {
          if (inside(size, x - dx, y - dy, z - dz)) continue;
          const line: number[] = [];
          let cx = x;
          let cy = y;
          let cz = z;
          while (inside(size, cx, cy, cz)) {
            line.push((cy * size + cx) * size + cz);
            cx += dx;
            cy += dy;
            cz += dz;
          }
          if (line.length >= win) lines.push(line);
        }
      }
    }
  }

  // 2. 每条直线上滑一个长度 win 的窗口。
  const windowCells: number[] = [];
  for (const line of lines) {
    for (let start = 0; start + win <= line.length; start += 1) {
      for (let k = 0; k < win; k += 1) windowCells.push(line[start + k]);
    }
  }

  const windows = Int16Array.from(windowCells);
  const windowCount = windows.length / win;
  const cellCount = size ** 3;

  // 3. 每格 -> 所属窗口（CSR 压缩，查表时不必再遍历方向）。
  const counts = new Int32Array(cellCount);
  for (let i = 0; i < windows.length; i += 1) counts[windows[i]] += 1;
  const cellStart = new Int32Array(cellCount + 1);
  for (let c = 0; c < cellCount; c += 1) cellStart[c + 1] = cellStart[c] + counts[c];
  const cellList = new Int32Array(windows.length);
  const cursor = cellStart.slice(0, cellCount);
  for (let w = 0; w < windowCount; w += 1) {
    const base = w * win;
    for (let k = 0; k < win; k += 1) {
      const cell = windows[base + k];
      cellList[cursor[cell]] = w;
      cursor[cell] += 1;
    }
  }

  // 4. 静态位置分：靠近底面中心、层号低的格子略优。
  const staticWeight = new Float32Array(cellCount);
  const windowCol = new Uint8Array(windows.length);
  const windowZ = new Uint8Array(windows.length);
  for (let i = 0; i < windows.length; i += 1) {
    const cell = windows[i];
    windowCol[i] = (cell / size) | 0;
    windowZ[i] = cell % size;
  }
  const center = (size - 1) / 2;
  for (let x = 0; x < size; x += 1) {
    for (let y = 0; y < size; y += 1) {
      for (let z = 0; z < size; z += 1) {
        const cell = (y * size + x) * size + z;
        staticWeight[cell] =
          (size - Math.abs(x - center) - Math.abs(y - center)) * 1.5 - z * 0.35;
      }
    }
  }

  const geometry: Geometry = {
    size,
    win,
    cellCount,
    columnCount: size * size,
    windows,
    windowCount,
    windowCol,
    windowZ,
    cellStart,
    cellList,
    staticWeight,
  };
  CACHE.set(key, geometry);
  return geometry;
}
