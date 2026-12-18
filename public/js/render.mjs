/**
 * Canvas 渲染：底面棋盘、分层网格、透明立柱、棋子精灵、落子动画、
 * 获胜高亮与当前列预览。
 *
 * 全部依赖 state 的只读数据；上下文来自 dom.mjs；颜色来自 palette.mjs
 * （也就是 styles.css 里的设计令牌），因此界面换肤时棋盘会跟着一起变。
 *
 * 绘制原则：靠明度与层次表达体积，不靠发光。所有 "lighter" 混合与
 * shadowBlur 光晕都已移除——棋子本身才是视觉焦点。
 *
 * 层次（远 → 近 / 下 → 上）：
 *   底板与侧壁 → 底面格与阴影 → 玻璃骨架与坐标 → 柱光柱与格心点
 *   → 深度排序队列（棋子 / 落子动画 / 落点虚线 / 半透明预览球 / 柱顶选中框 / 满列提示）
 *   → 最后一手环与获胜高亮
 *
 * 落点虚线与半透明预览球不搞"永远置顶"的覆盖层：它们和棋子带同一套相机深度、
 * 一起从远到近绘制。前方的小球会真实地挡住后面的落点虚线与预览球，预览球
 * 本身半透明地压在虚线平面上；同列上方的落点平面则盖在已有棋子的前面。
 */

import { CONFIG, TAU, cellKey, clamp } from "./config.mjs";
import { getDropZ } from "./board.mjs";
import { ctx } from "./dom.mjs";
import { playerPalette, rgba, tone } from "./palette.mjs";
import { state } from "./state.mjs";
import {
  cameraDepth,
  project3DTo2D,
  projectWorld,
  updateProjection,
} from "./projection.mjs";
import { isHumanTurn } from "./turn.mjs";

/** 列字母与行号使用的字符集：A.. 对应 x 轴，数字对应 y 轴。 */
const AXIS_LETTERS = "ABCDEFGHIJ";

const bx = (index) => (index - state.N / 2) * CONFIG.CELL;
const by = (index) => (index - state.N / 2) * CONFIG.CELL;
const cxw = (x) => (x - (state.N - 1) / 2) * CONFIG.CELL;
const cyw = (y) => (y - (state.N - 1) / 2) * CONFIG.CELL;
const topZ = () => state.N * CONFIG.LAYER;
/**
 * 满列提示的高度：最上面那颗球的球顶切平面（比几何顶面低 LAYER - 2R）。
 * 正方形"不可放置"提示就贴在这颗球的头顶上，而不是悬在立方体顶面。
 */
const fullColumnTopZ = () => (state.N - 1) * CONFIG.LAYER + CONFIG.PIECE_RADIUS * 2 + 0.006;
/** 棋盘底板的厚度（世界单位）：让棋盘是一块有体积的板，而不是一张零厚度贴片。 */
const SLAB_THICKNESS = 0.18;
/**
 * 棋子球心高度：最底层球底正好落在棋盘表面（z = 0），
 * 往上一层再加一个层距。原来的 (z + 0.5) * LAYER 会让底层棋子悬空约 0.12，
 * 看起来像飘在棋盘上。
 */
const pieceZ = (z) => z * CONFIG.LAYER + CONFIG.PIECE_RADIUS;

function columnIsFull(x, y) {
  return getDropZ(state.board, x, y) < 0;
}

function getActiveColumn() {
  // 鼠标悬停优先；只有键盘选过列时才把 selected 当作"当前列"，
  // 否则空棋盘上会凭空浮着一个红框，看起来像没清干净的辅助线。
  if (state.hover) return state.hover;
  if (state.keyboard) return state.selected;
  // 落子动画期间保留落子列的高亮，不让光柱在半空中的球下方突然消失。
  const anim = state.animation;
  if (anim) return { x: anim.x, y: anim.y };
  return null;
}

function sameColumn(a, b) {
  return Boolean(a) && Boolean(b) && a.x === b.x && a.y === b.y;
}

/** 当前该用谁的配色画提示：落子动画期间用落子方的颜色（联机时回合已先切到对手）。 */
function displayPlayer() {
  return state.animation ? state.animation.player : state.currentPlayer;
}

/** 把水平面上的圆投影成多边形顶点：柱底接触阴影用。 */
function projectCircle(wx, wy, wz, radius, segments = 28) {
  const points = [];
  for (let i = 0; i < segments; i += 1) {
    const angle = (i / segments) * TAU;
    points.push(projectWorld(wx + Math.cos(angle) * radius, wy + Math.sin(angle) * radius, wz));
  }
  return points;
}

function tracePolygon(points) {
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i += 1) {
    ctx.lineTo(points[i].x, points[i].y);
  }
  ctx.closePath();
}

/**
 * 单调链求凸包：投影后的立柱轮廓在透视下不再是矩形，
 * 直接把 8 个顶点包一圈才能正确填充光柱。
 */
function convexHull(points) {
  const pts = points.slice().sort((a, b) => (a.x - b.x) || (a.y - b.y));
  if (pts.length <= 2) return pts;

  const cross = (o, a, b) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  const lower = [];
  for (let i = 0; i < pts.length; i += 1) {
    while (
      lower.length >= 2 &&
      cross(lower[lower.length - 2], lower[lower.length - 1], pts[i]) <= 0
    ) {
      lower.pop();
    }
    lower.push(pts[i]);
  }

  const upper = [];
  for (let i = pts.length - 1; i >= 0; i -= 1) {
    while (
      upper.length >= 2 &&
      cross(upper[upper.length - 2], upper[upper.length - 1], pts[i]) <= 0
    ) {
      upper.pop();
    }
    upper.push(pts[i]);
  }

  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/** 极轻的背景明暗：中心略亮、四角略沉，用来把棋盘托出来。 */
function drawAmbient() {
  const w = state.view.width;
  const h = state.view.height;

  const haze = ctx.createRadialGradient(
    w * 0.5, h * 0.44, 0,
    w * 0.5, h * 0.44, Math.max(w, h) * 0.74,
  );
  haze.addColorStop(0, tone("--cv-haze", "rgba(58, 66, 76, 0.30)"));
  haze.addColorStop(0.55, tone("--cv-haze-mid", "rgba(26, 30, 36, 0.14)"));
  haze.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = haze;
  ctx.fillRect(0, 0, w, h);

  const vignette = ctx.createRadialGradient(
    w * 0.5, h * 0.5, Math.min(w, h) * 0.30,
    w * 0.5, h * 0.5, Math.max(w, h) * 0.80,
  );
  vignette.addColorStop(0, "rgba(0, 0, 0, 0)");
  vignette.addColorStop(1, tone("--cv-vignette", "rgba(0, 0, 0, 0.34)"));
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, w, h);
}

/**
 * 底面：一块有厚度的实体棋盘板 + 细网格，没有外发光。
 *
 * 先画朝向镜头的两个侧壁，再画顶面，棋盘就从"一张贴图"变成有体积的底座；
 * 厚度落在投影为底板预留的下边距内（见 projection.mjs 的 bottom）。
 */
function drawFloor() {
  const N = state.N;
  const half = N * CONFIG.CELL * 0.5;
  const z = 0;
  const basis = state.view.basis;
  const corners = [
    projectWorld(-half, -half, z),
    projectWorld(half, -half, z),
    projectWorld(half, half, z),
    projectWorld(-half, half, z),
  ];

  // 朝向镜头的两个侧壁：x 方向与 y 方向各一面，明度略作区分。
  if (basis) {
    const sx = basis.w.x >= 0 ? half : -half;
    const sy = basis.w.y >= 0 ? half : -half;
    const faces = [
      {
        fill: tone("--cv-slab-x", "rgba(13, 15, 18, 0.96)"),
        a: [sx, -half],
        b: [sx, half],
      },
      {
        fill: tone("--cv-slab-y", "rgba(19, 22, 27, 0.96)"),
        a: [-half, sy],
        b: [half, sy],
      },
    ];
    ctx.save();
    for (const face of faces) {
      const topA = projectWorld(face.a[0], face.a[1], z);
      const topB = projectWorld(face.b[0], face.b[1], z);
      const bottomB = projectWorld(face.b[0], face.b[1], z - SLAB_THICKNESS);
      const bottomA = projectWorld(face.a[0], face.a[1], z - SLAB_THICKNESS);
      ctx.beginPath();
      ctx.moveTo(topA.x, topA.y);
      ctx.lineTo(topB.x, topB.y);
      ctx.lineTo(bottomB.x, bottomB.y);
      ctx.lineTo(bottomA.x, bottomA.y);
      ctx.closePath();
      ctx.fillStyle = face.fill;
      ctx.fill();
      ctx.strokeStyle = tone("--cv-slab-edge", "rgba(255, 255, 255, 0.05)");
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.restore();
  }

  tracePolygon(corners);
  const minY = Math.min(...corners.map((p) => p.y));
  const maxY = Math.max(...corners.map((p) => p.y));
  const floorGradient = ctx.createLinearGradient(0, minY, 0, maxY);
  floorGradient.addColorStop(0, tone("--cv-floor-a", "rgba(34, 37, 43, 0.96)"));
  floorGradient.addColorStop(1, tone("--cv-floor-b", "rgba(20, 22, 26, 0.97)"));
  ctx.fillStyle = floorGradient;
  ctx.fill();

  // 棋盘格：两种极接近的明度，只用来帮助判断格子边界。
  for (let x = 0; x < N; x += 1) {
    for (let y = 0; y < N; y += 1) {
      const x0 = bx(x);
      const y0 = by(y);
      const x1 = bx(x + 1);
      const y1 = by(y + 1);
      const tile = [
        projectWorld(x0, y0, z),
        projectWorld(x1, y0, z),
        projectWorld(x1, y1, z),
        projectWorld(x0, y1, z),
      ];
      tracePolygon(tile);
      ctx.fillStyle = (x + y) % 2 === 0
        ? tone("--cv-tile-a", "rgba(255, 255, 255, 0.03)")
        : tone("--cv-tile-b", "rgba(0, 0, 0, 0.13)");
      ctx.fill();
    }
  }

  // 净屏模式只保留底面与棋子：格线、外框、角点全部省略。
  if (state.cleanView) return;

  ctx.save();
  ctx.beginPath();
  for (let i = 0; i <= N; i += 1) {
    const wx = bx(i);
    const wy = by(i);
    let p1 = projectWorld(wx, -half, z);
    let p2 = projectWorld(wx, half, z);
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
    p1 = projectWorld(-half, wy, z);
    p2 = projectWorld(half, wy, z);
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
  }
  ctx.strokeStyle = tone("--cv-grid", "rgba(255, 255, 255, 0.075)");
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();

  // 外框比内部格线略重，勾出棋盘轮廓。
  tracePolygon(corners);
  ctx.strokeStyle = tone("--cv-frame", "rgba(255, 255, 255, 0.18)");
  ctx.lineWidth = 1;
  ctx.stroke();

  for (let i = 0; i < corners.length; i += 1) {
    const p = corners[i];
    ctx.beginPath();
    ctx.arc(p.x, p.y, 1.8, 0, TAU);
    ctx.fillStyle = tone("--cv-corner", "rgba(255, 255, 255, 0.28)");
    ctx.fill();
  }
}

/**
 * 接触阴影：每一根有棋子的柱子，在底面投下一团柔和的暗影。
 *
 * 没有阴影时底层棋子像悬在格子上；阴影给了"重量压在底板上"的线索，
 * 柱越高影子略大略深。画在底座格线之后、棋子之前，不影响棋子本身明度。
 */
function drawFloorShadows() {
  const N = state.N;
  const z = 0.008;
  ctx.save();
  for (let x = 0; x < N; x += 1) {
    for (let y = 0; y < N; y += 1) {
      let height = 0;
      while (height < N && state.board[x][y][height] !== null) height += 1;
      if (!height) continue;

      const wx = cxw(x);
      const wy = cyw(y);
      const center = projectWorld(wx, wy, z);
      if (center.depth <= 0.05) continue;

      const radiusWorld = CONFIG.CELL * (0.39 + 0.032 * Math.min(height, N));
      const radiusPx = (radiusWorld * state.view.scale) / center.depth;
      const gx = center.x + radiusPx * 0.10;
      const gy = center.y + radiusPx * 0.14;
      const shadow = ctx.createRadialGradient(gx, gy, 0, gx, gy, radiusPx * 1.2);
      shadow.addColorStop(0, `rgba(0, 0, 0, ${(0.42 + 0.035 * Math.min(height, 4)).toFixed(3)})`);
      shadow.addColorStop(0.55, "rgba(0, 0, 0, 0.24)");
      shadow.addColorStop(1, "rgba(0, 0, 0, 0)");
      tracePolygon(projectCircle(wx, wy, z, radiusWorld, 20));
      ctx.fillStyle = shadow;
      ctx.fill();
    }
  }
  ctx.restore();
}

/**
 * 立方体骨架：地面 + 四条竖棱 + 顶面轮廓与顶面分割线。
 *
 * 早期版本把每一层的网格、每根立柱的顶框都画出来，空旷的上半部分就变成了
 * 一只铁笼，把棋子压得没有存在感。现在只留一副"玻璃展柜"的骨架：
 * 高度感交给格心点，落点反馈交给悬停时出现的那一根立柱。
 * 顶面补一层与底面同款的细分线，交代每一列在顶上占哪一格；
 * 只画内部线，外轮廓由闭合线单独描，避免顶边被描两遍。
 */
function drawCubeEdges() {
  if (state.cleanView) return;
  const half = state.N * CONFIG.CELL * 0.5;
  const top = topZ();
  const corners = [
    [-half, -half],
    [half, -half],
    [half, half],
    [-half, half],
  ];

  ctx.save();
  ctx.strokeStyle = tone("--cv-grid-hi", "rgba(255, 255, 255, 0.12)");
  ctx.lineWidth = 1;

  // 四条竖棱。
  ctx.globalAlpha = 0.3;
  ctx.beginPath();
  for (let i = 0; i < corners.length; i += 1) {
    const bottom = projectWorld(corners[i][0], corners[i][1], 0);
    const roof = projectWorld(corners[i][0], corners[i][1], top);
    ctx.moveTo(bottom.x, bottom.y);
    ctx.lineTo(roof.x, roof.y);
  }
  ctx.stroke();

  // 顶面内部横纵分割线：与底面格线同一套位置，只画内部线。
  ctx.globalAlpha = 0.34;
  ctx.beginPath();
  for (let i = 1; i < state.N; i += 1) {
    const wx = bx(i);
    const wy = by(i);
    let p1 = projectWorld(wx, -half, top);
    let p2 = projectWorld(wx, half, top);
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
    p1 = projectWorld(-half, wy, top);
    p2 = projectWorld(half, wy, top);
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
  }
  ctx.stroke();

  // 顶面轮廓：一条闭合细线，交代"棋盘的高度到这里为止"。
  ctx.globalAlpha = 0.42;
  ctx.beginPath();
  for (let i = 0; i < corners.length; i += 1) {
    const p = projectWorld(corners[i][0], corners[i][1], top);
    if (i === 0) ctx.moveTo(p.x, p.y);
    else ctx.lineTo(p.x, p.y);
  }
  ctx.closePath();
  ctx.stroke();
  ctx.restore();
}

/**
 * 棋盘底部的行列编号：A.. 沿镜头最近的一条边，1..N 沿另一条边，
 * 贴在底面外侧，随视角一起转动，始终朝向观察者。
 *
 * 净屏模式（隐藏格线）也保留这组坐标：格线可以不要，读盘位置不能没有。
 */
function drawAxisLabels() {
  const N = state.N;
  const basis = state.view.basis;
  if (!basis) return;

  const half = N * CONFIG.CELL * 0.5;
  const gap = CONFIG.CELL * 0.28;
  const signX = basis.w.x >= 0 ? 1 : -1;
  const signY = basis.w.y >= 0 ? 1 : -1;
  const edgeX = signX * (half + gap);
  const edgeY = signY * (half + gap);

  const draw = (text, wx, wy) => {
    const p = projectWorld(wx, wy, 0.02);
    if (p.depth <= 0.04) return;
    const cellPx = (CONFIG.CELL * state.view.scale) / p.depth;
    const size = Math.round(clamp(cellPx * 0.23, 9, 15));
    ctx.font = `400 ${size}px ${tone("--cv-axis-font", '"Segoe UI", "Microsoft YaHei", sans-serif')}`;
    ctx.fillText(text, p.x, p.y);
  };

  ctx.save();
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = tone("--cv-axis", "rgba(255, 255, 255, 0.30)");

  for (let i = 0; i < N; i += 1) {
    draw(AXIS_LETTERS[i], cxw(i), edgeY);
    draw(String(i + 1), edgeX, cyw(i));
  }
  ctx.restore();
}

/**
 * 每个空格中心的小点：用一颗粒子大小的点确认格子位置，
 * 越靠后越小越淡，帮助在透明立柱里分辨格与格。
 */
function drawCellDots() {
  if (state.cleanView) return;
  const N = state.N;
  const scale = state.view.scale;
  if (scale <= 0) return;

  const dots = [];
  let minDepth = Infinity;
  let maxDepth = -Infinity;

  for (let x = 0; x < N; x += 1) {
    for (let y = 0; y < N; y += 1) {
      for (let z = 0; z < N; z += 1) {
        if (state.board[x][y][z]) continue;
        const p = projectWorld(cxw(x), cyw(y), pieceZ(z));
        if (p.depth <= 0.05) continue;
        if (p.depth < minDepth) minDepth = p.depth;
        if (p.depth > maxDepth) maxDepth = p.depth;
        dots.push({ x: p.x, y: p.y, depth: p.depth });
      }
    }
  }
  if (!dots.length) return;

  const span = Math.max(0.001, maxDepth - minDepth);
  ctx.save();
  ctx.fillStyle = tone("--cv-dot", "rgba(255, 255, 255, 0.55)");
  for (let i = 0; i < dots.length; i += 1) {
    const d = dots[i];
    const radius = clamp((CONFIG.CELL * scale) / d.depth * 0.024, 0.7, 2.4);
    ctx.globalAlpha = 0.11 - ((d.depth - minDepth) / span) * 0.05;
    ctx.beginPath();
    ctx.arc(d.x, d.y, radius, 0, TAU);
    ctx.fill();
  }
  ctx.restore();
}

/**
 * 悬停 / 键盘选中列的整根光柱：从棋盘表面一直亮到顶面。
 *
 * 早期只从"下一枚会落到的层"往上画，柱子堆了几颗球之后高光就只剩顶上一小截；
 * 现在整根柱子的四条竖棱都画满，并叠一层淡色填充，让"这一整条被选中"
 * 一眼可见。满列没有落点，只保留顶面标记，不再整根发亮。
 */
function drawColumnGuides() {
  if (state.cleanView || state.gameOver) return;
  const active = getActiveColumn();
  if (!active) return;

  const halfCell = CONFIG.CELL * 0.5;
  const wx = cxw(active.x);
  const wy = cyw(active.y);
  const full = columnIsFull(active.x, active.y);
  const color = full ? null : playerPalette(displayPlayer());
  const corners = [
    [wx - halfCell, wy - halfCell],
    [wx + halfCell, wy - halfCell],
    [wx + halfCell, wy + halfCell],
    [wx - halfCell, wy + halfCell],
  ];

  ctx.save();

  if (color) {
    // 光柱填充：8 个顶点投影后取凸包，顶部略亮、底部近透明。
    const projected = [];
    for (let i = 0; i < corners.length; i += 1) {
      const [px, py] = corners[i];
      projected.push(projectWorld(px, py, 0));
      projected.push(projectWorld(px, py, topZ()));
    }
    const hull = convexHull(projected);
    if (hull.length >= 3) {
      tracePolygon(hull);
      const topY = Math.min(...hull.map((p) => p.y));
      const bottomY = Math.max(...hull.map((p) => p.y));
      const beam = ctx.createLinearGradient(0, topY, 0, bottomY);
      beam.addColorStop(0, rgba(color.rgb, 0.10));
      beam.addColorStop(0.6, rgba(color.rgb, 0.055));
      beam.addColorStop(1, rgba(color.rgb, 0.018));
      ctx.fillStyle = beam;
      ctx.fill();
    }
  }

  // 四条竖棱画满整根柱子：不再在已有棋子处截断。
  ctx.strokeStyle = color
    ? rgba(color.rgb, 0.34)
    : tone("--cv-guide-full", "rgba(255, 255, 255, 0.1)");
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 0; i < 4; i += 1) {
    const [px, py] = corners[i];
    const bottom = projectWorld(px, py, 0);
    const top = projectWorld(px, py, topZ());
    if (top.y >= bottom.y - 0.5) continue;
    ctx.moveTo(bottom.x, bottom.y);
    ctx.lineTo(top.x, top.y);
  }
  ctx.stroke();
  ctx.restore();
}


/** 计算落子动画当前的 z 高度（世界坐标）。 */
function animationWorldZ(now) {
  const a = state.animation;
  if (!a) return 0;
  const t = Math.min(1, Math.max(0, (now - a.start) / a.duration));
  const eased = t * t; // 加速下落，模拟重力
  const startZ = topZ() + CONFIG.LAYER * 0.86;
  const endZ = pieceZ(a.z);
  return startZ + (endZ - startZ) * eased;
}

/**
 * 预渲染棋子精灵：把球体、暗部边缘和高光缓存到离屏画布，
 * 避免满棋盘时每帧重复创建数百个渐变对象，显著提升帧率。
 *
 * 质感取向：哑光棋子，靠明暗关系和一道窄高光表达体积，外圈不加光晕。
 */
const ORB_SPRITE_SIZE = 256;
const ORB_SPRITE_RADIUS = 88;
const ORB_SPRITE_SCALE = (ORB_SPRITE_SIZE * 0.5) / ORB_SPRITE_RADIUS;
const orbSpriteCache = new Map();

function createOrbSprite(player) {
  const colors = playerPalette(player);
  const canvas = document.createElement("canvas");
  canvas.width = ORB_SPRITE_SIZE;
  canvas.height = ORB_SPRITE_SIZE;
  const g = canvas.getContext("2d");
  if (!g) return canvas;

  const center = ORB_SPRITE_SIZE * 0.5;
  const r = ORB_SPRITE_RADIUS;

  // 球体主体：偏左上的亮部，右下压暗。
  const sphere = g.createRadialGradient(
    center - r * 0.34,
    center - r * 0.40,
    r * 0.05,
    center,
    center,
    r * 1.04,
  );
  sphere.addColorStop(0, colors.bright);
  sphere.addColorStop(0.16, colors.mid);
  sphere.addColorStop(0.62, colors.mid);
  sphere.addColorStop(1, colors.dark);
  g.beginPath();
  g.arc(center, center, r, 0, TAU);
  g.fillStyle = sphere;
  g.fill();

  // 下缘环境遮蔽：让棋子"坐"在格子上，而不是浮着。
  const shade = g.createRadialGradient(
    center + r * 0.18,
    center + r * 0.52,
    r * 0.12,
    center + r * 0.18,
    center + r * 0.52,
    r * 1.1,
  );
  shade.addColorStop(0, "rgba(0, 0, 0, 0.24)");
  shade.addColorStop(1, "rgba(0, 0, 0, 0)");
  g.beginPath();
  g.arc(center, center, r, 0, TAU);
  g.fillStyle = shade;
  g.fill();

  // 深色边缘：和背景分开，不加发光。
  g.lineWidth = r * 0.055;
  g.strokeStyle = "rgba(0, 0, 0, 0.34)";
  g.beginPath();
  g.arc(center, center, r - g.lineWidth * 0.5, 0, TAU);
  g.stroke();

  // 窄高光：一小片，不铺满上半球。
  g.beginPath();
  g.ellipse(
    center - r * 0.26,
    center - r * 0.34,
    r * 0.22,
    r * 0.12,
    -0.6,
    0,
    TAU,
  );
  g.fillStyle = "rgba(255, 255, 255, 0.34)";
  g.fill();

  // 高光下方的一点点反光，避免球体看起来像纯色圆片。
  g.beginPath();
  g.ellipse(
    center + r * 0.16,
    center + r * 0.42,
    r * 0.28,
    r * 0.10,
    0.24,
    0,
    TAU,
  );
  g.fillStyle = "rgba(255, 255, 255, 0.07)";
  g.fill();

  return canvas;
}

function getOrbSprite(player) {
  // 缓存键带上配色：换主题后精灵会按新颜色重建，而不是继续用旧图。
  const colors = playerPalette(player);
  const key = `${player}:${colors.bright}:${colors.mid}:${colors.dark}`;
  if (!orbSpriteCache.has(key)) {
    orbSpriteCache.set(key, createOrbSprite(player));
  }
  return orbSpriteCache.get(key);
}

/** 画一枚棋子（使用缓存精灵）。 */
function drawOrb(wx, wy, wz, player, options = {}) {
  const p = projectWorld(wx, wy, wz);
  if (p.depth <= 0.02) return;

  const radius = CONFIG.PIECE_RADIUS * state.view.scale / p.depth;
  if (radius < 0.7) return;

  const colors = playerPalette(player);
  const alpha = options.alpha === undefined ? 1 : options.alpha;
  const x = p.x;
  const y = p.y;

  ctx.save();
  ctx.globalAlpha = alpha;

  const drawSize = radius * 2 * ORB_SPRITE_SCALE;
  ctx.drawImage(
    getOrbSprite(player),
    x - drawSize * 0.5,
    y - drawSize * 0.5,
    drawSize,
    drawSize,
  );

  // 获胜棋子：一圈细白环，而不是发光。环不跟随深度退晕，保持醒目。
  if (options.winning) {
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.arc(x, y, radius * 1.16, 0, TAU);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.92)";
    ctx.lineWidth = Math.max(1.2, radius * 0.1);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(x, y, radius * 1.4, 0, TAU);
    ctx.strokeStyle = rgba(colors.rgb, 0.45);
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  ctx.restore();
}

/**
 * 棋盘上离镜头最近 / 最远的棋子深度：用于按深度轻微压暗远处棋子。
 * 用固定几何范围而不是当前棋子集合，这样增减棋子时同一颗棋子的明暗不会跳变。
 */
function boardDepthRange() {
  const basis = state.view.basis;
  if (!basis) return { near: 0, far: 1 };
  const half = state.N * CONFIG.CELL * 0.5 + CONFIG.PIECE_RADIUS;
  const zs = [
    CONFIG.PIECE_RADIUS,
    (state.N - 1) * CONFIG.LAYER + CONFIG.PIECE_RADIUS,
  ];
  let near = Infinity;
  let far = -Infinity;
  for (let sx = -1; sx <= 1; sx += 2) {
    for (let sy = -1; sy <= 1; sy += 2) {
      for (let i = 0; i < zs.length; i += 1) {
        const d = cameraDepth(sx * half, sy * half, zs[i]);
        if (d < near) near = d;
        if (d > far) far = d;
      }
    }
  }
  return { near, far: Math.max(far, near + 0.001) };
}

/**
 * 落点预览：当前悬停列"下一枚会落到哪儿"。
 * 只有轮到自己、列未满、也没有正在播放落子动画时才给，
 * 避免把对手回合的预判或者半空中的动画球误读成已经落子。
 */
function landingPreview() {
  if (state.gameOver || !isHumanTurn()) return null;
  const active = getActiveColumn();
  if (!active) return null;
  const dropZ = getDropZ(state.board, active.x, active.y);
  if (dropZ < 0) return null;

  return {
    player: state.currentPlayer,
    wx: cxw(active.x),
    wy: cyw(active.y),
    wz: pieceZ(dropZ),
    planeZ: dropZ * CONFIG.LAYER + 0.006,
  };
}

/**
 * 落点虚线方格：画在落点平面（该格底面）上。
 *
 * 它由深度队列在正确的时机调用，不再强行置顶：同列已有棋子位于平面之下，
 * 先画、被平面盖住；更近的前排小球在它之后绘制，会真实地挡住虚线。
 * 深色垫底 + 玩家色虚线只是为了让压在已有棋子上的部分仍然可辨认。
 */
function drawLandingMarker(item) {
  const colors = playerPalette(item.player);
  const quad = item.corners.map(([wx, wy]) => projectWorld(wx, wy, item.planeZ));

  ctx.save();
  tracePolygon(quad);
  ctx.fillStyle = rgba(colors.rgb, 0.07);
  ctx.fill();
  ctx.setLineDash([4, 4]);
  ctx.lineCap = "butt";
  ctx.lineWidth = 3;
  ctx.strokeStyle = tone("--cv-target-under", "rgba(8, 10, 13, 0.58)");
  ctx.stroke();
  ctx.lineWidth = 1.3;
  ctx.strokeStyle = rgba(colors.rgb, 0.78);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();
}

/**
 * 深度排序绘制：棋子、落子动画、落点虚线、半透明预览球与柱顶选中框
 * 共用一份相机深度队列（远 → 近），让前后遮挡关系接近真实三维空间。
 *
 * 远处棋子额外按深度轻微压暗（上限约 22%），近处保持原色；
 * 预览球固定半透明（alpha ≈ 0.32），不参与压暗，避免像一颗已经落下的棋子。
 */
function drawSceneObjects(now) {
  const N = state.N;
  const winSet = new Set(state.winningCells.map((c) => cellKey(c.x, c.y, c.z)));
  const items = [];
  const anim = state.animation;

  for (let x = 0; x < N; x += 1) {
    for (let y = 0; y < N; y += 1) {
      for (let z = 0; z < N; z += 1) {
        const player = state.board[x][y][z];
        if (!player) continue;
        if (anim && anim.x === x && anim.y === y && anim.z === z) continue;

        const wx = cxw(x);
        const wy = cyw(y);
        const wz = pieceZ(z);
        items.push({
          type: "piece",
          x,
          y,
          z,
          player,
          wx,
          wy,
          wz,
          winning: winSet.has(cellKey(x, y, z)),
          depth: cameraDepth(wx, wy, wz),
        });
      }
    }
  }

  // 动画中的棋子也参与深度排序，随下落高度更新深度。
  if (anim) {
    const wz = animationWorldZ(now);
    items.push({
      type: "piece",
      x: anim.x,
      y: anim.y,
      z: anim.z,
      player: anim.player,
      wx: cxw(anim.x),
      wy: cyw(anim.y),
      wz,
      animated: true,
      winning: false,
      depth: cameraDepth(cxw(anim.x), cyw(anim.y), wz),
    });
  }

  // 落点虚线与半透明预览球：按各自的相机深度插入同一队列。
  // 落点平面（该格底面）低于预览球心，先画平面、再把半透明球压在上面；
  // 更近的前排小球会在它们之后绘制，从而真实地遮挡落点提示与预览球。
  const preview = landingPreview();
  if (preview) {
    const halfCell = CONFIG.CELL * 0.5;
    items.push({
      type: "landing",
      player: preview.player,
      planeZ: preview.planeZ,
      corners: [
        [preview.wx - halfCell, preview.wy - halfCell],
        [preview.wx + halfCell, preview.wy - halfCell],
        [preview.wx + halfCell, preview.wy + halfCell],
        [preview.wx - halfCell, preview.wy + halfCell],
      ],
      depth: cameraDepth(preview.wx, preview.wy, preview.planeZ),
    });
    items.push({
      type: "ghost",
      player: preview.player,
      wx: preview.wx,
      wy: preview.wy,
      wz: preview.wz,
      winning: false,
      depth: cameraDepth(preview.wx, preview.wy, preview.wz),
    });
  }

  // 柱顶选中框同样参与深度排序：更近的小球可以挡住远处的柱顶框，
  // 不再像贴在屏幕最上层一样浮在棋子前面。
  const topMarker = activeTopMarker();
  if (topMarker) items.push(topMarker);

  // 满列提示：每一根满列都在最上面那颗球的球顶常驻一个灰色方块 + 交叉，
  // 不依赖鼠标悬停，对局结束后也保留；同样按深度参与排序。
  for (let x = 0; x < N; x += 1) {
    for (let y = 0; y < N; y += 1) {
      if (columnIsFull(x, y)) items.push(fullColumnMarker(x, y));
    }
  }

  // 远 → 近。
  items.sort((a, b) => b.depth - a.depth);

  const range = boardDepthRange();
  const span = Math.max(0.001, range.far - range.near);
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.type === "landing") {
      drawLandingMarker(item);
      continue;
    }
    if (item.type === "top" || item.type === "full") {
      drawTopMarker(item);
      continue;
    }
    const ghost = item.type === "ghost";
    const depthMix = clamp((item.depth - range.near) / span, 0, 1);
    drawOrb(item.wx, item.wy, item.wz, item.player, {
      winning: item.winning,
      alpha: ghost ? 0.32 : 1 - 0.22 * depthMix,
    });
  }
}

/** 高亮获胜的连续棋子与连线：细线 + 细环，静止显示。 */
function drawWinningHighlight() {
  if (!state.gameOver || !Array.isArray(state.winningCells) || state.winningCells.length < state.winLength) {
    return;
  }

  const winner = state.winner === "draw" ? 1 : state.winner;
  const colors = playerPalette(winner);
  const points = state.winningCells.map((cell) => ({
    ...cell,
    p: project3DTo2D(cell.x, cell.y, cell.z),
  }));

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(points[0].p.x, points[0].p.y);
  for (let i = 1; i < points.length; i += 1) {
    ctx.lineTo(points[i].p.x, points[i].p.y);
  }
  ctx.strokeStyle = rgba(colors.rgb, 0.72);
  ctx.lineWidth = 1.6;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.stroke();

  for (let i = 0; i < points.length; i += 1) {
    const p = points[i].p;
    const radius = CONFIG.PIECE_RADIUS * state.view.scale / p.depth;
    ctx.beginPath();
    ctx.arc(p.x, p.y, radius * 1.12, 0, TAU);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.88)";
    ctx.lineWidth = Math.max(1, radius * 0.07);
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * 柱顶选中框：悬停 / 键盘选列 / 落子动画所在列在柱顶的格框（仅未满的列）。
 * 它作为带深度的元素进入 drawSceneObjects 的排序队列，不再强行压在所有棋子上面。
 * 净屏模式下与光柱一起收起，避免出现没有光柱相连的孤立浮框。
 */
function activeTopMarker() {
  if (state.gameOver || state.cleanView) return null;
  const active = getActiveColumn();
  if (!active) return null;
  // 满列由常驻的 fullColumnMarker（贴在最上面那颗球的球顶）负责提示，
  // 不再在立方体顶面重复画框，以免同一个"不可放置"状态出现两个标记。
  if (columnIsFull(active.x, active.y)) return null;

  const colors = playerPalette(displayPlayer());
  // 鼠标悬停或落子动画期间画实线；仅键盘选列时画虚线，和落点提示区分开。
  const hovered = state.hover ? sameColumn(state.hover, active) : Boolean(state.animation);
  const halfCell = CONFIG.CELL * 0.5;
  const wx = cxw(active.x);
  const wy = cyw(active.y);
  const z = topZ() + 0.014;

  return {
    type: "top",
    colors,
    hovered,
    z,
    corners: [
      [wx - halfCell, wy - halfCell],
      [wx + halfCell, wy - halfCell],
      [wx + halfCell, wy + halfCell],
      [wx - halfCell, wy + halfCell],
    ],
    depth: cameraDepth(wx, wy, z),
  };
}

/**
 * 满列提示：一列放满后，在该列最上面那颗球的球顶一直显示灰色正方形 + 交叉，
 * 表示"这一列不可再放置"。不依赖悬停、回合或净屏开关，始终存在；
 * 被鼠标悬停 / 键盘选中时略微提亮，作为操作反馈。
 */
function fullColumnMarker(x, y) {
  const halfCell = CONFIG.CELL * 0.5;
  const wx = cxw(x);
  const wy = cyw(y);
  const z = fullColumnTopZ();
  const active = getActiveColumn();
  return {
    type: "full",
    colors: { rgb: tone("--cv-blocked-rgb", "148, 152, 158") },
    hovered: sameColumn(active, { x, y }),
    z,
    corners: [
      [wx - halfCell, wy - halfCell],
      [wx + halfCell, wy - halfCell],
      [wx + halfCell, wy + halfCell],
      [wx - halfCell, wy + halfCell],
    ],
    depth: cameraDepth(wx, wy, z),
  };
}

/**
 * 画柱顶选中框 / 满列方块（由深度队列调用）。
 * 普通选中框：细描边 + 极淡填充，未悬停时虚线；
 * 满列提示：实线灰框 + 灰色交叉，常驻但会被更近的前排小球真实遮挡。
 */
function drawTopMarker(item) {
  const isFull = item.type === "full";
  const points = item.corners.map(([wx, wy]) => projectWorld(wx, wy, item.z));
  ctx.save();
  tracePolygon(points);
  ctx.fillStyle = rgba(item.colors.rgb, isFull ? (item.hovered ? 0.1 : 0.07) : 0.06);
  ctx.fill();
  ctx.strokeStyle = rgba(
    item.colors.rgb,
    isFull ? (item.hovered ? 0.95 : 0.68) : item.hovered ? 0.92 : 0.55,
  );
  ctx.lineWidth = 1.3;
  if (!isFull && !item.hovered) ctx.setLineDash([5, 4]);
  ctx.stroke();
  ctx.setLineDash([]);

  if (isFull) {
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    ctx.lineTo(points[2].x, points[2].y);
    ctx.moveTo(points[1].x, points[1].y);
    ctx.lineTo(points[3].x, points[3].y);
    ctx.strokeStyle = rgba(item.colors.rgb, item.hovered ? 0.9 : 0.62);
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }
  ctx.restore();
}

/** 最后一手：一圈静止的细环，方便快速定位。 */
function drawLastMove() {
  if (!state.history.length || state.gameOver || state.animating) return;
  const last = state.history[state.history.length - 1];
  if (!last) return;

  const p = project3DTo2D(last.x, last.y, last.z);
  if (p.depth <= 0.02) return;

  const colors = playerPalette(last.player);
  const radius = CONFIG.PIECE_RADIUS * state.view.scale / p.depth;

  ctx.beginPath();
  ctx.arc(p.x, p.y, radius * 1.1, 0, TAU);
  ctx.strokeStyle = rgba(colors.rgb, 0.55);
  ctx.lineWidth = 1;
  ctx.stroke();
}

/** 每帧渲染入口。 */
export function render(now) {
  const w = state.view.width;
  const h = state.view.height;
  const dpr = state.view.dpr;
  if (w < 2 || h < 2) return;

  updateProjection();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  drawAmbient();
  drawFloor();
  drawFloorShadows();
  drawCubeEdges();
  drawAxisLabels();
  drawColumnGuides();
  drawCellDots();
  drawSceneObjects(now);
  drawLastMove(now);
  drawWinningHighlight();
}
