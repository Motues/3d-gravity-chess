/**
 * 回合判定：当前是否轮到本地玩家操作。
 * 三个模式共用，渲染（预览棋）、输入、UI 都引用它。
 */

import { state } from "./state.mjs";

export function isHumanTurn() {
  if (state.gameOver || state.animating) return false;

  if (state.mode === "online") {
    const online = state.online;
    if (online.me == null) return false;
    if (online.waitingOpponent || !online.opponentConnected) return false;
    if (online.opponentLeft) return false;
    return state.currentPlayer === online.me;
  }

  if (state.mode === "ai") {
    return state.currentPlayer === 1 && !state.aiThinking;
  }

  return !state.aiThinking;
}
