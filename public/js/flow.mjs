/**
 * 落子流程与回合结算（本地双人 / 人机共用）。
 *
 * 联机模式不在这里落子：服务端权威判定后通过 game:move 下发，
 * 这里只提供 startDropAnimation() 给联机复用落子动画。
 */

import { CONFIG, otherPlayer } from "./config.mjs";
import { checkWinOnBoard, getDropZ, isBoardFull } from "./board.mjs";
import { state, invalidate } from "./state.mjs";
import { chooseColumn } from "./ai.mjs";
import { showResultCard, updateUI } from "./ui.mjs";

/** 取消当前 AI 计时器，并使旧回调失效。 */
export function cancelAI() {
  state.aiToken += 1;
  if (state.aiTimerId) {
    window.clearTimeout(state.aiTimerId);
    state.aiTimerId = 0;
  }
  state.aiThinking = false;
}

/** 启动下落动画；调用方负责随后刷新 UI。 */
export function startDropAnimation(x, y, z, player) {
  state.animating = true;
  state.animation = {
    x,
    y,
    z,
    player,
    start: performance.now(),
    duration: CONFIG.ANIM_MS,
  };
  invalidate();
}

/**
 * 本地落子：校验后写入棋盘并启动约 0.3 秒的下落动画。
 * 动画期间 state.animating 为 true，所有落子入口都会被锁定。
 */
export function dropPiece(x, y, player) {
  if (state.mode === "online") return { ok: false, reason: "online" };
  if (state.gameOver) return { ok: false, reason: "game-over" };
  if (state.animating) return { ok: false, reason: "animating" };
  if (player !== state.currentPlayer) return { ok: false, reason: "turn" };

  const z = getDropZ(state.board, x, y);
  if (z < 0) return { ok: false, reason: "full" };

  state.board[x][y][z] = player;
  state.history.push({ x, y, z, player });
  state.selected = { x, y };
  startDropAnimation(x, y, z, player);
  updateUI();
  return { ok: true, z };
}

/** 动画结束后结算本手：判定胜负、平局、切换玩家或触发 AI。 */
function finalizeMove(move) {
  const win = checkWinOnBoard(state.board, move.x, move.y, move.z, move.player, state.winLength);

  if (win) {
    state.gameOver = true;
    state.winner = move.player;
    state.winningCells = win.cells;
    state.scores[move.player] += 1;
    state.pendingFirst = otherPlayer(state.firstPlayer);
    showResultCard(move.player);
  } else if (isBoardFull(state.board)) {
    state.gameOver = true;
    state.winner = "draw";
    state.winningCells = [];
    state.scores.draw += 1;
    state.pendingFirst = otherPlayer(state.firstPlayer);
    showResultCard("draw");
  } else {
    state.currentPlayer = otherPlayer(move.player);
    if (state.mode === "ai" && state.currentPlayer === 2) {
      scheduleAI();
    }
  }

  updateUI();
}

/** 处理下落动画；到达时长后立即结算（联机模式只清动画，不结算）。 */
export function updateAnimation(now) {
  if (!state.animating || !state.animation) return;
  if (now - state.animation.start < state.animation.duration) return;

  const move = state.animation;
  state.animation = null;
  state.animating = false;

  if (state.mode === "online") {
    updateUI();
    return;
  }

  finalizeMove(move);
}

function firstLegalColumn() {
  for (let x = 0; x < state.N; x += 1) {
    for (let y = 0; y < state.N; y += 1) {
      if (getDropZ(state.board, x, y) >= 0) return { x, y };
    }
  }
  return null;
}

/** 安排电脑落子，带最小可见思考时长和失效令牌，避免重开/悔棋后旧回调生效。 */
export function scheduleAI() {
  if (state.mode !== "ai" || state.gameOver || state.animating || state.currentPlayer !== 2) {
    return;
  }
  if (state.aiTimerId) return;

  state.aiThinking = true;
  updateUI();

  const token = ++state.aiToken;
  const minimum = CONFIG.AI_MIN_THINK_MS + Math.random() * 220;
  const started = performance.now();

  state.aiTimerId = window.setTimeout(async () => {
    state.aiTimerId = 0;
    if (token !== state.aiToken) return;
    if (state.mode !== "ai" || state.gameOver || state.animating || state.currentPlayer !== 2) {
      state.aiThinking = false;
      updateUI();
      return;
    }

    let choice = null;
    try {
      // 搜索一开始就跑；思考动画只是「最少展示这么久」，两者并行不叠加。
      choice = await chooseColumn();
    } catch (error) {
      choice = null;
    }

    const wait = minimum - (performance.now() - started);
    if (wait > 0) {
      await new Promise((resolve) => {
        window.setTimeout(resolve, wait);
      });
    }

    if (token !== state.aiToken) return;
    if (state.mode !== "ai" || state.gameOver || state.animating || state.currentPlayer !== 2) {
      state.aiThinking = false;
      updateUI();
      return;
    }

    if (!choice) choice = firstLegalColumn();
    state.aiThinking = false;

    if (!choice) {
      if (isBoardFull(state.board) && !state.gameOver) {
        state.gameOver = true;
        state.winner = "draw";
        state.winningCells = [];
        state.scores.draw += 1;
        state.pendingFirst = otherPlayer(state.firstPlayer);
        showResultCard("draw");
        updateUI();
      }
      return;
    }

    const result = dropPiece(choice.x, choice.y, 2);
    if (!result.ok) {
      updateUI();
      if (result.reason === "full" && !state.gameOver) scheduleAI();
    }
  }, 0);
}
