# 三维重力棋 · 3D Gravity Chess

一个可以直接部署到服务器的三维重力棋：Canvas 2D 手写透视投影，服务端 Node.js + socket.io 权威判定。只有两种棋盘模式——`5 × 5 × 5` 四子棋、`6 × 6 × 6` 五子棋；支持**本地双人**、**房间号 / 随机匹配联机**与**人机对战**。

![本地双人对局](doc/images/game-local.png)

## 功能

- **两种棋盘模式**：5³ 连 4 子、6³ 连 5 子即胜；切换即重开本局，战绩跨局保留。
- **本地双人**：同一台设备轮流落子，支持悔棋、清空战绩、切换先手。
- **联机对战**：6 位数字房间号建房 / 加入，或随机匹配（只匹配同棋盘模式）；服务端权威判定，断线凭令牌重连。
- **人机对战**：电脑执蓝，简单 / 中等 / 困难三档；AI 在 Web Worker 中搜索，不阻塞界面。5³ 四子棋的困难档使用新决策层（v19b），中等沿用旧 hard、简单沿用旧中等；6³ 五子棋三档保持原配置。
- **联机在线人数**：顶栏徽标由 socket 推送，只统计处于联机模式的人（联机大厅、匹配排队与房间内玩家；本地双人 / 人机访客不计），进入 / 离开即时更新。
- **每步限时**：建房可选 30 秒 / 60 秒 / 不限（默认 30 秒），倒计时结束由服务端 AI 代当前回合一子，落子记录标 `AI`。
- **房间不会瞬间消失**：一方主动离开只释放自己的席位，对手会看到提示；双方都离开后房间才解散。
- **分层视图**：棋盘下方逐层摊平小图，可悬停高亮整根柱子，也可直接点击小图落子。
- **三维交互**：拖拽旋转、滚轮缩放、键盘选列落子、获胜连线高亮、最后一手定位、落子动画；落点虚线、半透明预览球与柱顶选中框和棋子一起按相机深度排序，前方小球会真实地遮挡后方提示；底板厚度、柱底接触阴影与远近明暗让前后高低更好读。
- **满列提示**：一列放满后，该列最上面那颗球的顶部会一直显示灰色正方形 + 交叉，表示不可再放置（悬停时略微提亮）。
- **净屏模式**：右上角一键收起格线、立体轮廓与中心点，只看棋盘与棋子；鼠标指着哪一格底面就选中哪一列（点在已有棋子的球面上则选中该球所在列），不会被前排看不见的柱体截走。
- 无前端构建步骤：`public/js/*.mjs` 源码直接上浏览器，服务端启动时用 esbuild 压一遍再下发。

![联机房间](doc/images/game-online.png)

## 快速开始

需要 Node.js ≥ 20（推荐 22）与 pnpm。

```bash
pnpm install
pnpm dev            # 开发模式（tsx watch）
# 打开 http://localhost:3000
```

生产构建：

```bash
pnpm build          # tsc → dist/
pnpm start          # node dist/server.js
```

## Docker 部署

```bash
docker compose up -d --build     # 本地构建
# 或直接拉 CI 发布到 GHCR 的镜像（钉版本比 latest 稳）
docker compose pull && docker compose up -d
# 访问 http://<服务器地址>:3000
```

也可以直接构建镜像：

```bash
docker build -t 3d-gravity-chess .
docker run -d --name gravity-chess -p 3000:3000 -e PORT=3000 3d-gravity-chess
```

放在 Nginx / Caddy 后面时记得放行 WebSocket（socket.io 会先试 WebSocket，失败自动回落 polling），并设置 `TRUST_PROXY=1`：

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 120s;
}
```

镜像只在推送 `v` 开头的 tag 时发布（tag 必须与 `package.json` 的版本一致，CI 会校验）：先跑 `pnpm typecheck` + `pnpm test`，通过后构建并推到 GHCR `ghcr.io/motues/3d-gravity-chess`（配好 `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN` 后同时推一份 Docker Hub），并用该 tag 建 GitHub Release。细节见 `.github/workflows/`。

## 配置（环境变量）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | 监听端口（Docker 内部固定用它） |
| `HOST` | `0.0.0.0` | 监听地址 |
| `APP_VERSION` | 取 `package.json` 的版本 | `/healthz` 与启动日志里报告的版本号 |
| `DEFAULT_SIZE` | `5` | 随机匹配 / 建房默认边长，只接受 5 或 6 |
| `MOVE_TIMEOUT_MS` | `30000` | 联机每步限时默认值（毫秒，0 表示不限时），超时由 AI 代下 |
| `MATCH_TIMEOUT_MS` | `60000` | 随机匹配排队超时 |
| `RESUME_GRACE_MS` | `120000` | 双方都掉线后房间保留时长（重连窗口） |
| `ROOM_IDLE_MS` | `1800000` | 房间无操作回收时长 |
| `MAX_ROOMS` | `2000` | 同时存在的房间上限 |
| `ROOM_RATE_MAX` | `5` | 每个 IP 在窗口内最多创建的房间数，`0` 关闭限流 |
| `ROOM_RATE_WINDOW_MS` | `600000` | 建房限流的滚动窗口（默认 10 分钟） |
| `TRUST_PROXY` | 空 | 放在 Nginx / Caddy 后设为 `1`，按 `X-Forwarded-For` / `X-Real-IP` 识别客户端；直连时不要开 |

房间、匹配队列与比分都在内存里：**重启即清空**，适合单实例部署；多实例需要额外的粘性会话与共享房间状态（当前未实现）。`/healthz` 返回 `version`、`rooms` 与 `online`（当前联机在线人数：联机模式且已连上服务器，含大厅、排队与房间）。

## 联机规则与重连

- 房主固定红方、先手；加入者固定蓝方。房主可在等待阶段切换 5³ / 6³，对局开始后锁定。
- 客户端只发 `game:drop {x, y}`，服务端校验回合、坐标、满列与终局，广播 `game:move` 后客户端再落子，避免两边状态不一致。
- 超时由服务端 AI 代下并广播 `auto: true`；任一方掉线时暂停计时，重连后按**剩下的**时间继续。
- 联机模式关闭悔棋；一局结束后双方各点一次「再来一局」才重开并交换先手，比分跨局累计。
- 断线不立即销毁房间：保留 `RESUME_GRACE_MS`，客户端把 `{code, token}` 存在 localStorage，刷新页面自动回到原房间；无操作超过 `ROOM_IDLE_MS` 也会被回收。

## 测试

```bash
pnpm typecheck       # TypeScript 类型检查
pnpm test            # 棋规 / 引擎一致性 / AI 战术 / 房间状态机 + socket.io 端到端
pnpm test:browser    # 真实 Chrome / Edge 冒烟（需先启动服务）
pnpm bench:ai stats  # AI 基准：每步耗时、深度、节点吞吐
pnpm arena --games=100 --budget=400   # 并行 A/B 对局（成对开局、交换先后手）
pnpm gen:book        # 重新生成开局库（离线）
pnpm tune:ai         # 自对弈调参（离线）
```

端到端测试会真的起一个 HTTP + socket.io 实例，覆盖建房、加入、落子判胜、再来一局、断线重连、随机匹配、超时 AI 代下、联机在线人数口径（本地 / 人机访客不计，`/healthz.online` 同口径）与按 IP 建房限流。引擎侧另有 `test/engine.test.ts`：增量维护的威胁点与暴力判定逐格比对、make/unmake 复原、开局库在 8 种对称变换下的键一致性。`tools/diag/` 下另有置换表 / 强制链 / 对称性 / 重复局的诊断脚本，分别对应 `pnpm diag:stats`、`diag:nodes`、`diag:symmetry`、`diag:dups`。

## 目录结构

```
src/                TypeScript 服务端
  app.ts            Hono + 静态资源 + 压缩中间件 + socket.io 装配
  server.ts         入口：监听端口与优雅退出
  game.ts           13 方向棋规（5³ 连四 / 6³ 连五，纯函数）
  rooms.ts          房间注册表与对局状态机
  engine/           AI 引擎（平台无关，服务端与浏览器共用同一份源码）
  ai.ts             服务端代下 AI（转调 engine）
  engine-bundle.ts  启动时把 engine 打成 ESM，供浏览器 Worker 加载
  matchmaking.ts    随机匹配队列
  online.ts         socket.io 协议（含每步限时 / 超时 AI 代下 / 联机在线人数）
  config.ts         环境变量配置
  client-ip.ts / ratelimit.ts / minify.ts   客户端 IP 解析、按 IP 建房限流、运行时压缩
public/             无构建步骤的前端（index.html / styles.css / js/*.mjs）
tools/              离线工具：bench（棋力基准）、arena（并行 A/B 对局）、gen-book（开局库）、tune（调参）、diag（诊断）
test/               单测、端到端与浏览器冒烟测试
doc/                架构与协议文档、截图
legacy/             拆分前的单文件版本（仅作对照，不参与运行）
```

更细的模块划分与协议字段见 [doc/architecture.md](doc/architecture.md) 与 [doc/protocol.md](doc/protocol.md)。

## License

MIT
