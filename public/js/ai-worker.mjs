/**
 * AI Worker：把纯计算放到后台线程，避免 6×6×6 五子棋搜索时卡住界面。
 * 引擎由服务端下发（源码在 src/engine，启动时 esbuild 打成 ESM）。
 */

import { computeMove } from "./ai-engine.mjs";

self.onmessage = (event) => {
  const data = event.data || {};
  let move = null;
  try {
    move = computeMove(data);
  } catch (error) {
    move = null;
  }
  self.postMessage({ id: data.id, move });
};
