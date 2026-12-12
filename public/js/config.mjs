/**
 * 前端常量：两种棋盘模式、动画参数、玩家配色、13 个三维方向。
 * 本模块不依赖任何其他模块，可被任意层引用。
 */

/** 只开放两种规格：5³ 连四 / 6³ 连五。 */
export const BOARD_MODES = Object.freeze({
  5: Object.freeze({
    size: 5,
    win: 4,
    label: "5 × 5 × 5",
    short: "5³",
    title: "四子棋",
    tag: "连四",
  }),
  6: Object.freeze({
    size: 6,
    win: 5,
    label: "6 × 6 × 6",
    short: "6³",
    title: "五子棋",
    tag: "连五",
  }),
});

export const BOARD_SIZES = Object.freeze([5, 6]);
export const MIN_SIZE = 5;
export const MAX_SIZE = 6;
export const DEFAULT_SIZE = 5;

export const winLengthFor = (size) => (size >= 6 ? 5 : 4);
export const boardModeOf = (size) => BOARD_MODES[size] || BOARD_MODES[DEFAULT_SIZE];

export const CONFIG = Object.freeze({
  MIN_SIZE,
  MAX_SIZE,
  DEFAULT_SIZE,
  CELL: 1.12,
  LAYER: 1.05,
  PIECE_RADIUS: 0.405,
  ANIM_MS: 300,
  DRAG_THRESHOLD: 6,
  MIN_ZOOM: 0.55,
  MAX_ZOOM: 2.2,
  MIN_PITCH: 0.12,
  MAX_PITCH: 1.18,
  DEFAULT_YAW: -0.9,
  DEFAULT_PITCH: 0.44,
  /** 困难档预算 2.5s，留足余量给 Worker 启停与低端设备。 */
  AI_TIMEOUT_MS: 8000,
  /** 电脑「看起来在想」的最小可见时长（与真实搜索并行，不叠加）。 */
  AI_MIN_THINK_MS: 420,
});

// 13 个三维方向：3 轴向、6 面对角线、4 体对角线。
export const WIN_DIRECTIONS = Object.freeze([
  [1, 0, 0], [0, 1, 0], [0, 0, 1],
  [1, 1, 0], [1, -1, 0], [1, 0, 1], [1, 0, -1], [0, 1, 1], [0, 1, -1],
  [1, 1, 1], [1, 1, -1], [1, -1, 1], [1, -1, -1],
]);

export const PLAYERS = Object.freeze({
  1: {
    name: "红方",
    short: "红",
    main: "#dd5560",
    bright: "#f2a3a7",
    mid: "#cf4e59",
    dark: "#5d181d",
    rgb: "221, 85, 96",
  },
  2: {
    name: "黄方",
    short: "黄",
    main: "#d9a259",
    bright: "#f0c98a",
    mid: "#cc9648",
    dark: "#5b3f13",
    rgb: "217, 162, 89",
  },
});

export const TAU = Math.PI * 2;

/** 三种对战方式：本地双人 / 联机 / 人机。 */
export const MODES = Object.freeze({
  LOCAL: "local",
  ONLINE: "online",
  AI: "ai",
});

export const DIFFICULTIES = Object.freeze(["easy", "medium", "hard"]);
export const DIFFICULTY_LABELS = Object.freeze({
  easy: "简单",
  medium: "中等",
  hard: "困难",
});

/** 联机每步限时的可选值（毫秒，0 表示不限时）；超时由服务端 AI 代下。 */
export const MOVE_LIMITS = Object.freeze([
  Object.freeze({ value: 30000, label: "30 秒" }),
  Object.freeze({ value: 60000, label: "60 秒" }),
  Object.freeze({ value: 0, label: "不限" }),
]);

export const DEFAULT_MOVE_LIMIT = 30000;

export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export const otherPlayer = (player) => (player === 1 ? 2 : 1);

export const cellKey = (x, y, z) => `${x},${y},${z}`;

export const playerColor = (player) => PLAYERS[player] || PLAYERS[1];
