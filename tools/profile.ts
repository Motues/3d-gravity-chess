/**
 * 把 V8 .cpuprofile 聚合成「自身耗时 top」列表（一次性分析脚本，不进构建）。
 *
 *   node --cpu-prof --cpu-prof-dir=DIR --import tsx tools/bench.ts nps 6 200000 5
 *   npx tsx tools/profile.ts DIR
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Node {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number };
  hitCount?: number;
}

const dir = process.argv[2] ?? '.';
const file = readdirSync(dir)
  .filter((name) => name.endsWith('.cpuprofile'))
  .sort()
  .pop();
if (!file) throw new Error(`目录里没有 .cpuprofile：${dir}`);

const profile = JSON.parse(readFileSync(join(dir, file), 'utf8')) as {
  nodes: Node[];
  samples: number[];
  timeDeltas: number[];
};

const byId = new Map<number, Node>();
for (const node of profile.nodes) byId.set(node.id, node);

const self = new Map<string, number>();
let total = 0;
for (let i = 0; i < profile.samples.length; i += 1) {
  const node = byId.get(profile.samples[i]);
  if (!node) continue;
  const micros = Math.max(0, profile.timeDeltas[i] ?? 0);
  total += micros;
  const frame = node.callFrame;
  const name = frame.functionName || '(anonymous)';
  const file2 = frame.url ? frame.url.split(/[\\/]/).pop() : '';
  const key = `${name}  ${file2}:${frame.lineNumber + 1}`;
  self.set(key, (self.get(key) ?? 0) + micros);
}

const rows = [...self.entries()]
  .sort((a, b) => b[1] - a[1])
  .slice(0, 22)
  .map(([key, micros]) => ({
    share: `${((micros / total) * 100).toFixed(1)}%`,
    ms: (micros / 1000).toFixed(0),
    where: key,
  }));
console.log(`总采样 ${(total / 1000).toFixed(0)}ms（${file}）`);
console.table(rows);
