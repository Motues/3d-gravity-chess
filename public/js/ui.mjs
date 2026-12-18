/**
 * UI 同步：回合卡、模式/棋盘/难度/先手按钮、联机面板、比分、
 * 对局记录、结算提示与分层小图。
 *
 * 所有文字都由 state 推导；事件处理只改 state 再调用 updateUI()。
 */

import { boardModeOf, otherPlayer, playerColor } from "./config.mjs";
import { getDropZ } from "./board.mjs";
import { coarsePointer, ui } from "./dom.mjs";
import { updateStrip } from "./overview.mjs";
import { playerPalette } from "./palette.mjs";
import { invalidate, state } from "./state.mjs";
import { isHumanTurn } from "./turn.mjs";

const MODE_NAMES = {
  local: "本地双人",
  online: "联机对战",
  ai: "人机对战",
};

const COLUMN_LETTERS = "ABCDEFGH";

function cellName(x, y) {
  return `${COLUMN_LETTERS[x] || "?"}${y + 1}`;
}

function displayName(player) {
  const color = playerColor(player);
  if (state.mode === "ai") return player === 2 ? "电脑（蓝方）" : "你（红方）";
  if (state.mode === "online" && state.online.me) {
    return player === state.online.me ? `你（${color.name}）` : `对手（${color.name}）`;
  }
  return color.name;
}

function winTitle(player) {
  if (state.mode === "ai") return player === 2 ? "电脑获胜" : "你赢了";
  if (state.mode === "online" && state.online.me) {
    return player === state.online.me ? "你赢了" : "对手获胜";
  }
  return `${playerColor(player).name}获胜`;
}

function turnInfo() {
  if (state.gameOver) {
    if (state.winner === "draw") return { name: "平局", sub: "棋盘已满", dot: "draw" };
    return { name: winTitle(state.winner), sub: "本局结束", dot: String(state.winner) };
  }

  if (state.mode === "online") {
    const online = state.online;
    if (online.phase === "queued") return { name: "正在匹配…", sub: "寻找同棋盘的对手", dot: "1" };
    if (online.phase !== "room" || !online.me) return { name: "联机待开始", sub: "创建或加入房间", dot: "1" };
    if (online.waitingOpponent) return { name: "等待对手加入", sub: `房间号 ${online.code || "------"}`, dot: String(online.me) };
    if (online.opponentLeft) {
      return { name: "对手已离开", sub: "房间会在你也离开后解散", dot: String(online.me) };
    }
    if (!online.opponentConnected) {
      return { name: "对手掉线", sub: "等待重新连接…", dot: String(state.currentPlayer) };
    }
    if (state.animating) {
      return { name: playerColor(state.currentPlayer).name, sub: "落子中…", dot: String(state.currentPlayer) };
    }
    if (state.currentPlayer === online.me) {
      return { name: displayName(online.me), sub: "轮到你落子", dot: String(online.me) };
    }
    const rival = otherPlayer(online.me);
    return { name: displayName(rival), sub: "等待对方落子…", dot: String(rival) };
  }

  if (state.animating) {
    return { name: playerColor(state.currentPlayer).name, sub: "落子中…", dot: String(state.currentPlayer) };
  }
  if (state.mode === "ai" && state.currentPlayer === 2) {
    return { name: "电脑（蓝方）", sub: "正在计算…", dot: "2" };
  }
  if (state.mode === "ai") {
    return { name: "你（红方）", sub: "轮到你落子", dot: "1" };
  }
  return {
    name: playerColor(state.currentPlayer).name,
    sub: `轮到${playerColor(state.currentPlayer).name}落子`,
    dot: String(state.currentPlayer),
  };
}

function stageHintText() {
  if (state.gameOver) return "拖拽旋转查看棋局 · 点击「再来一局」继续";

  const online = state.online;
  if (state.mode === "online") {
    if (online.phase === "queued") return "正在匹配对手…";
    if (online.phase !== "room") return "创建房间或随机匹配，开始联机对战";
    if (online.waitingOpponent) return `房间号 ${online.code} · 等待对手加入`;
    if (online.opponentLeft) return "对手已离开房间 · 点击「离开房间」解散";
    if (!online.opponentConnected) return "对手掉线 · 等待重连";
    if (state.currentPlayer === online.me) return "轮到你 · 点击柱子落子 · 拖拽旋转";
    return "等待对手落子 · 拖拽可查看棋盘";
  }

  if (state.mode === "ai") {
    return state.currentPlayer === 1
      ? "你执红方 · 点击柱子落子 · 拖拽旋转"
      : "电脑执蓝方 · 正在思考 · 拖拽可查看棋盘";
  }

  const compact = coarsePointer || window.innerWidth <= 620;
  return compact
    ? "拖动旋转 · 点击柱子落子"
    : "拖动旋转 · 滚轮缩放 · 点击柱子落子";
}

export function updateStageHint() {
  ui.stageHint.textContent = stageHintText();
}

function setPressed(container, attribute, value) {
  const buttons = container.querySelectorAll("button");
  for (const button of buttons) {
    const on = button.dataset[attribute] === String(value);
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", String(on));
  }
}

function moveCountText() {
  if (state.gameOver) return `共 ${state.history.length} 手`;
  return `第 ${state.history.length + 1} 手`;
}

function updateTurnCard() {
  const turn = turnInfo();
  const shown = state.gameOver && state.winner !== "draw" ? state.winner : state.currentPlayer;

  ui.turnName.textContent = turn.name;
  ui.turnSub.textContent = turn.sub;
  ui.avatar.className = `avatar${shown === 2 ? " p2" : ""}`;
  ui.turnCard.style.setProperty("--glow", `rgba(${playerPalette(shown).rgb},.22)`);
  ui.moveCount.textContent = moveCountText();
  ui.moveCount.hidden = state.aiThinking;
  ui.thinking.hidden = !state.aiThinking;
}

function updateOnlinePanel() {
  const isOnline = state.mode === "online";
  const online = state.online;
  const canResizeRoom =
    isOnline && online.phase === "room" && online.host === online.me && online.waitingOpponent;

  ui.onlineLobby.hidden = !(isOnline && (online.phase === "idle" || online.phase === "queued"));
  ui.onlineRoom.hidden = !(isOnline && online.phase === "room");
  ui.cancelMatchBtn.hidden = online.phase !== "queued";
  ui.createRoomBtn.disabled = online.phase === "queued";
  ui.matchBtn.disabled = online.phase === "queued";
  ui.joinRoomBtn.disabled = online.phase === "queued";

  ui.onlineStatus.textContent = online.phase === "queued"
    ? "正在匹配对手，稍候…"
    : online.status || "创建房间拿到 6 位房间号，或直接随机匹配。";

  // 大厅里选择每步限时；排队中锁定，进房后以房间设置为准。
  setPressed(ui.segMoveLimit, "limit", online.moveLimit);
  const limitLocked = online.phase === "queued";
  ui.segMoveLimit.dataset.disabled = limitLocked ? "1" : "0";
  for (const button of ui.segMoveLimit.querySelectorAll("button")) button.disabled = limitLocked;

  if (online.phase === "room") {
    ui.roomCodeText.textContent = online.code || "------";
    const isHost = online.host === online.me;
    const limitText = online.moveTimeoutMs > 0
      ? `每步 ${Math.round(online.moveTimeoutMs / 1000)} 秒`
      : "不限时";
    let role = `你是${playerColor(online.me).name}${isHost ? " · 房主" : " · 挑战者"}`;
    if (online.waitingOpponent) {
      role += " · 等待对手加入…";
    } else if (online.opponentLeft) {
      role += " · 对手已离开房间";
    } else if (!online.opponentConnected) {
      role += " · 对手掉线，等待重连…";
    } else if (state.gameOver) {
      role += online.rematchYou
        ? " · 已请求再来一局"
        : online.rematchThem ? " · 对手想再来一局" : " · 对局结束";
    } else {
      role += " · 对局进行中";
    }
    ui.roomRoleText.textContent = `${role} · ${limitText}`;
    ui.roomRoleText.classList.toggle(
      "is-warn",
      !online.waitingOpponent && (!online.opponentConnected || online.opponentLeft),
    );

    const hasOpponent = !online.waitingOpponent;
    const dot = !hasOpponent
      ? "wait"
      : online.opponentLeft ? "left" : online.opponentConnected ? "on" : "off";
    ui.oppDot.className = `opp-dot ${dot}`;
    ui.oppStatusText.textContent = !hasOpponent
      ? "等待对手加入…"
      : online.opponentLeft
        ? "对手已离开房间，房间会在你也离开后解散"
        : online.opponentConnected ? "对手在线" : "对手掉线，等待重连…（计时暂停）";
  }

  const boardLocked =
    isOnline && (online.phase === "queued" || (online.phase === "room" && !canResizeRoom));
  ui.segBoard.dataset.disabled = boardLocked ? "1" : "0";
  for (const button of ui.segBoard.querySelectorAll("button")) button.disabled = boardLocked;
  ui.segBoard.title = boardLocked
    ? (online.phase === "queued"
      ? "匹配中不能修改棋盘"
      : "联机对局开始后不能修改棋盘")
    : canResizeRoom ? "房主可在等待阶段切换棋盘" : "在创建 / 匹配前选择棋盘";

  if (isOnline) {
    ui.modeHint.textContent = online.phase === "room"
      ? (online.waitingOpponent
        ? "等待对手"
        : online.opponentLeft ? "对手已离开" : "对局中")
      : "联机大厅";
  } else {
    ui.modeHint.textContent = state.mode === "ai" ? "电脑执蓝" : "随时切换";
  }
  ui.modeBadge.textContent = MODE_NAMES[state.mode] || "本地双人";
}

function updateMoveLog() {
  const moves = state.history;
  ui.moveLog.textContent = "";

  for (let i = 0; i < moves.length; i += 1) {
    const move = moves[i];
    const row = document.createElement("div");
    row.className = `mv${i === moves.length - 1 ? " last" : ""}`;
    row.title = `${playerColor(move.player).name} · ${cellName(move.x, move.y)} · 第 ${move.z + 1} 层`;

    const no = document.createElement("span");
    no.className = "no";
    no.textContent = String(i + 1);

    const dot = document.createElement("span");
    dot.className = `dot p${move.player}`;

    const coord = document.createElement("span");
    coord.className = "coord";
    coord.textContent = cellName(move.x, move.y);

    const level = document.createElement("span");
    level.className = "lv";
    level.textContent = `第 ${move.z + 1} 层`;

    row.append(no, dot, coord, level);

    if (move.auto) {
      const tag = document.createElement("span");
      tag.className = "mv-auto";
      tag.textContent = "AI";
      tag.title = "超时由 AI 代下";
      row.appendChild(tag);
    }

    ui.moveLog.appendChild(row);
  }

  if (moves.length) {
    const last = moves[moves.length - 1];
    ui.lastHint.innerHTML = `上一手 <b>${cellName(last.x, last.y)}</b> · 第${last.z + 1}层`;
    ui.moveLog.scrollTop = ui.moveLog.scrollHeight;
  } else {
    ui.lastHint.textContent = "—";
    ui.moveLog.scrollTop = 0;
  }
}

function updateScores() {
  ui.redScore.textContent = String(state.scores[1]);
  ui.blueScore.textContent = String(state.scores[2]);
  ui.drawScore.textContent = String(state.scores.draw);
}

function updateRules() {
  const mode = boardModeOf(state.N);
  ui.ruleWin.textContent = `${state.winLength} 子`;
  ui.ruleMode.textContent = `当前：${mode.label} · ${mode.title}`;
}

/** 视图按钮：净屏模式开关的文案与选中态。 */
function updateViewControls() {
  ui.gridToggleBtn.setAttribute("aria-pressed", String(state.cleanView));
  ui.gridToggleBtn.classList.toggle("is-on", state.cleanView);
  ui.gridToggleBtn.textContent = state.cleanView ? "显示格线" : "隐藏格线";
  ui.gridToggleBtn.title = state.cleanView
    ? "恢复格线、柱顶边框与格心点"
    : "只留底面棋盘、坐标与棋子";
}

/**
 * 顶栏联机在线人数徽标：只统计处于联机模式的人（大厅 / 匹配排队 / 房间），
 * 本地双人与仅打开页面的人机访客不计；没连上服务器时显示「—」。
 */
export function updateOnlineBadge() {
  const known = state.online.onlineKnown;
  const count = state.online.onlineCount;
  ui.onlineBadge.textContent = known ? `联机在线 ${count}` : "联机在线 —";
  ui.onlineBadge.title = known
    ? `当前处于联机模式 / 联机对战的在线人数：${count} 人（含匹配排队与房间内玩家）`
    : "正在获取联机在线人数…";
  ui.onlineBadge.classList.toggle("is-off", !known);
}

function updateButtons() {
  const isOnline = state.mode === "online";
  const busy = state.animating || state.aiThinking;

  ui.undoBtn.disabled = isOnline || busy || state.history.length === 0;
  ui.restartBtn.disabled = isOnline;
  ui.clearScoreBtn.disabled =
    isOnline || (state.scores[1] === 0 && state.scores[2] === 0 && state.scores.draw === 0);

  // 结算条：联机时双方各自确认，第二票才重开；「退出」只在联机出现。
  ui.resultExitBtn.hidden = !isOnline;
  if (isOnline) {
    const online = state.online;
    const rivalGone = online.opponentLeft;
    const youVoted = online.rematchYou;
    const themVoted = online.rematchThem;

    let label = "再来一局";
    if (rivalGone) label = "对手已离开";
    else if (youVoted) label = "已同意 · 等待对方";
    else if (themVoted) label = "对手已同意 · 点击确认";

    ui.resultRestartBtn.textContent = label;
    ui.resultRestartBtn.disabled = rivalGone || youVoted;
  } else {
    ui.resultRestartBtn.textContent = "再来一局";
    ui.resultRestartBtn.disabled = false;
  }
}

export function updateUI() {
  // 面板按模式收放（联机时隐藏难度 / 先手 / 悔棋重开），纯样式开关。
  if (ui.app) ui.app.dataset.mode = state.mode;
  const mode = boardModeOf(state.N);
  const isOnline = state.mode === "online";

  updateTurnCard();

  ui.boardBadge.textContent = `${mode.label} · ${mode.tag === "连五" ? "五子" : "四子"}`;
  setPressed(ui.segMode, "mode", state.mode);
  setPressed(ui.segBoard, "size", state.N);
  setPressed(ui.segDifficulty, "difficulty", state.difficulty);
  setPressed(ui.segFirst, "first", state.firstPlayer);

  ui.segDifficulty.dataset.disabled = state.mode === "ai" ? "0" : "1";
  for (const button of ui.segDifficulty.querySelectorAll("button")) {
    button.disabled = state.mode !== "ai";
  }
  ui.difficultyLabel.style.opacity = state.mode === "ai" ? "1" : ".45";
  ui.segFirst.dataset.disabled = isOnline ? "1" : "0";
  for (const button of ui.segFirst.querySelectorAll("button")) button.disabled = isOnline;

  updateOnlinePanel();
  updateOnlineBadge();
  updateScores();
  updateRules();
  updateButtons();
  // 投票状态变化只会走 updateUI（不会再次 showResultCard），副标题在这里重算。
  if (state.gameOver) ui.resultSubtitle.textContent = resultSubtitleText(state.winner);
  updateMoveLog();
  updateViewControls();
  updateHoverHud();
  updateStageHint();
  updateStrip();

  ui.canvas.setAttribute(
    "aria-label",
    `三维重力棋棋盘，${state.N}乘${state.N}乘${state.N}，${state.winLength}子连珠。方向键移动选中列，回车或空格落子；鼠标拖拽旋转，滚轮缩放。`,
  );

  invalidate();
}

/** 悬停：接受列索引或 {x, y}，同步三维棋盘与分层小图。 */
export function setHover(value) {
  let next = null;
  if (value && typeof value === "object") next = { x: value.x, y: value.y };
  else if (Number.isInteger(value) && value >= 0) {
    next = { x: value % state.N, y: (value / state.N) | 0 };
  }

  if (
    (next === null && state.hover === null) ||
    (next && state.hover && next.x === state.hover.x && next.y === state.hover.y)
  ) {
    return;
  }

  state.hover = next;
  updateStrip();
  updateHoverHud();
  invalidate();
}

export function updateHoverHud() {
  if (!state.hover || !isHumanTurn()) {
    ui.hoverHud.hidden = true;
    return;
  }

  const z = getDropZ(state.board, state.hover.x, state.hover.y);
  if (z < 0) {
    ui.hoverHud.hidden = true;
    return;
  }

  ui.hoverHud.hidden = false;
  ui.hoverHud.innerHTML =
    `<b>${cellName(state.hover.x, state.hover.y)}</b> · 落在第 ${z + 1} 层`;
}

function lineDirName(cells) {
  if (!cells || cells.length < 2) return "连珠";
  const a = cells[0];
  const b = cells[1];
  const dx = Math.abs(b.x - a.x);
  const dy = Math.abs(b.y - a.y);
  const dz = Math.abs(b.z - a.z);
  const span = dx + dy + dz;
  if (span === 1) return dz ? "竖直连线" : dx ? "横向连线" : "纵向连线";
  return span === 2 ? "面对角线" : "空间对角线";
}

/** 联机结算条的副标题后缀：把双方投票状态写出来。 */
function onlineRematchSuffix() {
  if (state.mode !== "online") return "";
  const online = state.online;
  if (online.opponentLeft) return " · 对手已离开房间";
  if (online.rematchYou && online.rematchThem) return " · 双方已同意，即将开始";
  if (online.rematchYou) return " · 已同意，等待对手确认";
  if (online.rematchThem) return " · 对手已同意，等你确认";
  return " · 双方都确认后开始下一局";
}

/** 结算条副标题：只由当前状态推导，投票变化时也能直接重算。 */
function resultSubtitleText(winner) {
  let text;
  if (winner === "draw") {
    text = `棋盘已满，未能连成 ${state.winLength} 子`;
  } else {
    const line = state.winningCells || [];
    text = `连成 ${line.length || state.winLength} 子 · ${lineDirName(line)}`;
  }
  return text + onlineRematchSuffix();
}

/** 显示终局结算条。 */
export function showResultCard(winner) {
  const isDraw = winner === "draw";
  const colors = isDraw ? null : playerPalette(winner);

  ui.resultTitle.textContent = isDraw ? "平局" : winTitle(winner);
  ui.resultTitle.style.color = isDraw ? "" : colors.main;
  ui.resultCard.dataset.winner = isDraw ? "draw" : String(winner);
  ui.resultCardInner.style.setProperty(
    "--bglow",
    isDraw ? "rgba(150, 170, 190, .16)" : `rgba(${colors.rgb},.28)`,
  );

  ui.resultSubtitle.textContent = resultSubtitleText(winner);

  ui.resultCard.hidden = false;
}

export function hideResultCard() {
  ui.resultCard.hidden = true;
}

/**
 * 当前回合还剩多少秒；不该计时（非联机 / 未开局 / 有人掉线 / 不限时）返回 null。
 * 服务端只下发一次剩余毫秒，客户端用 performance.now 自己往下数。
 */
function turnClockSeconds(now) {
  if (state.mode !== "online") return null;
  const online = state.online;
  if (online.phase !== "room" || online.me == null) return null;
  if (state.gameOver || online.waitingOpponent || online.opponentLeft) return null;
  if (!online.opponentConnected || !online.moveTimeoutMs) return null;
  const left = online.turnRemainingMs - (now - online.turnAnchor);
  return Math.max(0, left) / 1000;
}

let lastTimerText = "";

/** 每帧调用：只在秒数变化时写 DOM，静止时不产生额外开销。 */
export function tickTurnTimer(now) {
  const seconds = turnClockSeconds(now);
  if (seconds === null) {
    if (!ui.turnTimer.hidden) {
      ui.turnTimer.hidden = true;
      lastTimerText = "";
    }
    return;
  }

  const value = String(Math.ceil(seconds));
  if (value !== lastTimerText) {
    lastTimerText = value;
    ui.turnTimerValue.textContent = value;
    ui.turnTimer.classList.toggle("is-warn", Number(value) <= 10);
  }
  if (ui.turnTimer.hidden) ui.turnTimer.hidden = false;
}

/** 轻量提示。 */
export function showToast(message) {  if (!message) return;
  if (state.toastTimerId) window.clearTimeout(state.toastTimerId);

  ui.toast.textContent = message;
  ui.toast.classList.add("is-visible");
  state.toastTimerId = window.setTimeout(() => {
    ui.toast.classList.remove("is-visible");
    state.toastTimerId = 0;
  }, 1600);
}
