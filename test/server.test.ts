/**
 * 端到端测试：用 socket.io-client 连真实服务实例，
 * 覆盖静态资源、建房 / 加入、落子判胜、再来一局、断线重连与随机匹配。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { io as createClient, type Socket } from 'socket.io-client';
import { Server } from 'socket.io';
import { createGameServer, type GameServer } from '../src/app';
import { registerOnline } from '../src/online';

let game: GameServer;
let baseUrl = '';

before(async () => {
  // 端到端测试会在同一 IP（127.0.0.1）上反复建房，这里关掉限流；
  // 限流本身由单独的用例与 test/ratelimit.test.ts 覆盖。
  game = createGameServer({ roomRateLimit: { max: 0 } });
  const port = await game.start(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await game.close();
});

function connect(url = baseUrl): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const client = createClient(url, {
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

/** 只起 socket.io + 联机协议，不加载静态资源 / AI 引擎，限流用例专用。 */
async function startBareServer(roomRateLimit: { max: number; windowMs: number }): Promise<{
  url: string;
  close(): Promise<void>;
}> {
  const httpServer = http.createServer();
  const io = new Server(httpServer, {});
  const sweeper = registerOnline(io, { roomRateLimit });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const address = httpServer.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(sweeper);
        io.close(() => {
          if (!httpServer.listening) {
            resolve();
            return;
          }
          httpServer.close(() => resolve());
        });
        setTimeout(resolve, 2000).unref();
      }),
  };
}

test('HTTP 静态资源与健康检查', async () => {
  const health = await fetch(`${baseUrl}/healthz`);
  assert.equal(health.status, 200);
  const healthBody = (await health.json()) as {
    ok: boolean;
    rooms: number;
    online: number;
    version: string;
  };
  assert.equal(healthBody.ok, true);
  assert.ok(Number.isInteger(healthBody.online) && healthBody.online >= 0, '健康检查带在线人数');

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

test('联机在线人数：只统计处于联机模式的连接，本地 / 人机访客不计', async () => {
  // 仅打开页面的本地双人 / 人机访客：连接用于接收推送，但不应计入在线人数。
  const visitorA = await connect();
  const visitorB = await connect();
  let extra: Socket | null = null;

  try {
    const base = await emitAck<{ online: number }>(visitorB, 'presence:get');
    assert.equal(
      (await emitAck<{ online: number }>(visitorA, 'presence:get')).online,
      base.online,
      '仅建立连接（本地 / 人机访客）不改变联机在线人数',
    );

    // 进入联机模式：立即计入，并节流广播给所有连接。
    const pushed = once<{ online: number }>(visitorA, 'presence');
    const joined = await emitAck<{ ok: boolean; online: number }>(visitorB, 'presence:enter');
    assert.equal(joined.ok, true);
    assert.equal(joined.online, base.online + 1, '进入联机模式后回包带回最新人数');
    assert.equal((await pushed).online, base.online + 1, '在线人数变化会推送给所有人');
    assert.equal(
      (await emitAck<{ online: number }>(visitorA, 'presence:get')).online,
      base.online + 1,
      '本地访客看到的是联机在线人数，且自己不计入',
    );

    const again = await emitAck<{ online: number }>(visitorB, 'presence:enter');
    assert.equal(again.online, base.online + 1, '重复 presence:enter 不重复计数');

    // 留在联机大厅 / 取消匹配都不应把自己移出计数；只有显式离开或断线才移除。
    const left = await emitAck<{ ok: boolean; online: number }>(visitorB, 'presence:leave');
    assert.equal(left.ok, true);
    assert.equal(left.online, base.online, 'presence:leave 后不再计入');

    // 没有显式 enter，只要发起联机动作（建房）也应计入。
    extra = await connect();
    const created = await emitAck<any>(extra, 'room:create', { size: 5, moveTimeoutMs: 0 });
    assert.equal(created.ok, true, '建房成功');
    assert.equal(
      (await emitAck<{ online: number }>(visitorA, 'presence:get')).online,
      base.online + 1,
      '发起联机建房即视为处于联机模式',
    );
    extra.disconnect();
    extra = null;

    // 断线立即移出计数（无需等广播）。
    const onlineAgain = await connect();
    extra = onlineAgain;
    await emitAck<{ online: number }>(onlineAgain, 'presence:enter');
    onlineAgain.disconnect();
    extra = null;

    let current = await emitAck<{ online: number }>(visitorA, 'presence:get');
    for (let i = 0; i < 50 && current.online !== base.online; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      current = await emitAck<{ online: number }>(visitorA, 'presence:get');
    }
    assert.equal(current.online, base.online, '联机连接断线后自动移出在线人数');
  } finally {
    extra?.disconnect();
    visitorA.disconnect();
    visitorB.disconnect();
  }
});

test('健康检查 online 与联机在线人数同口径', async () => {
  const healthOnline = async (): Promise<number> => {
    const response = await fetch(`${baseUrl}/healthz`);
    const body = (await response.json()) as { online: number };
    return body.online;
  };

  const visitor = await connect();
  try {
    const base = await healthOnline();
    assert.equal(await healthOnline(), base, '仅连上的本地 / 人机访客不计入 /healthz.online');

    const player = await connect();
    try {
      const entered = await emitAck<{ online: number }>(player, 'presence:enter');
      assert.equal(entered.online, base + 1);
      assert.equal(await healthOnline(), entered.online, '/healthz.online 与 presence 回包一致');
    } finally {
      player.disconnect();
    }
  } finally {
    visitor.disconnect();
  }
});

test('按 IP 限流：超出窗口额度后拒绝建房并返回重试时间', async () => {
  const limited = await startBareServer({ max: 2, windowMs: 60_000 });
  const client = await connect(limited.url);

  try {
    assert.equal((await emitAck(client, 'room:create', { size: 5 })).ok, true, '第 1 个房间');
    assert.equal((await emitAck(client, 'room:create', { size: 6 })).ok, true, '第 2 个房间');

    const rejected = await emitAck<any>(client, 'room:create', { size: 5 });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, 'rate-limited');
    assert.equal(rejected.limit, 2);
    assert.equal(rejected.windowMs, 60_000);
    assert.ok(
      rejected.retryAfterMs > 0 && rejected.retryAfterMs <= 60_000,
      `重试时间应在窗口内，实际 ${rejected.retryAfterMs}ms`,
    );
  } finally {
    client.disconnect();
    await limited.close();
  }
});

test('按 IP 限流：随机匹配真正配对时才扣额度', async () => {
  const limited = await startBareServer({ max: 1, windowMs: 60_000 });

  const host = await connect(limited.url);
  const guest = await connect(limited.url);
  const third = await connect(limited.url);

  try {
    // 第 1 个人只是排队，不应消耗额度。
    const queued = await emitAck(host, 'match:join', { size: 5 });
    assert.equal(queued.ok, true);
    assert.equal(queued.status, 'queued');

    // 配对成功时才记一次：额度 1 就用完了。
    const matched = await emitAck(guest, 'match:join', { size: 5 });
    assert.equal(matched.ok, true);
    assert.equal(matched.status, 'matched');

    const rejected = await emitAck<any>(third, 'match:join', { size: 5 });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, 'rate-limited');
    assert.equal(rejected.limit, 1);
  } finally {
    host.disconnect();
    guest.disconnect();
    third.disconnect();
    await limited.close();
  }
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

  // 红方（房主）在 (0,0) 竖直四连，蓝方在 (1,0) 交替应对。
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
  assert.equal(reply.ok, true, `蓝方第 ${i + 1} 手应成功`);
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
  assert.equal(move.currentPlayer, 2, '轮到蓝方');
    assert.ok(move.turnRemainingMs > 0, '下一手重新开始计时');

    await notice;

    const second = await once<any>(host, 'game:move');
  assert.equal(second.player, 2, '蓝方也超时后由 AI 代下');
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
