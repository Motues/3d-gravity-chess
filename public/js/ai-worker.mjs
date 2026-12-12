/**
 * AI Worker：把纯计算放到后台线程，避免 6×6×6 五子棋搜索时卡住界面。
 * 引擎由服务端下发（源码在 src/engine，启动时 esbuild 打成 ESM）。
 *
 * 这里用命名空间导入再取 `computeMove`，不直接 `import { computeMove }`：
 * 万一服务端下发的模块只有 default 导出（例如只拿到 tsc 产物、没套 ESM
 * 门面），命名导入会让整个 Worker 链接失败、静默退回贪心兜底；拿命名空间
 * 则两种形态都能跑，只是取法不同。
 */

import * as engineModule from "./ai-engine.mjs";

const computeMove = engineModule.computeMove ?? engineModule.default?.computeMove ?? null;

self.onmessage = (event) => {
  const data = event.data || {};
  let move = null;
  try {
    move = typeof computeMove === "function" ? computeMove(data) : null;
  } catch (error) {
    move = null;
  }
  self.postMessage({ id: data.id, move });
};
