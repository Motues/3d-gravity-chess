/**
 * 三维投影与列拾取。
 *
 * 相机绕 z 轴旋转（yaw）并带俯仰角（pitch）；用透视投影把棋盘包围盒
 * 自动缩放适配到画布内。拾取时从屏幕位置发出世界射线，与每根柱子的
 * 包围盒求交，取最近的一列。
 */

import { CONFIG, clamp } from "./config.mjs";
import { state } from "./state.mjs";

/** 计算相机基向量。 */
export function buildCameraBasis() {
  const N = state.N;
  const yaw = state.camera.yaw;
  const pitch = state.camera.pitch;
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);

  return {
    w: { x: cp * cy, y: cp * sy, z: sp }, // 从目标指向相机
    r: { x: -sy, y: cy, z: 0 }, // 屏幕右
    u: { x: -sp * cy, y: -sp * sy, z: cp }, // 屏幕上
    R: N * 2.55 + 5.2,
    centerZ: N * CONFIG.LAYER * 0.47,
  };
}

/** 用已建立的基向量做透视投影，返回归一化屏幕坐标和相机深度。 */
export function rawProjectWithBasis(wx, wy, wz, basis) {
  const rx = wx;
  const ry = wy;
  const rz = wz - basis.centerZ;
  const depth = basis.R - (rx * basis.w.x + ry * basis.w.y + rz * basis.w.z);
  const safeDepth = Math.max(0.0001, depth);
  const nx = (rx * basis.r.x + ry * basis.r.y + rz * basis.r.z) / safeDepth;
  const ny = -(rx * basis.u.x + ry * basis.u.y + rz * basis.u.z) / safeDepth;
  return { nx, ny, depth };
}

/**
 * 更新自适应投影：把整个棋盘包围盒投影后自动缩放到画布内。
 * 包含顶部预览空间，保证悬停预览不会被裁切。
 */
export function updateProjection() {
  const w = state.view.width;
  const h = state.view.height;
  if (w < 2 || h < 2) return;

  const basis = buildCameraBasis();
  state.view.basis = basis;

  const half = state.N * CONFIG.CELL * 0.5;
  const top = state.N * CONFIG.LAYER + CONFIG.LAYER * 1.08;
  const bottom = -CONFIG.LAYER * 0.22;

  let minNX = Infinity;
  let maxNX = -Infinity;
  let minNY = Infinity;
  let maxNY = -Infinity;

  for (let xi = 0; xi < 2; xi += 1) {
    const wx = xi === 0 ? -half : half;
    for (let yi = 0; yi < 2; yi += 1) {
      const wy = yi === 0 ? -half : half;
      for (let zi = 0; zi < 2; zi += 1) {
        const wz = zi === 0 ? bottom : top;
        const p = rawProjectWithBasis(wx, wy, wz, basis);
        if (p.nx < minNX) minNX = p.nx;
        if (p.nx > maxNX) maxNX = p.nx;
        if (p.ny < minNY) minNY = p.ny;
        if (p.ny > maxNY) maxNY = p.ny;
      }
    }
  }

  const spanX = Math.max(0.0001, maxNX - minNX);
  const spanY = Math.max(0.0001, maxNY - minNY);
  // 留出底盘外侧行列编号所需的边距，避免编号贴边或越界被裁掉。
  const pad = Math.max(22, Math.min(50, Math.min(w, h) * 0.05));
  const availableW = Math.max(20, w - pad * 2);
  const availableH = Math.max(20, h - pad * 2);
  const fitScale = Math.min(availableW / spanX, availableH / spanY);

  state.view.scale = fitScale * state.camera.zoom;
  state.view.originX = w * 0.5 - ((minNX + maxNX) * 0.5) * state.view.scale;
  state.view.originY = h * 0.5 - ((minNY + maxNY) * 0.5) * state.view.scale;
}

/** 将世界坐标投影为画布 CSS 像素坐标。 */
export function projectWorld(wx, wy, wz) {
  const basis = state.view.basis;
  if (!basis) return { x: 0, y: 0, depth: 0 };

  const p = rawProjectWithBasis(wx, wy, wz, basis);
  return {
    x: state.view.originX + p.nx * state.view.scale,
    y: state.view.originY + p.ny * state.view.scale,
    depth: p.depth,
  };
}

/** 输入格子坐标，返回画布坐标。 */
export function project3DTo2D(x, y, z) {
  const N = state.N;
  const wx = (x - (N - 1) / 2) * CONFIG.CELL;
  const wy = (y - (N - 1) / 2) * CONFIG.CELL;
  // 与 render.mjs 的 pieceZ() 一致：底层球底贴住棋盘表面。
  const wz = z * CONFIG.LAYER + CONFIG.PIECE_RADIUS;
  return projectWorld(wx, wy, wz);
}

/** 某世界点的相机深度（越大越远）。 */
export function cameraDepth(wx, wy, wz) {
  const basis = state.view.basis;
  if (!basis) return 0;
  const rz = wz - basis.centerZ;
  return basis.R - (wx * basis.w.x + wy * basis.w.y + rz * basis.w.z);
}

/** 屏幕坐标转世界射线。 */
export function screenToRay(localX, localY) {
  const basis = state.view.basis;
  if (!basis) return null;

  const nx = (localX - state.view.originX) / state.view.scale;
  const ny = (localY - state.view.originY) / state.view.scale;

  const origin = {
    x: basis.R * basis.w.x,
    y: basis.R * basis.w.y,
    z: basis.centerZ + basis.R * basis.w.z,
  };
  const dir = {
    x: nx * basis.r.x - ny * basis.u.x - basis.w.x,
    y: nx * basis.r.y - ny * basis.u.y - basis.w.y,
    z: nx * basis.r.z - ny * basis.u.z - basis.w.z,
  };

  return { origin, dir };
}

/** 射线与轴对齐包围盒求交，返回最近正向 t 或 null。 */
function rayIntersectAABB(origin, dir, min, max) {
  let tmin = -Infinity;
  let tmax = Infinity;
  const axes = ["x", "y", "z"];

  for (let i = 0; i < axes.length; i += 1) {
    const axis = axes[i];
    const d = dir[axis];
    const o = origin[axis];
    if (Math.abs(d) < 1e-9) {
      if (o < min[axis] || o > max[axis]) return null;
    } else {
      let t1 = (min[axis] - o) / d;
      let t2 = (max[axis] - o) / d;
      if (t1 > t2) {
        const tmp = t1;
        t1 = t2;
        t2 = tmp;
      }
      if (t1 > tmin) tmin = t1;
      if (t2 < tmax) tmax = t2;
      if (tmax < tmin) return null;
    }
  }

  if (tmax < Math.max(0, tmin)) return null;
  const t = tmin > 0 ? tmin : tmax;
  return t > 0 ? t : null;
}

/** 射线与球求交：返回最近的正向 t，没有交点返回 null。 */
function rayIntersectSphere(origin, dir, cx, cy, cz, radius) {
  const ox = origin.x - cx;
  const oy = origin.y - cy;
  const oz = origin.z - cz;
  const a = dir.x * dir.x + dir.y * dir.y + dir.z * dir.z;
  if (a < 1e-12) return null;
  const b = ox * dir.x + oy * dir.y + oz * dir.z;
  const c = ox * ox + oy * oy + oz * oz - radius * radius;
  const disc = b * b - a * c;
  if (disc < 0) return null;
  const sq = Math.sqrt(disc);
  const tNear = (-b - sq) / a;
  if (tNear > 1e-6) return tNear;
  const tFar = (-b + sq) / a;
  return tFar > 1e-6 ? tFar : null;
}

/**
 * 净屏模式（隐藏格线）下的按可见表面拾取。
 *
 * 格线、光柱与格心点都收起来后，画面里只剩底面与棋子；此时不能再拿
 * "整根柱子的透明包围盒"去挡射线——那会让鼠标明明指着后排的底面格，
 * 却被前排一根看不见的空柱子截走。改为只认看得见的东西：
 *   1) 先看射线是否直接点在某个已有棋子的球面上，点到哪一列的球就选哪一列；
 *   2) 否则让射线与底面（z = 0）求交，落在哪一格底面就选哪一列；
 *   3) 底面与球都没点中（棋盘外的空白）返回 null。
 */
function pickColumnOnVisibleSurface(ray, N) {
  const R = CONFIG.PIECE_RADIUS;
  const center = (index) => (index - (N - 1) / 2) * CONFIG.CELL;
  let ball = null;
  let ballT = Infinity;

  for (let x = 0; x < N; x += 1) {
    for (let y = 0; y < N; y += 1) {
      for (let z = 0; z < N; z += 1) {
        if (!state.board[x][y][z]) continue;
        const t = rayIntersectSphere(
          ray.origin,
          ray.dir,
          center(x),
          center(y),
          z * CONFIG.LAYER + R,
          R,
        );
        if (t !== null && t < ballT) {
          ballT = t;
          ball = { x, y };
        }
      }
    }
  }
  if (ball) return ball;

  if (Math.abs(ray.dir.z) < 1e-9) return null;
  const t = -ray.origin.z / ray.dir.z;
  if (t <= 0) return null;
  const hx = ray.origin.x + ray.dir.x * t;
  const hy = ray.origin.y + ray.dir.y * t;
  const x = Math.floor(hx / CONFIG.CELL + (N - 1) / 2 + 0.5);
  const y = Math.floor(hy / CONFIG.CELL + (N - 1) / 2 + 0.5);
  if (x < 0 || x >= N || y < 0 || y >= N) return null;
  return { x, y };
}

/**
 * 列拾取：从鼠标位置发出世界射线，与每根柱子的包围盒求交，
 * 选择最近（最靠前）的一列；净屏模式下改为按可见的底面 / 球面拾取。
 * 入参为画布内 CSS 像素坐标。
 */
export function pickColumn(mouseX, mouseY) {
  if (!Number.isFinite(mouseX) || !Number.isFinite(mouseY)) return null;
  if (state.view.width < 2 || !state.view.basis) return null;

  updateProjection();
  const ray = screenToRay(mouseX, mouseY);
  if (!ray) return null;

  const N = state.N;
  // 隐藏格线后没有柱体轮廓可参考，鼠标指着哪一格底面就落到哪一列。
  if (state.cleanView) return pickColumnOnVisibleSurface(ray, N);

  const halfCell = CONFIG.CELL * 0.5;
  const zMin = -0.08;
  // 拾取盒必须止步于顶面：早期为了"从上方也能选中"把 zMax 抬高了近一层，
  // 结果射线会在到达顶面之前先穿过前排柱子在顶面以上的那段盒子，
  // 顶面 hover 因此整体偏出去半格到两格（越斜越明显）。顶面本身已经
  // 是立方体的上边界，盒子与顶面对齐后，射线第一次进入棋盘的位置
  // 就是鼠标真正指向的那一格。
  const zMax = N * CONFIG.LAYER + 0.01;

  let best = null;
  let bestT = Infinity;

  for (let x = 0; x < N; x += 1) {
    const wx = (x - (N - 1) / 2) * CONFIG.CELL;
    for (let y = 0; y < N; y += 1) {
      const wy = (y - (N - 1) / 2) * CONFIG.CELL;
      const t = rayIntersectAABB(
        ray.origin,
        ray.dir,
        { x: wx - halfCell, y: wy - halfCell, z: zMin },
        { x: wx + halfCell, y: wy + halfCell, z: zMax },
      );
      if (t !== null && t < bestT) {
        bestT = t;
        best = { x, y };
      }
    }
  }

  return best;
}

/** 相机回正（重置视角按钮用）。 */
export function resetCamera() {
  state.camera.yaw = CONFIG.DEFAULT_YAW;
  state.camera.pitch = CONFIG.DEFAULT_PITCH;
  state.camera.zoom = clamp(state.camera.zoom, CONFIG.MIN_ZOOM, CONFIG.MAX_ZOOM);
  state.camera.zoom = 1;
}
