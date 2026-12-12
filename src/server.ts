/**
 * 服务入口：读取配置、监听端口、处理退出。
 * 应用装配（Hono / 静态资源 / socket.io）在 app.ts。
 */

import { createGameServer } from './app';
import { config } from './config';

const game = createGameServer();

game
  .start(config.port, config.host)
  .then((port) => {
    console.log(`3D Gravity Chess v${config.version} listening on http://${config.host}:${port}`);
    console.log(
      `Board size ${config.defaultSize} (allowed 5-6: connect 4 / connect 5), rooms <= ${config.maxRooms}, match timeout ${config.matchTimeoutMs} ms`,
    );
  })
  .catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`Port ${config.port} is already in use — another instance running?`);
      process.exit(1);
    }
    console.error('Failed to start server:', error);
    process.exit(1);
  });

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}, shutting down...`);
    void game.close().then(() => process.exit(0));
  });
}
