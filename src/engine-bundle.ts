/**
 * 把 AI 引擎打成单个 ESM 模块，交给浏览器 Worker 加载。
 *
 * 前端没有构建产物：引擎源码只有一份（TypeScript），运行时用 esbuild bundle
 * → 结果常驻内存，由 `/js/ai-engine.mjs` 直接发出。
 * 这样服务端与人机对战跑的是同一份逻辑，不会各自漂移。
 *
 * 入口按「编译产物优先、源码兜底」挑：
 *  - 生产（node dist/server.js）：dist/engine/index.js —— 运行镜像里只有 dist；
 *  - 开发（tsx 直跑 src/）：src/engine/index.ts —— 还没编译过。
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { buildSync } from 'esbuild';

export interface EngineBundle {
  code: string;
  bytes: number;
}

function entryPoint(): string {
  const compiled = path.join(__dirname, 'engine', 'index.js');
  if (existsSync(compiled)) return compiled;
  return path.join(__dirname, '..', 'src', 'engine', 'index.ts');
}

/** 编译失败会抛错，由调用方兜底（前端另有极简应手逻辑）。 */
export function buildEngineBundle(): EngineBundle {
  const result = buildSync({
    entryPoints: [entryPoint()],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'esnext',
    charset: 'utf8',
    minify: true,
    write: false,
    legalComments: 'none',
    logLevel: 'silent',
  });

  const output = result.outputFiles?.[0];
  if (!output) throw new Error('esbuild 没有产出引擎模块');

  return { code: output.text, bytes: Buffer.byteLength(output.text, 'utf8') };
}
