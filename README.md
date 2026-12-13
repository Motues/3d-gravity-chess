# 三维重力棋 · 3D Gravity Chess

一个可以直接部署到服务器的三维重力棋：Canvas 2D 手写透视投影，**只有两种棋盘模式**——5 × 5 × 5 四子棋、6 × 6 × 6 五子棋；支持**本地双人**、**房间号 / 随机匹配联机**与**人机对战**。

![本地双人对局](doc/images/game-local.png)

## 功能

- **两种棋盘模式**：`5 × 5 × 5` 连 4 子即胜；`6 × 6 × 6` 连 5 子即胜。切换即重开本局，跨局战绩保留。
- **本地双人**：同一台设备轮流落子，支持悔棋、清空战绩、切换先手。
- **联机对战**：创建 6 位数字房间号 → 对手输入房间号加入；或直接随机匹配（只匹配同棋盘模式）。服务端权威判定，断线可凭令牌重连。
- **实时在线人数**：顶栏常驻徽标显示当前已连接的客户端数，由 socket 推送，有人进入 / 离开即时更新。
- **建房限流**：同一 IP 在 `ROOM_RATE_WINDOW_MS`（默认 10 分钟）内最多创建 `ROOM_RATE_MAX`（默认 5）个房间，超出会提示还要等多久；加入别人的房间不受限制。
- **对手状态实时可见**：房间面板有在线状态点——对手在线 / 掉线等待重连 / 已离开，掉线与离开都会立即弹提示。
- **每步限时**：建房时可选 30 秒 / 60 秒 / 不限（默认 30 秒，可用 `MOVE_TIMEOUT_MS` 改服务端默认值）；倒计时结束由服务端 AI 代当前回合方落子，落子记录里标 `AI`。
- **房间不会瞬间消失**：一方主动离开只释放自己的席位，对手会看到提示并可以跟着离开；双方都离开后房间才自动解散。
- **人机对战**：电脑执黄，简单 / 中等 / 困难三档；AI 在 Web Worker 中搜索，不阻塞界面。困难档 5³ 每步约 2.5 秒（能算到 11 层左右）、6³ 约 3.6 秒（能算到 9–10 层，所以单独加预算），节点吞吐约每毫秒 1400 个节点；带两级威胁表（成线点 / 双杀点）、强制链搜索（VCF + VCT：冲四与一手双杀两类节点，4 连 20 层 / 5 连 24 层，带置换表去重）、置换表（2 路桶 + 深度优先替换 + 跨手复用，5³ 2¹⁸ 桶 / 6³ 2¹⁹ 桶，64 位双键校验）、静态搜索与 LMR；局面用「一个整数存一个窗口状态」的增量表示，落一子只结算包含该格的十来个窗口，做加法与查表，落子 / 撤子不再是重算；遇上「唯一封堵」这类强制手不消耗搜索深度，强制链能一路算下去；强制链没找到必胜时，它探过的「威胁热点」会折算成根节点的排序加分；开局查开局库（同一局面存了几个分数几乎相同的着法，每局开局不重样）；搜索会尽量把预算用完——最后一层就算搜不完，也只采用已搜完、分数精确的根着法，单步总耗时不超过预算的 105%。简单档限深限宽、偶尔随手。
- 三维 13 方向连珠判定（轴向、面对角线、体对角线），5³ 四连、6³ 五连由同一套规则派生。
- **分层视图**：棋盘下方一行小图，从顶层到底层摊平每一层；可悬停高亮整根柱子，也可以直接点击小图落子。三维视图里悬停任一列时，整根柱子会从底面一直亮到顶面，并在落点位置显示一枚半透明预览球。
- 拖拽旋转、滚轮缩放、键盘选列落子、获胜连线高亮、最后一手定位、落子动画。
- **棋盘读数更轻**：底面保留细棋盘格与外框，透明的立体空间只勾勒四条竖棱和顶面轮廓（顶面另有与底面同款的细分线），空格用一颗极小确认点标示；底面外侧显示列字母与行号，随视角停在镜头最近的两条边上，旋转后依然读得到坐标。
- **净屏模式**：右上角「隐藏格线」一键收起所有格线、立体轮廓与中心点，只看底面棋盘、坐标和棋子，再点一次复原。
- **最底层棋子贴地**：球的底部正好落在棋盘表面，不再悬空；往上仍按层距堆叠，格线位置不变。
- 无前端构建步骤：`public/js/*.mjs` 源码直接上浏览器，服务端启动时用 esbuild 压一遍再下发。

![联机房间](doc/images/game-online.png)

## 界面

深色石墨主题：界面层是中性的灰，颜色只留给棋子（红 / 黄）。层次靠留白、对齐、1px 分隔线和字重建立，不用卡片堆叠、渐变按钮和发光。

- 设计令牌集中在 `public/styles.css` 的 `:root`：底色、分隔线、字色层级、棋子配色、棋盘取色都在这里。
- 画布不写死颜色：`public/js/palette.mjs` 把 CSS 变量读成 RGB 三元组，`render.mjs` 据此绘制，换主题只改一个文件。
- 棋子用离屏精灵缓存（哑光球体 + 一道窄高光），满盘时也不会每帧重建渐变对象。
- 响应式：> 960px 左右分栏；≤ 960px 单列；≤ 560px 分层小图缩小后换行，不横向切断。
- 联机模式下难度 / 先手 / 悔棋与重开不参与，直接收起，避免整列变成灰按钮。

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
# 本地构建
docker compose up -d --build

# 或者直接用 CI 发布到 GHCR 的镜像（钉版本比 latest 稳）
docker compose pull && docker compose up -d
# 访问 http://<服务器地址>:3000
```

或直接构建镜像：

```bash
docker build -t 3d-gravity-chess .
docker run -d --name gravity-chess -p 3000:3000 -e PORT=3000 3d-gravity-chess
```

放在 Nginx / Caddy 后面时记得放行 WebSocket（socket.io 会先试 WebSocket，失败自动回落 polling）：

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

## 发布与镜像

镜像只通过**打 tag** 发布，推分支不会触发：

```bash
# 1. 先把版本号写进 package.json（tag 必须与它一致，CI 会校验）
# 2. 提交后打 tag 并推送
git tag v0.1.5
git push origin v0.1.5
```

推送 tag 后两个 workflow 并行跑（见 `.github/workflows/`）：

| 工作流 | 触发 | 做什么 |
| --- | --- | --- |
| `Docker Build and Publish` | `v` 开头的 tag | 先跑 `pnpm typecheck` + `pnpm test`，通过后构建镜像推到 GHCR `ghcr.io/motues/3d-gravity-chess`（配了 Docker Hub 凭据时再推一份 `motues/3d-gravity-chess`），标签为 `0.1.5`、`0.1`、`v0.1.5`，正式版另加 `latest` |
| `Release` | `v` 开头的 tag | 用该 tag 建 GitHub Release，附自动生成的变更记录与拉取命令 |

测试不过就不会出镜像；tag 与 `package.json` 的 `version` 不一致也会在第一步失败，避免发布版本号对不上的镜像。

直接拉起已发布的镜像：

```bash
# GHCR（开箱即用，靠 GITHUB_TOKEN 发布）
docker pull ghcr.io/motues/3d-gravity-chess:latest

# Docker Hub（需要在仓库里配好下面两个 secret 才会发布）
docker pull motues/3d-gravity-chess:latest

docker run -d --name gravity-chess -p 3000:3000 -e PORT=3000 \
  ghcr.io/motues/3d-gravity-chess:latest
```

### 启用 Docker Hub 发布（一次性）

Docker Hub 不认 `GITHUB_TOKEN`，必须给它自己的账号凭据；没配时 workflow 只在日志里留一条 notice 并跳过，不会失败。

1. 在 Docker Hub 建一个 **Access Token**（权限选 Read & Write）。
2. 仓库 **Settings → Secrets and variables → Actions** 里加两个 secret：
   - `DOCKERHUB_USERNAME`：Docker Hub 用户名，例如 `motues`
   - `DOCKERHUB_TOKEN`：上面那个 token
3. 可选变量（Variables）`DOCKERHUB_NAMESPACE`：想让镜像归到组织号 / 别的命名空间时设它，默认等于用户名。
4. 之后**再推一个 tag** 即可同时发布到两个 registry；想补发已经发过的版本，就重打这个 tag（先删 GitHub Release 与 tag，再在新提交上重打重推）或直接发下一个补丁版本。

- 仓库是公开的，GHCR 里的包也是公开的，匿名即可拉取；如果之后把包改成私有，拉取前要先 `docker login ghcr.io -u <用户名> -p <PAT>`。
- Docker Hub 匿名拉取有速率限制（按 IP，约 100 次 / 6 小时）；流量大的部署建议走 GHCR 或登录后拉。
- 升级镜像后容器重启会清空房间与比分（状态只在内存里），建议挑空闲时段发布。
- `/healthz` 返回 `version`、`rooms` 与 `online`（当前连接数）；`version` 即镜像构建时 `package.json` 的版本，也可用 `APP_VERSION` 覆盖。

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

房间、匹配队列与比分都在内存里：**重启即清空**，适合单实例部署；多实例需要额外的粘性会话与共享房间状态（当前未实现）。

### 容量与已知限制

- 联机超时的那一手由服务端 AI 在**主线程**里算（约 50–90 ms，6³ 更慢）。同时超时的房间一多，事件循环会被短时拖慢：默认 30 秒一手的房间里基本遇不到，把 `MOVE_TIMEOUT_MS` 压到 1 秒级再堆几十个房间才明显。要扛更大并发，得把代下挪进 worker_threads。
- 已内置按 IP 的建房限流（默认 5 个 / 10 分钟），加入房间不受限；仍没有房间号猜解防护，对公网开放时建议再在 Nginx / Caddy 上限制连接数与请求速率。放在反代后面时记得设 `TRUST_PROXY=1`，否则所有请求都会被当成反代地址，全站共用一个额度。
- `MAX_ROOMS` 是全局房间上限（默认 2000），每个房间最多占两个连接；房间空置后按 `RESUME_GRACE_MS` / `ROOM_IDLE_MS` 回收。

## 联机规则与重连

- 房主固定红方、先手；加入者固定黄方。房主可在等待阶段切换 5³ / 6³，对局开始后锁定。
- 5 × 5 × 5 判四连，6 × 6 × 6 判五连；服务端根据边长自动选择所需连珠数。
- 服务端校验回合、坐标、满列与终局；客户端只发 `game:drop {x, y}`，等服务端广播 `game:move` 后再落子，避免两边状态不一致。
- **每步限时**：服务端持有回合计时器，超时由 `src/ai.ts` 代当前回合一子并广播 `auto: true`；任一方掉线时暂停计时，重连后用**剩下的**时间继续（不会重新给满额，反复断线刷不出额外思考时间）。
- **悔棋在联机模式关闭**；一局结束后双方同时弹出结算条，只有「再来一局」和「退出」两个按钮：「再来一局」需要双方各点一次，第二票触发重开并交换先手，比分跨局累计；「退出」离开房间回到联机大厅，对手会收到「对手已离开房间」。
- 断线不立即销毁房间：对手会看到「对手掉线，等待重连」，房间保留 `RESUME_GRACE_MS`；客户端把 `{code, token}` 存在 localStorage，刷新页面会自动回到原房间，重连后继续对局。
- 主动离开只释放自己的席位（令牌作废），对手会看到「对手已离开房间」；**双方都离开后房间才自动解散**，房间无操作超过 `ROOM_IDLE_MS` 也会被回收。

## 测试

```bash
pnpm typecheck      # TypeScript 类型检查
pnpm test           # 棋规 / 引擎一致性 / AI 战术 / 房间状态机 + socket.io 端到端测试
pnpm test:browser   # 真实 Chrome 冒烟（需先启动服务，本机装 Chrome 或 Edge）
pnpm bench:ai stats # AI 基准：每步耗时、深度、节点吞吐
pnpm bench:ai nps 10 200000 5          # 每节点成本（安静局面、同节点预算）
pnpm bench:ai match hard medium 20 5   # 自对弈胜率（交替先手）
pnpm bench:ai budget 20 5 400          # 单步总耗时是否超预算（超了退出码 1）
pnpm arena --games=100 --budget=400    # 并行 A/B（成对开局、交换先后手、按核分片）
pnpm check:ai       # AI 回归门槛：typecheck + 单测 + 超预算 + 20 局冒烟

# 强制链 / 置换表 / 对称性的诊断（引擎内置计数，不改源码）
pnpm diag:stats 2500 6 5    # 置换表命中·替换、静态搜索占比、强制链耗时
pnpm diag:chain 600 20      # VCF / VCT 的置换表去重效果（只挑深链局面）
pnpm diag:nodes 10 400000   # 固定节点预算下的配置对比（aspiration / 桶宽 / 跨手复用）
pnpm diag:symmetry          # 自同构群、稳定化子分布、评估函数在 8 变换下的一致性
pnpm diag:dups              # 各批次的开局复用率、重跑「同一局」的比例（--record 时比对到着法）
```

端到端测试会真的起一个 HTTP + socket.io 实例，覆盖建房、加入、落子判胜、再来一局、断线重连、随机匹配、超时 AI 代下、对手离开后的房间保留 / 解散，以及实时在线人数与按 IP 建房限流；限流器与客户端 IP 解析另有 `test/ratelimit.test.ts`。

引擎侧另有 `test/engine.test.ts`：把增量维护的「一步成线点」与暴力落子判定逐格比对、make/unmake 复原、以及开局库在 8 种对称变换下的键一致性 —— 这几条是 AI 不走送死棋的底线。

`pnpm gen:book` 重新生成开局库（`src/engine/book-data.ts`），`pnpm tune:ai` 用自对弈爬山调评估参数。两者都是离线工具，不进默认测试。生成开局库可以带两个环境变量：`BOOK_BUDGET_MS`（每个局面的搜索预算，默认 600，建议用困难档实际的 2500）与 `BOOK_BAND`（判定「一样好」的分数带宽，默认 30；带宽内的着法会一起存进库，查表时随机挑，开局因此不重样）。全量 2500ms 生成约 30 分钟。

浏览器冒烟覆盖两种棋盘模式、5³ 四连 / 6³ 五连判胜、分层视图落子、悬停落点读数、结算条按钮、实时在线人数、净屏开关、每步限时与对手在线状态、两个页面联机同步、刷新自动重连、联机结算双方确认再来一局与退出、本地/联机比分隔离、人机应手与窄屏布局；可用 `BASE_URL` / `CHROME_PATH` 指定地址与浏览器。

## 目录结构

```
src/                TypeScript 服务端
  app.ts            Hono + 静态资源 + 压缩中间件 + socket.io 装配
  server.ts         入口：监听端口与优雅退出
  game.ts           13 方向棋规（5³ 连四 / 6³ 连五，纯函数）
  rooms.ts          房间注册表与对局状态机
  engine/           AI 引擎（平台无关，服务端与浏览器共用同一份源码）
    geometry.ts     直线 / 窗口 / 每格所属窗口 / 静态位置分
    position.ts     扁平棋盘 + 增量窗口计数、评估、威胁、哈希
    search.ts       PVS + 置换表 + 杀手/历史 + 静态搜索 + 时间/节点控制
    threat.ts       VCF / VCT 强制链搜索（带置换表去重）
    diag.ts         诊断计数开关（默认全关，tools/diag 用）
    book.ts         开局库查表（8 种对称归一化）
    book-data.ts    开局库数据（pnpm gen:book 生成）
    params.ts       评估参数（pnpm tune:ai 可调）
    index.ts        难度档与对外入口
  ai.ts             服务端代下 AI（转调 engine）
  engine-bundle.ts  启动时把 engine 打成 ESM，供浏览器 Worker 加载
  matchmaking.ts    随机匹配队列
  online.ts         socket.io 协议（含每步限时 / 超时 AI 代下 / 在线人数）
  client-ip.ts      客户端 IP 解析（限流用）
  ratelimit.ts      按 IP 的建房限流
  minify.ts         运行时压缩前端资源
  config.ts         环境变量配置
public/             无构建步骤的前端
  index.html        只放结构
  styles.css        样式
  js/               ES module 模块（main / online / render / ai / ...）
tools/              离线工具：bench（棋力基准）、arena（并行 A/B 对局）、gen-book（开局库）、tune（调参）
test/               单测、端到端与浏览器冒烟测试
doc/                架构与协议文档、截图
legacy/             拆分前的单文件版本（仅作对照，不参与运行）
```

更细的模块划分与协议字段见 [doc/architecture.md](doc/architecture.md) 与 [doc/protocol.md](doc/protocol.md)。

## License

MIT
