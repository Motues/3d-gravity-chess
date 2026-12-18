/**
 * 应用装配：Hono 静态资源 + 压缩中间件 + socket.io 联机协议。
 *
 * 这里不监听端口，方便测试里用随机端口起一个完整实例；
 * 端口与退出逻辑在 server.ts。
 */

import { createAdaptorServer } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import http from 'node:http';
import path from 'node:path';
import { Server } from 'socket.io';
import { buildEngineBundle } from './engine-bundle';
import { config } from './config';
import { describeMinify, minifyPublicAssets, serveMinified, type MinifyResult } from './minify';
import { onlineCount, registerOnline } from './online';
import type { RoomRateLimitOptions } from './ratelimit';
import { roomCount } from './rooms';

export interface GameServer {
  app: Hono;
  httpServer: http.Server;
  io: Server;
  /** 返回实际监听端口。 */
  start(port: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

export interface GameServerOptions {
  /**
   * 覆盖建房限流（测试用）：默认读 ROOM_RATE_MAX / ROOM_RATE_WINDOW_MS。
   * 传 { max: 0 } 可关闭，端到端测试里同一 IP 会反复建房。
   */
  roomRateLimit?: Partial<RoomRateLimitOptions>;
}

export function createGameServer(options: GameServerOptions = {}): GameServer {
  const app = new Hono();
  const publicDir = path.join(__dirname, '..', 'public');

  // 页面与模块都是裸相对路径 import，URL 上挂不了版本号。
  // 只靠 Last-Modified 会让浏览器缓存旧模块，出现「新页面 + 旧模块」的加载失败，
  // 所以这里统一要求回源校验。根路径（serveStatic 解析成 index.html）必须一起算上，
  // 否则发版后访问 / 的用户会拿到旧页面 + 新模块。
  const REVALIDATE = /\.(html|js|mjs|css|json|txt|svg)$/;
  app.use('*', async (c, next) => {
    await next();
    if (c.req.path === '/' || REVALIDATE.test(c.req.path)) {
      c.header('Cache-Control', 'no-cache');
    }
  });

  // 压缩中间件必须在 serveStatic 之前、且在模块顶层注册：
  // Hono 的中间件栈在第一个请求进来时定下来，之后再 app.use 不再生效。
  let minified: MinifyResult | null = null;
  app.use('*', serveMinified(() => minified));

  // AI 引擎：把 src/engine 打成 ESM 常驻内存，浏览器 Worker 直接 import。
  // 生成失败时返回 503，前端自动退到极简应手，不会白屏。
  let engineCode = '';
  try {
    const bundle = buildEngineBundle();
    engineCode = bundle.code;
    console.log(
      `AI engine bundle: ${bundle.bytes} B (${path.relative(process.cwd(), bundle.entry) || bundle.entry})`,
    );
  } catch (error) {
    console.error('AI engine bundle failed (frontend falls back to greedy):', error);
  }
  app.get('/js/ai-engine.mjs', (c) => {
    if (!engineCode) return c.text('/* ai engine unavailable */', 503);
    c.header('Content-Type', 'text/javascript; charset=utf-8');
    c.header('Cache-Control', 'no-cache');
    return c.body(engineCode);
  });

  app.use('*', serveStatic({ root: publicDir }));

  // createAdaptorServer 的返回类型是 http1 / http2 联合类型；
  // 这里显式传入 http.createServer，所以实际就是 http.Server。
  const httpServer = createAdaptorServer({
    fetch: app.fetch,
    createServer: http.createServer,
  }) as http.Server;

  const io = new Server(httpServer, {
    perMessageDeflate: { threshold: 1024 },
    maxHttpBufferSize: 256 * 1024,
  });

  // 健康检查里带上联机在线人数（与顶栏同口径：只算联机模式，含排队与房间）与房间数。
  app.get('/healthz', (c) =>
    c.json({
      ok: true,
      rooms: roomCount(),
      online: onlineCount(io),
      uptime: Math.round(process.uptime()),
      version: config.version,
    }),
  );

  const sweeper = registerOnline(io, { roomRateLimit: options.roomRateLimit });

  // 启动时压一遍前端资源，不阻塞监听；压完之前的请求自动回落到源码。
  void (async () => {
    try {
      minified = await minifyPublicAssets(publicDir);
      console.log(describeMinify(minified));
    } catch (error) {
      console.error('Frontend minify skipped (serving source files):', error);
    }
  })();

  return {
    app,
    httpServer,
    io,
    start(port, host = '0.0.0.0') {
      return new Promise<number>((resolve, reject) => {
        const onError = (error: NodeJS.ErrnoException) => {
          httpServer.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          httpServer.off('error', onError);
          const address = httpServer.address();
          resolve(typeof address === 'object' && address ? address.port : port);
        };

        httpServer.once('error', onError);
        httpServer.once('listening', onListening);
        httpServer.listen(port, host);
      });
    },
    close() {
      clearInterval(sweeper);
      return new Promise<void>((resolve) => {
        io.close(() => {
          if (!httpServer.listening) {
            resolve();
            return;
          }
          httpServer.close(() => resolve());
        });
        // 兜底：长连接卡住时最多等 2 秒。
        setTimeout(resolve, 2000).unref();
      });
    },
  };
}
