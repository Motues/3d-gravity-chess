/**
 * 联机协议（socket.io）。
 *
 * 客户端 → 服务端
 *   room:create  { size, moveTimeoutMs } ack { ok, room }
 *   room:join    { code }              ack { ok, room, reason? }
 *   room:resume  { code, token }       ack { ok, room, reason? }
 *   room:leave                          ack { ok }
 *   room:resize  { size }               ack { ok, reason? }   （仅房主、等待阶段）
 *   match:join   { size, moveTimeoutMs } ack { ok, status: 'queued' | 'matched', room? }
 *   match:cancel                        ack { ok }
 *   game:drop    { x, y }               ack { ok, reason? }
 *   game:rematch                        ack { ok, reason? }
 *   presence:enter                      ack { ok, online }     进入联机模式（计入联机在线人数）
 *   presence:leave                      ack { ok, online }     离开联机模式（不再计入联机在线人数）
 *   presence:get                        ack { online }         查询当前联机在线人数
 *
 * 服务端 → 客户端
 *   room:state   RoomSnapshot           （加入 / 重连 / 重开 / 尺寸变更 / 对手上下线 / 离房）
 *   game:move    { x, y, z, player, currentPlayer, gameOver, winner, winningCells,
 *                  scores, nextFirst, auto, turnRemainingMs }
 *   room:notice  { type, message }      轻提示（对手加入 / 离线 / 离开 / 超时 AI 代下 / 房间解散）
 *   match:timeout                       排队超时
 *   presence     { online }             联机在线人数变化（进入 / 离开联机模式、断线，节流后广播）
 *
 * 在线人数口径：当前处于联机模式且仍连着服务器的 socket（大厅、匹配排队、
 * 房间等待 / 对局 / 结算都算）；只打开页面玩本地双人 / 人机的访客不计。
 * 服务端在收到 presence:enter，或该连接发起任何联机动作（建房 / 加入 / 恢复 /
 * 匹配）时计入；收到 presence:leave 或断线时移除。
 *
 * 每步限时：服务端持有回合计时器，超时用 src/ai.ts 代当前回合方落子并广播；
 * 任一方掉线时暂停计时，重连后重新计时。
 *
 * 建房限流：同一 IP 在 ROOM_RATE_WINDOW_MS 内最多创建 ROOM_RATE_MAX 个房间，
 * 超限返回 reason: 'rate-limited' 与 retryAfterMs / limit / windowMs。
 */

import type { Server, Socket } from 'socket.io';
import { chooseAutoMove } from './ai';
import { clientIpFromHandshake } from './client-ip';
import { config, normalizeMoveTimeout, normalizeRoomCode, normalizeSize } from './config';
import { otherPlayer, type Player } from './game';
import { enqueue, removeSocket, takePartner } from './matchmaking';
import { RoomRateLimiter, type RateLimitDecision, type RoomRateLimitOptions } from './ratelimit';
import {
  applyDrop,
  bindPlayerSocket,
  canCreateRoom,
  createRoom,
  destroyRoom,
  findPlayerByToken,
  getRoom,
  joinRoom,
  leaveRoom,
  markDisconnected,
  playerOfSocket,
  resetForRematch,
  resizeRoom,
  roomOfSocket,
  snapshot,
  sweepRooms,
  type Room,
  type RoomPlayer,
  type RoomSnapshot,
} from './rooms';

interface Notice {
  type: string;
  message?: string;
}

type Ack<T> = (payload: T) => void;

interface RoomAck {
  ok: boolean;
  reason?: string;
  room?: RoomSnapshot;
  /** 被限流时还要等多久（毫秒）。 */
  retryAfterMs?: number;
  /** 限流规则快照：窗口内最多几个 / 窗口多长。 */
  limit?: number;
  windowMs?: number;
}

interface MatchAck extends RoomAck {
  status?: 'queued' | 'matched';
}

interface SimpleAck {
  ok: boolean;
  reason?: string;
}

interface PresenceAck {
  online: number;
}

interface PresenceModeAck extends PresenceAck {
  ok: boolean;
}

/** 每个 socket.io 实例当前处于联机模式的 socket id 集合（见 onlineCount）。 */
const onlineSocketsByServer = new WeakMap<Server, Set<string>>();

/**
 * 当前联机在线人数：仅统计处于联机模式并已连上服务器的连接（含排队与房间）。
 * 供 /healthz 与内部广播共用，和 presence:get 的口径完全一致。
 */
export function onlineCount(io: Server): number {
  return onlineSocketsByServer.get(io)?.size ?? 0;
}

export interface OnlineOptions {
  /** 覆盖建房限流（测试用）；不传则用 config 里的环境变量值。 */
  roomRateLimit?: Partial<RoomRateLimitOptions>;
}

/** 在线人数变化广播的最小间隔：连接抖动时不至于刷屏。 */
const PRESENCE_DEBOUNCE_MS = 200;

const channel = (code: string) => `room:${code}`;

/** 只接受客户端真正传了函数的情况，避免 ack 缺失时抛错。 */
function ackOf<T>(ack: unknown): Ack<T> {
  return typeof ack === 'function' ? (ack as Ack<T>) : () => undefined;
}

function payloadOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

export function registerOnline(io: Server, options: OnlineOptions = {}): NodeJS.Timeout {
  const matchTimers = new Map<string, NodeJS.Timeout>();
  const turnTimers = new Map<string, NodeJS.Timeout>();
  const rateLimiter = new RoomRateLimiter({
    max: options.roomRateLimit?.max ?? config.roomRateMax,
    windowMs: options.roomRateLimit?.windowMs ?? config.roomRateWindowMs,
  });

  const PLAYER_LABEL: Record<Player, string> = { 1: '红方', 2: '蓝方' };

  /** 处于联机模式的 socket：只有这些连接计入在线人数。 */
  const onlineSockets = new Set<string>();
  onlineSocketsByServer.set(io, onlineSockets);

  /** 当前联机在线人数（大厅 / 排队 / 房间）。
   *  本地双人 / 人机的访客虽然也连着 socket 以接收推送，但不计入。 */
  function presencePayload(): PresenceAck {
    return { online: onlineSockets.size };
  }

  let presenceTimer: NodeJS.Timeout | null = null;

  /** 节流广播联机在线人数。 */
  function schedulePresenceBroadcast(): void {
    if (presenceTimer) return;
    presenceTimer = setTimeout(() => {
      presenceTimer = null;
      io.emit('presence', presencePayload());
    }, PRESENCE_DEBOUNCE_MS);
    presenceTimer.unref();
  }

  /** 把连接标记为「处于联机模式」；首次计入时安排一次广播。 */
  function markOnline(socket: Socket): void {
    if (onlineSockets.has(socket.id)) return;
    onlineSockets.add(socket.id);
    schedulePresenceBroadcast();
  }

  /** 离开联机模式：立即从计数里移除，并安排广播。 */
  function markOffline(socket: Socket): void {
    if (!onlineSockets.delete(socket.id)) return;
    schedulePresenceBroadcast();
  }

  function limitedAck(decision: RateLimitDecision): RoomAck {
    return {
      ok: false,
      reason: 'rate-limited',
      retryAfterMs: Math.max(1, Math.ceil(decision.retryAfterMs)),
      limit: decision.limit,
      windowMs: decision.windowMs,
    };
  }

  function rateLimitKey(socket: Socket): string {
    return clientIpFromHandshake(
      socket.handshake.headers,
      socket.handshake.address,
      config.trustProxy,
    );
  }

  function clearMatchTimer(socketId: string): void {
    const timer = matchTimers.get(socketId);
    if (timer) {
      clearTimeout(timer);
      matchTimers.delete(socketId);
    }
  }

  function socketFor(player: RoomPlayer | null): Socket | undefined {
    if (!player || !player.socketId) return undefined;
    return io.sockets.sockets.get(player.socketId);
  }

  /** 双方都在线、也都还没离开房间，才允许计时 / 落子。 */
  function bothReady(room: Room): boolean {
    return [room.players[1], room.players[2]].every(
      (player) => Boolean(player && player.connected && !player.left),
    );
  }

  /** 清掉回合计时器并把截止时间置空。 */
  function clearTurnTimer(room: Room): void {
    const timer = turnTimers.get(room.code);
    if (timer) {
      clearTimeout(timer);
      turnTimers.delete(room.code);
    }
    room.turnDeadline = null;
  }

  /**
   * 暂停计时（有人掉线）：把这一手还剩多少记到房间上，
   * 重连后接着用这段剩余时间，而不是重新给满额 —— 否则反复断线就能无限思考。
   */
  function pauseTurnTimer(room: Room): void {
    const remaining = room.turnDeadline ? Math.max(0, room.turnDeadline - Date.now()) : null;
    clearTurnTimer(room);
    if (remaining !== null) room.pausedRemainingMs = remaining;
  }

  /**
   * 给当前回合装上限时；不满足条件（未开局 / 限时为 0 / 有人不在）时只清空。
   * 截止时间写在 room 上，快照里的 turnRemainingMs 由它推算。
   */
  function armTurnTimer(room: Room): void {
    clearTurnTimer(room);
    if (room.phase !== 'playing') return;
    if (room.moveTimeoutMs <= 0) return;
    if (!bothReady(room)) return;

    // 掉线重连：用暂停时剩下的时间（至少 0.5 秒，避免 0 毫秒定时器）。
    const limit =
      room.pausedRemainingMs === null
        ? room.moveTimeoutMs
        : Math.min(room.moveTimeoutMs, Math.max(500, room.pausedRemainingMs));
    room.pausedRemainingMs = null;

    room.turnDeadline = Date.now() + limit;
    const timer = setTimeout(() => {
      turnTimers.delete(room.code);
      onTurnTimeout(room);
    }, limit);
    timer.unref();
    turnTimers.set(room.code, timer);
  }

  function movePayload(
    room: Room,
    move: { x: number; y: number; z: number; player: Player },
    auto: boolean,
  ) {
    return {
      x: move.x,
      y: move.y,
      z: move.z,
      player: move.player,
      currentPlayer: room.currentPlayer,
      gameOver: room.phase === 'finished',
      winner: room.winner,
      winningCells: room.winningCells,
      scores: room.scores,
      nextFirst: room.nextFirst,
      auto,
      turnRemainingMs: room.turnDeadline ? Math.max(0, room.turnDeadline - Date.now()) : 0,
    };
  }

  /** 兜底应手：任意一个没满的列。AI 万一抛错也别让这一手卡死（更不能掀掉进程）。 */
  function fallbackMove(room: Room): { x: number; y: number } | null {
    for (let x = 0; x < room.size; x += 1) {
      for (let y = 0; y < room.size; y += 1) {
        if (room.grid[x][y][room.size - 1] === 0) return { x, y };
      }
    }
    return null;
  }

  /** 超时：让 AI 替当前回合方落子，并像正常落子一样广播。 */
  function onTurnTimeout(room: Room): void {
    room.turnDeadline = null;
    if (room.phase !== 'playing' || !bothReady(room)) return;

    const player = room.currentPlayer;

    // 代下跑在定时器里：抛出去就是未捕获异常，整个进程会退出，
    // 所以这里兜一层，出错就退化成随便下合法的一列，对局照常继续。
    let choice: { x: number; y: number } | null = null;
    try {
      choice = chooseAutoMove(room.grid, room.size, player);
    } catch (error) {
      console.error('[auto-move] AI 计算失败，改用兜底应手：', error);
    }
    if (!choice) choice = fallbackMove(room);

    if (!choice) {
      emitState(room);
      return;
    }

    const result = applyDrop(room, player, choice.x, choice.y);
    if (!result.ok) {
      emitState(room);
      return;
    }

    armTurnTimer(room);
    io.to(channel(room.code)).emit('game:move', movePayload(room, result.move, true));
    emitNotice(room, null, {
      type: 'auto-move',
      message: `${PLAYER_LABEL[player]}超时，AI 已代下 ${String.fromCharCode(65 + choice.x)}${choice.y + 1}`,
    });
  }

  /** 把最新房间状态分别推给两端的玩家。 */
  function emitState(room: Room): void {
    for (const player of [room.players[1], room.players[2]]) {
      const socket = socketFor(player);
      if (player && socket) socket.emit('room:state', snapshot(room, player.player));
    }
  }

  /** player 为 null 时发给房间里的所有人。 */
  function emitNotice(room: Room, player: Player | null, notice: Notice): void {
    if (player === null) {
      for (const target of [room.players[1], room.players[2]]) {
        socketFor(target)?.emit('room:notice', notice);
      }
      return;
    }
    socketFor(room.players[player])?.emit('room:notice', notice);
  }

  /** 销毁房间并让房间里还连着的人都回到大厅。 */
  function closeRoom(room: Room, exceptSocketId: string | null, notice: Notice): void {
    clearTurnTimer(room);
    const attached = destroyRoom(room);
    for (const player of attached) {
      if (!player.socketId) continue;
      const socket = io.sockets.sockets.get(player.socketId);
      if (!socket) continue;
      socket.leave(channel(room.code));
      socket.data = {};
      if (player.socketId !== exceptSocketId) socket.emit('room:notice', notice);
    }
  }

  /**
   * 主动离开（建房 / 加入 / 匹配之前也会先调用）。
   *
   * 只释放自己的席位：对手还在房间时保留房间与棋盘，对手会收到
   * `opponent-left` 提示；等对手也离开（或房间被回收）才真正解散。
   */
  function leaveCurrentRoom(socket: Socket): void {
    const room = roomOfSocket(socket.id);
    if (!room) {
      socket.data = {};
      return;
    }

    const playerNumber = playerOfSocket(room, socket.id);
    socket.leave(channel(room.code));
    socket.data = {};

    if (!playerNumber) return;
    const player = room.players[playerNumber];
    if (!player) return;

    clearTurnTimer(room);
    leaveRoom(room, player);

    const opponentNumber = otherPlayer(playerNumber);
    const opponent = room.players[opponentNumber];

    if (opponent && !opponent.left) {
      emitState(room);
      emitNotice(room, opponentNumber, {
        type: 'opponent-left',
        message: '对手已离开房间，房间会在你也离开后解散',
      });
      return;
    }

    closeRoom(room, socket.id, { type: 'room-closed', message: '房间已解散' });
  }

  io.on('connection', (socket) => {
    // 新连接先拿到当前值（只读取，不计入自己——本地 / 人机访客不算在线）。
    socket.emit('presence', presencePayload());

    socket.on('presence:get', (_rawPayload: unknown, rawAck: unknown) => {
      ackOf<PresenceAck>(rawAck)(presencePayload());
    });

    // 进入 / 离开联机模式：客户端切换模式时告知，回包直接带回最新人数。
    socket.on('presence:enter', (_rawPayload: unknown, rawAck: unknown) => {
      markOnline(socket);
      ackOf<PresenceModeAck>(rawAck)({ ok: true, online: onlineSockets.size });
    });

    socket.on('presence:leave', (_rawPayload: unknown, rawAck: unknown) => {
      markOffline(socket);
      ackOf<PresenceModeAck>(rawAck)({ ok: true, online: onlineSockets.size });
    });

    socket.on('room:create', (rawPayload: unknown, rawAck: unknown) => {
      const reply = ackOf<RoomAck>(rawAck);
      const payload = payloadOf(rawPayload);
      const size = normalizeSize(payload.size) ?? config.defaultSize;
      const moveTimeoutMs = normalizeMoveTimeout(payload.moveTimeoutMs);
      // 发起联机动作即视为处于联机模式（即使后面被限流 / 无余量也仍在大厅）。
      markOnline(socket);

      if (!canCreateRoom()) {
        reply({ ok: false, reason: 'server-full' });
        return;
      }

      // 限流只拦建房，不影响加入别人的房间；对已超限的人也不会先把他踢出当前房间。
      const rate = rateLimiter.take(rateLimitKey(socket));
      if (!rate.allowed) {
        reply(limitedAck(rate));
        return;
      }

      leaveCurrentRoom(socket);
      clearMatchTimer(socket.id);
      removeSocket(socket.id);

      const room = createRoom(size, socket.id, moveTimeoutMs);
      socket.join(channel(room.code));
      socket.data = { code: room.code, player: 1 };

      reply({ ok: true, room: snapshot(room, 1) });
    });

    socket.on('room:join', (rawPayload: unknown, rawAck: unknown) => {
      const reply = ackOf<RoomAck>(rawAck);
      const payload = payloadOf(rawPayload);
      const code = normalizeRoomCode(payload.code);
      markOnline(socket);

      if (!code) {
        reply({ ok: false, reason: 'invalid-code' });
        return;
      }

      const room = getRoom(code);
      if (!room) {
        reply({ ok: false, reason: 'not-found' });
        return;
      }
      if (!room.players[1] || room.players[2]) {
        reply({ ok: false, reason: 'full' });
        return;
      }

      leaveCurrentRoom(socket);
      clearMatchTimer(socket.id);
      removeSocket(socket.id);

      const player = joinRoom(room, socket.id);
      if (!player) {
        reply({ ok: false, reason: 'full' });
        return;
      }

      socket.join(channel(room.code));
      socket.data = { code: room.code, player: player.player };

      armTurnTimer(room);
      reply({ ok: true, room: snapshot(room, player.player) });
      emitState(room);
      emitNotice(room, 1, { type: 'opponent-joined', message: '对手已加入，开始对局' });
    });

    socket.on('room:resume', (rawPayload: unknown, rawAck: unknown) => {
      const reply = ackOf<RoomAck>(rawAck);
      const payload = payloadOf(rawPayload);
      const code = normalizeRoomCode(payload.code);
      const token = typeof payload.token === 'string' ? payload.token : '';
      markOnline(socket);

      const room = code ? getRoom(code) : undefined;
      const player = room && token ? findPlayerByToken(room, token) : null;
      if (!room || !player) {
        reply({ ok: false, reason: 'expired' });
        return;
      }

      // 同一令牌的新连接顶掉旧连接，避免一个人占两个 socket。
      if (player.socketId && player.socketId !== socket.id) {
        const previous = io.sockets.sockets.get(player.socketId);
        if (previous) {
          previous.data = {};
          previous.leave(channel(room.code));
          previous.disconnect(true);
        }
      }

      bindPlayerSocket(room, player, socket.id);
      socket.join(channel(room.code));
      socket.data = { code: room.code, player: player.player };

      armTurnTimer(room);
      reply({ ok: true, room: snapshot(room, player.player) });
      emitState(room);
      emitNotice(room, otherPlayer(player.player), {
        type: 'opponent-online',
        message: '对手已重新连接',
      });
    });

    socket.on('room:leave', (_rawPayload: unknown, rawAck: unknown) => {
      const reply = ackOf<SimpleAck>(rawAck);
      leaveCurrentRoom(socket);
      clearMatchTimer(socket.id);
      removeSocket(socket.id);
      reply({ ok: true });
    });

    socket.on('room:resize', (rawPayload: unknown, rawAck: unknown) => {
      const reply = ackOf<SimpleAck>(rawAck);
      const payload = payloadOf(rawPayload);
      const room = roomOfSocket(socket.id);
      const playerNumber = room ? playerOfSocket(room, socket.id) : null;
      const size = normalizeSize(payload.size);

      if (!room || !playerNumber) {
        reply({ ok: false, reason: 'no-room' });
        return;
      }
      if (playerNumber !== room.host) {
        reply({ ok: false, reason: 'not-host' });
        return;
      }
      if (room.phase !== 'waiting') {
        reply({ ok: false, reason: 'playing' });
        return;
      }
      if (!size) {
        reply({ ok: false, reason: 'invalid-size' });
        return;
      }
      if (!resizeRoom(room, size)) {
        reply({ ok: false, reason: 'unchanged' });
        return;
      }

      reply({ ok: true });
      emitState(room);
      emitNotice(room, otherPlayer(playerNumber), {
        type: 'resize',
        message: `房间棋盘调整为 ${size} × ${size} × ${size}`,
      });
    });

    socket.on('match:join', (rawPayload: unknown, rawAck: unknown) => {
      const reply = ackOf<MatchAck>(rawAck);
      const payload = payloadOf(rawPayload);
      const size = normalizeSize(payload.size) ?? config.defaultSize;
      const moveTimeoutMs = normalizeMoveTimeout(payload.moveTimeoutMs);
      markOnline(socket);

      // 先看额度，再动当前房间：被限流时不要把用户从原来的房间里踢出来。
      const rateKey = rateLimitKey(socket);
      const peeked = rateLimiter.peek(rateKey);
      if (!peeked.allowed) {
        reply(limitedAck(peeked));
        return;
      }

      leaveCurrentRoom(socket);
      clearMatchTimer(socket.id);
      removeSocket(socket.id);

      // 先确认还有房间余量，再取走队列里的对手：否则 server-full 时
      // 排在前面那位已经被移出队列、计时器也清了，最终谁的通知都收不到。
      if (!canCreateRoom()) {
        reply({ ok: false, reason: 'server-full' });
        return;
      }

      const partner = takePartner(size, socket.id);
      const partnerSocket = partner ? io.sockets.sockets.get(partner.socketId) : undefined;

      if (!partner || !partnerSocket) {
        enqueue(socket.id, size, moveTimeoutMs);
        const timer = setTimeout(() => {
          if (removeSocket(socket.id)) socket.emit('match:timeout');
          matchTimers.delete(socket.id);
        }, config.matchTimeoutMs);
        timer.unref();
        matchTimers.set(socket.id, timer);
        reply({ ok: true, status: 'queued' });
        return;
      }

      // 配对成功才算「创建了房间」，这里才真正扣额度。
      // peek 与 take 之间没有 await，正常不会失败；万一失败就把对手放回队列。
      const charged = rateLimiter.take(rateKey);
      if (!charged.allowed) {
        enqueue(partner.socketId, partner.size, partner.moveTimeoutMs);
        reply(limitedAck(charged));
        return;
      }

      clearMatchTimer(partner.socketId);
      removeSocket(partner.socketId);

      // 房间里沿用「先排队那位」选的每步限时。
      const room = createRoom(size, partner.socketId, partner.moveTimeoutMs);
      const guest = joinRoom(room, socket.id);
      if (!guest) {
        closeRoom(room, null, { type: 'room-closed', message: '房间已关闭' });
        reply({ ok: false, reason: 'server-error' });
        return;
      }

      partnerSocket.join(channel(room.code));
      partnerSocket.data = { code: room.code, player: 1 };
      socket.join(channel(room.code));
      socket.data = { code: room.code, player: 2 };

      armTurnTimer(room);
      emitState(room);
      const notice: Notice = { type: 'match-found', message: '匹配成功，对手已就位' };
      partnerSocket.emit('room:notice', notice);
      socket.emit('room:notice', notice);
      reply({ ok: true, status: 'matched', room: snapshot(room, 2) });
    });

    socket.on('match:cancel', (_rawPayload: unknown, rawAck: unknown) => {
      const reply = ackOf<SimpleAck>(rawAck);
      removeSocket(socket.id);
      clearMatchTimer(socket.id);
      reply({ ok: true });
    });

    socket.on('game:drop', (rawPayload: unknown, rawAck: unknown) => {
      const reply = ackOf<SimpleAck>(rawAck);
      const payload = payloadOf(rawPayload);
      const room = roomOfSocket(socket.id);
      const playerNumber = room ? playerOfSocket(room, socket.id) : null;

      if (!room || !playerNumber) {
        reply({ ok: false, reason: 'no-room' });
        return;
      }

      const x = Number(payload.x);
      const y = Number(payload.y);
      const result = applyDrop(room, playerNumber, x, y);

      if (!result.ok) {
        reply({ ok: false, reason: result.reason });
        return;
      }

      armTurnTimer(room);
      reply({ ok: true });
      io.to(channel(room.code)).emit('game:move', movePayload(room, result.move, false));
    });

    socket.on('game:rematch', (_rawPayload: unknown, rawAck: unknown) => {
      const reply = ackOf<SimpleAck>(rawAck);
      const room = roomOfSocket(socket.id);
      const playerNumber = room ? playerOfSocket(room, socket.id) : null;

      if (!room || !playerNumber) {
        reply({ ok: false, reason: 'no-room' });
        return;
      }
      if (room.phase !== 'finished') {
        reply({ ok: false, reason: 'not-finished' });
        return;
      }
      if (!room.players[1] || !room.players[2]) {
        reply({ ok: false, reason: 'waiting' });
        return;
      }
      if (room.players[1].left || room.players[2].left) {
        reply({ ok: false, reason: 'opponent-left' });
        return;
      }

      // 重复投票直接回 ok：既不改状态，也不重复给对手推快照 / 提示，
      // 否则一个客户端狂发 game:rematch 就能把对手的收件箱刷爆。
      const alreadyVoted = room.rematchVotes.has(playerNumber);
      room.rematchVotes.add(playerNumber);

      const bothVoted =
        room.rematchVotes.has(1) &&
        room.rematchVotes.has(2) &&
        Boolean(room.players[1]) &&
        Boolean(room.players[2]);

      if (bothVoted) {
        resetForRematch(room);
        armTurnTimer(room);
        emitState(room);
        emitNotice(room, null, { type: 'rematch-start', message: '双方同意，新一局开始' });
      } else if (!alreadyVoted) {
        emitState(room);
        emitNotice(room, otherPlayer(playerNumber), {
          type: 'rematch-request',
          message: '对手想再来一局',
        });
      }

      reply({ ok: true });
    });

    socket.on('disconnect', () => {
      removeSocket(socket.id);
      clearMatchTimer(socket.id);
      // 断线即不再计入联机在线人数（重连后会重新 presence:enter）。
      markOffline(socket);

      const room = roomOfSocket(socket.id);
      if (!room) return;

      const playerNumber = playerOfSocket(room, socket.id);
      if (!playerNumber) return;

      const player = room.players[playerNumber];
      if (!player) return;

      markDisconnected(room, player);
      pauseTurnTimer(room);
      emitState(room);
      emitNotice(room, otherPlayer(playerNumber), {
        type: 'opponent-offline',
        message: '对手连接中断，等待重连（计时已暂停）…',
      });
    });
  });

  const sweeper = setInterval(() => {
    const now = Date.now();
    rateLimiter.sweep(now);
    for (const { room, attached } of sweepRooms(now)) {
      clearTurnTimer(room);
      for (const player of attached) {
        if (!player.socketId) continue;
        const socket = io.sockets.sockets.get(player.socketId);
        if (!socket) continue;
        socket.leave(channel(room.code));
        socket.data = {};
        socket.emit('room:notice', { type: 'room-closed', message: '房间已关闭' });
      }
    }
  }, 10_000);

  sweeper.unref();
  return sweeper;
}
