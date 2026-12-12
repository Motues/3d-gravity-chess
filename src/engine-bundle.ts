/**
 * 把 AI 引擎打成单个 ESM 模块，交给浏览器 Worker 加载。
 *
 * 前端没有构建产物：引擎源码只有一份（TypeScript），运行时用 esbuild bundle
 * → 结果常驻内存，由 `/js/ai-engine.mjs` 直接发出。
 * 这样服务端与人机对战跑的是同一份逻辑，不会各自漂移。
 *
 * 入口优先 `src/engine/index.ts`：开发、测试与运行镜像里都带这份源码，
 * 三条路走的是同一个入口；只有拿不到源码时才退回 tsc 产物
 * `dist/engine/index.js`。后者是 CommonJS（`Object.defineProperty(exports,
 * "__esModule", ...)`），esbuild 以 ESM 格式打 CJS 入口时只会留一个
 * `export default` —— 前端 `import { computeMove } from './ai-engine.mjs'`
 * 会链接失败、整条 Worker 链路静默退到贪心兜底（线上人机对战就是这个
 * 症状：难度调到困难也和以前一样）。所以 CJS 入口必须再套一层只做
 * 再导出的 ESM 门面，保证命名导出始终存在。
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { buildSync, type BuildOptions } from 'esbuild';

export interface EngineBundle {
  code: string;
  bytes: number;
  /** 实际用到的入口（绝对路径），启动日志里打出来，方便确认跑的是哪一份。 */
  entry: string;
}

/** 与 `src/engine/index.ts` 的命名导出一致；前端 Worker 目前只 import `computeMove`。 */
const ENGINE_EXPORTS = [
  'computeMove',
  'chooseAutoMove',
  'PROFILES',
  'DEFAULT_EVAL',
  'WIN_SCORE',
  'winLength',
  'makeWeights',
  'withParams',
  'positionFromNested',
  'searchRoot',
  'vcfSearch',
] as const;

const BUILD_OPTIONS: BuildOptions = {
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'esnext',
  charset: 'utf8',
  minify: true,
  write: false,
  legalComments: 'none',
  logLevel: 'silent',
};

/** tsc 产物是 CommonJS，需要门面把属性搬成命名导出。 */
function isCommonJsEntry(entry: string): boolean {
  return entry.endsWith('.js') || entry.endsWith('.cjs');
}

/**
 * 门面用 `import * as ns` 而不是 `import api from`：tsc 产物带 `__esModule`，
 * esbuild 的 interop 不会补 default 导出，默认导入会拿到 undefined。
 */
function facadeSource(): string {
  const reexports = ENGINE_EXPORTS.map((name) => `export const ${name} = ns.${name};`).join('\n');
  return `import * as ns from './index.js';\n${reexports}\nexport default ns;\n`;
}

/**
 * 把一个入口打成 ESM bundle（CJS 入口自动套门面）。
 * 单独导出是为了测试能直接喂一个 CJS 入口，覆盖「只有 dist 的镜像」这条兜底路径。
 */
export function bundleEngineEntry(entry: string): EngineBundle {
  const result = isCommonJsEntry(entry)
    ? buildSync({
        ...BUILD_OPTIONS,
        stdin: {
          contents: facadeSource(),
          resolveDir: path.dirname(entry),
          sourcefile: 'engine-facade.js',
          loader: 'js',
        },
      })
    : buildSync({ ...BUILD_OPTIONS, entryPoints: [entry] });

  const output = result.outputFiles?.[0];
  if (!output) throw new Error('esbuild 没有产出引擎模块');

  return { code: output.text, bytes: Buffer.byteLength(output.text, 'utf8'), entry };
}

/** 编译失败会抛错，由调用方兜底（前端另有极简应手逻辑）。 */
export function buildEngineBundle(): EngineBundle {
  const entry = [
    path.join(__dirname, '..', 'src', 'engine', 'index.ts'),
    path.join(__dirname, 'engine', 'index.js'),
  ].find((candidate) => existsSync(candidate));

  if (!entry) {
    throw new Error('找不到引擎入口：src/engine/index.ts 与 dist/engine/index.js 都不存在');
  }

  return bundleEngineEntry(entry);
}
