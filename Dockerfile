# syntax=docker/dockerfile:1

# ---- 构建阶段：安装依赖并编译 TypeScript ----
FROM node:22-alpine AS builder
WORKDIR /app

RUN corepack enable

# pnpm 的构建脚本白名单在 pnpm-workspace.yaml 里（esbuild 需要 postinstall）
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY src ./src
RUN pnpm build && pnpm prune --prod

# ---- 运行阶段：只带 dist / node_modules / public ----
FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/package.json ./package.json
COPY public ./public
# 运行时要把引擎打成 ESM 下发给浏览器（src/engine-bundle.ts）。
# 带上源码，线上与开发 / 测试走同一个入口；缺了它就只能退回 dist 的 CJS 产物。
COPY --from=builder /app/src/engine ./src/engine

EXPOSE 3000
USER node

# 容器级健康检查（docker run / Portainer / k8s 都能直接读状态）；docker-compose 里另有一份等价的。
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/server.js"]
