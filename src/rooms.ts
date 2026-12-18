/**
 * 房间注册表与对局状态机（纯内存）。
 *
 * 房间生命周期：
 *   waiting  —— 房主已建房，等待对手（联机对局尚未开始）
 *   playing  —— 双方就位，服务端权威落子
 *   finished —— 已分胜负，等待双方「再来一局」
 *
 * 断线不销毁房间：房间保留 RESUME_GRACE_MS，客户端可用令牌重连；
 * 主动离开只释放自己的席位（对手收到「对手已离开」），双方都离开后房间才解散；
 * 超时未归 / 长时间无操作仍会被回收。
 */

import { randomInt, randomUUID } from 'node:crypto';
import { config, MAX_SIZE, MIN_SIZE } from './config';
import {
  checkWin,
  createGrid,
  dropZ,
  isGridFull,
  otherPlayer,
  type CellPos,
  type Grid,
  type Player,
} from './game';

export type RoomPhase = 'waiting' | 'playing' | 'finished';
export type Winner = Player | 'draw' | null;

export interface RoomPlayer {
  player: Player;
  token: string;
  socketId: string | null;
  connected: boolean;
  /** 主动离开：席位保留（房间不会瞬间消失），但令牌已作废、不再参与对局。 */
  left: boolean;
  joinedAt: number;
}

export interface Room {
  code: string;
  size: number;
  grid: Grid;
  phase: RoomPhase;
  currentPlayer: Player;
  firstPlayer: Player;
  /** 下一局先手（本局结束后交换） */
  nextFirst: Player;
  winner: Winner;
  winningCells: CellPos[];
  scores: { 1: number; 2: number; draw: number };
  players: { 1: RoomPlayer | null; 2: RoomPlayer | null };
  host: Player;
  rematchVotes: Set<Player>;
  /** 每步限时（毫秒），0 表示不限时。 */
  moveTimeoutMs: number;
  /** 当前回合的截止时间戳；暂停 / 未开局时为 null。 */
  turnDeadline: number | null;
  /**
   * 暂停时这一手还剩多少毫秒。断线重连后接着用这段时间，
   * 而不是重新给满额，否则反复断线就能无限思考。
   */
  pausedRemainingMs: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface RoomSnapshot {
  code: string;
  size: number;
  grid: Grid;
  phase: RoomPhase;
  currentPlayer: Player;
  firstPlayer: Player;
  nextFirst: Player;
  winner: Winner;
  winningCells: CellPos[];
  scores: Room['scores'];
  you: Player;
  host: Player;
  token: string;
  players: { 1: boolean; 2: boolean };
  opponentConnected: boolean;
  /** 对手主动离开（房间还在，但这一局已经没法继续）。 */
  opponentLeft: boolean;
  /** 每步限时（毫秒），0 表示不限时。 */
  moveTimeoutMs: number;
  /** 当前回合还剩多少毫秒；不在计时中为 0。 */
  turnRemainingMs: number;
  rematch: { youRequested: boolean; opponentRequested: boolean };
}

export type DropResult =
  | { ok: true; move: { x: number; y: number; z: number; player: Player } }
  | { ok: false; reason: string };

const rooms = new Map<string, Room>();
const socketRooms = new Map<string, string>();

export function roomCount(): number {
  return rooms.size;
}

export function canCreateRoom(): boolean {
  return rooms.size < config.maxRooms;
}

export function getRoom(code: string): Room | undefined {
  return rooms.get(code);
}

export function roomOfSocket(socketId: string): Room | undefined {
  const code = socketRooms.get(socketId);
  return code ? rooms.get(code) : undefined;
}

export function playerOfSocket(room: Room, socketId: string): Player | null {
  for (const player of [room.players[1], room.players[2]]) {
    if (player && player.socketId === socketId) return player.player;
  }
  return null;
}

/** 生成未被占用的 6 位数字房间号。 */
export function generateRoomCode(): string {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    if (!rooms.has(code)) return code;
  }
  throw new Error('房间号已用尽，无法创建新房间');
}

/** 建房：房主固定为红方、先手。 */
export function createRoom(
  size: number,
  hostSocketId: string,
  moveTimeoutMs: number = config.moveTimeoutMs,
): Room {
  const now = Date.now();
  const room: Room = {
    code: generateRoomCode(),
    size,
    grid: createGrid(size),
    phase: 'waiting',
    currentPlayer: 1,
    firstPlayer: 1,
    nextFirst: 2,
    winner: null,
    winningCells: [],
    scores: { 1: 0, 2: 0, draw: 0 },
    players: {
      1: {
        player: 1,
        token: randomUUID(),
        socketId: hostSocketId,
        connected: true,
        left: false,
        joinedAt: now,
      },
      2: null,
    },
    host: 1,
    rematchVotes: new Set<Player>(),
    moveTimeoutMs,
    turnDeadline: null,
    pausedRemainingMs: null,
    createdAt: now,
    updatedAt: now,
  };

  rooms.set(room.code, room);
  socketRooms.set(hostSocketId, room.code);
  return room;
}

/** 加入空位（固定为蓝方）；房间已满返回 null。 */
export function joinRoom(room: Room, socketId: string): RoomPlayer | null {
  if (room.players[2] || !room.players[1]) return null;

  const player: RoomPlayer = {
    player: 2,
    token: randomUUID(),
    socketId,
    connected: true,
    left: false,
    joinedAt: Date.now(),
  };

  room.players[2] = player;
  room.phase = 'playing';
  room.updatedAt = Date.now();
  socketRooms.set(socketId, room.code);
  return player;
}

export function findPlayerByToken(room: Room, token: string): RoomPlayer | null {
  for (const player of [room.players[1], room.players[2]]) {
    if (player && player.token === token) return player;
  }
  return null;
}

/** 重连 / 顶号：把玩家绑到新 socket 上。 */
export function bindPlayerSocket(room: Room, player: RoomPlayer, socketId: string): void {
  if (player.socketId) socketRooms.delete(player.socketId);
  player.socketId = socketId;
  player.connected = true;
  room.updatedAt = Date.now();
  socketRooms.set(socketId, room.code);
}

export function markDisconnected(room: Room, player: RoomPlayer): void {
  if (player.socketId) socketRooms.delete(player.socketId);
  player.socketId = null;
  player.connected = false;
  room.updatedAt = Date.now();
}

/**
 * 主动离开房间：只释放自己的席位。
 *
 * 令牌立刻作废（离开的人不能用 resume 回来），但席位对象保留，
 * 这样房间不会被第三个人补位；等对手也离开后由上层销毁整个房间。
 */
export function leaveRoom(room: Room, player: RoomPlayer): void {
  if (player.socketId) socketRooms.delete(player.socketId);
  player.socketId = null;
  player.connected = false;
  player.left = true;
  player.token = '';
  room.turnDeadline = null;
  room.updatedAt = Date.now();
}

/** 还留在房间里的人数（不含已离开的席位）。 */
export function occupantCount(room: Room): number {
  let count = 0;
  for (const player of [room.players[1], room.players[2]]) {
    if (player && !player.left) count += 1;
  }
  return count;
}

/** 双方都离开（或从未加入）时，房间应当解散。 */
export function shouldDissolve(room: Room): boolean {
  return occupantCount(room) === 0;
}

/** 房主在等待阶段修改棋盘尺寸。 */
export function resizeRoom(room: Room, size: number): boolean {
  if (room.phase !== 'waiting') return false;
  if (size < MIN_SIZE || size > MAX_SIZE || size === room.size) return false;
  room.size = size;
  room.grid = createGrid(size);
  room.updatedAt = Date.now();
  return true;
}

/**
 * 服务端权威落子。
 * 双方必须在线（掉线时暂停对局，避免单方面继续下棋）。
 */
export function applyDrop(room: Room, player: Player, x: number, y: number): DropResult {
  if (room.phase !== 'playing') return { ok: false, reason: 'not-playing' };
  if (!room.players[1] || !room.players[2]) return { ok: false, reason: 'waiting' };
  if (room.players[1].left || room.players[2].left) {
    return { ok: false, reason: 'opponent-left' };
  }
  if (!room.players[1].connected || !room.players[2].connected) {
    return { ok: false, reason: 'opponent-offline' };
  }
  if (room.currentPlayer !== player) return { ok: false, reason: 'turn' };
  if (!Number.isInteger(x) || !Number.isInteger(y)) return { ok: false, reason: 'out-of-range' };
  if (x < 0 || x >= room.size || y < 0 || y >= room.size) {
    return { ok: false, reason: 'out-of-range' };
  }

  const z = dropZ(room.grid, x, y);
  if (z < 0) return { ok: false, reason: 'full' };

  room.grid[x][y][z] = player;
  room.rematchVotes.clear();

  const winningCells = checkWin(room.grid, x, y, z, player);
  if (winningCells) {
    room.phase = 'finished';
    room.winner = player;
    room.winningCells = winningCells;
    room.scores[player] += 1;
    room.nextFirst = otherPlayer(room.firstPlayer);
  } else if (isGridFull(room.grid)) {
    room.phase = 'finished';
    room.winner = 'draw';
    room.winningCells = [];
    room.scores.draw += 1;
    room.nextFirst = otherPlayer(room.firstPlayer);
  } else {
    room.currentPlayer = otherPlayer(player);
  }

  room.updatedAt = Date.now();
  return { ok: true, move: { x, y, z, player } };
}

/** 双方都同意「再来一局」后重置棋盘并交换先手。 */
export function resetForRematch(room: Room): void {
  room.firstPlayer = room.nextFirst;
  room.currentPlayer = room.firstPlayer;
  room.nextFirst = otherPlayer(room.firstPlayer);
  room.grid = createGrid(room.size);
  room.winner = null;
  room.winningCells = [];
  room.phase =
    room.players[1] && room.players[2] && !room.players[1].left && !room.players[2].left
      ? 'playing'
      : 'waiting';
  room.turnDeadline = null;
  room.pausedRemainingMs = null;
  room.rematchVotes.clear();
  room.updatedAt = Date.now();
}

/** 按查看者视角生成快照（含自己的重连令牌，只发给本人）。 */
export function snapshot(room: Room, viewer: Player): RoomSnapshot {
  const me = room.players[viewer];
  const opponent = room.players[otherPlayer(viewer)];

  return {
    code: room.code,
    size: room.size,
    grid: room.grid,
    phase: room.phase,
    currentPlayer: room.currentPlayer,
    firstPlayer: room.firstPlayer,
    nextFirst: room.nextFirst,
    winner: room.winner,
    winningCells: room.winningCells,
    scores: { ...room.scores },
    you: viewer,
    host: room.host,
    token: me ? me.token : '',
    players: { 1: Boolean(room.players[1]), 2: Boolean(room.players[2]) },
    opponentConnected: opponent ? opponent.connected : false,
    opponentLeft: opponent ? opponent.left : false,
    moveTimeoutMs: room.moveTimeoutMs,
    turnRemainingMs: room.turnDeadline ? Math.max(0, room.turnDeadline - Date.now()) : 0,
    rematch: {
      youRequested: room.rematchVotes.has(viewer),
      opponentRequested: opponent ? room.rematchVotes.has(opponent.player) : false,
    },
  };
}

/** 销毁房间，返回销毁前还挂在房间上的玩家（供上层发通知）。 */
export function destroyRoom(room: Room): RoomPlayer[] {
  rooms.delete(room.code);
  const attached: RoomPlayer[] = [];
  for (const player of [room.players[1], room.players[2]]) {
    if (!player) continue;
    if (player.socketId) {
      socketRooms.delete(player.socketId);
      attached.push(player);
    }
  }
  return attached;
}

/**
 * 回收超时房间：
 *  - 双方都不在线且超过重连保留期
 *  - 长时间无任何操作
 */
export function sweepRooms(now: number): Array<{ room: Room; attached: RoomPlayer[] }> {
  const destroyed: Array<{ room: Room; attached: RoomPlayer[] }> = [];

  for (const room of [...rooms.values()]) {
    const players = [room.players[1], room.players[2]];
    const anyConnected = players.some((player) => player?.connected);
    const idle = now - room.updatedAt;

    if ((!anyConnected && idle > config.resumeGraceMs) || idle > config.roomIdleMs) {
      const attached = destroyRoom(room);
      destroyed.push({ room, attached });
    }
  }

  return destroyed;
}
