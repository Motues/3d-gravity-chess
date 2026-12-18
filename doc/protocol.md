# 联机协议

传输：socket.io 4（同源，默认先 WebSocket，失败回落 polling）。
所有「客户端 → 服务端」的请求都带 ack 回调，服务端用 `{ ok: boolean, reason?: string }` 回应；房间类请求额外带 `room`。

## 客户端 → 服务端

| 事件 | 载荷 | ack | 说明 |
| --- | --- | --- | --- |
| `room:create` | `{ size?: number, moveTimeoutMs?: number }` | `{ ok, room?, reason? }` | 建房，房主固定红方；尺寸只接受 5 / 6，非法退回默认 5 |
| `room:join` | `{ code: string }` | `{ ok, room?, reason? }` | 输入 6 位房间号加入，加入者固定蓝方 |
| `room:resume` | `{ code, token }` | `{ ok, room?, reason? }` | 断线 / 刷新后凭令牌恢复席位 |
| `room:leave` | `{}` | `{ ok }` | 主动离开：只释放自己的席位，对手收到 `opponent-left`；双方都离开后房间才解散 |
| `room:resize` | `{ size: number }` | `{ ok, reason? }` | 仅房主、仅 `waiting` 阶段可在 5 / 6 之间切换 |
| `match:join` | `{ size?: number, moveTimeoutMs?: number }` | `{ ok, status, room?, reason? }` | 随机匹配；`status` 为 `queued` 或 `matched` |
| `match:cancel` | `{}` | `{ ok }` | 取消排队 |
| `game:drop` | `{ x: number, y: number }` | `{ ok, reason? }` | 落子请求；服务端校验后广播 `game:move` |
| `game:rematch` | `{}` | `{ ok, reason? }` | 投票再来一局；双方都投后自动重开 |
| `presence:enter` | `{}` | `{ ok, online: number }` | 进入联机模式：计入联机在线人数，并立即返回最新人数 |
| `presence:leave` | `{}` | `{ ok, online: number }` | 离开联机模式（回到本地双人 / 人机）：不再计入联机在线人数 |
| `presence:get` | `{}` | `{ online: number }` | 查询当前联机在线人数（连接 / 重连后同步一次） |

`moveTimeoutMs` 只接受 `0`（不限时）或 1 秒 ~ 10 分钟，非法值退回服务端默认值 `MOVE_TIMEOUT_MS`（默认 30 秒）；房主的选择对整间房生效，随机匹配沿用先排队那位的选择。

`reason` 取值：`invalid-code`、`not-found`、`full`、`invalid-size`、`server-full`、`server-error`、`expired`、`no-room`、`not-host`、`playing`、`unchanged`、`not-finished`、`waiting`、`rate-limited`、`turn`、`opponent-offline`、`opponent-left`、`not-playing`、`out-of-range`。

`room:create` / `match:join` 被限流时返回 `{ ok: false, reason: 'rate-limited', retryAfterMs, limit, windowMs }`：`retryAfterMs` 是还要等多久，`limit` / `windowMs` 是当前规则（默认 5 个 / 10 分钟），客户端据此提示具体等待时间。

## 服务端 → 客户端

### `room:state`

整份快照，按查看者生成（`you` 与 `token` 因人而异），用于加入 / 重连 / 重开 / 尺寸变更 / 对手上下线：

```ts
{
  code: string,                 // 6 位数字房间号
  size: number,                 // 5 或 6（5³ 连四 / 6³ 连五）
  grid: number[][][],           // grid[x][y][z]，0 空 / 1 红 / 2 蓝
  phase: 'waiting' | 'playing' | 'finished',
  currentPlayer: 1 | 2,
  firstPlayer: 1 | 2,           // 本局先手
  nextFirst: 1 | 2,             // 下一局先手（终局后交换）
  winner: 1 | 2 | 'draw' | null,
  winningCells: Array<{ x, y, z }>,   // 获胜连线（5×5×5 为 4 子，6×6×6 为 5 子）
  scores: { '1': number, '2': number, draw: number },
  you: 1 | 2,
  host: 1 | 2,
  token: string,                // 重连令牌，只发给本人
  players: { '1': boolean, '2': boolean },
  opponentConnected: boolean,
  opponentLeft: boolean,        // 对手主动离开：房间还在，等你也离开后解散
  moveTimeoutMs: number,        // 每步限时（毫秒），0 = 不限时
  turnRemainingMs: number,      // 当前回合剩余毫秒，0 = 没在计时
  rematch: { youRequested: boolean, opponentRequested: boolean }
}
```

### `game:move`

一手棋的权威结果，房间内广播（含落子者）。`auto: true` 表示这一手是超时后由服务端 AI 代下的：

```ts
{
  x, y, z, player,
  currentPlayer,                // 下一手该谁
  gameOver: boolean,
  winner: 1 | 2 | 'draw' | null,
  winningCells: Array<{ x, y, z }>,
  scores: { '1': number, '2': number, draw: number },
  nextFirst: 1 | 2,
  auto: boolean,                // 超时代下
  turnRemainingMs: number       // 下一手的剩余毫秒（0 = 不计时）
}
```

### `room:notice`

轻提示与状态变化，客户端弹 Toast，并以随后的 `room:state` 为准：

| type | 触发 |
| --- | --- |
| `opponent-joined` | 对手加入房间 |
| `opponent-offline` | 对手断线（计时暂停） |
| `opponent-online` | 对手重连成功（用剩余时间接着计时） |
| `opponent-left` | 对手主动离开房间，房间会在你也离开后解散 |
| `auto-move` | 有人超时，AI 已代下（`message` 带坐标） |
| `room-closed` | 房间被回收 / 双方都离开后解散 |
| `match-found` | 随机匹配成功 |
| `rematch-request` | 对手请求再来一局 |
| `rematch-start` | 双方同意，新一局开始 |
| `resize` | 房主修改了棋盘尺寸 |

`{ type, message?: string }`，`message` 可直接展示。

### `match:timeout`

排队超过 `MATCH_TIMEOUT_MS` 后下发，客户端回到大厅并提示「没有匹配到对手」。

### `presence`

联机在线人数变化（进入 / 离开联机模式、有联机连接断开），服务端节流（200 ms）后广播给所有连接：

```ts
{ online: number }   // 当前处于联机模式且仍连着服务器的 socket 数（含大厅、匹配排队与房间）
```

口径：只统计处于联机模式并已连上服务器的连接。切到联机模式后客户端发 `presence:enter`（或发起建房 / 加入 / 恢复 / 匹配时服务端自动计入），大厅、匹配排队、房间等待 / 对局 / 结算都算；切回本地双人或人机时发 `presence:leave`，断线也会自动移除。只打开页面玩本地双人 / 人机的访客虽然也连着 socket 以接收推送，但**不计入**。`presence:enter` / `presence:leave` 的 ack 与 `presence:get` 都返回同一个口径的当前值；客户端连接 / 重连后会立刻同步一次，不必等下一次广播。`/healthz` 的 `online` 字段使用同一口径。

## 建房限流

- 同一 IP 在 `ROOM_RATE_WINDOW_MS`（默认 10 分钟）内最多创建 `ROOM_RATE_MAX`（默认 5）个房间。`room:create` 建房时扣一次；`match:join` 只在配对成功、真正建房时扣一次，排队本身不扣；加入别人的房间不消耗额度。
- 额度用完后 `room:create` 与 `match:join` 都会被拒绝（返回 `rate-limited`），客户端提示「开房太频繁（每 10 分钟最多 5 个房间），请 X 后再试」；已经在房间里的人不会被踢出去。
- IP 取 TCP 对端地址；放在 Nginx / Caddy 后面时需要设 `TRUST_PROXY=1`，才会读 `X-Forwarded-For` / `X-Real-IP`。默认不信任这些头，避免客户端伪造 IP 绕过限流。
- 计数只在内存里，重启即清空；多实例部署时各进程独立计数。

## 每步限时与 AI 代下

- 服务端为每个对局房间持有一个回合计时器：`armTurnTimer()` 在开局 / 重连 / 每手落子后重新装上，截止时间写在 `room.turnDeadline` 上，快照与 `game:move` 里的 `turnRemainingMs` 都由它推算。
- 到点后 `chooseAutoMove()`（`src/ai.ts` → `src/engine`）替**当前回合方**落子：用的是和人机对战同一套引擎（豁免开局库与 VCF、深度上限 7），默认 120ms 预算。落子照常走 `applyDrop()` 校验与广播，标 `auto: true`，并给双方发 `auto-move` 提示。
- 任一方掉线时暂停计时（`turnRemainingMs = 0`），重连后按完整的限时重新开始；对手离开或本局结束时计时器直接清掉。
- 限时按房间生效：房主建房时选择（30 秒 / 60 秒 / 不限），随机匹配沿用先排队那位的选择，服务端默认值来自 `MOVE_TIMEOUT_MS`。

## 房间生命周期

```
waiting ──加入──▶ playing ──胜负──▶ finished
   │                │                 │
   └──── 双方都离开 / 超时回收 ────────┘
```

- **主动离开**（`room:leave`）：只释放自己的席位——`players[n].left = true`、令牌清空、对手收到 `opponent-left` 与新的 `room:state`；房间**不会**立刻消失，也不会被第三个人补位。
- **双方都离开**：最后一个离开的人触发 `closeRoom()`，房间从注册表删除，再用房间号加入会得到 `not-found`。
- **断线**（关页面 / 断网）：保留 `RESUME_GRACE_MS`，可用令牌 `room:resume` 回来；期间计时暂停。
- **长时间无操作**：超过 `ROOM_IDLE_MS` 由清扫器回收，双方收到 `room-closed`。

## 时序示例：联机一局

```
A: room:create {size:5}        →  ack { room: {code:'471143', you:1, phase:'waiting'} }
B: room:join {code:'471143'}   →  ack { room: {you:2, phase:'playing'} }
                                ←  A、B 各收到 room:state（phase=playing）
A: game:drop {x:2,y:2}         →  ack { ok:true }
                                ←  A、B 收到 game:move {x:2,y:2,z:0,currentPlayer:2,...}
B: game:drop {x:2,y:2}         →  ack { ok:false, reason:'turn' }（如果还没轮到 B）
...
A 连成 5 子（或在 5³ 连成 4 子） ←  game:move {gameOver:true, winner:1, winningCells:[...]}
A: game:rematch               →  ack { ok:true } + room:state（youRequested=true）
B: game:rematch               →  ack { ok:true } + room:state（交换先手、清空棋盘、比分保留）
```

## 校验与防作弊

- 服务端不信任客户端传来的 `z` 或落子结果，只接受 `x / y`（`Number()` 转换后必须是整数且在棋盘内）。
- 轮次、终局、满列、对手在线状态都在 `applyDrop()` 里校验。
- 回合计时与 AI 代下都在服务端完成，客户端只负责倒计时展示；卡点到达的落子会被 `turn` 拒绝。
- 房间号只允许 6 位数字；令牌是 UUID，不参与展示。
- 单个 socket 同时只能在一个房间里；建房 / 加入 / 匹配前会先清理旧房间并通知原对手。
