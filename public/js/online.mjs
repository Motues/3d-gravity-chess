/**
 * 联机会话：socket.io 连接、房间状态同步与联机操作。
 *
 * 服务端是唯一权威：落子先发 game:drop，等服务端广播 game:move 再落子；
 * 加入 / 重开 / 尺寸变更 / 对手上下线都通过 room:state 整份覆盖本地状态。
 *
 * 重连：创建 / 加入时服务端下发一次性令牌，存 localStorage；
 * 断线重连或刷新页面后自动 room:resume。
 *
 * socket.io 客户端是动态 import 的：本地双人 / 人机模式完全不依赖联机组件，
 * 即使联机脚本加载失败，页面其余功能仍可用。
 */

import { CONFIG, clamp, BOARD_MODES, MOVE_LIMITS, winLengthFor } from "./config.mjs";
import { boardFromGrid, createBoard } from "./board.mjs";
import { invalidate, state } from "./state.mjs";
import { startDropAnimation } from "./flow.mjs";
import { hideResultCard, showResultCard, showToast, updateOnlineBadge, updateUI } from "./ui.mjs";

const SESSION_KEY = "gravity4.session.v1";
const SOCKET_URL = "/socket.io/socket.io.esm.min.js";

let socket = null;
let socketPromise = null;
/** 本次连接是否已经尝试过 resume，避免「失效 → 反复重试」的死循环。 */
let resumeAttempted = false;

function readSession() {
  try {
    const raw = window.localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.code !== "string" || typeof parsed.token !== "string") return null;
    if (!/^\d{6}$/.test(parsed.code) || parsed.token.length < 8) return null;
    return { code: parsed.code, token: parsed.token };
  } catch (error) {
    return null;
  }
}

function saveSession(session) {
  try {
    window.localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch (error) {
    // 隐私模式下 localStorage 可能不可用：只影响刷新后重连。
  }
}

function clearSession() {
  try {
    window.localStorage.removeItem(SESSION_KEY);
  } catch (error) {
    // 忽略。
  }
}

/** 页面加载时判断是否需要自动恢复联机房间。 */
export function hasSavedSession() {
  return readSession() !== null;
}

/**
 * 页面加载即连上服务端，用于接收顶栏的联机在线人数推送。
 *
 * 本地双人 / 人机模式不进入联机房间，也不计入在线人数；进入联机模式时
 * 复用同一条连接，不会因为「只想看在线人数」而多开 socket。
 */
export function connectPresence() {
  withSocket((instance) => {
    if (instance.connected) instance.emit("presence:get", {}, (res) => applyPresence(res));
  });
}

/** 告诉服务端自己当前是否处于联机模式；回包直接带回最新联机在线人数。 */
function sendPresenceMode(instance, online) {
  if (!instance || !instance.connected) return;
  instance.emit(online ? "presence:enter" : "presence:leave", {}, (res) => applyPresence(res));
}

/** 服务端推送 / 主动查询回来的联机在线人数。 */
function applyPresence(payload) {
  const online = Number(payload && payload.online);
  if (!Number.isFinite(online)) return;
  state.online.onlineCount = Math.max(0, Math.trunc(online));
  state.online.onlineKnown = true;
  // 只刷新徽标：在线人数变化很频繁，没必要整页重算。
  updateOnlineBadge();
}

/** 被限流时的提示：带上规则与还要等多久，别只丢一句「失败」。 */
function rateLimitMessage(res) {
  const retryMs = Number(res && res.retryAfterMs);
  const seconds = Number.isFinite(retryMs) && retryMs > 0 ? Math.ceil(retryMs / 1000) : 60;
  const wait = seconds >= 60 ? `${Math.ceil(seconds / 60)} 分钟` : `${seconds} 秒`;

  const windowMs = Number(res && res.windowMs);
  const limit = Number(res && res.limit);
  const rule = windowMs > 0 && limit > 0
    ? `（每 ${Math.max(1, Math.round(windowMs / 60000))} 分钟最多 ${limit} 个房间）`
    : "";
  return `开房太频繁${rule}，请 ${wait}后再试`;
}

const REASON_TEXT = {
  "not-found": "房间不存在，请核对房间号",
  full: "房间已满或对局已开始",
  "invalid-code": "房间号必须是 6 位数字",
  "invalid-size": "棋盘尺寸不合法",
  "server-full": "服务器房间已满，请稍后再试",
  "server-error": "服务器开小差了，请重试",
  expired: "房间已失效，请重新创建或加入",
  "no-room": "你已不在房间中",
  "not-host": "只有房主可以调整棋盘尺寸",
  playing: "对局已开始，不能修改尺寸",
  unchanged: "尺寸没有变化",
  "not-finished": "本局还没结束",
  waiting: "等待对手加入",
  "rate-limited": "开房太频繁，请稍后再试",
  turn: "还没轮到你落子",
  "opponent-offline": "对手掉线，对局暂停",
  "opponent-left": "对手已离开房间",
  "not-playing": "对局尚未开始",
  "out-of-range": "落点无效",
};

function reasonText(reason, fallback) {
  return REASON_TEXT[reason] || fallback;
}

/** 记录服务端下发的回合剩余时间，配合 performance.now 在本地倒计时。 */
function setTurnClock(remainingMs) {
  const parsed = Number(remainingMs);
  state.online.turnRemainingMs = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  state.online.turnAnchor = performance.now();
}

/** 大厅里选择每步限时（只接受 30 秒 / 60 秒 / 不限）。 */
export function setMoveLimit(value) {
  const parsed = Number(value);
  if (!MOVE_LIMITS.some((option) => option.value === parsed)) return false;
  state.online.moveLimit = parsed;
  updateUI();
  return true;
}

function bindSocketEvents(instance) {
  instance.on("connect", () => {
    state.online.socketReady = true;
    // 连接 / 重连后同步一次在线人数；若正处于联机模式，顺便重新计入联机在线。
    instance.emit("presence:get", {}, (res) => applyPresence(res));
    if (state.mode === "online") sendPresenceMode(instance, true);
    if (state.mode === "online" && !resumeAttempted) tryResume(instance);
    updateUI();
  });

  instance.on("disconnect", () => {
    state.online.socketReady = false;
    state.online.onlineKnown = false;
    resumeAttempted = false;
    if (state.mode === "online") {
      state.online.status = "与服务器断开，正在重连…";
      showToast("与服务器断开，正在重连…");
    }
    updateUI();
  });

  instance.on("connect_error", () => {
    state.online.socketReady = false;
    state.online.onlineKnown = false;
    if (state.mode === "online") {
      state.online.status = "无法连接服务器，请确认服务已启动";
    }
    updateUI();
  });

  instance.on("presence", (payload) => {
    applyPresence(payload);
  });

  instance.on("room:state", (snapshot) => {
    if (state.mode !== "online") return;
    applySnapshot(snapshot);
  });

  instance.on("game:move", (move) => {
    if (state.mode !== "online") return;
    applyMove(move);
  });

  instance.on("room:notice", (notice) => {
    if (state.mode !== "online") return;
    handleNotice(notice);
  });

  instance.on("match:timeout", () => {
    if (state.mode !== "online" || state.online.phase !== "queued") return;
    state.online.phase = "idle";
    state.online.status = "没有匹配到对手，请重试";
    showToast("没有匹配到对手，稍后再试");
    updateUI();
  });
}

/** 按需加载 socket.io 客户端并建立连接；失败时抛错，由 withSocket 吞掉。 */
function ensureSocket() {
  if (socket) return Promise.resolve(socket);
  if (socketPromise) return socketPromise;

  socketPromise = import(SOCKET_URL)
    .then((module) => {
      const factory = module.io || module.default || module.connect;
      if (typeof factory !== "function") {
        throw new Error("socket.io client factory not found");
      }

      const instance = factory({ transports: ["websocket", "polling"] });
      bindSocketEvents(instance);
      socket = instance;
      state.online.socketReady = Boolean(instance.connected);
      return instance;
    })
    .catch((error) => {
      socketPromise = null;
      console.error("加载联机组件失败:", error);
      state.online.status = "联机组件加载失败，请刷新页面后重试";
      showToast(state.online.status);
      updateUI();
      throw error;
    });

  return socketPromise;
}

/** 等 socket 就绪后执行；任何失败都被吞掉（界面已提示）。 */
function withSocket(task) {
  return ensureSocket()
    .then((instance) => {
      task(instance);
      return instance;
    })
    .catch(() => null);
}

function tryResume(instance) {
  const saved = readSession();
  if (!saved) return;

  resumeAttempted = true;
  state.online.status = "正在恢复上次的房间…";
  updateUI();

  instance.emit("room:resume", saved, (res) => {
    if (state.mode !== "online") return;
    if (!res || !res.ok) {
      clearSession();
      state.online.phase = "idle";
      state.online.status = reasonText(res && res.reason, "无法恢复房间");
      if (res && res.reason === "expired") showToast("上次的房间已失效");
      updateUI();
      return;
    }
    applySnapshot(res.room);
  });
}

/** 进入联机模式：重置本地状态，必要时恢复上次房间。 */
export function enterOnline() {
  resumeAttempted = false;
  state.online.phase = "idle";
  state.online.code = null;
  state.online.token = null;
  state.online.me = null;
  state.online.host = null;
  state.online.waitingOpponent = true;
  state.online.opponentConnected = false;
  state.online.opponentLeft = false;
  state.online.moveTimeoutMs = 0;
  state.online.turnRemainingMs = 0;
  state.online.turnAnchor = 0;
  state.online.rematchYou = false;
  state.online.rematchThem = false;
  state.online.status = "";

  state.scores = { 1: 0, 2: 0, draw: 0 };
  state.history = [];
  state.gameOver = false;
  state.winner = null;
  state.winningCells = [];
  state.pendingFirst = null;
  state.board = createBoard(state.N);
  state.winLength = winLengthFor(state.N);
  state.currentPlayer = 1;
  state.firstPlayer = 1;
  state.animating = false;
  state.animation = null;
  state.hover = null;

  hideResultCard();
  invalidate();
  updateUI();

  withSocket((instance) => {
    if (!instance.connected) return;
    // 切进联机模式即计入联机在线人数（大厅 / 排队 / 房间都算）。
    sendPresenceMode(instance, true);
    tryResume(instance);
  });
}

/** 离开联机模式：退房、取消匹配、清掉会话。 */
export function leaveOnline() {
  withSocket((instance) => {
    if (!instance.connected) return;
    instance.emit("room:leave", {}, () => {});
    instance.emit("match:cancel", {}, () => {});
    // 回到本地双人 / 人机后不再计入联机在线人数。
    sendPresenceMode(instance, false);
  });

  clearSession();
  resumeAttempted = false;
  state.online.phase = "idle";
  state.online.code = null;
  state.online.token = null;
  state.online.me = null;
  state.online.host = null;
  state.online.waitingOpponent = true;
  state.online.opponentConnected = false;
  state.online.opponentLeft = false;
  state.online.moveTimeoutMs = 0;
  state.online.turnRemainingMs = 0;
  state.online.turnAnchor = 0;
  state.online.rematchYou = false;
  state.online.rematchThem = false;
  state.online.status = "";
}

/**
 * 联机大厅里选择棋盘模式：只改本地状态，创建 / 匹配时再带给服务端。
 * 房间内或排队中不允许改（由 UI 禁用）。
 */
export function setLobbySize(size) {
  const parsed = Number.parseInt(String(size), 10);
  if (state.online.phase !== "idle" || !BOARD_MODES[parsed]) return false;

  state.N = parsed;
  state.winLength = winLengthFor(parsed);
  state.board = createBoard(parsed);
  state.history = [];
  state.currentPlayer = 1;
  state.firstPlayer = 1;
  state.gameOver = false;
  state.winner = null;
  state.winningCells = [];
  state.pendingFirst = null;
  state.hover = null;
  state.animating = false;
  state.animation = null;
  state.selected = {
    x: Math.floor((parsed - 1) / 2),
    y: Math.floor((parsed - 1) / 2),
  };

  hideResultCard();
  invalidate();
  updateUI();
  return true;
}

export function createRoom(size) {
  resumeAttempted = true;
  const normalized = clamp(
    Number.parseInt(String(size), 10) || CONFIG.DEFAULT_SIZE,
    CONFIG.MIN_SIZE,
    CONFIG.MAX_SIZE,
  );
  state.online.status = "正在创建房间…";
  updateUI();

  withSocket((instance) => {
    instance.emit(
      "room:create",
      { size: normalized, moveTimeoutMs: state.online.moveLimit },
      (res) => {
        if (state.mode !== "online") return;
        if (!res || !res.ok) {
          state.online.status = res && res.reason === "rate-limited"
            ? rateLimitMessage(res)
            : reasonText(res && res.reason, "创建房间失败");
          showToast(state.online.status);
          updateUI();
          return;
        }
        applySnapshot(res.room);
        showToast(`房间已创建：${res.room.code}`);
      },
    );
  });
}

/** 返回是否发起了加入请求（用于清空输入框）。 */
export function joinRoom(code) {
  const normalized = String(code || "").trim();
  if (!/^\d{6}$/.test(normalized)) {
    showToast("房间号必须是 6 位数字");
    return false;
  }

  resumeAttempted = true;
  state.online.status = `正在加入 ${normalized}…`;
  updateUI();

  withSocket((instance) => {
    instance.emit("room:join", { code: normalized }, (res) => {
      if (state.mode !== "online") return;
      if (!res || !res.ok) {
        state.online.status = reasonText(res && res.reason, "加入房间失败");
        showToast(state.online.status);
        updateUI();
        return;
      }
      applySnapshot(res.room);
      showToast(`已加入房间 ${res.room.code}`);
    });
  });

  return true;
}

export function findMatch(size) {
  resumeAttempted = true;
  const normalized = clamp(
    Number.parseInt(String(size), 10) || CONFIG.DEFAULT_SIZE,
    CONFIG.MIN_SIZE,
    CONFIG.MAX_SIZE,
  );

  state.online.phase = "queued";
  state.online.status = "正在匹配对手…";
  updateUI();

  withSocket((instance) => {
    instance.emit(
      "match:join",
      { size: normalized, moveTimeoutMs: state.online.moveLimit },
      (res) => {
        if (state.mode !== "online") return;
        if (!res || !res.ok) {
          state.online.phase = "idle";
          state.online.status = res && res.reason === "rate-limited"
            ? rateLimitMessage(res)
            : reasonText(res && res.reason, "匹配失败");
          showToast(state.online.status);
          updateUI();
          return;
        }

        if (res.status === "matched" && res.room) {
          applySnapshot(res.room);
          return;
        }

        state.online.phase = "queued";
        updateUI();
      },
    );
  });
}

export function cancelMatch() {
  withSocket((instance) => instance.emit("match:cancel", {}, () => {}));
  if (state.online.phase === "queued") {
    state.online.phase = "idle";
    state.online.status = "";
    updateUI();
  }
}

export function leaveRoom() {
  withSocket((instance) => instance.emit("room:leave", {}, () => {}));
  clearSession();
  resetToIdle("");
}

/** 服务端权威落子：只发请求，棋盘等 game:move 回来再改。 */
export function sendDrop(x, y) {
  if (state.online.opponentLeft) {
    showToast("对手已离开房间，这一局无法继续");
    return false;
  }
  withSocket((instance) => {
    instance.emit("game:drop", { x, y }, (res) => {
      if (!res || !res.ok) {
        const message = reasonText(res && res.reason, "");
        if (message) showToast(message);
      }
    });
  });
  return true;
}

export function requestRematch() {
  if (state.online.rematchYou) return;

  withSocket((instance) => {
    instance.emit("game:rematch", {}, (res) => {
      if (!res || !res.ok) {
        const message = reasonText(res && res.reason, "无法请求再来一局");
        if (message) showToast(message);
        return;
      }
      state.online.rematchYou = true;
      updateUI();
    });
  });
}

export function setRoomSize(size) {
  const normalized = clamp(
    Number.parseInt(String(size), 10) || state.N,
    CONFIG.MIN_SIZE,
    CONFIG.MAX_SIZE,
  );

  withSocket((instance) => {
    instance.emit("room:resize", { size: normalized }, (res) => {
      if (!res || !res.ok) {
        showToast(reasonText(res && res.reason, "无法调整棋盘尺寸"));
        updateUI();
      }
    });
  });
}

/** 用服务端快照整份覆盖本地状态。 */
function applySnapshot(snapshot) {
  if (!snapshot) return;

  const previousRematchThem = state.online.rematchThem;

  state.N = snapshot.size;
  state.winLength = winLengthFor(snapshot.size);
  state.board = boardFromGrid(snapshot.grid);
  state.currentPlayer = snapshot.currentPlayer;
  state.firstPlayer = snapshot.firstPlayer;
  state.pendingFirst = snapshot.nextFirst;
  state.gameOver = snapshot.phase === "finished";
  state.winner = snapshot.winner;
  state.winningCells = Array.isArray(snapshot.winningCells) ? snapshot.winningCells : [];
  state.scores = {
    1: snapshot.scores[1] || 0,
    2: snapshot.scores[2] || 0,
    draw: snapshot.scores.draw || 0,
  };
  state.history = [];
  state.animating = false;
  state.animation = null;
  state.aiThinking = false;
  state.hover = null;
  state.selected = {
    x: Math.floor((snapshot.size - 1) / 2),
    y: Math.floor((snapshot.size - 1) / 2),
  };

  state.online.phase = "room";
  state.online.code = snapshot.code;
  state.online.token = snapshot.token || state.online.token;
  state.online.me = snapshot.you;
  state.online.host = snapshot.host;
  state.online.waitingOpponent = !snapshot.players[2];
  state.online.opponentConnected = Boolean(snapshot.opponentConnected);
  state.online.opponentLeft = Boolean(snapshot.opponentLeft);
  state.online.moveTimeoutMs = Number(snapshot.moveTimeoutMs) || 0;
  setTurnClock(snapshot.turnRemainingMs);
  state.online.rematchYou = Boolean(snapshot.rematch.youRequested);
  state.online.rematchThem = Boolean(snapshot.rematch.opponentRequested);
  state.online.status = "";

  if (state.online.token) {
    saveSession({ code: snapshot.code, token: state.online.token });
  }

  invalidate();

  if (state.gameOver) {
    showResultCard(state.winner);
  } else {
    hideResultCard();
  }

  updateUI();

  if (!previousRematchThem && state.online.rematchThem) {
    showToast("对手想再来一局");
  }
}

/** 应用服务端广播的一手棋（含落子动画）。 */
function applyMove(move) {
  if (!move || state.online.phase !== "room") return;

  state.board[move.x][move.y][move.z] = move.player;
  state.history.push({
    x: move.x,
    y: move.y,
    z: move.z,
    player: move.player,
    auto: Boolean(move.auto),
  });
  state.currentPlayer = move.currentPlayer;
  state.gameOver = Boolean(move.gameOver);
  state.winner = move.winner === undefined ? null : move.winner;
  state.winningCells = Array.isArray(move.winningCells) ? move.winningCells : [];
  state.scores = {
    1: move.scores[1] || 0,
    2: move.scores[2] || 0,
    draw: move.scores.draw || 0,
  };
  state.pendingFirst = move.nextFirst === undefined ? state.pendingFirst : move.nextFirst;
  state.selected = { x: move.x, y: move.y };
  state.hover = null;
  setTurnClock(move.turnRemainingMs);

  startDropAnimation(move.x, move.y, move.z, move.player);
  invalidate();
  updateUI();

  if (state.gameOver) {
    showResultCard(state.winner);
    updateUI();
  }
}

function handleNotice(notice) {
  if (!notice) return;

  switch (notice.type) {
    case "opponent-joined":
      state.online.waitingOpponent = false;
      state.online.opponentConnected = true;
      state.online.opponentLeft = false;
      break;
    case "opponent-offline":
      state.online.opponentConnected = false;
      setTurnClock(0);
      break;
    case "opponent-online":
      state.online.opponentConnected = true;
      break;
    case "opponent-left":
      // 房间不会立刻关闭：对手的席位还在，等你离开后一起解散。
      state.online.opponentLeft = true;
      state.online.opponentConnected = false;
      setTurnClock(0);
      break;
    case "room-closed":
      resetToIdle(notice.message || "房间已关闭");
      break;
    case "auto-move":
    case "match-found":
    case "rematch-request":
    case "rematch-start":
    case "resize":
      break;
    default:
      break;
  }

  if (notice.message) showToast(notice.message);
  updateUI();
}

/** 回到联机大厅（房间不存在了 / 主动离开）。 */
function resetToIdle(message) {
  clearSession();

  state.online.phase = "idle";
  state.online.code = null;
  state.online.token = null;
  state.online.me = null;
  state.online.host = null;
  state.online.waitingOpponent = true;
  state.online.opponentConnected = false;
  state.online.opponentLeft = false;
  state.online.moveTimeoutMs = 0;
  state.online.turnRemainingMs = 0;
  state.online.turnAnchor = 0;
  state.online.rematchYou = false;
  state.online.rematchThem = false;
  state.online.status = message || "";

  state.board = createBoard(state.N);
  state.winLength = winLengthFor(state.N);
  state.currentPlayer = 1;
  state.firstPlayer = 1;
  state.gameOver = false;
  state.winner = null;
  state.winningCells = [];
  state.pendingFirst = null;
  state.scores = { 1: 0, 2: 0, draw: 0 };
  state.animating = false;
  state.animation = null;
  state.history = [];
  state.hover = null;
  state.selected = {
    x: Math.floor((state.N - 1) / 2),
    y: Math.floor((state.N - 1) / 2),
  };

  hideResultCard();
  invalidate();
  updateUI();
}
