/**
 * 本地对局控制：本地双人 / 人机共用的重开、悔棋、比分与两种棋盘模式。
 * 联机模式的房间状态由 online.mjs 负责。
 */

import { BOARD_MODES, DIFFICULTIES, winLengthFor } from "./config.mjs";
import { createBoard } from "./board.mjs";
import { state } from "./state.mjs";
import { cancelAI, scheduleAI } from "./flow.mjs";
import { hideResultCard, showToast, updateUI } from "./ui.mjs";

/**
 * 开始新的一局。
 * 已结束的一局进入下一局时自动交换先手；中途重开则保留本局先手。
 */
export function startNewRound() {
  if (state.mode === "online") return;

  cancelAI();
  state.animation = null;
  state.animating = false;

  if (state.gameOver && state.pendingFirst) {
    state.firstPlayer = state.pendingFirst;
  }
  state.pendingFirst = null;

  state.board = createBoard(state.N);
  state.currentPlayer = state.firstPlayer;
  state.gameOver = false;
  state.winner = null;
  state.winningCells = [];
  state.history = [];
  state.hover = null;
  state.selected = {
    x: Math.floor((state.N - 1) / 2),
    y: Math.floor((state.N - 1) / 2),
  };

  hideResultCard();
  updateUI();

  if (state.mode === "ai" && state.currentPlayer === 2) {
    scheduleAI();
  }
}

/**
 * 悔棋：撤销上一步。
 * 人机模式下一次操作会处理「AI 最后一手 + 玩家上一手」，
 * 避免撤销后立刻又被 AI 落子。撤销终局时同时回退比分与待交换先手。
 */
export function undoMove() {
  if (state.mode === "online") return;
  if (state.animating || state.history.length === 0) return;

  cancelAI();

  if (state.gameOver) {
    if (state.winner === "draw") {
      state.scores.draw = Math.max(0, state.scores.draw - 1);
    } else if (state.winner === 1 || state.winner === 2) {
      state.scores[state.winner] = Math.max(0, state.scores[state.winner] - 1);
    }
    state.gameOver = false;
    state.winner = null;
    state.winningCells = [];
    state.pendingFirst = null;
    hideResultCard();
  }

  let removed = state.history.pop();
  state.board[removed.x][removed.y][removed.z] = null;
  state.currentPlayer = removed.player;

  if (state.mode === "ai" && state.currentPlayer === 2 && state.history.length > 0) {
    const previous = state.history[state.history.length - 1];
    if (previous.player === 1) {
      state.history.pop();
      state.board[previous.x][previous.y][previous.z] = null;
      state.currentPlayer = 1;
      removed = previous;
    }
  }

  state.animating = false;
  state.animation = null;
  state.hover = null;
  state.selected = { x: removed.x, y: removed.y };
  state.localScores = { ...state.scores };
  updateUI();

  // 极端情况下（例如 AI 先手且仅撤销了 AI 的开局子），重新让 AI 决策。
  if (state.mode === "ai" && state.currentPlayer === 2) {
    scheduleAI();
  }
}

/** 清空比分，不影响当前棋盘。 */
export function resetScores() {
  if (state.mode === "online") return;
  state.scores = { 1: 0, 2: 0, draw: 0 };
  state.localScores = { 1: 0, 2: 0, draw: 0 };
  updateUI();
  showToast("比分已重置");
}

/**
 * 切换棋盘模式：5×5×5 四子 / 6×6×6 五子。
 * 棋盘立即重建并重开本局，跨局战绩保留。
 */
export function setBoardMode(nextSize) {
  if (state.mode === "online") return false;
  const size = Number.parseInt(String(nextSize), 10);
  if (!BOARD_MODES[size] || size === state.N) return false;

  cancelAI();
  state.N = size;
  state.winLength = winLengthFor(size);
  state.gameOver = false;
  state.winner = null;
  state.pendingFirst = null;
  state.hover = null;
  state.selected = {
    x: Math.floor((state.N - 1) / 2),
    y: Math.floor((state.N - 1) / 2),
  };

  startNewRound();
  showToast(`已切换为 ${BOARD_MODES[size].label} · ${BOARD_MODES[size].title}，战绩保留`);
  return true;
}

/** 设置电脑难度（仅人机模式生效）。 */
export function setDifficulty(level) {
  if (!DIFFICULTIES.includes(level)) return;
  state.difficulty = level;
  updateUI();
}

/** 修改先手方并重开本局（联机模式由服务端固定房主先手）。 */
export function setFirstPlayer(player) {
  if (state.mode === "online") return;
  if (player !== 1 && player !== 2) return;
  if (state.firstPlayer === player) return;

  cancelAI();
  state.firstPlayer = player;
  state.pendingFirst = null;
  startNewRound();
}

/** 切回本地模式时使用：清空棋盘并保留本地比分。 */
export function resetLocalBoard() {
  const scores = { ...state.localScores };
  state.scores = scores;
  state.firstPlayer = 1;
  state.currentPlayer = 1;
  state.gameOver = false;
  state.pendingFirst = null;
  startNewRound();
}
