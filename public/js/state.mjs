/**
 * 全局状态：棋盘、回合、比分、模式、难度、联机会话、相机与视图。
 *
 * 只放数据与重绘标记，不放 DOM 操作；修改状态后调用 invalidate() 请求重绘。
 */

import { CONFIG, DEFAULT_MOVE_LIMIT, DEFAULT_SIZE, winLengthFor } from "./config.mjs";
import { createBoard } from "./board.mjs";

const START = Math.floor((DEFAULT_SIZE - 1) / 2);

export const state = {
  N: DEFAULT_SIZE,
  winLength: winLengthFor(DEFAULT_SIZE),
  board: createBoard(DEFAULT_SIZE),
  currentPlayer: 1,
  firstPlayer: 1,
  pendingFirst: null,
  gameOver: false,
  winner: null, // 1 / 2 / "draw" / null
  winningCells: [],
  scores: { 1: 0, 2: 0, draw: 0 },
  localScores: { 1: 0, 2: 0, draw: 0 },
  history: [],
  mode: "local", // "local" | "online" | "ai"
  difficulty: "medium",
  animating: false,
  animation: null, // { x, y, z, player, start, duration }
  aiThinking: false,
  aiTimerId: 0,
  aiToken: 0,
  hover: null, // { x, y }
  selected: { x: START, y: START },
  /** 最近一次操作是否来自键盘：只有键盘选列时才画"当前列"的高亮。 */
  keyboard: false,
  /** 净屏模式：只留底面与棋子，隐藏格线、柱顶边框与格心点。 */
  cleanView: false,
  camera: {
    yaw: CONFIG.DEFAULT_YAW,
    pitch: CONFIG.DEFAULT_PITCH,
    zoom: 1,
  },
  view: {
    width: 0,
    height: 0,
    dpr: 1,
    scale: 1,
    originX: 0,
    originY: 0,
    basis: null,
  },
  pointer: null,
  toastTimerId: 0,
  online: {
    phase: "idle", // "idle" | "queued" | "room"
    code: null,
    token: null,
    me: null,
    host: null,
    waitingOpponent: true,
    opponentConnected: false,
    /** 对手主动离开：房间还在，但这一局已经结束等待你离开。 */
    opponentLeft: false,
    /** 服务端下发的每步限时（毫秒，0 = 不限时）。 */
    moveTimeoutMs: 0,
    /** 大厅里选择的每步限时，建房 / 匹配时带给服务端。 */
    moveLimit: DEFAULT_MOVE_LIMIT,
    /** 当前回合剩余毫秒，配合 turnAnchor（performance.now）在本地倒计时。 */
    turnRemainingMs: 0,
    turnAnchor: 0,
    rematchYou: false,
    rematchThem: false,
    socketReady: false,
    /** 服务端推送的当前联机在线人数（联机模式，含排队与房间）；onlineKnown 为 false 时界面显示「—」。 */
    onlineCount: 0,
    onlineKnown: false,
    status: "",
  },
};

// 按需重绘：静止时不必每帧重画整块棋盘，输入、动画和状态变化时再刷新。
let needsRender = true;

export function invalidate() {
  needsRender = true;
}

export function consumeRender() {
  const pending = needsRender;
  needsRender = false;
  return pending;
}
