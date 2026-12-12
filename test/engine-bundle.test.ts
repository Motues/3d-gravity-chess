/**
 * 引擎下发链路回归：浏览器 Worker 只认 `/js/ai-engine.mjs` 的命名导出。
 *
 * 线上曾经出过的事故：服务端用 esbuild 把 tsc 产物（CommonJS）打成 ESM，
 * 结果只有 `export default { ... }`，前端 `import { computeMove }` 链接失败，
 * Worker 静默退回贪心兜底 —— 表现就是「改了 AI，线上棋力一点没变」。
 * 这两条用例分别守住「源码入口」与「只有 dist 的兜底入口」。
 */

import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildEngineBundle, bundleEngineEntry } from '../src/engine-bundle';

function emptyBoard(size: number): number[][][] {
  return Array.from({ length: size }, () =>
    Array.from({ length: size }, () => Array.from({ length: size }, () => 0)),
  );
}

async function importBundle(code: string): Promise<Record<string, unknown>> {
  const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return import(url) as Promise<Record<string, unknown>>;
}

test('下发的引擎 bundle 必须有命名导出 computeMove，并且能实际算出一步', async () => {
  const bundle = buildEngineBundle();
  assert.ok(bundle.bytes > 1_000, 'bundle 不应为空');

  const ns = await importBundle(bundle.code);
  assert.equal(typeof ns.computeMove, 'function', '`import { computeMove }` 必须能拿到函数');

  const move = (ns.computeMove as (input: unknown) => { x: number; y: number } | null)({
    board: emptyBoard(5),
    size: 5,
    win: 4,
    player: 2,
    difficulty: 'medium',
    budgetMs: 80,
  });
  assert.ok(move, '空盘应当返回一手棋');
  assert.ok(Number.isInteger(move.x) && Number.isInteger(move.y), '落点应是整数坐标');
});

test('只有 dist 编译产物（CommonJS）时，门面也要保住命名导出', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gravity-engine-'));
  const entry = path.join(dir, 'index.js');
  // 与 tsc 产物同形：带 __esModule，没有 default 导出。
  await writeFile(
    entry,
    [
      'Object.defineProperty(exports, "__esModule", { value: true });',
      'exports.computeMove = function (input) { return { x: input.size - 1, y: 0 }; };',
      'exports.PROFILES = { hard: { budgetMs: 1 } };',
      '',
    ].join('\n'),
    'utf8',
  );

  const bundle = bundleEngineEntry(entry);
  const ns = await importBundle(bundle.code);

  assert.equal(typeof ns.computeMove, 'function', 'CJS 入口也要有命名导出');
  assert.deepEqual(
    (ns.computeMove as (input: { size: number }) => { x: number; y: number })({ size: 5 }),
    { x: 4, y: 0 },
  );
  assert.deepEqual(ns.PROFILES, { hard: { budgetMs: 1 } });
});
