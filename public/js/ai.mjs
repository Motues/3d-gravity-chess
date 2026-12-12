/**
 * AI 调度：优先交给 Worker 计算，Worker 不可用时回落到主线程。
 *
 * 引擎不是随仓库下发的静态文件，而是服务端把 `src/engine`（TypeScript）
 * 打成 ESM 后由 `/js/ai-engine.mjs` 提供，前端与服务端因此共用同一套逻辑。
 * 万一这条链路断了（构建失败 / 离线打开页面），还有一份极简应手兜底：
 * 能赢就赢、该堵就堵、否则走最靠中心的一列。
 */

import { CONFIG } from "./config.mjs";
import { state } from "./state.mjs";
import { checkWinOnBoard, getDropZ } from "./board.mjs";

let worker = null;
let workerFailed = false;
let sequence = 0;
const pending = new Map();
let enginePromise = null;
let warnedFallback = false;

function ensureWorker() {
  if (worker || workerFailed) return worker;
  if (typeof Worker === "undefined") {
    workerFailed = true;
    return null;
  }

  try {
    worker = new Worker(new URL("./ai-worker.mjs", import.meta.url), { type: "module" });
    worker.onmessage = (event) => {
      const entry = pending.get(event.data.id);
      if (!entry) return;
      pending.delete(event.data.id);
      window.clearTimeout(entry.timer);
      entry.resolve(event.data.move || null);
    };
    worker.onerror = (event) => {
      console.warn("[ai] Worker 启动失败，改用主线程计算：", event?.message || "未知错误");
      workerFailed = true;
      worker = null;
      for (const entry of pending.values()) {
        window.clearTimeout(entry.timer);
        entry.resolve(undefined);
      }
      pending.clear();
    };
  } catch (error) {
    workerFailed = true;
    worker = null;
  }

  return worker;
}

function askWorker(payload) {
  const instance = ensureWorker();
  if (!instance) return Promise.resolve(undefined);

  return new Promise((resolve) => {
    const id = ++sequence;
    const timer = window.setTimeout(() => {
      pending.delete(id);
      resolve(null);
    }, CONFIG.AI_TIMEOUT_MS);

    pending.set(id, { resolve, timer });
    try {
      instance.postMessage({ ...payload, id });
    } catch (error) {
      pending.delete(id);
      window.clearTimeout(timer);
      resolve(undefined);
    }
  });
}

/** 引擎模块按需加载，失败只记一次。 */
function loadEngine() {
  if (!enginePromise) {
    enginePromise = import("./ai-engine.mjs").catch(() => null);
  }
  return enginePromise;
}

/** 兜底应手：不搜索，只保证不白给、不卡死。 */
function fallbackMove() {
  const N = state.N;
  const board = state.board;
  const legal = [];
  for (let x = 0; x < N; x += 1) {
    for (let y = 0; y < N; y += 1) {
      const z = getDropZ(board, x, y);
      if (z >= 0) legal.push({ x, y, z });
    }
  }
  if (!legal.length) return null;

  const win = state.winLength;
  for (const move of legal) {
    board[move.x][move.y][move.z] = 2;
    const won = checkWinOnBoard(board, move.x, move.y, move.z, 2, win);
    board[move.x][move.y][move.z] = null;
    if (won) return { x: move.x, y: move.y };
  }
  for (const move of legal) {
    board[move.x][move.y][move.z] = 1;
    const won = checkWinOnBoard(board, move.x, move.y, move.z, 1, win);
    board[move.x][move.y][move.z] = null;
    if (won) return { x: move.x, y: move.y };
  }

  const center = (N - 1) / 2;
  legal.sort(
    (a, b) =>
      Math.abs(a.x - center) + Math.abs(a.y - center) -
      (Math.abs(b.x - center) + Math.abs(b.y - center)),
  );
  return { x: legal[0].x, y: legal[0].y };
}

/** 读取当前棋盘快照并请求一步棋。 */
export async function chooseColumn() {
  if (state.gameOver || state.currentPlayer !== 2) return null;

  const payload = {
    board: state.board.map((plane) => plane.map((column) => column.map((cell) => (cell ? cell : 0)))),
    size: state.N,
    win: state.winLength,
    player: 2,
    difficulty: state.difficulty,
  };

  const viaWorker = await askWorker(payload);
  if (viaWorker !== undefined) return viaWorker;

  // Worker 不可用：退回主线程（可能短暂卡顿）。
  const engine = await loadEngine();
  // 引擎模块可能是「源码打成的命名导出」，也可能只有 default（旧版 CJS 打包），两种都认。
  const computeMove = engine ? engine.computeMove ?? engine.default?.computeMove : null;
  if (typeof computeMove === "function") {
    try {
      return computeMove(payload);
    } catch (error) {
      console.warn("[ai] 主线程引擎计算失败，使用兜底应手：", error);
      return fallbackMove();
    }
  }

  if (!warnedFallback) {
    warnedFallback = true;
    console.warn("[ai] 引擎模块不可用（缺少 computeMove），已退回兜底应手，棋力会明显下降");
  }
  return fallbackMove();
}
