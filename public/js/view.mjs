/**
 * Canvas 尺寸与 DPR：同步像素分辨率与 CSS 尺寸，保证高分屏清晰。
 */

import { ui } from "./dom.mjs";
import { state, invalidate } from "./state.mjs";

export function resizeCanvas() {
  const rect = ui.canvas.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const pixelWidth = Math.max(1, Math.round(rect.width * dpr));
  const pixelHeight = Math.max(1, Math.round(rect.height * dpr));

  const changed =
    ui.canvas.width !== pixelWidth ||
    ui.canvas.height !== pixelHeight ||
    state.view.width !== rect.width ||
    state.view.height !== rect.height ||
    state.view.dpr !== dpr;

  if (changed) {
    ui.canvas.width = pixelWidth;
    ui.canvas.height = pixelHeight;
    state.view.width = rect.width;
    state.view.height = rect.height;
    state.view.dpr = dpr;
    invalidate();
  }
}
