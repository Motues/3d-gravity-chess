/**
 * 落子入口：按模式分派到本地流程或联机请求。
 * 输入层、键盘与 UI 都只调用 attemptDrop()。
 */

import { getDropZ } from "./board.mjs";
import { dropPiece } from "./flow.mjs";
import { sendDrop } from "./online.mjs";
import { state } from "./state.mjs";
import { isHumanTurn } from "./turn.mjs";
import { showToast } from "./ui.mjs";

/** 返回是否真正发起了落子。 */
export function attemptDrop(x, y) {
  if (!isHumanTurn()) return false;
  if (!Number.isInteger(x) || !Number.isInteger(y)) return false;

  if (getDropZ(state.board, x, y) < 0) {
    showToast("这一列已经满了，换一列试试");
    return false;
  }

  state.selected = { x, y };

  if (state.mode === "online") {
    return sendDrop(x, y);
  }

  return dropPiece(x, y, state.currentPlayer).ok;
}
