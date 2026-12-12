/**
 * 端到端测试：用 socket.io-client 连真实服务实例，
 * 覆盖静态资源、建房 / 加入、落子判胜、再来一局、断线重连与随机匹配。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { io as createClient, type Socket } from 'socket.io-client';
import { createGameServer, type GameServer } from '../src/app';

let game: GameServer;
let baseUrl = '';

before(async () => {
  game = createGameServer();
  const port = await game.start(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await game.close();
});

function connect(): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const client = createClient(baseUrl, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
    });
    client.once('connect', () => resolve(client));
    client.once('connect_error', reject);
  });
}

function emitAck<T = any>(socket: Socket, event: string, payload: unknown = {}): Promise<T> {
  return new Promise((resolve) => {
    socket.emit(event, payload, (response: T) => resolve(response));
  });
}

function once<T = any>(socket: Socket, event: string): Promise<T> {
  return new Promise((resolve) => {
    socket.once(event, (payload: T) => resolve(payload));
  });
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待超时：${label}`);
}

/** 只等指定类型的 room:notice（其它通知直接忽略）。 */
function nextNotice(socket: Socket, type: string, timeoutMs = 4000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('room:notice', handler);
      reject(new Error(`等待通知 ${type} 超时`));
    }, timeoutMs);

    const handler = (notice: any) => {
      if (!notice || notice.type !== type) return;
      clearTimeout(timer);
      socket.off('room:notice', handler);
      resolve(notice);
    };

    socket.on('room:notice', handler);
  });
}

/** 等一个满足条件的 room:state（中间的状态推送直接跳过）。 */
function nextStateWhere(
  socket: Socket,
  predicate: (state: any) => boolean,
  timeoutMs = 4000,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('room:state', handler);
      reject(new Error('等待符合条件的 room:state 超时'));
    }, timeoutMs);

    const handler = (state: any) => {
      if (!predicate(state)) return;
      clearTimeout(timer);
      socket.off('room:state', handler);
      resolve(state);
    };

    socket.on('room:state', handler);
  });
}

test('HTTP 静态资源与健康检查', async () => {
  const health = await fetch(`${baseUrl}/healthz`);
  assert.equal(health.status, 200);
  const healthBody = (await health.json()) as { ok: boolean; rooms: number; version: string };
  assert.equal(healthBody.ok, true);

  // 版本号必须跟 package.json 对齐：镜像里 `node dist/server.js` 不走 npm 脚本，
  // /healthz 是运维确认「跑的是哪个 tag」的唯一入口。
  const pkgVersion = (
    JSON.parse(readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as { version: string }
  ).version;
  assert.equal(healthBody.version, pkgVersion);

  const page = await fetch(`${baseUrl}/`);
  assert.equal(page.status, 200);
  assert.equal(
    page.headers.get('cache-control'),
    'no-cache',
    '根路径也是 index.html，必须回源校验，否则发版后会出现旧页面配新模块',
  );
  const html = await page.text();
  assert.match(html, /\/js\/main\.mjs/);
  assert.match(html, /id="onlineRoom"/);

  for (const path of ['/js/main.mjs', '/js/online.mjs', '/js/render.mjs', '/styles.css']) {
    const response = await fetch(baseUrl + path);
    assert.equal(response.status, 200, `${path} 应该可访问`);
    assert.ok((await response.text()).length > 0, `${path} 不应为空`);
  }

  const missing = await fetch(`${baseUrl}/not-a-route`);
  assert.equal(missing.status, 404);
});

test('建房 → 加入 → 落子 → 判胜 → 双方再来一局', async () => {
  const host = await connect();
  const guest = await connect();

  try {
    const created = await emitAck(host, 'room:create', { size: 5 });
    assert.equal(created.ok, true);
    assert.match(created.room.code, /^\d{6}$/);
    assert.equal(created.room.you, 1);
    const code = created.room.code as string;

    const hostSeesGuest = once(host, 'room:state');
    const joined = await emitAck(guest, 'room:join', { code });
    assert.equal(joined.ok, true);
    assert.equal(joined.room.you, 2);

    const hostState = await hostSeesGuest;
    assert.equal(hostState.players[2], true);
    assert.equal(hostState.phase, 'playing');

    const moves: any[] = [];
    guest.on('game:move', (move) => moves.push(move));

    // 红方（房主）在 (0,0) 竖直四连，青方在 (1,0) 交替应对。
    for (let i = 0; i < 4; i += 1) {
      const ack = await emitAck(host, 'game:drop', { x: 0, y: 0 });
      assert.equal(ack.ok, true, `红方第 ${i + 1} 手应成功`);

      if (i === 0) {
        const again = await emitAck(host, 'game:drop', { x: 2, y: 2 });
        assert.equal(again.ok, false);
        assert.equal(again.reason, 'turn', '连下两手应被拒绝');
      }

      if (i < 3) {
        const reply = await emitAck(guest, 'game:drop', { x: 1, y: 0 });
        assert.equal(reply.ok, true, `青方第 ${i + 1} 手应成功`);
      }
    }

    await waitFor(() => moves.length >= 7, '等待 7 手落子广播');
    const last = moves[moves.length - 1];
    assert.equal(last.gameOver, true);
    assert.equal(last.winner, 1);
    assert.equal(last.winningCells.length, 4);
    assert.equal(last.scores[1], 1);
    assert.equal(last.nextFirst, 2);

    const afterGame = await emitAck(guest, 'game:drop', { x: 2, y: 2 });
    assert.equal(afterGame.ok, false);

    // 双方各投一票；第二票触发重开并交换先手。
    const hostAfterVote = once(host, 'room:state');
    assert.equal((await emitAck(host, 'game:rematch')).ok, true);
    const voteState = await hostAfterVote;
    assert.equal(voteState.rematch.youRequested, true);
    assert.equal(voteState.rematch.opponentRequested, false);

    const hostAfterBoth = once(host, 'room:state');
    assert.equal((await emitAck(guest, 'game:rematch')).ok, true);
    const restarted = await hostAfterBoth;
    assert.equal(restarted.phase, 'playing');
    assert.equal(restarted.firstPlayer, 2);
    assert.equal(restarted.currentPlayer, 2);
    assert.equal(restarted.scores[1], 1, '比分应跨局累计');
    assert.equal(restarted.winner, null);
  } finally {
    host.disconnect();
    guest.disconnect();
  }
});

test('断线重连：令牌恢复房间后可以继续对局', async () => {
  const host = await connect();
  let guest = await connect();

  try {
    const created = await emitAck(host, 'room:create', { size: 5 });
    const code = created.room.code as string;

    const joined = await emitAck(guest, 'room:join', { code });
    assert.equal(joined.ok, true);
    const token = joined.room.token as string;
    assert.ok(joined.room.turnRemainingMs > 0, '开局后开始计时');

    const offlineState = nextStateWhere(host, (state) => state.opponentConnected === false);
    const offlineNotice = nextNotice(host, 'opponent-offline');
    guest.disconnect();
    await offlineNotice;
    const paused = await offlineState;
    assert.equal(paused.turnRemainingMs, 0, '对手掉线时暂停计时');

    guest = await connect();
    const onlineNotice = nextNotice(host, 'opponent-online');
    const resumed = await emitAck(guest, 'room:resume', { code, token });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.room.you, 2);
    assert.equal(resumed.room.code, code);
    assert.ok(resumed.room.turnRemainingMs > 0, '重连后重新计时');

    await onlineNotice;

    assert.equal((await emitAck(host, 'game:drop', { x: 0, y: 0 })).ok, true);
  } finally {
    host.disconnect();
    guest.disconnect();
  }
});

test('断线重连不会重置倒计时：回来接着用剩下的时间', async () => {
  const host = await connect();
  let guest = await connect();

  try {
    const created = await emitAck(host, 'room:create', { size: 5, moveTimeoutMs: 5000 });
    assert.equal(created.ok, true);
    const code = created.room.code as string;

    const joined = await emitAck(guest, 'room:join', { code });
    assert.equal(joined.ok, true);
    const token = joined.room.token as string;
    assert.ok(joined.room.turnRemainingMs > 4000, '开局是满额的 5 秒');

    // 让红方这一手先走掉 1.5 秒，再断线接回。
    await new Promise((resolve) => setTimeout(resolve, 1500));

    guest.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 100));

    guest = await connect();
    const resumed = await emitAck(guest, 'room:resume', { code, token });
    assert.equal(resumed.ok, true);
    assert.ok(
      resumed.room.turnRemainingMs <= 4000,
      `重连后应接着剩余时间，实际 ${resumed.room.turnRemainingMs}ms（若是满额说明倒计时被重置）`,
    );
    assert.ok(resumed.room.turnRemainingMs > 500, '至少要留一点时间给人落子');
  } finally {
    host.disconnect();
    guest.disconnect();
  }
});

test('重复投票不会重复打扰对手', async () => {
  const host = await connect();
  const guest = await connect();

  try {
    const created = await emitAck(host, 'room:create', { size: 5 });
    const code = created.room.code as string;
    assert.equal((await emitAck(guest, 'room:join', { code })).ok, true);

    // 红方 (0,0) 竖直四连结束这局。
    for (let i = 0; i < 4; i += 1) {
      assert.equal((await emitAck(host, 'game:drop', { x: 0, y: 0 })).ok, true);
      if (i < 3) assert.equal((await emitAck(guest, 'game:drop', { x: 1, y: 0 })).ok, true);
    }

    let requests = 0;
    guest.on('room:notice', (notice: { type?: string }) => {
      if (notice?.type === 'rematch-request') requests += 1;
    });

    for (let i = 0; i < 5; i += 1) {
      assert.equal((await emitAck(host, 'game:rematch')).ok, true, '重复投票仍然回 ok');
    }

    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(requests, 1, '对手只该收到一次「再来一局」请求');
  } finally {
    host.disconnect();
    guest.disconnect();
  }
});

test('随机匹配：同尺寸玩家配对成功', async () => {
  const first = await connect();
  const second = await connect();

  try {
    const queued = await emitAck(first, 'match:join', { size: 6 });
    assert.equal(queued.ok, true);
    assert.equal(queued.status, 'queued');

    const firstSeesRoom = once(first, 'room:state');
    const matched = await emitAck(second, 'match:join', { size: 6 });
    assert.equal(matched.ok, true);
    assert.equal(matched.status, 'matched');
    assert.equal(matched.room.size, 6);

    const firstState = await firstSeesRoom;
    assert.equal(firstState.size, 6);
    assert.equal(firstState.phase, 'playing');
    assert.equal(firstState.players[2], true);
  } finally {
    first.disconnect();
    second.disconnect();
  }
});

test('非法房间号与不存在的房间返回错误', async () => {
  const client = await connect();

  try {
    const invalid = await emitAck(client, 'room:join', { code: 'abc' });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.reason, 'invalid-code');

    const missing = await emitAck(client, 'room:join', { code: '000000' });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'not-found');

    const badSize = await emitAck(client, 'room:create', { size: 99 });
    assert.equal(badSize.ok, true);
    assert.equal(badSize.room.size, 5, '非法尺寸退回默认值');
  } finally {
    client.disconnect();
  }
});

test('每步限时：超时由 AI 代当前回合方落子，并重新计时', async () => {
  const host = await connect();
  const guest = await connect();

  try {
    const created = await emitAck(host, 'room:create', { size: 5, moveTimeoutMs: 1000 });
    assert.equal(created.ok, true);
    assert.equal(created.room.moveTimeoutMs, 1000, '建房时可以自定义每步限时');
    const code = created.room.code as string;

    const joined = await emitAck(guest, 'room:join', { code });
    assert.equal(joined.ok, true);
    assert.ok(joined.room.turnRemainingMs > 0, '开局即开始倒计时');
    assert.ok(joined.room.turnRemainingMs <= 1000);

    const notice = nextNotice(guest, 'auto-move', 5000);
    const move = await once<any>(guest, 'game:move');
    assert.equal(move.player, 1, '超时的是红方（房主）');
    assert.equal(move.auto, true, '这一手由 AI 代下');
    assert.ok(move.z >= 0 && move.z < 5);
    assert.equal(move.currentPlayer, 2, '轮到青方');
    assert.ok(move.turnRemainingMs > 0, '下一手重新开始计时');

    await notice;

    const second = await once<any>(host, 'game:move');
    assert.equal(second.player, 2, '青方也超时后由 AI 代下');
    assert.equal(second.auto, true);
  } finally {
    host.disconnect();
    guest.disconnect();
  }
});

test('对手离开：保留房间并实时提示，双方都离开后解散', async () => {
  const host = await connect();
  const guest = await connect();
  const third = await connect();

  try {
    const created = await emitAck(host, 'room:create', { size: 5 });
    const code = created.room.code as string;

    const joined = await emitAck(guest, 'room:join', { code });
    assert.equal(joined.ok, true);
    const guestToken = joined.room.token as string;

    const leftNotice = nextNotice(host, 'opponent-left');
    const leftState = nextStateWhere(host, (state) => state.opponentLeft === true);
    assert.equal((await emitAck(guest, 'room:leave')).ok, true);

    await leftNotice;
    const state = await leftState;
    assert.equal(state.opponentConnected, false, '对手状态实时变为离线');
    assert.equal(state.players[2], true, '席位仍保留，房间没有瞬间消失');

    const blocked = await emitAck(third, 'room:join', { code });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'full', '离开者的席位不会被第三个人补上');

    const lateResume = await emitAck(guest, 'room:resume', { code, token: guestToken });
    assert.equal(lateResume.ok, false, '离开后令牌作废，不能再回来');
    assert.equal(lateResume.reason, 'expired');

    // 房主也离开 → 房间真正解散。
    assert.equal((await emitAck(host, 'room:leave')).ok, true);

    const gone = await emitAck(third, 'room:join', { code });
    assert.equal(gone.ok, false);
    assert.equal(gone.reason, 'not-found', '双方都离开后房间自动解散');
  } finally {
    host.disconnect();
    guest.disconnect();
    third.disconnect();
  }
});
