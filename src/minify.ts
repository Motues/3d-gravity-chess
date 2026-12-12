/**
 * 前端资源运行时压缩。
 *
 * 前端没有构建步骤，源码就是发给浏览器的可读版本；启动时用 esbuild 的
 * transform（只压缩、不打包）把 public/ 下的 .js / .mjs / .css 各压一次，
 * 结果常驻内存，由挂载在 serveStatic 之前的中间件直接发出。
 *
 * 必须注意：
 *  - target 用 esnext：客户端模块有顶层 await，es2020 会报错并整份跳过。
 *  - charset 用 utf8：esbuild 默认把中文转成 \uXXXX，压缩后反而更大。
 *  - 只压缩不改结构：每个 .mjs 仍是独立 ES module，相对路径 import 照旧。
 *  - 单个文件失败只记日志并跳过，请求回落到未压缩源码。
 */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { transform } from 'esbuild';
import type { Context, Next } from 'hono';

export interface MinifyAsset {
  body: string;
  contentType: string;
}

export interface MinifyResult {
  assets: Map<string, MinifyAsset>;
  files: number;
  sourceBytes: number;
  outputBytes: number;
  failed: string[];
}

const JS_EXTENSIONS = new Set(['.js', '.mjs']);
const CSS_EXTENSION = '.css';

async function walk(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }

  return files;
}

export async function minifyPublicAssets(publicDir: string): Promise<MinifyResult> {
  const result: MinifyResult = {
    assets: new Map<string, MinifyAsset>(),
    files: 0,
    sourceBytes: 0,
    outputBytes: 0,
    failed: [],
  };

  let files: string[];
  try {
    files = await walk(publicDir);
  } catch (error) {
    console.warn('[minify] 无法读取 public/，跳过压缩：', error);
    return result;
  }

  for (const file of files) {
    const extension = path.extname(file).toLowerCase();
    if (!JS_EXTENSIONS.has(extension) && extension !== CSS_EXTENSION) continue;

    let source: string;
    try {
      source = await readFile(file, 'utf8');
    } catch (error) {
      console.warn(`[minify] 读取失败，跳过 ${file}:`, error);
      result.failed.push(file);
      continue;
    }

    try {
      const output = await transform(source, {
        loader: extension === CSS_EXTENSION ? 'css' : 'js',
        minify: true,
        target: 'esnext',
        charset: 'utf8',
        legalComments: 'none',
        sourcefile: file,
      });

      const urlPath = `/${path.relative(publicDir, file).split(path.sep).join('/')}`;
      result.assets.set(urlPath, {
        body: output.code,
        contentType:
          extension === CSS_EXTENSION
            ? 'text/css; charset=utf-8'
            : 'text/javascript; charset=utf-8',
      });
      result.files += 1;
      result.sourceBytes += Buffer.byteLength(source, 'utf8');
      result.outputBytes += Buffer.byteLength(output.code, 'utf8');
    } catch (error) {
      console.warn(`[minify] 压缩失败，回落到源码 ${file}:`, error);
      result.failed.push(file);
    }
  }

  return result;
}

export function describeMinify(result: MinifyResult): string {
  const saved = result.sourceBytes - result.outputBytes;
  const percent = result.sourceBytes > 0 ? Math.round((saved / result.sourceBytes) * 100) : 0;
  const failed = result.failed.length > 0 ? `, ${result.failed.length} failed` : '';
  return `Frontend assets: ${result.files} files, ${result.sourceBytes} B -> ${result.outputBytes} B (-${percent}%${failed})`;
}

/** 命中压缩结果就直接发出；没有（还没压完 / 压缩失败）交给后面的静态中间件。 */
export function serveMinified(getResult: () => MinifyResult | null) {
  return async (c: Context, next: Next): Promise<Response | void> => {
    const result = getResult();
    if (result) {
      const asset = result.assets.get(c.req.path);
      if (asset) {
        c.header('Content-Type', asset.contentType);
        c.header('Cache-Control', 'no-cache');
        return c.body(asset.body);
      }
    }
    return next();
  };
}
