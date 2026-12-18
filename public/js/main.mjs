/**
 * 前端入口：装配模式切换、棋盘模式、难度、先手、面板事件、渲染循环与初始化。
 *
 * 对战方式：
 *   local  —— 本地双人（同一台设备轮流落子）
 *   online —— 联机（房间号 / 随机匹配，服务端权威）
 *   ai     —— 人机（电脑执蓝）
 *
 * 棋盘模式只有两种：5×5×5 四子棋、6×6×6 五子棋。
 */

import { MODES } from "./config.mjs";
import { attemptDrop } from "./actions.mjs";
import { ctx, ui } from "./dom.mjs";
import { cancelAI, updateAnimation } from "./flow.mjs";
import { setupInput } from "./input.mjs";
import {
  resetLocalBoard,
  resetScores,
  setBoardMode,
  setDifficulty,
  setFirstPlayer,
  startNewRound,
  undoMove,
} from "./local.mjs";
import {
  cancelMatch,
  connectPresence,
  createRoom,
  enterOnline,
  findMatch,
  hasSavedSession,
  joinRoom,
  leaveOnline,
  leaveRoom,
  requestRematch,
  setLobbySize,
  setMoveLimit,
  setRoomSize,
} from "./online.mjs";
import { bindStrip, updateStrip } from "./overview.mjs";
import { render } from "./render.mjs";
import { consumeRender, invalidate, state } from "./state.mjs";
import {
  setHover,
  hideResultCard,
  showToast,
  tickTurnTimer,
  updateStageHint,
  updateUI,
} from "./ui.mjs";
import { resizeCanvas } from "./view.mjs";

/** 切换对战方式；离开联机时先退房，本地比分互相独立。 */
function switchMode(next) {
  if (next === state.mode) return;
  if (next !== MODES.LOCAL && next !== MODES.ONLINE && next !== MODES.AI) return;

  const previous = state.mode;

  if (previous === MODES.LOCAL || previous === MODES.AI) {
    state.localScores = { ...state.scores };
    cancelAI();
  }
  if (previous === MODES.ONLINE) {
    leaveOnline();
  }

  hideResultCard();

  if (next === MODES.ONLINE) {
    state.mode = MODES.ONLINE;
    enterOnline();
    return;
  }

  state.mode = next;
  resetLocalBoard();
}

async function copyRoomCode() {
  const code = state.online.code;
  if (!code) return;

  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(code);
      showToast("房间号已复制");
      return;
    }
  } catch (error) {
    // 非安全上下文（http 局域网）没有剪贴板权限，退回手动复制。
  }

  const input = document.createElement("input");
  input.value = code;
  input.setAttribute("readonly", "");
  input.style.position = "fixed";
  input.style.opacity = "0";
  document.body.appendChild(input);
  input.select();

  try {
    document.execCommand("copy");
    showToast("房间号已复制");
  } catch (error) {
    showToast(`房间号：${code}`);
  } finally {
    input.remove();
  }
}

function onBoardMode(size) {
  if (state.mode === MODES.ONLINE) {
    if (state.online.phase === "idle") {
      setLobbySize(size);
      return;
    }
    if (size === state.N) return;
    setRoomSize(size);
    return;
  }
  setBoardMode(size);
}

function onStripDrop(column) {
  const x = column % state.N;
  const y = (column / state.N) | 0;
  attemptDrop(x, y);
}

function bindUI() {
  for (const button of ui.segMode.querySelectorAll("button")) {
    button.addEventListener("click", () => switchMode(button.dataset.mode));
  }

  for (const button of ui.segBoard.querySelectorAll("button")) {
    button.addEventListener("click", () => onBoardMode(Number(button.dataset.size)));
  }

  for (const button of ui.segDifficulty.querySelectorAll("button")) {
    button.addEventListener("click", () => setDifficulty(button.dataset.difficulty));
  }

  for (const button of ui.segFirst.querySelectorAll("button")) {
    button.addEventListener("click", () => setFirstPlayer(Number(button.dataset.first)));
  }

  ui.restartBtn.addEventListener("click", () => {
    if (state.mode === MODES.ONLINE) return;
    startNewRound();
  });

  ui.undoBtn.addEventListener("click", () => {
    if (state.mode === MODES.ONLINE) return;
    undoMove();
  });

  ui.clearScoreBtn.addEventListener("click", () => {
    if (state.mode === MODES.ONLINE) return;
    resetScores();
  });

  ui.resultRestartBtn.addEventListener("click", () => {
    if (state.mode === MODES.ONLINE) {
      requestRematch();
      return;
    }
    startNewRound();
  });

  // 联机结算弹窗的「退出」= 离开房间回大厅；本地 / 人机不显示这个按钮。
  ui.resultExitBtn.addEventListener("click", () => {
    if (state.mode === MODES.ONLINE) {
      leaveRoom();
      return;
    }
    hideResultCard();
  });

  ui.roomInput.addEventListener("input", () => {
    ui.roomInput.value = ui.roomInput.value.replace(/\D/g, "").slice(0, 6);
  });

  ui.roomInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    ui.joinRoomBtn.click();
  });

  ui.joinRoomBtn.addEventListener("click", () => {
    if (joinRoom(ui.roomInput.value)) ui.roomInput.value = "";
    ui.roomInput.blur();
  });

  ui.createRoomBtn.addEventListener("click", () => createRoom(state.N));
  ui.matchBtn.addEventListener("click", () => findMatch(state.N));
  ui.cancelMatchBtn.addEventListener("click", () => cancelMatch());
  ui.leaveRoomBtn.addEventListener("click", () => leaveRoom());
  ui.copyRoomBtn.addEventListener("click", () => copyRoomCode());

  for (const button of ui.segMoveLimit.querySelectorAll("button")) {
    button.addEventListener("click", () => setMoveLimit(button.dataset.limit));
  }

  ui.gridToggleBtn.addEventListener("click", () => {
    state.cleanView = !state.cleanView;
    invalidate();
    updateUI();
  });

  bindStrip({ hover: (column) => setHover(column), drop: (column) => onStripDrop(column) });
}

function setupResize() {
  const onResize = () => {
    resizeCanvas();
    updateStageHint();
    updateStrip();
    updateUI();
  };

  window.addEventListener("resize", onResize);
  if (typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(onResize);
    observer.observe(ui.stage);
  }
}

function frame(now) {
  updateAnimation(now);
  tickTurnTimer(now);

  // 静止时按需重绘；落子动画期间每帧重绘。
  const dirty = consumeRender();
  if (dirty || state.animating) {
    resizeCanvas();
    render(now);
  }

  window.requestAnimationFrame(frame);
}

function init() {
  if (!ctx) {
    ui.stageHint.textContent = "当前浏览器无法启用 Canvas 2D，请更换浏览器。";
    return;
  }

  bindUI();
  setupInput();
  setupResize();
  resizeCanvas();

  // 页面加载即连上服务端：顶栏在线人数要实时，不能等用户切到联机模式。
  connectPresence();

  // 刷新页面时如果还留着联机会话，直接回到房间（服务端有 2 分钟重连窗口）。
  if (hasSavedSession()) {
    state.mode = MODES.ONLINE;
    enterOnline();
  } else {
    startNewRound();
  }

  hideResultCard();
  updateUI();
  window.requestAnimationFrame(frame);
}

init();
