# 架构总览

本项目参考 [BlockBoard](https://github.com/Motues/BlockBoard) 的架构：**TypeScript 服务端 + Hono 静态托管 + socket.io 实时协议 + 无构建步骤的原生 ES module 前端 + 启动时 esbuild 压缩 + Docker 部署**。

与 BlockBoard 的差异只有一处：那块画板是全局共享的单一棋盘，这里是**按房间隔离**的对局，所以多了一层 rooms / matchmaking。

## 分层与依赖方向

服务端依赖单向：

```
server ─→ app ─→ online ─→ rooms ─→ game
                    │  └────→ ai ───→ engine
                    └→ matchmaking
```

- `src/server.ts` —— 入口：读配置、监听端口、优雅退出。只做装配。
- `src/app.ts` —— Hono 应用、静态资源、压缩中间件、引擎模块下发、socket.io 实例。导出 `createGameServer()`，测试里可以用随机端口起完整实例。
- `src/online.ts` —— socket.io 协议：建房 / 加入 / 重连 / 落子 / 再来一局 / 尺寸变更 / 断线 / 每步限时与代下 / 超时回收 / 在线人数；建房前查一次限流。只依赖 rooms、ai、matchmaking、client-ip 与 ratelimit，不直接改棋盘数据。
- `src/rooms.ts` —— 房间注册表与对局状态机：玩家席位、令牌、轮次、比分、快照、离开与回收。不 import socket。
- `src/ai.ts` —— 服务端代下的薄封装，直接转调 `src/engine`，给「每步限时」兜底。
- `src/engine/` —— AI 引擎（见下文「AI 引擎」），平台无关、不碰 DOM / Node API，服务端与浏览器共用同一份源码。
- `src/game.ts` —— 纯棋规：13 方向连珠、落点高度、满盘判定；5 × 5 × 5 连四，6 × 6 × 6 连五。无副作用，可单测。
- `src/matchmaking.ts` —— 随机匹配队列，只负责把两个等待中的 socket 配到一起（顺带带上各自选的每步限时）。
- `src/ratelimit.ts` —— 按 IP 的滚动窗口建房限流（纯内存、可注入配置，单测覆盖窗口滑动与清理）。
- `src/client-ip.ts` —— 从握手信息取客户端 IP：默认只认 TCP 对端地址，`TRUST_PROXY=1` 时才读 `X-Forwarded-For` / `X-Real-IP`。
- `src/config.ts` —— 环境变量收敛与合法值校验（尺寸只接受 5 / 6、房间号 6 位数字、限时 0 或 1 秒 ~ 10 分钟）。
- `src/minify.ts` —— 前端资源压缩与命中缓存后的直接响应。

## 前端模块

`public/` 是浏览器直接加载的源码，没有打包步骤。`index.html` 只留结构，样式在 `styles.css`，逻辑在 `public/js/`：

| 模块 | 职责 |
| --- | --- |
| `main.mjs` | 入口：对战方式 / 棋盘模式 / 难度 / 先手、面板事件、渲染循环、初始化 |
| `config.mjs` | 两种棋盘模式、玩家配色、13 方向 |
| `state.mjs` | 全局状态（含 winLength、难度）与按需重绘标记 |
| `dom.mjs` | DOM 引用与 Canvas 上下文 |
| `board.mjs` | 前端棋盘纯逻辑（镜像服务端 `game.ts`，按边长决定四连 / 五连） |
| `projection.mjs` | 透视投影、自适应缩放、射线拾取列（普通视图 AABB 顶到顶面；净屏模式按可见球面 / 底面格拾取） |
| `render.mjs` | 有厚度的底座与侧壁 / 底面格与接触阴影 / 顶面格线 / 格子确认点 / 底部行列编号 / 整根光柱 / 棋子精灵（含深度退晕）/ 动画 / 同队列深度排序的半透明预览球、落点虚线与柱顶选中框 / 最后一手 / 获胜高亮 |
| `ui.mjs` | 回合卡、模式与棋盘按钮、联机面板、比分、记录、结算条、Toast |
| `turn.mjs` | 当前是否轮到本地玩家（三模式共用） |
| `flow.mjs` | 本地落子、下落动画、终局结算、AI 调度 |
| `ai-core.mjs` | ~~纯 AI 核心~~ 已迁到 `src/engine`，浏览器通过 `/js/ai-engine.mjs` 加载 |
| `ai-worker.mjs` | AI Worker 入口 |
| `ai.mjs` | AI 调度：优先 Worker，失败回落主线程 |
| `local.mjs` | 本地双人 / 人机的重开、悔棋、比分、棋盘模式、难度、先手 |
| `online.mjs` | socket.io 连接、房间快照同步、重连、联机操作 |
| `overview.mjs` | 棋盘下方「分层视图」：从顶层到底层渲染 N 张可点击小图 |
| `actions.mjs` | 落子入口：按模式分派到本地流程或联机请求 |
| `input.mjs` | 指针拖拽 / 滚轮 / 点击 / 键盘 |
| `view.mjs` | Canvas 尺寸与 DPR |

依赖方向：`main → (local|online|input) → flow/ui → state/board → config`，`render` 只读 state。`online.mjs` 里的 socket.io 客户端仍是动态 `import()`，页面加载时就会调 `connectPresence()` 建立一条连接以接收顶栏的联机在线人数推送；这条连接在本地双人 / 人机模式下**不计入**在线人数，只有切到联机模式（`presence:enter` 或发起任何联机动作）才计入，切回时 `presence:leave`。联机组件加载失败时页面其余功能照常可用。`ai.mjs` 用 `new Worker(...)` 加载 `ai-worker.mjs`，Worker 不可用时才退回主线程，两条路都从 `/js/ai-engine.mjs` 取引擎，取不到时还有一份极简兜底应手。

## AI 引擎

引擎源码只有一份：`src/engine/`（TypeScript，平台无关）。服务端 `src/ai.ts` 直接调用它；浏览器侧由 `src/engine-bundle.ts` 在**启动时**用 esbuild 把整个目录 bundle 成单个 ESM，结果常驻内存、由 `/js/ai-engine.mjs` 下发。仓库里没有构建产物，`pnpm dev` 改引擎会自动重新生成，服务端与人机对战也就不会各自漂移。

bundle 入口优先取 `src/engine/index.ts`（运行镜像里也拷了一份源码），只有拿不到源码时才退回 tsc 产物 `dist/engine/index.js`。这条优先级不能反：`dist` 是 CommonJS，esbuild 以 ESM 格式打 CJS 入口只会给一个 `export default`，前端 `import { computeMove }` 会链接失败，Worker 静默退到贪心兜底——2026-12-12 的 v0.1.1 线上人机对战就是这个症状（本机 `pnpm dev` 走源码，所以看起来正常）。因此 CJS 入口统一套一层只做再导出的 ESM 门面，并且 `test/engine-bundle.test.ts` 会分别守住这两条入口。排查同类问题最快的办法：看启动日志的 `AI engine bundle: <字节> (<入口>)`，以及浏览器控制台有没有 `[ai]` 开头的告警。

| 模块 | 职责 |
| --- | --- |
| `geometry.ts` | 13 方向 → 直线 → 长度 `win` 的窗口；每格所属窗口用 CSR 压缩存好，之后所有模块都不必再关心方向 |
| `position.ts` | 扁平棋盘 + 列高；落一子只结算「包含该格」的十来个窗口（窗口键 = 两方子数打包成一个整数），增量维护窗口计数、评估总分与威胁计数；威胁记在所有空格上、查询时只看列顶，所以「新顶格变得可落」不用再改窗口状态 |
| `search.ts` | 迭代加深 + PVS + 置换表（Zobrist）+ 杀手/历史 + 强制手静态搜索；对手有两个成线点且我方无成线手时直接判负 |
| `threat.ts` | VCF：只走「我方连续成线威胁」，对手被迫封堵，能在几十毫秒内证明 5–9 手必胜 |
| `book.ts` | 开局库查表；局面按 x-y 的 8 种对称变换归一化，命中后把库里的列逆变换回真实坐标 |
| `params.ts` | 评估参数集中定义，`tools/tune.ts` 可整体替换 |
| `four/index.ts` | 5³ 四子棋新决策层（当前最佳 v19b）：通用开局原则、开局 stones=3/5 后手由主搜索决定、旧库兜底、根节点 VCF/VCT、5³ 主搜索参数；只服务 `5³` 困难档 |
| `four/double-two.ts` | 实验模块（未接入运行时）：双二形态判定与 VCF 复核的递归 TSS，供离线分析与单测 |
| `index.ts` | 对外难度档与入口。5³：hard=新决策层 `computeFourMove`，medium=原 hard（旧引擎 2500ms），easy=原 medium（旧引擎 900ms），原 easy 退役；6³：原 easy/medium/hard 三档不变，继续走旧路径 |

要点：

- **胜负判定不扫方向**：窗口计数到 `win` 即胜，`test/engine.test.ts` 会把增量威胁计数与暴力落子逐格比对，防止「以为自己能赢」这类致命错误。
- **强制手优先**：立即胜 > 必堵 > 造双威胁 > 评估，排序分只用窗口计数与静态位置分，O(窗口数) 算出来，不会为排序做全盘评估。
- **时间与节点双控**：`budgetMs` 决定延迟上限，`nodeLimit` 兜底低端设备；迭代加深在预算用掉约 55% 后不再开新层，已完成的层立即锁定。

## 棋盘视觉：淡淡的格线、中心确认点、底部编号

三维棋盘只靠格线表达 5³ / 6³ 的格子层级会显得又密又亮，因此把格线压到极低透明度，改为「每格一颗小点」来确认格子：`drawCellDots()` 对每个空格的格心投影后画 1–4 px 的圆点，按相机深度逐渐变淡变小，棋子落下后该格不再画点；分层视图的小格用 `.mcell::after` 加同样的小圆点，两块视图的格心位置一一对应。

`drawAxisLabels()` 在底面外侧画坐标系：列字母 A.. 与行号 1..N 各贴一条边，边由相机基向量 `basis.w` 的正负决定——始终落在镜头最近的两条边上，所以拖动旋转后编号仍然在棋盘下方朝向观察者。`projection.mjs` 的自适应留白相应从 12–28 px 加到 22–50 px，保证编号不被画布裁掉。

顶栏右侧的「隐藏格线 / 显示格线」切的是 `state.cleanView`：打开后 `drawFloor()` 只画底板（侧壁）与棋盘格明暗，`drawCubeEdges / drawColumnGuides / drawCellDots / activeTopMarker` 直接返回；**底面行列编号 `drawAxisLabels()` 保留**——格线可以藏，读盘坐标不能没有——画面只剩底面、坐标、棋子与接触阴影；半透明预览球、落点虚线、最后一手与获胜高亮属于操作反馈，仍然保留；满列提示 `fullColumnMarker` 贴在顶球上、不依赖光柱，也始终保留。净屏下不画光柱，因此也不画与之相连的柱顶选中框，避免出现悬在半空的孤立菱形。

净屏模式下的拾取（`pickColumn()` → `pickColumnOnVisibleSurface()`）只认画面里看得见的东西：先做射线与已有棋子球面的求交，点到哪一列的球就选哪一列；没点到球时把射线与底面 `z = 0` 求交，落进哪一格底面就选哪一列；棋盘外的空白返回 `null`。不再沿用普通视图的"整根柱子透明包围盒"——格线藏起来后那些看不见的柱体会在射线到达底面之前把它截走，导致鼠标明明指着后排底面格却选中了前排某列（空盘 25 个底面格心曾有 22 个选错）。

顶面也要能读格：`drawCubeEdges()` 额外在 `z = N × LAYER` 上画 `N-1` 条横纵内部线（外轮廓单独描，避免顶边叠加），位置与底面格线一一对应，`cleanView` 时跟着一起隐藏。

悬停列的反馈分三层：`drawColumnGuides()` 在棋子之下画整根光柱——四条竖棱从 `z = 0` 拉到顶面，柱身用 8 个顶点投影后的凸包做纵向渐变填充（顶部略亮、底部近透明），颜色跟随落子方（落子动画期间用动画棋子所属玩家）；`landingPreview()` 给出落点，`drawSceneObjects()` 把**落点虚线**（平面位于该格底面，带深色垫底描边）、**半透明预览球**（`alpha ≈ 0.32`）与**柱顶选中框**（`activeTopMarker()`：仅未满的悬停 / 键盘选列 / 落子动画列，悬停 / 动画中画实线，仅键盘选列画虚线）连同棋子、落子动画一起按相机深度从远到近绘制。

遮挡关系因此保持真实，没有"永远置顶"的辅助层：同列已有棋子位于落点平面之下，先画、被上方的落点平面盖住；预览球心比落点平面更靠近镜头，半透明地压在虚线平面上；更近的前排小球最后画，会真实地挡住后面的虚线、预览球与柱顶框，而位于它们后方的棋子则会被提示层盖住。落点虚线、预览球只在轮到人类、列未满、没有落子动画时出现。

满列提示（`fullColumnMarker()`）：一列放满后，在该列最上面那颗球的球顶切平面（`fullColumnTopZ() = (N-1)×LAYER + 2R + 0.006`，不是更高的立方体顶面）**一直**显示一个灰色正方形 + 交叉，表示"这一列不可再放置"。它不依赖悬停、回合、净屏开关或胜负状态；悬停 / 键盘选中该列时略微提亮作为反馈。普通列的柱顶选中框不再为满列重复绘制，同一个状态只有一个标记。满列方块同样进入深度排序队列：压在自己顶球上，会被更近的前排小球真实遮挡。

3D 空间感由几处克制的明暗与厚度建立，不引入发光：`drawFloor()` 先画朝向镜头的两个底板侧壁（厚 `SLAB_THICKNESS = 0.18`，落在投影预留的下边距内）再画顶面；`drawFloorShadows()` 给每根有棋子的柱子按高度在底面画柔和的接触阴影；`drawSceneObjects()` 按 `boardDepthRange()` 的固定几何范围把远处棋子最多压暗约 22%（`alpha` 退晕，获胜环保持满亮度），配合透视拉开前后层次。

普通视图的拾取（`pickColumn()`）的 AABB 顶到顶面为止。早期为了「从上方也能选中」把 `zMax` 抬到顶面以上近一层，射线会在到达顶面之前先穿过前排柱子在上方那段「空气盒子」，顶面 hover 整体偏移半格到两格；现在盒子与顶面对齐，射线第一次进入棋盘的位置就是鼠标指向的那一格，`test/picking.test.ts` 把「格心 → 屏幕 → 格心」钉死防止回归。净屏模式另走可见表面拾取（球面 → 底面格），同一份测试覆盖 5³ / 6³ 多视角底面格心、棋盘外空白与点中球面三种情况。

棋子高度统一走 `pieceZ(z) = z * LAYER + PIECE_RADIUS`：最底层球底正好落在 z = 0 的棋盘表面，往上按层距堆叠。`projection.mjs` 的 `project3DTo2D()`、落子动画终点、格心确认点共用同一个公式，所以最后一手环、获胜高亮与棋子不会错位。

## 分层视图（底部小图）

三维视图一次只能看清前排，底部条把棋盘按层切片摊平：第 N 张是顶层，最后一张是底层（第 1 层），每张是 x × y 平面。小图可点击、可悬停：悬停同步高亮整根柱子，点击等于在该列落子；最后一手与获胜连线也会同步高亮。

小图用 DOM 网格而不是 Canvas：只有 5 × 5 或 6 × 6 格，能直接复用 CSS 变量做配色与获胜高亮，测试也可以用 `data-player` 断言落位。刷新只有一个入口——`updateUI()` 末尾调用 `updateStrip()`，因此本地落子、悔棋、重开、联机快照、切换棋盘都会同步；只有边长变化时才重建 DOM，平时只改类名。

## 数据流：谁说了算

- **本地双人 / 人机**：浏览器本地结算，`flow.mjs` 写棋盘、判胜负、切回合。
- **联机**：服务端权威。客户端只发 `game:drop {x, y}`；服务端校验回合 / 坐标 / 满列，落子、判胜、记分后广播 `game:move`，客户端收到后才写棋盘并播放下落动画。
- `room:state` 是整份快照（棋盘、回合、比分、房间阶段、重连令牌），加入 / 重连 / 重开 / 尺寸变更 / 对手上下线都靠它覆盖本地状态，避免增量同步漏事件。

联机落子动画只做视觉：`updateAnimation()` 在联机模式下到点只清动画，不重新结算，避免和已经下发的胜负结果打架。

## 房间状态机

```
create ─→ waiting ─(第二人加入)─→ playing ─(连珠 / 满盘)─→ finished
                                 ↑                          │
                                 └──── 双方都请求再来一局 ───┘
```

- `waiting`：只有房主（红方），等待阶段才允许房主在 5³ / 6³ 之间切换。
- `playing`：双方在线才允许落子；有人掉线时对局暂停（服务端直接拒绝落子），并暂停回合计时。
- `finished`：等待双方投票；第二票触发 `resetForRematch()`，交换先手、清空棋盘、保留比分。

## 每步限时与代下

- 房间上记着 `moveTimeoutMs`（0 = 不限时）与 `turnDeadline`；`online.ts` 用一张 `roomCode → Timeout` 的表管计时器，开局 / 重连 / 每手落子后 `armTurnTimer()` 重新装表；掉线时 `pauseTurnTimer()` 会把这一手还剩多少记到 `room.pausedRemainingMs`，重连后接着用，避免反复断线刷新思考时间。
- 超时回调先复核「还在对局、双方都连着、没人离开」，再用 `src/ai.ts` 的 `chooseAutoMove()` 替当前回合方选点，走同一套 `applyDrop()` 校验后广播 `game:move{auto:true}`，并推送 `auto-move` 提示。
- 快照与每手广播都带 `turnRemainingMs`；客户端只用 `performance.now()` 自己往下数（`tickTurnTimer()` 每帧只在秒数变化时写 DOM），不依赖客户端时钟同步。
- 暂停条件：任一方掉线、对手离开、终局、等待对手、限时为 0。

## 对手状态与房间解散

- 快照里带 `opponentConnected` 与 `opponentLeft`，房间面板有独立的在线状态点：对手在线 / 掉线等重连 / 已离开，掉线与离开都同时弹 Toast。
- `room:leave` 不再立刻销毁房间：`leaveRoom()` 只把该席位标记 `left`、清掉令牌（离开的人不能 resume），房间不会被第三个人补位；对手收到 `opponent-left` 与最新快照。
- 最后一个占位者离开时，`leaveCurrentRoom()` 走 `closeRoom()` 销毁房间——这就是「两人都离开，房间自动解散」。断线（没点离开）仍按 `RESUME_GRACE_MS` 保留，超过 `ROOM_IDLE_MS` 由清扫器回收。

## 重连

- 建房 / 加入时服务端为每个席位生成 `token`（`crypto.randomUUID()`），随该玩家的快照单独下发，客户端存 `localStorage`。
- 断线只标记 `connected = false`，房间保留 `RESUME_GRACE_MS`；对手收到 `opponent-offline`。
- 客户端 socket 重连后自动 `room:resume {code, token}`；同一令牌的新连接会顶掉旧连接，避免一人占两个 socket。
- 双方都离线超过保留期，或房间长时间无操作，`sweepRooms()` 回收房间。

## 在线人数与建房限流

- 联机在线人数 = 处于联机模式且仍连着服务器的 socket 数（`src/online.ts` 内的 `onlineSockets` 集合）：切到联机模式后发 `presence:enter`，或发起建房 / 加入 / 恢复 / 匹配时服务端自动计入；`presence:leave` 与断线会移除。大厅、匹配排队、房间等待 / 对局 / 结算都算，只打开页面的本地双人 / 人机访客不计。变化 200 ms 节流后广播 `presence`；`presence:get` 供连接 / 重连后立刻同步，`presence:enter` / `presence:leave` 的 ack 也直接带回最新值。`/healthz` 的 `online` 字段复用 `onlineCount(io)`，与顶栏同口径。
- 建房限流只拦两处：`room:create` 与「真正配对的 `match:join`」。`RoomRateLimiter` 是滚动窗口：同一 IP 在 `ROOM_RATE_WINDOW_MS` 内最多 `ROOM_RATE_MAX` 次，超限回 `rate-limited` + `retryAfterMs / limit / windowMs`；`room:create` 建房即扣，`match:join` 只在配对成功时扣（排队不扣），额度用完后两者都会被拒绝；加入别人的房间不消耗额度，被限流也不会被踢出当前房间。
- IP 由 `client-ip.ts` 解析：默认取 TCP 对端地址（IPv4-mapped IPv6 会归一成 IPv4），`TRUST_PROXY=1` 时才读 `X-Forwarded-For` 的第一个合法地址，再退回 `X-Real-IP`；不在反代后面却开启会接受可伪造的 IP，所以默认关闭。
- 限流表由房间清扫器每 10 秒 `sweep()` 一次，并设 2 万条 IP 上限；计数只在内存里，重启即清空，多实例各算各的。

## 静态资源与缓存

- `public/**` 由 `serveStatic` 托管；前面挂一层中间件，给 `.html / .js / .mjs / .css / .json / .txt / .svg` 加 `Cache-Control: no-cache`。
- 原因和 BlockBoard 一样：模块之间是裸相对路径 `import`，URL 上挂不了版本号，只靠 `Last-Modified` 会让浏览器启发式缓存旧模块，出现「新页面 + 旧模块」整个模块图加载失败。

## 前端资源压缩

启动时 `minifyPublicAssets()` 用 esbuild 的 `transform`（只压缩、不打包）逐个处理 `public/js/*.mjs` 与 `styles.css`，结果常驻内存，由挂在 `serveStatic` 之前的中间件直接发出。实测 20 个文件约 131 KB → 72 KB（-45%）。

必须记住：

- 中间件在模块顶层 `app.use` 注册：Hono 的中间件栈在第一个请求进来时定下，之后注册不再生效。压缩没完成前 `() => minified` 返回 `null`，请求回落到源码。
- `target: 'esnext'`（客户端模块有动态 import 与顶层逻辑）、`charset: 'utf8'`（否则中文被转 `\uXXXX`，压缩后反而更大）。
- 单个文件压缩失败只记日志并跳过，不影响服务启动。

## 为什么前端不打包

和 BlockBoard 一致：源码就是发给浏览器的可读版本，压缩只发生在发送时；没有构建产物、没有 sourcemap 配置、部署时 `public/` 原样拷贝。代价是模块数量受限（裸相对路径 import），收益是改一行前端不用重新构建。

## 测试

- `test/game.test.ts`：落子高度、轴向 / 面对角线 / 体对角线四连、6³ 五连、三连误判、满盘、深拷贝。
- `test/ai.test.ts`：代下 AI 的一步成线、封堵、6³ 五连补齐、空盘合法落点、满盘返回 null。
- `test/rooms.test.ts`：加入与满员、轮次校验、越界 / 满列、四连与五连终局记分、换先手、快照按查看者区分、离开与解散、每步限时字段。
- `test/ratelimit.test.ts`：滚动窗口放行 / 拒绝 / 过期恢复、peek 不消耗额度、关闭限流、过期清理，以及客户端 IP 解析（IPv4-mapped、代理头信任开关、非法头回退）。
- `test/picking.test.ts`：顶面拾取回归——把每个顶面格心投影到屏幕再用 `pickColumn()` 反解，5³ / 6³ 在多组视角下都必须回到同一格，防止拾取盒再次抬到顶面以上；另覆盖净屏模式的底面格心拾取、棋盘外空白返回 `null`、点中已有棋子球面仍选中该列。
- `test/server.test.ts`：起真实 HTTP + socket.io 实例，覆盖静态资源、联机在线人数口径（本地 / 人机访客不计、进入 / 离开联机模式与断线、`/healthz.online` 同口径）、按 IP 建房限流、建房 → 加入 → 落子判胜 → 再来一局、断线重连（含计时暂停与恢复）、随机匹配、非法房间号、超时 AI 代下、对手离开后房间保留并在双方离开后解散。

浏览器侧另做过一次真实 Chrome / Edge 冒烟（两种棋盘模式、5³ 四连 / 6³ 五连判胜、分层视图落子、悬停落点读数、结算条按钮、联机在线人数口径（本地访客不计、切入联机 +1、再切回本地 -1）、红蓝配色令牌与界面无「黄方」残留、两个页面联机落子同步、刷新重连、联机终局双方弹窗与确认再来一局 / 退出、人机应手、净屏开关与净屏下指到底面 A5 选中 A5 列、每步限时与对手在线状态、窄屏布局），共 72 条断言，截图见 `doc/images/`。满列顶球的常驻方块 + 交叉由截图复查确认（5³ 造出 A1、C3 两根满列，覆盖非悬停 / 悬停 / 净屏三种状态）。
