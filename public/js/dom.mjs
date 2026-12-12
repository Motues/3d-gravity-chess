/**
 * DOM 引用集中管理。
 * 页面结构变化时只需要改这里，其他模块通过 ui.xxx 访问。
 */

const byId = (id) => document.getElementById(id);

export const ui = {
  app: document.querySelector(".app"),
  stage: byId("stage"),
  canvas: byId("boardCanvas"),
  canvasWrap: byId("canvaswrap"),
  resetViewBtn: byId("resetViewBtn"),
  stageHint: byId("stageHint"),
  hoverHud: byId("hoverHud"),
  toast: byId("toast"),
  gridToggleBtn: byId("gridToggleBtn"),

  turnCard: byId("turnCard"),
  avatar: byId("avatar"),
  turnName: byId("turnName"),
  turnSub: byId("turnSub"),
  turnTimer: byId("turnTimer"),
  turnTimerValue: byId("turnTimerValue"),
  moveCount: byId("moveCount"),
  thinking: byId("thinking"),

  modeBadge: byId("modeBadge"),
  boardBadge: byId("boardBadge"),
  onlineBadge: byId("onlineBadge"),
  modeHint: byId("modeHint"),

  segMode: byId("segMode"),
  segBoard: byId("segBoard"),
  segDifficulty: byId("segDifficulty"),
  segFirst: byId("segFirst"),
  segMoveLimit: byId("segMoveLimit"),
  difficultyLabel: byId("difficultyLabel"),
  firstLabel: byId("firstLabel"),

  onlineLobby: byId("onlineLobby"),
  onlineRoom: byId("onlineRoom"),
  onlineStatus: byId("onlineStatus"),
  roomInput: byId("roomInput"),
  joinRoomBtn: byId("joinRoomBtn"),
  createRoomBtn: byId("createRoomBtn"),
  matchBtn: byId("matchBtn"),
  cancelMatchBtn: byId("cancelMatchBtn"),
  roomCodeText: byId("roomCodeText"),
  copyRoomBtn: byId("copyRoomBtn"),
  roomRoleText: byId("roomRoleText"),
  oppDot: byId("oppDot"),
  oppStatusText: byId("oppStatusText"),
  leaveRoomBtn: byId("leaveRoomBtn"),

  undoBtn: byId("undoBtn"),
  restartBtn: byId("restartBtn"),
  clearScoreBtn: byId("clearScoreBtn"),

  redScore: byId("redScore"),
  amberScore: byId("amberScore"),
  drawScore: byId("drawScore"),

  moveLog: byId("moveLog"),
  lastHint: byId("lastHint"),

  resultCard: byId("resultCard"),
  resultCardInner: byId("resultCardInner"),
  resultTitle: byId("resultTitle"),
  resultSubtitle: byId("resultSubtitle"),
  resultUndoBtn: byId("resultUndoBtn"),
  resultRestartBtn: byId("resultRestartBtn"),

  stripTrack: byId("stripTrack"),
  ruleWin: byId("ruleWin"),
  ruleMode: byId("ruleMode"),
};

export const ctx = ui.canvas.getContext("2d", { alpha: true });

export const coarsePointer =
  typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
