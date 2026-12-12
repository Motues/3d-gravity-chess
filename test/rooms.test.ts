/**
 * 房间状态机单测：加入、轮次校验、胜负与比分、再来一局换先手。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { otherPlayer } from '../src/game';
import { config } from '../src/config';
import {
  applyDrop,
  createRoom,
  destroyRoom,
  getRoom,
  joinRoom,
  leaveRoom,
  occupantCount,
  resetForRematch,
  shouldDissolve,
  snapshot,
  type Room,
} from '../src/rooms';

function makePlayingRoom(size = 5): Room {
  const room = createRoom(size, 'host-socket');
  const guest = joinRoom(room, 'guest-socket');
  assert.ok(guest);
  return room;
}

test('建房后等待对手，加入后开局', () => {
  const room = createRoom(5, 'host');
  assert.equal(room.phase, 'waiting');
  assert.equal(room.host, 1);
  assert.equal(room.players[2], null);

  const guest = joinRoom(room, 'guest');
  assert.ok(guest);
  assert.equal(guest.player, 2);
  assert.equal(room.phase, 'playing');
  assert.equal(room.currentPlayer, 1);
  assert.ok(joinRoom(room, 'third') === null, '第三个人不能加入');
});

test('非当前回合落子会被拒绝', () => {
  const room = makePlayingRoom();
  const wrong = applyDrop(room, 2, 0, 0);
  assert.equal(wrong.ok, false);
  assert.equal(wrong.ok === false && wrong.reason, 'turn');

  const ok = applyDrop(room, 1, 0, 0);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual(ok.move, { x: 0, y: 0, z: 0, player: 1 });
  assert.equal(room.currentPlayer, 2);
});

test('越界坐标与满列会被拒绝', () => {
  const room = makePlayingRoom(5);
  assert.equal(applyDrop(room, 1, 5, 0).ok, false);
  assert.equal(applyDrop(room, 1, -1, 0).ok, false);
  assert.equal(applyDrop(room, 1, 1.5, 0).ok, false);

  // 同一列红青交替填满，不构成四连。
  for (let i = 0; i < 5; i += 1) {
    const player = (i % 2 === 0 ? 1 : 2) as 1 | 2;
    room.currentPlayer = player;
    assert.equal(applyDrop(room, player, 2, 2).ok, true);
  }
  room.currentPlayer = 1;
  const full = applyDrop(room, 1, 2, 2);
  assert.equal(full.ok, false);
  assert.equal(full.ok === false && full.reason, 'full');
});

test('四连后进入 finished、加分并交换下一局先手', () => {
  const room = makePlayingRoom(5);

  for (let i = 0; i < 4; i += 1) {
    assert.equal(applyDrop(room, 1, 0, 0).ok, true);
    if (i < 3) assert.equal(applyDrop(room, 2, 1, 0).ok, true);
  }

  assert.equal(room.phase, 'finished');
  assert.equal(room.winner, 1);
  assert.equal(room.winningCells.length, 4);
  assert.equal(room.scores[1], 1);
  assert.equal(room.nextFirst, 2);
  assert.equal(applyDrop(room, 2, 2, 2).ok, false, '终局后不能再落子');
});

test('6 × 6 × 6 五连后进入 finished', () => {
  const room = makePlayingRoom(6);

  for (let i = 0; i < 5; i += 1) {
    assert.equal(applyDrop(room, 1, 0, 0).ok, true);
    if (i < 4) assert.equal(applyDrop(room, 2, 1, 0).ok, true);
  }

  assert.equal(room.phase, 'finished');
  assert.equal(room.winner, 1);
  assert.equal(room.winningCells.length, 5);
  assert.equal(room.scores[1], 1);
});

test('再来一局：清空棋盘、交换先手、保留比分', () => {
  const room = makePlayingRoom(5);
  for (let i = 0; i < 4; i += 1) {
    applyDrop(room, 1, 2, 2);
    if (i < 3) applyDrop(room, 2, 3, 3);
  }
  assert.equal(room.phase, 'finished');

  resetForRematch(room);

  assert.equal(room.phase, 'playing');
  assert.equal(room.firstPlayer, 2);
  assert.equal(room.currentPlayer, 2);
  assert.equal(room.nextFirst, otherPlayer(room.firstPlayer));
  assert.equal(room.winner, null);
  assert.equal(room.scores[1], 1, '比分跨局累计');
});

test('快照按查看者区分身份与令牌', () => {
  const room = makePlayingRoom(5);
  const hostView = snapshot(room, 1);
  const guestView = snapshot(room, 2);

  assert.equal(hostView.you, 1);
  assert.equal(guestView.you, 2);
  assert.notEqual(hostView.token, guestView.token);
  assert.equal(hostView.opponentConnected, true);
  assert.equal(hostView.players[2], true);
  assert.equal(guestView.phase, 'playing');
  assert.equal(guestView.rematch.youRequested, false);
});

test('房间销毁后从注册表移除', () => {
  const room = makePlayingRoom(5);
  const attached = destroyRoom(room);
  assert.equal(attached.length, 2);
  assert.equal(getRoom(room.code), undefined);
});

test('每步限时：默认取服务端配置，建房可覆盖', () => {
  const room = makePlayingRoom(5);
  assert.equal(room.moveTimeoutMs, config.moveTimeoutMs);
  assert.equal(room.turnDeadline, null);

  const custom = createRoom(5, 'host-speed', 60_000);
  assert.equal(custom.moveTimeoutMs, 60_000);
  assert.equal(custom.turnDeadline, null);
});

test('主动离开：席位保留、令牌作废，对手收到 opponentLeft', () => {
  const room = makePlayingRoom(5);
  const guest = room.players[2];
  assert.ok(guest);

  leaveRoom(room, guest);

  assert.equal(occupantCount(room), 1);
  assert.equal(shouldDissolve(room), false);
  assert.equal(guest.left, true);
  assert.equal(guest.token, '');
  assert.equal(room.turnDeadline, null);

  const view = snapshot(room, 1);
  assert.equal(view.opponentLeft, true);
  assert.equal(view.opponentConnected, false);
  assert.equal(view.players[2], true, '席位仍占着，别人补不进来');

  const late = applyDrop(room, 1, 0, 0);
  assert.equal(late.ok, false);
  assert.equal(late.ok === false && late.reason, 'opponent-left');
});

test('双方都离开后房间应当解散', () => {
  const room = makePlayingRoom(5);
  leaveRoom(room, room.players[2]!);
  assert.equal(shouldDissolve(room), false);

  leaveRoom(room, room.players[1]!);
  assert.equal(occupantCount(room), 0);
  assert.equal(shouldDissolve(room), true);
});

test('再来一局要求双方都还在房间', () => {
  const room = makePlayingRoom(5);
  leaveRoom(room, room.players[2]!);

  resetForRematch(room);
  assert.equal(room.phase, 'waiting', '对手已离开时不再自动开局');
});
